import { afterEach, expect, it, vi } from "vitest";
import { DeviceType } from "../../model/device-types.js";
import {
  buildPortalHeader,
  parsePortalPacket,
  PortalLinkType,
  type PortalResponse,
} from "../../transport/rtc/portal-packet.js";
import type { P2PCommandRouter } from "../../transport/p2p/command-router.js";
import type { RtcCommandRouter } from "../../transport/rtc/command-router.js";
import type { DeviceRegistry } from "../device-registry.js";
import { EufyMega } from "../eufy-mega.js";

const station = "fixture-station";
const camera = "fixture-camera";
const sibling = "fixture-sibling";
const other = "fixture-other";
const clients: EufyMega[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.disconnect();
  vi.restoreAllMocks();
});

function fixture(
  parentModel = "T9000",
  siblingChannel = 3,
  model = "T8425",
  deviceType: number | null = DeviceType.FLOODLIGHT_CAMERA_8425,
) {
  const client = new EufyMega({
    email: "synthetic",
    password: "synthetic",
    autoRealtime: false,
    pollMs: 0,
    storedSnapshotCache: false,
  });
  clients.push(client);
  const inner = client as unknown as {
    registry: DeviceRegistry;
    rtc: RtcCommandRouter;
    p2p: P2PCommandRouter;
    onRtcFrame: (station: string, frame: PortalResponse) => void;
  };
  Object.assign(inner.registry, {
    devices: [
      { sn: station, model: parentModel, params: {}, raw: {} },
      {
        sn: camera,
        model,
        deviceClass: "camera",
        stationSn: station,
        params: {},
        raw: { device_channel: 2, device_type: deviceType ?? undefined },
      },
      {
        sn: sibling,
        model: "T8425",
        deviceClass: "camera",
        stationSn: station,
        params: {},
        raw: { device_channel: siblingChannel, device_type: DeviceType.FLOODLIGHT_CAMERA_8425 },
      },
      { sn: other, model: "T8426", stationSn: station, params: {}, raw: { device_channel: 4 } },
    ],
  });
  vi.spyOn(client.api, "getDeviceParamList").mockResolvedValue({ params: [] });
  const deliver = (level: unknown, channel = 2, innerCommand = 6203, outer = 1351) => {
    const body = Buffer.from(JSON.stringify({ cmd: innerCommand, payload: { dstZoom: level } }));
    const frame = parsePortalPacket(
      Buffer.concat([buildPortalHeader(outer, body.length, channel, 8), body]),
      PortalLinkType.NOTIFY,
    )!;
    inner.onRtcFrame(station, frame);
  };
  return { client, inner, deliver };
}

it("projects portal zoom notifications only to their resolved T8425 camera", () => {
  const { client, deliver } = fixture();
  const report = vi.fn();
  client.on("lensZoomChanged", report);
  for (const level of [1, 2, 3, 4, "3", undefined]) deliver(level);
  deliver(1, 3);
  deliver(2, 4);
  deliver(3, 6);
  deliver(3, 255);
  deliver(3, 2, 6030);
  deliver(3, 2, 6203, 1350);
  expect(report.mock.calls.flat()).toEqual([
    ...[1, 2, 3, null, null, null].map((level) => ({ deviceSn: camera, level })),
    { deviceSn: sibling, level: 1 },
  ]);
});

it("ignores ambiguous channel ownership and isolates exceptions in report listeners", () => {
  const ambiguous = fixture("T9000", 2);
  const report = vi.fn();
  ambiguous.client.on("lensZoomChanged", report);
  ambiguous.deliver(3);
  expect(report).not.toHaveBeenCalled();

  const valid = fixture();
  const throwing = vi.fn(() => {
    throw new Error("fixture listener");
  });
  valid.client.on("lensZoomChanged", throwing);
  expect(() => valid.deliver(3)).not.toThrow();
  expect(throwing).toHaveBeenCalledOnce();
});

it.each([
  ["T8425", DeviceType.FLOODLIGHT_CAMERA_8425],
  ["T8416", DeviceType.INDOOR_PT_CAMERA_S350],
  ["T8416", null],
  ["T8170", DeviceType.OUTDOOR_PT_CAMERA],
] as const)("%s sends acknowledged zoom and emits its own channel's report (type %s)", async (model, type) => {
  const { client, inner, deliver } = fixture("T9000", 3, model, type);
  const rtc = vi.spyOn(inner.rtc, "dispatchCommand").mockResolvedValue();
  const p2p = vi.spyOn(inner.p2p, "dispatchCommand").mockResolvedValue();
  const report = vi.fn();
  client.on("lensZoomChanged", report);
  const device = await client.getDevice(camera);
  await device.ptz!()!.zoom!(2, undefined, { requireAcknowledgement: true });
  expect(rtc.mock.calls.map(([id, command]) => [id, command])).toEqual([
    [
      camera,
      {
        kind: "set-payload",
        cmd: 6203,
        channel: 2,
        mValue3: 0,
        form: "auto",
        requireAcknowledgement: true,
        payload: { x: 0, y: 0, w: 0, h: 0, offset: false, orgZoom: 0, dstZoom: 2 },
      },
    ],
  ]);
  expect(p2p).not.toHaveBeenCalled();
  deliver(2);
  expect(report).toHaveBeenCalledExactlyOnceWith({ deviceSn: camera, level: 2 });
});

it.each([
  ["T8426", DeviceType.FLOODLIGHT_CAMERA_8426],
  ["T8171", DeviceType.SOLO_CAMERA_E30],
  ["T8134", null],
  ["T8214", DeviceType.BATTERY_DOORBELL_PLUS_E340],
] as const)("%s has no zoom action and emits no portal zoom report", async (model, type) => {
  const { client, deliver } = fixture("T9000", 3, model, type);
  const report = vi.fn();
  client.on("lensZoomChanged", report);
  const device = await client.getDevice(camera);
  expect(device.ptz?.()?.zoom).toBeUndefined();
  if (model === "T8214") expect(device.ptz?.()).toBeUndefined();
  deliver(2);
  expect(report).not.toHaveBeenCalled();
});

it("refuses acknowledged zoom on the PPCS route", async () => {
  const legacy = fixture("T8030");
  const fallback = vi.spyOn(legacy.inner.p2p, "dispatchCommand").mockResolvedValue();
  const legacyDevice = await legacy.client.getDevice(camera);
  await expect(legacyDevice.ptz!()!.zoom!(2, undefined, { requireAcknowledgement: true })).rejects.toThrow(
    /unavailable/,
  );
  expect(fallback).not.toHaveBeenCalled();
});
