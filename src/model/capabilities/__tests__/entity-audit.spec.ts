import { describe, expect, it } from "vitest";
import { Device } from "../../device.js";
import { buildActions, buildCommand, mergeProperties, describeWriteOnlySettings } from "../index.js";
import type { CommandContext } from "../types.js";
import type { Command } from "../../../core/contracts.js";

function context(model = "T8134", stationModel = "T9000", doorbell = false): CommandContext {
  return {
    codec: "camera",
    model,
    deviceType: model === "T8134" ? 19 : 93,
    channel: 2,
    stationModel,
    paramIds: new Set([1400, 1708, 1718, 2706, 2731]),
    capabilities: new Set(["camera", "light", "motion", "audio", ...(doorbell ? ["doorbell" as const] : [])]),
  };
}

describe("reviewed topology gates", () => {
  it("retains light reads while withholding unwritable T9000 switches", () => {
    for (const model of ["T8134", "T8214"]) {
      const ctx = context(model);
      const spec = mergeProperties(["light"], ctx).find((p) => p.name === "light");
      expect(spec?.writable).toBe(false);
      expect(buildCommand("light", true, ctx)).toBeUndefined();
    }
    expect(mergeProperties(["light"], context("T8134", "T8030")).find((p) => p.name === "light")?.writable).toBe(true);
  });
  it("offers loitering only on T9000 doorbells while retaining other topologies", () => {
    expect(mergeProperties(["motion"], context()).some((p) => p.name === "loiteringDetection")).toBe(false);
    expect(buildCommand("loiteringDetection", true, context())).toBeUndefined();
    expect(buildCommand("loiteringDetection", true, context("T8214", "T9000", true))).toBeDefined();
    expect(buildCommand("loiteringDetection", true, context("T8134", "T8030"))).toBeDefined();
  });
  it("withholds accessory tones and doorbell recording quality only on T9000", () => {
    for (const station of ["T9000", "T8030"]) {
      const ctx = context("T8214", station, true);
      const names = mergeProperties(["camera", "doorbell"], ctx).map((p) => p.name);
      expect(names.includes("dingdongRingtone")).toBe(station !== "T9000");
      expect(mergeProperties(["camera"], ctx).find((p) => p.name === "recordingQuality")?.writable).toBe(
        station !== "T9000",
      );
      expect(names).toContain("videoQuality");
    }
  });
  it("describes only installed write-only controls and preserves the prompt wire", async () => {
    const ctx: CommandContext = {
      codec: "station",
      model: "T9000",
      deviceType: 27,
      channel: 0,
      paramIds: new Set(),
      capabilities: new Set(["audio"]),
    };
    const sent: Command[] = [];
    const actions = buildActions(["audio"], {
      ctx,
      sink: {
        dispatch: async (cmd) => {
          sent.push(cmd);
        },
      },
      read: () => undefined,
    });
    const specs = describeWriteOnlySettings(actions, ctx);
    expect(specs.find((p) => p.name === "promptVolume")).toMatchObject({
      min: 0,
      max: 100,
      kind: "percent",
      writable: true,
    });
    await actions.audio?.setPromptVolume?.(50);
    expect(sent).toEqual([{ kind: "set-payload", cmd: 1292, payload: { value: 50 }, channel: 0, mValue3: 0 }]);
    expect(describeWriteOnlySettings({}, ctx)).toEqual([]);
  });
  it("reports cross-capability ringtone writes alongside their existing read", () => {
    const device = Device.fromRecord("fixture-camera", {
      model: "T8214",
      deviceType: 93,
      params: { 1708: "50", 1240: "1" },
    });
    device.bindActions(context("T8214", "T9000", true), { dispatch: async () => {} });
    const read = device
      .describe()
      .details.flatMap((d) => d.reads)
      .find((r) => r.property === "ringtoneVolume");
    expect(read).toMatchObject({ writable: false, min: 0, max: 100 });
    expect(device.writeOnlySettings.find((p) => p.name === "ringtoneVolume")).toBeDefined();
  });
});
