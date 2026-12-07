import { afterEach, expect, it, vi } from "vitest";
import { Device } from "../../model/device.js";
import { paramDef } from "../../model/param-namespace.js";
import { buildPortalHeader, parsePortalPacket, PortalLinkType, type PortalResponse } from "../../transport/rtc/portal-packet.js";
import type { RtcCommandRouter } from "../../transport/rtc/command-router.js";
import type { DeviceRegistry, DeviceRegistryDeps } from "../device-registry.js";
import { EufyMega } from "../eufy-mega.js";

const camera = "fixture-camera";
const sibling = "fixture-sibling";
const hub = "fixture-hub";
const param = 6243;
const seconds = 1_795_491_600;
const now = seconds * 1000 + 500;
const clients: EufyMega[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.disconnect();
  vi.restoreAllMocks();
});

function fixture() {
  const client = new EufyMega({
    email: "synthetic", password: "synthetic", autoRealtime: false, pollMs: 0, storedSnapshotCache: false,
  });
  clients.push(client);
  const inner = client as unknown as {
    registry: DeviceRegistry;
    rtc: RtcCommandRouter;
    onRtcFrame: (station: string, frame: PortalResponse, identity?: { readGeneration: number }) => void;
  };
  const devices = [
    { sn: hub, model: "T9000", raw: {} },
    { sn: camera, model: "T8425", deviceClass: "camera", stationSn: hub, raw: { device_channel: 2 } },
    { sn: sibling, model: "T8416", deviceClass: "camera", stationSn: hub, raw: { device_channel: 3 } },
  ];
  Object.assign(inner.registry, { devices });
  vi.spyOn(inner.rtc, "informationFrameReceivedAtMs").mockReturnValue(now);
  const deliver = (data: unknown, outer = 1103, readGeneration?: number) => {
    const body = Buffer.from(JSON.stringify(data));
    const frame = parsePortalPacket(
      Buffer.concat([buildPortalHeader(outer, body.length, 255, 0), body]), PortalLinkType.NOTIFY,
    )!;
    inner.onRtcFrame(hub, frame, readGeneration === undefined ? undefined : { readGeneration });
    return frame;
  };
  const cloud = (inner.registry as unknown as DeviceRegistryDeps).onCloudEvidence!;
  return { client, inner, deliver, cloud, devices };
}

function row(value: unknown, channel = 2) {
  return { dev_type: channel, param_type: param, param_value: value };
}

it("retains 0 and 12 without changing the bool dictionary or raw device storage", () => {
  expect(paramDef("security", param)).toMatchObject({ name: "videoAndRecordType", type: "bool" });
  const { client, cloud, deliver } = fixture();
  const device = Device.fromRecord(camera, { model: "T8425", parentSn: hub, params: { [param]: "0" } });
  expect(device.readRawParameter(param)).toBe("0");
  const projection = { paramType: param, property: "videoAndRecordType", value: false };
  expect(device.observedPropertyParameters({ [param]: "0" })).toContainEqual(projection);
  device.applyParams({ [param]: "12" });
  expect(device.readRawParameter(param)).toBe("12");
  expect(device.observedPropertyParameters({ [param]: "12" })).toContainEqual(projection);
  expect(device.getPropertyValue("videoAndRecordType")).toBeUndefined();
  cloud(camera, { [param]: "0" }, { [param]: seconds }, now);
  expect(client.getViewModeProbe(camera).current).toEqual({
    value: 0, source: "cloud_param", receivedAtMs: now, producerTimeMs: seconds * 1000,
  });
  deliver({ params: [row(12), row(0, 3)] });
  cloud(camera, { [param]: "0" }, { [param]: seconds }, now + 1, {});
  expect(client.getViewModeProbe(camera)).toEqual({
    current: { value: 12, source: "periodic_1103", receivedAtMs: now, producerTimeMs: null },
    recent: [
      { value: 0, source: "cloud_param", receivedAtMs: now + 1, producerTimeMs: null },
      { value: 12, source: "periodic_1103", receivedAtMs: now, producerTimeMs: null },
      { value: 0, source: "cloud_param", receivedAtMs: now, producerTimeMs: seconds * 1000 },
    ],
  });
  expect(client.getViewModeProbe(sibling).current?.value).toBe(0);
});

it("collects timed flat and wrapped rows for the correct owner without widening the projected flat ingress", () => {
  const { client, deliver, inner } = fixture();
  const apply = vi.spyOn(inner.registry, "applyRealtimeParams");
  deliver({ cmd: 1103, db_bypass_str: [{ ...row("MTI="), update_time: seconds }] }, 1351);
  expect(apply).not.toHaveBeenCalled();
  deliver({ cmd: 1103, payload: { db_bypass_str: [
    { ...row("MA=="), update_time: seconds + 1 },
    { ...row("MTI=", 3), device_channel: 2, update_time: seconds + 1 },
  ] } }, 1351);
  expect(client.getViewModeProbe(camera).recent).toEqual([
    { value: 0, source: "timed_station_row", receivedAtMs: now, producerTimeMs: (seconds + 1) * 1000 },
    { value: 12, source: "timed_station_row", receivedAtMs: now, producerTimeMs: seconds * 1000 },
  ]);
  expect(client.getViewModeProbe(sibling).recent).toEqual([]);
});

it("returns only a consistent sample from the requested read window and relabels the frame without duplicating it", async () => {
  const { client, inner, deliver } = fixture();
  vi.spyOn(inner.rtc, "informationResultCurrent").mockReturnValue(true);
  const read = vi.spyOn(inner.rtc, "refreshInformation");
  for (const params of [[row(0, 3)], [row(0), row(12)], [row(12)]]) {
    read.mockImplementationOnce(async () => ({
      frame: deliver({ params }, 1103, 1), notificationCorrelation: "temporal-only",
    }));
  }
  deliver({ params: [row(12)] });
  await expect(client.readViewModeProbe(camera)).resolves.toMatchObject({ readBack: null });
  await expect(client.readViewModeProbe(camera)).resolves.toMatchObject({ readBack: null });
  const expected = { value: 12, source: "station_read", receivedAtMs: now, producerTimeMs: null };
  await expect(client.readViewModeProbe(camera)).resolves.toEqual({
    readBack: expected, notificationCorrelation: "temporal-only",
  });
  expect(client.getViewModeProbe(camera)).toMatchObject({ current: expected });
  expect(client.getViewModeProbe(camera).recent.filter((sample) => sample.source === "station_read")).toHaveLength(1);
  expect(read).toHaveBeenCalledWith(hub, { source: "explicit" });
});

it("guards targets and values, holds a station probe through read-back, and preserves a negative ACK", async () => {
  const { client, inner, deliver, devices } = fixture();
  const pending = Promise.withResolvers<void>();
  const response = { status: "acknowledged", effect: "unconfirmed", sendAttempted: true, responseLatencyMs: 41 } as const;
  const dispatch = vi.spyOn(inner.rtc, "dispatchCommandWithReceipt").mockImplementation(async (_target, _cmd, opts) => {
    opts?.onResponse?.(response);
    return response;
  });
  vi.spyOn(inner.rtc, "informationResultCurrent").mockReturnValue(true);
  const refresh = vi.spyOn(inner.rtc, "refreshInformation").mockImplementationOnce(async () => {
    await pending.promise;
    return { frame: deliver({ params: [row(12)] }, 1103, 1), notificationCorrelation: "temporal-only" };
  });
  await expect(client.setViewModeProbe(camera, 1)).rejects.toThrow(RangeError);
  await expect(client.setViewModeProbe(sibling, 0)).rejects.toMatchObject({ reason: "unsupported_target" });
  await expect(client.readViewModeProbe("fixture-missing")).rejects.toMatchObject({ reason: "unknown_camera" });
  devices[1]!.raw.device_channel = 3;
  await expect(client.setViewModeProbe(camera, 0)).rejects.toMatchObject({ reason: "ambiguous_target" });
  devices[1]!.raw.device_channel = 2;
  expect(dispatch).not.toHaveBeenCalled();
  const write = client.setViewModeProbe(camera, 12);
  await expect(client.readViewModeProbe(sibling)).rejects.toMatchObject({ reason: "station_busy" });
  pending.resolve();
  await expect(write).resolves.toMatchObject({
    acknowledged: true, resultCode: 0, latencyMs: 41, readStatus: "matched", readBack: { value: 12 },
  });
  dispatch.mockImplementationOnce(async (_target, _cmd, opts) => {
    opts?.onResponse?.({ ...response, status: "rejected", rejectionCode: 4 });
    throw new Error("fixture rejection");
  });
  await expect(client.setViewModeProbe(camera, 0)).resolves.toMatchObject({
    acknowledged: true, resultCode: 4, latencyMs: 41, readStatus: "not_attempted", readBack: null,
  });
  expect(refresh).toHaveBeenCalledTimes(1);
});
