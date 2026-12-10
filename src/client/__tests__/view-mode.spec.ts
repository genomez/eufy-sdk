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
import type { ViewModeSample } from "../view-mode.js";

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
    acceptViewMode: (target: unknown, sample: ViewModeSample) => boolean;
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
  const cloud = (raw: string, producerSeconds?: number) => {
    const times: Record<number, number> = producerSeconds === undefined ? {} : { [param]: producerSeconds };
    (inner.registry as unknown as DeviceRegistryDeps).onCloudEvidence!(
      camera, { [param]: raw }, times, now, times, [{ param_type: param, param_value: raw, update_time: producerSeconds }],
    );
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

it.each(["T8425", "T8416", "T8214"])("retains all raw View Mode values independently for %s", async (model) => {
  const { client, cloud, deliver } = fixture(model);
  expect(client.getViewModeObservation(camera)).toEqual({ current: null, recent: [], nonNumericCount: 0 });
  cloud("2", seconds - 1);
  expect(client.getViewModeObservation(camera).current).toEqual({
    value: 2, source: "cloud_param", receivedAtMs: now, producerTimeMs: (seconds - 1) * 1000,
  });
  deliver({ params: [row(3), row(12, 3)] });
  expect(client.getViewModeObservation(camera).current).toMatchObject({ value: 3, source: "periodic_1103" });
  deliver({ cmd: 1103, db_bypass_str: [{ ...row(4), update_time: seconds }] }, 1351);
  deliver({ cmd: 1103, payload: { db_bypass_str: [{ ...row("NQ=="), update_time: seconds + 1 }] } }, 1351);
  deliver({ cmd: 1103, payload: { params: [{ ...row(12), update_time: seconds + 2 }] } }, 1351);
  deliver({ cmd: 1103, db_bypass_str: [{ ...row(99), update_time: seconds + 3 }] }, 1351);
  expect(client.getViewModeObservation(camera)).toMatchObject({
    current: {
      value: 99, source: "timed_station_row", receivedAtMs: now, producerTimeMs: (seconds + 3) * 1000,
    },
    recent: [99, 12, 5, 4, 3, 2].map((value) => ({ value })),
  });
  expect(client.getViewModeObservation(sibling).recent).toMatchObject([{ value: 12 }]);
  deliver({ params: [row("bad"), { ...row(100), device_channel: 3 }] });
  expect(client.getViewModeObservation(camera).recent).toHaveLength(6);
  expect(client.getViewModeObservation(camera).nonNumericCount).toBe(1);
  expect(client.getViewModeObservation(sibling).nonNumericCount).toBe(0);
  for (let value = 10; value < 14; value++) cloud(String(value));
  expect(client.getViewModeObservation(camera).recent.map(({ value }) => value)).toEqual([13, 12, 11, 10, 99, 12, 5, 4]);
  expect(client.getViewModeObservation(camera).current?.value).toBe(99);
  await client.disconnect();
  expect(client.getViewModeObservation(camera).recent).toEqual([]);
});

it.each(["T8425", "T8416", "T8214"])("reads only a consistent selected-camera sample for %s", async (model) => {
  const { client, inner, deliver } = fixture(model);
  const dispatch = vi.spyOn(inner.rtc, "dispatchCommandWithReceipt");
  const refresh = vi.spyOn(inner.rtc, "refreshInformation").mockImplementation(async () => ({
    frame: deliver({ params: [row(5), row(12, 3)] }, 1103, 1),
    notificationCorrelation: "temporal-only",
  }));
  vi.spyOn(inner.rtc, "informationResultCurrent").mockReturnValue(true);
  const pending = client.readViewModeObservation(camera);
  await expect(client.readViewModeObservation(sibling)).rejects.toMatchObject({ reason: "station_busy" });
  const response = await pending;
  expect(response).toEqual({
    readBack: { value: 5, source: "station_read", receivedAtMs: now, producerTimeMs: null },
    notificationCorrelation: "temporal-only",
  });
  expect(client.getViewModeObservation(camera)).toEqual({
    current: response.readBack, recent: [response.readBack], nonNumericCount: 0,
  });
  expect(client.getViewModeObservation(sibling).current).toMatchObject({ value: 12, source: "station_information" });
  expect(refresh).toHaveBeenCalledWith(hub, { source: "explicit", signal: expect.any(AbortSignal) });
  refresh.mockImplementation(async () => ({
    frame: deliver({ params: [row(2), row(3)] }, 1103, 2),
    notificationCorrelation: "temporal-only",
  }));
  await expect(client.readViewModeObservation(camera)).resolves.toMatchObject({
    readBack: null, readBackReason: "inconsistent",
  });
  expect(client.getViewModeObservation(camera)).toMatchObject({
    current: response.readBack, recent: [{ value: 3 }, { value: 2 }, response.readBack],
  });
  expect(dispatch).not.toHaveBeenCalled();
});

it("distinguishes nonnumeric station rows from missing rows without retaining their contents", async () => {
  const { client, inner, deliver } = fixture("T8214");
  const refresh = vi.spyOn(inner.rtc, "refreshInformation").mockImplementation(async () => ({
    frame: deliver({ params: [row(12, 3)] }, 1103, 1),
    notificationCorrelation: "temporal-only",
  }));
  vi.spyOn(inner.rtc, "informationResultCurrent").mockReturnValue(true);
  await expect(client.readViewModeObservation(camera)).resolves.toMatchObject({
    readBack: null, readBackReason: "missing",
  });
  refresh.mockImplementation(async () => ({
    frame: deliver({ db_bypass_str: [row("eyJmaXh0dXJlIjp0cnVlfQ==")] }, 1103, 2),
    notificationCorrelation: "temporal-only",
  }));
  await expect(client.readViewModeObservation(camera)).resolves.toMatchObject({
    readBack: null, readBackReason: "non_numeric",
  });
  expect(client.getViewModeObservation(camera)).toEqual({ current: null, recent: [], nonNumericCount: 1 });
});

it("retains older station rows without displacing a newer timed observation", () => {
  const { client, deliver, lifecycle } = fixture("T8214");
  deliver({ cmd: 1103, db_bypass_str: [{ ...row(4), update_time: seconds }] }, 1351);
  deliver({ params: [row(2)] });
  deliver({ params: [row(3)] }, 1103, 5);
  deliver({ cmd: 1103, db_bypass_str: [{ ...row(5), update_time: seconds }] }, 1351);
  expect(client.getViewModeObservation(camera)).toMatchObject({
    current: { value: 4, source: "timed_station_row" },
    recent: [5, 3, 2, 4].map((value) => ({ value })),
  });
  deliver({ params: [row(12)] }, 1103, 45);
  expect(client.getViewModeObservation(camera).current?.value).toBe(12);
  lifecycle.onSessionReplaced?.(hub);
  deliver({ cmd: 1103, db_bypass_str: [{ ...row(3), update_time: seconds - 1 }] }, 1351);
  expect(client.getViewModeObservation(camera).current?.value).toBe(3);
});

it("retains individual cloud rows and does not treat a coerced array as a number", async () => {
  const { client } = fixture("T8214");
  vi.mocked(client.api.getDeviceParamList).mockResolvedValue({
    params: [
      { param_type: param, param_value: 2, update_time: seconds },
      { param_type: param, param_value: "3" },
      { param_type: param, param_value: [4] },
    ],
  });
  const device = await client.getDevice(camera);
  expect(client.getViewModeObservation(camera)).toMatchObject({
    current: { value: 3, producerTimeMs: null },
    recent: [{ value: 3, producerTimeMs: null }, { value: 2, producerTimeMs: seconds * 1000 }],
    nonNumericCount: 1,
  });
  expect(device.getPropertyValue("viewMode")).toBe(2);
});

it.each([
  { model: "T8416", newest: 12, older: 0 },
  { model: "T8214", newest: 5, older: 3 },
])("projects the newest numeric cloud row with its own timestamp for $model", async ({ model, newest, older }) => {
  const { client, inner } = fixture(model);
  const accept = vi.spyOn(inner, "acceptViewMode");
  vi.mocked(client.api.getDeviceParamList).mockResolvedValue({
    params: [
      { param_type: param, param_value: newest, update_time: seconds },
      { param_type: param, param_value: older, update_time: seconds - 1 },
      { param_type: param, param_value: "unknown", update_time: seconds + 1 },
    ],
  });

  const device = await client.getDevice(camera);
  expect(device.getPropertyValue("viewMode")).toBe(newest);
  expect(accept).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
    raw: String(newest),
    producerTimeMs: seconds * 1000,
  });
});

it("keeps an untimed numeric cloud row untimed", async () => {
  const { client, inner } = fixture("T8214");
  const accept = vi.spyOn(inner, "acceptViewMode");
  vi.mocked(client.api.getDeviceParamList).mockResolvedValue({
    params: [
      { param_type: param, param_value: 4 },
      { param_type: param, param_value: [5], update_time: seconds },
    ],
  });

  const device = await client.getDevice(camera);
  expect(device.getPropertyValue("viewMode")).toBe(4);
  expect(accept).toHaveBeenCalledExactlyOnceWith(expect.anything(), { raw: "4", producerTimeMs: undefined });
});

it("keeps the selected View Mode when station rows disagree at the same update time", async () => {
  const { client, inner, deliver } = fixture("T8214");
  const device = await client.getDevice(camera);
  deliver({ cmd: 1103, db_bypass_str: [{ ...row(3), update_time: seconds - 1 }] }, 1351);
  expect(device.getPropertyValue("viewMode")).toBe(3);
  const accept = vi.spyOn(inner, "acceptViewMode");
  deliver({
    cmd: 1103,
    db_bypass_str: [{ ...row(4), update_time: seconds }, { ...row(5), update_time: seconds }],
  }, 1351);
  expect(device.getPropertyValue("viewMode")).toBe(3);
  expect(accept).not.toHaveBeenCalled();
  expect(client.getViewModeObservation(camera)).toMatchObject({
    current: { value: 3 },
    recent: [{ value: 5 }, { value: 4 }, { value: 3 }],
  });
});

it("preserves the unknown projection when no numeric cloud row exists", async () => {
  const { client } = fixture("T8214");
  vi.mocked(client.api.getDeviceParamList).mockResolvedValue({
    params: [{ param_type: param, param_value: [4], update_time: seconds }],
  });

  expect((await client.getDevice(camera)).getPropertyValue("viewMode")).toBeUndefined();
});

it("records a flat scalar row without changing the T8425 select input", async () => {
  const { client, cloud, deliver } = fixture();
  cloud("0");
  deliver({
    cmd: 1103,
    params: [{ ...row(5), update_time: seconds + 1 }],
    db_bypass_str: [{ ...row(12), update_time: seconds }],
  }, 1351);
  expect(client.getViewModeObservation(camera)).toMatchObject({
    current: { value: 5, source: "timed_station_row" }, recent: [{ value: 12 }, { value: 5 }, { value: 0 }],
  });
  expect((await client.getDevice(camera)).getPropertyValue("viewMode")).toBe(12);
});

it.each([
  { model: "T8416", before: 0, after: 12, unknown: 2 },
  { model: "T8214", before: 5, after: 3, unknown: 0 },
])("keeps timed station rows ahead of stale cloud and unknown values unknown for $model", async ({
  model, before, after, unknown,
}) => {
  const { client, cloud, deliver } = fixture(model);
  cloud(String(before), seconds - 1);
  const device = await client.getDevice(camera);
  expect(device.getPropertyValue("viewMode")).toBe(before);
  deliver({ cmd: 1103, params: [row(after)] }, 1351);
  expect(device.getPropertyValue("viewMode")).toBe(before);
  deliver({ cmd: 1103, params: [{ ...row(after), update_time: seconds }] }, 1351);
  expect(device.getPropertyValue("viewMode")).toBe(after);
  cloud(String(before), seconds - 1);
  deliver({ params: [row(before)] });
  expect(device.getPropertyValue("viewMode")).toBe(after);
  deliver({ cmd: 1103, db_bypass_str: [{ ...row(unknown), update_time: seconds + 1 }] }, 1351);
  expect(client.getViewModeObservation(camera).current?.value).toBe(unknown);
  expect(device.getPropertyValue("viewMode")).toBeUndefined();
  expect(device.properties.find(({ name }) => name === "viewMode")?.writable).toBe(true);
});

it.each([["T8426", "T9000"], ["T8425", "T8030"], ["T8416", "T8030"], ["T8214", "T8030"]])(
  "rejects observation for %s attached to %s",
  async (model, parent) => {
    const { client, inner } = fixture(model, parent);
    const refresh = vi.spyOn(inner.rtc, "refreshInformation");
    expect(() => client.getViewModeObservation("fixture-missing")).toThrow(/observation unavailable/);
    await expect(client.readViewModeObservation("fixture-missing")).rejects.toMatchObject({ reason: "unknown_camera" });
    await expect(client.readViewModeObservation(camera)).rejects.toMatchObject({ reason: "unsupported_target" });
    expect(refresh).not.toHaveBeenCalled();
  },
);

it("safely omits View Mode when the station type is known but its model is absent", async () => {
  const { client, inner, cloud } = fixture();
  Object.assign(inner.registry.list().find(({ sn }) => sn === hub)!, { model: undefined });
  cloud("0");
  const device = await client.getDevice(camera);
  expect(device.properties.some(({ name }) => name === "viewMode")).toBe(false);
  await expect(client.readViewModeObservation(camera)).rejects.toMatchObject({ reason: "unsupported_target" });
});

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
  expect((await client.getDevice(sibling)).getPropertyValue("viewMode")).toBe(0);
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
  ["T8426", "T9000"],
  ["T8425", "T8030"],
  ["T8416", "T8030"],
  ["T8214", "T8030"],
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
