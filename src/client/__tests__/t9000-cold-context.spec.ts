import { afterEach, describe, expect, it, vi } from "vitest";
import type { Command } from "../../core/contracts.js";
import type { EufyDevice } from "../../core/types.js";
import { Device } from "../../model/device.js";
import type { CommandContext } from "../../model/capabilities/types.js";
import { EufyMega } from "../eufy-mega.js";
import type { DeviceRecord, DeviceRegistry } from "../device-registry.js";

const motion = { enable: 1, time: 30, brightness: 50, mode: 1, schedule: [], retained: true };
const schedule = { schedule: [{ start: "18:00", end: "20:00" }], retained: true };
const capture = { cur_mode: 1, mode_0: { quality: 3 }, mode_1: { quality: 2 } };
const params = {
  1045: "1",
  1400: "1",
  1421: JSON.stringify(schedule),
  1422: JSON.stringify(motion),
  2731: Buffer.from(JSON.stringify(capture)).toString("base64"),
};
const context: CommandContext = {
  codec: "camera",
  model: "T8425",
  deviceType: 47,
  channel: 2,
  stationModel: "T9000",
  homeBaseAttached: true,
  paramIds: new Set(Object.keys(params).map(Number)),
};

function fixture(stationModel = "T9000", model = "T8425", reported: Record<number, string> = params) {
  const app = new EufyMega({ email: "fixture@example.com", password: "synthetic", autoRealtime: false });
  const station = { sn: "fixture-station", stationSn: "fixture-station", model: stationModel, raw: {} } as EufyDevice;
  const camera = {
    sn: "fixture-camera",
    stationSn: station.sn,
    model,
    category: "eufy_security",
    deviceClass: "camera",
    api: "mega",
    realtime: "p2p",
    params: reported,
    raw: { device_type: model === "T8214" ? 94 : 47, device_channel: 2 },
  } as EufyDevice;
  const record: DeviceRecord = {
    model,
    deviceType: model === "T8214" ? 94 : 47,
    parentSn: station.sn,
    params: reported,
    paramUpdatedAt: {},
    dpParams: {},
  };
  const internal = app as unknown as {
    registry: DeviceRegistry;
    commandSinkFor(sn: string): { dispatch(command: Command): Promise<void> };
  };
  vi.spyOn(internal.registry, "record").mockResolvedValue(record);
  vi.spyOn(internal.registry, "list").mockReturnValue([camera, station]);
  vi.spyOn(internal.registry, "require").mockReturnValue(camera);
  const sent: Command[] = [];
  vi.spyOn(internal, "commandSinkFor").mockReturnValue({ dispatch: async (command) => void sent.push(command) });
  vi.spyOn(app.api, "post").mockRejectedValue(new Error("Unexpected network request"));
  return { app, camera, sent, record };
}

async function expectColdSettings(device: Device, sent: Command[]) {
  const light = device.light!()!;
  expect(light.lightSchedule).toBe(JSON.stringify(schedule.schedule));
  expect([
    light.motionLightEnabled,
    light.motionLightDuration,
    light.motionLightBrightness,
    light.motionLightMode,
  ]).toEqual([true, 30, 50, 1]);
  expect(device.getProperties()).not.toHaveProperty("unknown_1421");
  expect(device.getProperties()).not.toHaveProperty("unknown_1422");
  await light.setLightSchedule!("[]");
  await light.setMotionLightDuration!(45);
  expect(sent.slice(-2)).toEqual([
    { kind: "set-payload", cmd: 1421, payload: { ...schedule, schedule: [] }, channel: 2, mValue3: 0, form: undefined },
    { kind: "set-payload", cmd: 1422, payload: { ...motion, time: 45 }, channel: 2, mValue3: 0, form: undefined },
  ]);
}

afterEach(() => vi.restoreAllMocks());

describe("station context on the first retained report", () => {
  it("populates composite getters and writes on cold construction and every fresh getDevice", async () => {
    const { app, camera, sent } = fixture();
    const first = await app.getDevice(camera.sn);
    await expectColdSettings(first, sent);
    const fresh = await app.getDevice(camera.sn);
    expect(fresh).not.toBe(first);
    await expectColdSettings(fresh, sent);
  });

  it("resolves recording-quality read labels for a T9000-attached T8425", async () => {
    const { app, camera } = fixture();
    const device = await app.getDevice(camera.sn);
    expect(
      device
        .describe()
        .details.flatMap((detail) => detail.reads)
        .find((read) => read.property === "recordingQuality"),
    ).toMatchObject({ values: [1, 2, 3], labels: { 1: "720P", 2: "1080P", 3: "3K" } });
    expect(device.camera!()!.recordingQuality).toBe(2);
  });

  it.each(["binding", "later station context"])(
    "reindexes retained configs on %s without a new observation",
    async (path) => {
      const device = Device.fromRecord("fixture-camera", {
        model: "T8425",
        deviceType: 47,
        parentSn: "fixture-station",
        params,
      });
      device.applyParams(params, 1234);
      const sent: Command[] = [];
      const sink = { dispatch: async (command: Command) => void sent.push(command) };
      if (path === "binding") device.bindActions(context, sink);
      else {
        device.bindActions({ ...context, stationModel: undefined }, sink);
        device.setStationContext(context);
      }
      await expectColdSettings(device, sent);
      expect(device.getProperty("lightSchedule")?.ts).toBe(1234);
      expect(device.getProperty("motionLightEnabled")?.ts).toBe(1234);
      device.setStationContext(context);
      expect(device.applyParams({ 1421: params[1421], 1422: params[1422] }, 5678)).toEqual([]);
    },
  );

  it("refuses recording-quality writes on a doorbell with no 2731 report", async () => {
    const { app, camera, sent } = fixture("T9000", "T8214", { 1045: "1" });
    const device = await app.getDevice(camera.sn);
    const setter = device.camera?.()?.setRecordingQuality;
    if (setter) await expect(setter(2)).rejects.toThrow(/valid reported capture config/);
    expect(
      device
        .describe()
        .details.flatMap((detail) => detail.reads)
        .some((read) => read.property === "recordingQuality"),
    ).toBe(false);
    expect(sent).toEqual([]);
  });

  it.each(["T8030", "T8010"])("preserves %s state, labels and exact command bodies", async (stationModel) => {
    const { app, camera, sent } = fixture(stationModel);
    const device = await app.getDevice(camera.sn);
    const before = JSON.stringify(device.toJSON());
    expect(device.light!()!.setLightSchedule).toBeUndefined();
    expect(device.light!()!.setMotionLightDuration).toBeUndefined();
    expect(device.getProperty("unknown_1421")?.value).toBe(params[1421]);
    expect(device.getProperty("unknown_1422")?.value).toBe(params[1422]);
    expect(
      device
        .describe()
        .details.flatMap((detail) => detail.reads)
        .find((read) => read.property === "recordingQuality")?.labels,
    ).toEqual({ 1: "HD (720P)", 2: "Full HD (1080P)", 3: "Max" });
    device.setStationContext({ stationModel });
    expect(JSON.stringify(device.toJSON())).toBe(before);
    await device.camera!()!.setRecordingQuality!(2);
    await device.camera!()!.setStatusLed!(true);
    expect(sent.map((command) => Buffer.from(JSON.stringify(command)))).toEqual([
      Buffer.from(
        JSON.stringify({
          kind: "set-payload",
          cmd: 2731,
          payload: { channel: 0, mode: 0, primary_view: 0, quality: 2 },
          channel: 2,
          mValue3: 0,
          form: "auto",
        }),
      ),
      Buffer.from(JSON.stringify({ kind: "set-param", param: 1045, value: 1, form: "int-string", channel: 2 })),
    ]);
  });
});
