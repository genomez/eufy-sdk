import { vi } from "vitest";
import { EufyMega } from "../eufy-mega.js";
import type { DeviceRegistry } from "../device-registry.js";
import type { EufyDevice } from "../../core/types.js";
import { Device } from "../../model/device.js";
import { describe, expect, it } from "vitest";
import { bind } from "../../model/capabilities/__tests__/bind.js";
import { buildCommand, describeCapabilities, mergeProperties } from "../../model/capabilities/index.js";
import type { CameraActions } from "../../model/capabilities/camera.js";
import type { LightActions } from "../../model/capabilities/light.js";
import { bindMembers, type Members } from "../../model/capabilities/members.js";
import type { CommandContext } from "../../model/capabilities/types.js";
import { rtcCommandRoutable } from "../../transport/rtc/control-command.js";

const ctx: CommandContext = {
  codec: "camera",
  model: "T8170",
  deviceType: 19,
  channel: 2,
  stationModel: "T9000",
  homeBaseAttached: true,
  paramIds: new Set([1045, 1207, 1400]),
  capabilities: new Set(["camera", "light"]),
  acceptsCommand: rtcCommandRoutable,
};

describe("setter admission after device routing", () => {
  it("keeps carryable scalars and removes a privacy burst setter", () => {
    const { acts } = bind<CameraActions>("camera", ctx);
    expect(acts.setImageFlipped).toBeTypeOf("function");
    expect(acts.setStatusLed).toBeTypeOf("function");
    expect(acts.setPrivacy).toBeUndefined();
    expect(buildCommand("privacy", true, ctx)).toBeUndefined();
  });
  it("keeps an unsupported int-string light read, removes its setter, and marks it read-only", () => {
    const { acts } = bind<LightActions>("light", ctx, { read: () => ({ value: true }) });
    expect(acts.isOn).toBe(true);
    expect(acts.set).toBeUndefined();
    const descriptor = describeCapabilities({ light: acts }, ctx)[0]!;
    expect(descriptor.reads.find((r) => r.accessor === "isOn")?.writable).toBe(false);
    expect(mergeProperties(["light"], ctx).find((p) => p.name === "light")?.writable).toBe(false);
    expect(buildCommand("light", true, ctx)).toBeUndefined();
  });
  it("refuses binary string params while retaining 1350 dingdong ringtone writes", () => {
    const members = {
      quality: {
        description: "Fixture scalar",
        param: 1286,
        type: "number",
        kind: "scalar",
        write: (value, context) => ({
          kind: "set-param",
          param: 1286,
          value: Number(value),
          form: "direct-binary",
          channel: context.channel,
        }),
      },
    } satisfies Members;
    const acts = bindMembers(members, {
      ctx: { ...ctx, paramIds: new Set([1286]) },
      sink: { dispatch: async () => {} },
      read: () => undefined,
    });
    expect(acts.setQuality).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(acts, "quality")?.get).toBeTypeOf("function");
    expect(
      buildCommand("dingdongRingtone", 0, {
        ...ctx,
        model: "T8214",
        deviceType: 94,
        capabilities: new Set(["doorbell"]),
        paramIds: new Set([1718]),
      }),
    ).toMatchObject({ kind: "set-payload", cmd: 1718, mValue3: 0, payload: { dingdong_ringtone: 0 } });
  });
  it("withholds value-dependent setters if either direction cannot route", () => {
    const members = {
      toggle: {
        description: "Fixture toggle",
        type: "bool",
        kind: "boolean",
        writeOnly: true,
        write: (v, c) =>
          v
            ? { kind: "set-payload", cmd: 1, payload: {}, channel: c.channel }
            : { kind: "p2p-privacy-burst", enabled: false, channel: c.channel },
      },
    } satisfies Members;
    expect(
      bindMembers(members, { ctx, sink: { dispatch: async () => {} }, read: () => undefined }).setToggle,
    ).toBeUndefined();
  });
  it("injects dictionary and topology gates from the actual facade context", () => {
    const app = new EufyMega({ email: "fixture@example.com", password: "fixture" });
    const station = { sn: "fixture-station", stationSn: "fixture-station", model: "T9000", raw: {} } as EufyDevice;
    const target = {
      sn: "fixture-camera",
      stationSn: station.sn,
      model: "T8425",
      raw: { device_channel: 2 },
    } as EufyDevice;
    const record = { model: "T8425", deviceType: 47, parentSn: station.sn, params: { 1045: "1", 1422: "{}" } };
    const internals = app as unknown as {
      registry: DeviceRegistry;
      contextForRecord(sn: string, rec: typeof record): CommandContext;
      parentStationContext(dev: EufyDevice): CommandContext;
    };
    vi.spyOn(internals.registry, "list").mockReturnValue([target, station]);
    vi.spyOn(internals.registry, "require").mockReturnValue(target);
    try {
      const context = internals.contextForRecord(target.sn, record);
      expect(
        context.acceptsCommand!({ kind: "set-param", param: 1422, value: 1, form: "direct-binary", channel: 2 }),
      ).toBe(false);
      const device = Device.fromRecord(target.sn, record);
      device.bindActions(context, { dispatch: async () => {} });
      expect(device.camera!()!.setPrivacy).toBeUndefined();
      station.model = "T8030";
      device.setStationContext(internals.parentStationContext(target));
      expect(device.camera!()!.setPrivacy).toBeTypeOf("function");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("preserves every P2P setter when the primary transport has no refusal gate", () => {
    const p2p = { ...ctx, stationModel: "T8030", acceptsCommand: undefined };
    expect(bind<CameraActions>("camera", p2p).acts.setPrivacy).toBeTypeOf("function");
    expect(bind<LightActions>("light", p2p).acts.set).toBeTypeOf("function");
  });
});
