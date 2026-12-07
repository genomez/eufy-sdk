import { afterEach, expect, it, vi } from "vitest";
import { Device } from "../../model/device.js";
import { paramDef } from "../../model/param-namespace.js";
import {
  buildPortalHeader,
  parsePortalPacket,
  PortalLinkType,
  type PortalResponse,
} from "../../transport/rtc/portal-packet.js";
import type { RtcCommandRouter, RtcCommandRouterDeps } from "../../transport/rtc/command-router.js";
import type { DeviceRegistry, DeviceRegistryDeps } from "../device-registry.js";
import { EufyMega } from "../eufy-mega.js";
import type { RtcReportIdentity } from "../rtc-late-contrary.js";

const camera = "fixture-camera";
const sibling = "fixture-sibling";
const hub = "fixture-hub";
const param = 6243;
const seconds = 1_795_491_600;
const now = seconds * 1000 + 500;
const ack = { status: "acknowledged", effect: "unconfirmed", sendAttempted: true } as const;
const clients: EufyMega[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.disconnect();
  vi.restoreAllMocks();
});

function fixture(model = "T8425", parent = "T9000") {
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
    onRtcFrame: (station: string, frame: PortalResponse, identity: RtcReportIdentity) => void;
  };
  const devices = [
    { sn: hub, model: parent, params: {}, raw: { device_type: 27 } },
    { sn: camera, model, deviceClass: "camera", stationSn: hub, params: { [param]: "0" }, raw: { device_channel: 2 } },
    { sn: sibling, model: "T8416", deviceClass: "camera", stationSn: hub, params: {}, raw: { device_channel: 3 } },
  ];
  Object.assign(inner.registry, { devices });
  vi.spyOn(client.api, "getDeviceParamList").mockResolvedValue({ params: [] });
  vi.spyOn(inner.rtc, "informationFrameReceivedAtMs").mockReturnValue(now);
  let sequence = 0;
  const deliver = (data: unknown, outer = 1103, readIssuedAtMonotonicMs?: number) => {
    const body = Buffer.from(JSON.stringify(data));
    const frame = parsePortalPacket(
      Buffer.concat([buildPortalHeader(outer, body.length, 255, 0), body]),
      PortalLinkType.NOTIFY,
    )!;
    inner.onRtcFrame(hub, frame, {
      sessionGeneration: 1,
      sequence: ++sequence,
      receivedAtMonotonicMs: sequence * 10,
      readGeneration: readIssuedAtMonotonicMs === undefined ? undefined : sequence,
      readIssuedAtMonotonicMs,
    });
    return frame;
  };
  const cloud = (raw: string) => {
    (inner.registry as unknown as DeviceRegistryDeps).onCloudEvidence!(camera, { [param]: raw }, {}, now);
  };
  const lifecycle = (
    inner.rtc as unknown as {
      deps: Pick<RtcCommandRouterDeps, "onSessionReplaced" | "onSessionClosed">;
    }
  ).deps;
  return { client, inner, deliver, cloud, lifecycle };
}

function row(value: unknown, channel = 2) {
  return { dev_type: channel, param_type: param, param_value: value };
}

it("projects cloud and periodic values independently of the legacy boolean", async () => {
  expect(paramDef("security", param)).toMatchObject({ name: "videoAndRecordType", type: "bool" });
  const unbound = Device.fromRecord(camera, { model: "T8425", params: { [param]: "12" } });
  expect(unbound.readRawParameter(param)).toBe("12");
  expect(unbound.getProperties().videoAndRecordType.value).toBe(false);
  const { client, cloud, deliver } = fixture();
  cloud("0");
  const device = await client.getDevice(camera);
  expect(device.properties.find(({ name }) => name === "viewMode")).toMatchObject({
    writable: true,
    type: "enum",
    enumValues: { 0: "Single View", 12: "Dual View" },
  });
  expect(device.getPropertyValue("viewMode")).toBe(0);
  deliver({ params: [row(12), row(0, 3)] });
  cloud("0");
  expect(device.getPropertyValue("viewMode")).toBe(12);
  expect(device.getProperties().videoAndRecordType.value).toBe(false);
  expect((await client.getDevice(sibling)).properties.some(({ name }) => name === "viewMode")).toBe(false);
});

it("honors timed flat and wrapped rows and clears state for an unknown mode", async () => {
  const { client, cloud, deliver } = fixture();
  cloud("0");
  const device = await client.getDevice(camera);
  deliver({ cmd: 1103, db_bypass_str: [{ ...row("MTI="), update_time: seconds }] }, 1351);
  deliver({ params: [row(0)] });
  deliver(
    {
      cmd: 1103,
      payload: {
        db_bypass_str: [
          { ...row("MA=="), update_time: seconds - 1 },
          { ...row("MA==", 3), device_channel: 2, update_time: seconds + 1 },
        ],
      },
    },
    1351,
  );
  expect(device.getPropertyValue("viewMode")).toBe(12);
  deliver({ cmd: 1103, payload: { db_bypass_str: [{ ...row("Nw=="), update_time: seconds + 1 }] } }, 1351);
  expect(device.getPropertyValue("viewMode")).toBeUndefined();
  expect(device.properties.some(({ name }) => name === "viewMode")).toBe(true);
  deliver({ params: [row(12)] });
  expect(device.getPropertyValue("viewMode")).toBeUndefined();
});

it.each(["onSessionReplaced", "onSessionClosed"] as const)(
  "recovers an app change after %s and keeps older cloud values below station state",
  async (event) => {
    const { client, cloud, deliver, lifecycle } = fixture();
    cloud("0");
    const device = await client.getDevice(camera);
    deliver({ db_bypass_str: [{ ...row("MTI="), update_time: seconds }] });
    lifecycle[event]?.(sibling);
    deliver({ params: [row(0)] });
    expect(device.getPropertyValue("viewMode")).toBe(12);

    lifecycle[event]?.(hub);
    cloud("0");
    expect(device.getPropertyValue("viewMode")).toBe(12);
    deliver({ params: [row(0)] });
    cloud("12");
    expect(device.getPropertyValue("viewMode")).toBe(0);
  },
);

it("recovers after a missing ACK only from an untimed read requested after the timed report", async () => {
  const { client, inner, cloud, deliver } = fixture();
  cloud("0");
  const device = await client.getDevice(camera);
  deliver({ db_bypass_str: [{ ...row("MA=="), update_time: seconds }] });
  vi.spyOn(inner.rtc, "dispatchCommandWithReceipt").mockImplementation(async (_sn, _command, options) => {
    options?.onSent?.(now);
    throw new Error("RTC command ACK timed out; outcome unknown");
  });
  await expect(client.setProperty(camera, "viewMode", 12)).rejects.toMatchObject({ code: "command_ack_timeout" });

  deliver({ params: [row(12)] }, 1103, 5);
  expect(device.getPropertyValue("viewMode")).toBe(0);
  deliver({ params: [row(12)] }, 1103, 25);
  expect(device.getPropertyValue("viewMode")).toBe(12);
  deliver({ params: [row(0)] });
  cloud("0");
  expect(device.getPropertyValue("viewMode")).toBe(12);
});

it.each([
  ["T8416", "T9000"],
  ["T8214", "T9000"],
  ["T8426", "T9000"],
  ["T8425", "T8030"],
])("never advertises or sends View Mode for %s paired with %s", async (model, parent) => {
  const { client, inner, cloud, deliver } = fixture(model, parent);
  cloud("0");
  deliver({ params: [row(12)] });
  const dispatch = vi.spyOn(inner.rtc, "dispatchCommandWithReceipt");
  expect((await client.getDevice(camera)).properties.some(({ name }) => name === "viewMode")).toBe(false);
  await expect(client.setProperty(camera, "viewMode", 12)).rejects.toThrow();
  expect(dispatch).not.toHaveBeenCalled();
});

it("writes through the regular property setter and requires a matching read", async () => {
  const { client, inner, cloud, deliver } = fixture();
  cloud("0");
  deliver({ db_bypass_str: [{ ...row("MA=="), update_time: seconds }] });
  const dispatch = vi
    .spyOn(inner.rtc, "dispatchCommandWithReceipt")
    .mockImplementation(async (_sn, command, options) => {
      expect(command).toEqual({
        kind: "set-channel-payload",
        cmd: 6243,
        channel: 2,
        payload: { restore: 1, video_type: 12, transaction: expect.stringMatching(/^\d{13}$/) },
      });
      options?.onSent?.(now);
      options?.onInformation?.({
        frame: deliver({ params: [row(12)] }, 1103, 15),
        notificationCorrelation: "temporal-only",
      });
      return ack;
    });
  await expect(client.setProperty(camera, "viewMode", 1)).rejects.toThrow();
  expect(dispatch).not.toHaveBeenCalled();
  await expect(client.setPropertyWithReceipt(camera, "viewMode", 12)).resolves.toMatchObject({
    effect: "confirmed_report",
  });
  deliver({ params: [row(0)] });
  deliver({ db_bypass_str: [{ ...row("MA=="), update_time: seconds }] });
  expect((await client.getDevice(camera)).getPropertyValue("viewMode")).toBe(12);
});

it("confirms an untimed read that matches a timed push received during the read", async () => {
  const { client, inner, cloud, deliver } = fixture();
  cloud("0");
  const device = await client.getDevice(camera);
  deliver({ db_bypass_str: [{ ...row("MA=="), update_time: seconds }] });
  vi.spyOn(inner.rtc, "dispatchCommandWithReceipt").mockImplementation(async (_sn, _command, options) => {
    options?.onSent?.(now);
    const readIssuedAt = 15;
    deliver({ cmd: 1103, db_bypass_str: [{ ...row("MTI="), update_time: seconds + 1 }] }, 1351);
    expect(device.getPropertyValue("viewMode")).toBe(12);
    options?.onInformation?.({
      frame: deliver({ params: [row(12)] }, 1103, readIssuedAt),
      notificationCorrelation: "temporal-only",
    });
    return ack;
  });
  await expect(client.setPropertyWithReceipt(camera, "viewMode", 12)).resolves.toMatchObject({
    effect: "confirmed_report",
  });
  deliver({ params: [row(0)] });
  expect(device.getPropertyValue("viewMode")).toBe(12);
});

it("reports unavailable read-back after a good ACK and preserves the last report", async () => {
  const { client, inner, cloud } = fixture();
  cloud("0");
  vi.spyOn(inner.rtc, "dispatchCommandWithReceipt").mockResolvedValue(ack);
  await expect(client.setProperty(camera, "viewMode", 12)).rejects.toMatchObject({
    code: "view_mode_unconfirmed",
    readStatus: "unavailable",
    sendAttempted: true,
  });
  expect((await client.getDevice(camera)).getPropertyValue("viewMode")).toBe(0);
});

it.each([
  ["command_not_sent", false, "RTC command channel not open, cmd 6243 not sent"],
  ["command_ack_timeout", true, "RTC command ACK timed out; outcome unknown"],
  ["command_session_closed", true, "RTC session closed while waiting for cmd 6243 ACK"],
] as const)("distinguishes %s after dispatch", async (code, sendAttempted, error) => {
  const { client, inner, cloud } = fixture();
  cloud("0");
  vi.spyOn(inner.rtc, "dispatchCommandWithReceipt").mockImplementation(async (_sn, _command, options) => {
    options?.onSent?.(now);
    throw new Error(error);
  });
  await expect(client.setProperty(camera, "viewMode", 12)).rejects.toMatchObject({ code, sendAttempted });
});

it.each([
  ["missing", { params: [row(12, 3)] }],
  ["inconsistent", { params: [row(12)], db_bypass_str: [row("MA==")] }],
  ["different", { params: [row(0)] }],
  ["stale", { params: [row(12)] }],
] as const)("rejects %s read-back without projecting the requested mode", async (readStatus, data) => {
  const { client, inner, cloud, deliver } = fixture();
  cloud("0");
  vi.spyOn(inner.rtc, "dispatchCommandWithReceipt").mockImplementation(async (_sn, _command, options) => {
    options?.onSent?.(now);
    if (readStatus === "stale") deliver({ db_bypass_str: [{ ...row("MA=="), update_time: seconds + 1 }] });
    options?.onInformation?.({ frame: deliver(data, 1103, 5), notificationCorrelation: "temporal-only" });
    return ack;
  });
  await expect(client.setProperty(camera, "viewMode", 12)).rejects.toMatchObject({
    code: "view_mode_unconfirmed",
    readStatus,
    sendAttempted: true,
  });
  expect((await client.getDevice(camera)).getPropertyValue("viewMode")).toBe(0);
});
