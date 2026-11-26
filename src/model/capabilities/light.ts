/** Modified for genomez S1 experimental source preview, 2026-10-16. */
import { dispatchParameterCommand } from "../parameter-writes.js";
import { compositeConfigs, configObject, parameterCommand } from "./config-value.js";
import { asBool, clamp } from "../../core/util.js";
import { DeviceType } from "../device-types.js";
import { isFloodLight, isStation9000, isT8214OnT9000, WALL_LIGHT_TYPES } from "../device-family.js";
import { setScalar, setJson, setPayload } from "./access.js";
import type { AvailabilityContext, CapabilityModule, CapabilityActions, CommandContext } from "./types.js";
import { memberWrite, propertiesOf, writeRoutable, type Members, type Surface, type MemberDeps } from "./members.js";
import type { Command } from "../../core/contracts.js";

/** Decode scalar switch reports, including canonical base64 scalars; preserve unknown data as raw. */
function decodeLightSwitch(raw: string | number | boolean): boolean | string {
  const scalar = (value: string): boolean | undefined => {
    const normalized = value.trim().toLowerCase();
    if (normalized === "1" || normalized === "true") return true;
    if (normalized === "0" || normalized === "false") return false;
    return undefined;
  };
  const text = String(raw).trim();
  const direct = scalar(text);
  if (direct !== undefined) return direct;
  if (
    text.length > 0 &&
    text.length <= 64 &&
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)
  ) {
    const bytes = Buffer.from(text, "base64");
    if (bytes.toString("base64") === text) {
      try {
        const decoded = scalar(new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\0+$/, ""));
        if (decoded !== undefined) return decoded;
      } catch {
        return String(raw);
      }
    }
  }
  return String(raw);
}

/**
 * The P2P **feature-command ids** this light capability drives. Capability-owned wire vocabulary —
 * the transport forwards `cmd.param` opaquely and never names them (full id→name catalog in the
 * generated `transport/p2p/commands.ts`).
 */
export const LIGHT_CMD = {
  /** Manual light on/off; frame shape varies by device and station. */
  FLOODLIGHT_SWITCH: 1400,
  /**
   * Spotlight brightness 1..100. ✅ SOLVED & verified live (T8425 + T8124): direct-binary command,
   * 136-byte struct `[u32 ch][u32 value][account_id pad→128]` (value = raw 1..100), NOT a JSON wrapper.
   */
  SPOTLIGHT_BRIGHTNESS: 1401,
  /** Spotlight master enable — distinct from the on/off switch. ✅ Verified live T8124 (same 136-byte direct-binary struct as brightness). */
  SPOTLIGHT_ENABLE: 1403,
  /** Spotlight color temperature 0=warm..100=cool. ✅ Verified live T8124 (only tunable-white spotlights respond; T8425 is white-only). */
  SPOTLIGHT_COLOR_TEMP: 1410,
  /**
   * Auto-spotlight = "motion-activated light" — light up when motion fires. ✅ Wire reversed from a live
   * OUTBOUND P2P capture + replay-verified on T8425 (ch3, 2026-07-13, ON+OFF): the real command
   * is **cmd 1422**, carried in a `1350` SET_PAYLOAD envelope on the DEVICE channel (mChannel = device
   * channel, mValue3 0), with a COMPOSITE payload — NOT a bare bool:
   *   `{brightness:0..100, enable:0|1, latitude:"", longtitude:"" (sic), mode:1, schedule:[], sunset2rise:0, time}`
   * `enable` is the on/off; `time` = auto-off seconds; `mode`/`schedule`/`sunset2rise` are the scheduling
   * knobs. See {@link AutoSpotlightOptions}.
   * NB: the app-JS constant `APP_CMD_SET_LIGHT_CTRL_PIR_SWITCH` (1408) is a RED HERRING for this device —
   * the T8425 never emits 1408; three 1408 wire attempts all no-op'd. (No `1408` constant is defined — it's
   * dead; do not add one.)
   */
  MOTION_ACTIVATE_LIGHT: 1422,
} as const;

/**
 * Tunables for the "motion-activated light" (auto-spotlight): the spotlight lights up when the camera
 * detects motion. The device takes the WHOLE config on every write — there's no isolated on/off — so
 * these carry the scheduling knobs alongside the enable flag. Defaults mirror the app's; the current
 * values on P2P retain the default-based write. T9000 preserves unspecified fields from its reported config.
 */
export type AutoSpotlightOptions = {
  /** Spotlight brightness 1..100 when it triggers (default 50). */
  brightness?: number;
  /** Auto-off timer in seconds after the light triggers (default 30). */
  time?: number;
  /** Scheduling mode (default 1). */
  mode?: number;
};

/**
 * Bound spotlight / floodlight controls — the object returned by `dev.light()`.
 *
 * The reads and their setters are DERIVED from `LIGHT_MEMBERS`: one declaration per feature gives
 * the getter, the setter, its argument type and its description. Only what a member table cannot state
 * is written out below.
 */
export type LightActions = Surface<typeof LIGHT_MEMBERS> & {
  /** Turn the light on. Throws if this model's switch wire is unverified. */
  on(): Promise<void>;
  /** Turn the light off. Throws if this model's switch wire is unverified. */
  off(): Promise<void>;
  /**
   * Enable/disable the **motion-activated light** (auto-spotlight): the spotlight lights up when the
   * camera detects motion.
   *
   * T9000 requires the full reported configuration and preserves every unspecified field.
   * Other stations retain the default-based composite write; pass all desired options there.
   */
  setAutoSpotlight(on: boolean, opts?: AutoSpotlightOptions): Promise<void>;
};

/**
 * Manual spotlight brightness range. `0` would read as "off", so the device wants a positive level.
 * Every clamp and the published argument range read from here — a second copy of a range stays
 * individually valid while drifting from the one actually enforced.
 */
const BRIGHTNESS_MIN = 1;
const BRIGHTNESS_MAX = 100;

/**
 * Build the SET_PAYLOAD command for the motion-activated light (1422). The device wants the FULL composite
 * config every time (see {@link AutoSpotlightOptions}); `enable` is the on/off. The captured frame sends
 * mChannel = device channel + mValue3 0 with no channel inside the payload — so `setPayload(..., 0)` leaves
 * `channel` at ctx.channel. Vendor's key `longtitude` is misspelled on the wire; we match it exactly.
 */
function autoSpotlightCommand(on: boolean, ctx: CommandContext, opts: AutoSpotlightOptions = {}): Command {
  return setPayload(
    LIGHT_CMD.MOTION_ACTIVATE_LIGHT,
    {
      brightness: clamp(Number(opts.brightness ?? 50), BRIGHTNESS_MIN, BRIGHTNESS_MAX),
      enable: on ? 1 : 0,
      latitude: "",
      longtitude: "",
      mode: opts.mode ?? 1,
      schedule: [],
      sunset2rise: 0,
      time: opts.time ?? 30,
    },
    ctx,
    0,
    undefined,
    "auto",
  );
}

/**
 * `light` — floodlight / spotlight / status LED. Switch is param 1400, brightness 1401.
 *
 * ## Command variance (absorbed here, not by the consumer)
 * The consumer calls `device.light.on()` / `.setBrightness(50)` and never learns the wire. This
 * module emits transport-neutral intents (`setJson` / `setScalar`); the transport resolver picks the
 * encryption level. The one thing it DOES decide is the switch's *frame shape* — a firmware trait
 * that is not session-derivable: JSON control-payload vs int+string, from {@link lightSwitchWire}
 * (in `../device-family`, shared with other capabilities).
 */

/**
 * The floodlight/spotlight **switch** (1400) frame SHAPE for a device family, or `undefined` when the
 * model's wire form is unknown (don't guess — the caller throws). This is a SEMANTIC per-family fact
 * of the light switch, so it lives here in the `light` capability (composed off `DeviceType`), not in
 * the shared family classifier. Provisional split, to be confirmed against the decompiled V6 app /
 * a confirmed exchange:
 *  - `"json"`: JSON control-payload (`{commandType:1400,data:{time,type,value}}` under 1700) —
 *    FLOODLIGHT_8425/8426, wall-light cams, indoor pan/tilt (31/35) and CAMERA_4G_S330.
 *  - `"int-string"`: level-1 int+string — indoor/outdoor 1080p/2K siblings, outdoor-PT,
 *    and the Cam2C/Cam2/Cam3 families.
 * NOTE: this is FRAME SHAPE only, not encryption LEVEL. The level (L1 vs L2) is a runtime topology
 * trait resolved at send time — never fixed by family here. The switch shape happens to be L1 for
 * both branches; brightness/colorTemp (below) are a separate, pinned case.
 * The switch WIRE is a vendor-family trait no reported param distinguishes (a T8425 and a T8442
 * both report 1400 yet send it differently — T8442 confirmed int-string by live capture).
 */
function lightSwitchWire(ctx: AvailabilityContext): "json" | "int-string" | "int-string-device-channel" | undefined {
  if (isT8214OnT9000(ctx.model, ctx.stationModel)) {
    return ctx.homeBaseAttached === true &&
      ctx.channelIsUnambiguous === true &&
      ctx.paramIds?.has(LIGHT_CMD.FLOODLIGHT_SWITCH)
      ? "int-string-device-channel"
      : undefined;
  }
  const t = ctx.deviceType;
  if (t === undefined) return undefined;
  if (LIGHT_SWITCH_JSON_TYPES.has(t)) return "json";
  if (LIGHT_SWITCH_INT_STRING_TYPES.has(t)) return "int-string";
  return undefined;
}

/**
 * DeviceTypes whose floodlight switch (1400) uses the JSON control-payload wire. The wall-light cams
 * are the whole {@link WALL_LIGHT_TYPES} family (reused from the classifier so a new wall-light model
 * is picked up in one place); the rest are individually wire-confirmed members, not whole families.
 */
const LIGHT_SWITCH_JSON_TYPES: ReadonlySet<number> = new Set<number>([
  DeviceType.FLOODLIGHT_CAMERA_8425,
  DeviceType.FLOODLIGHT_CAMERA_8426,
  ...WALL_LIGHT_TYPES,
  DeviceType.INDOOR_PT_CAMERA,
  DeviceType.INDOOR_PT_CAMERA_1080,
  DeviceType.CAMERA_4G_S330,
]);

/** DeviceTypes whose floodlight switch (1400) uses the level-1 int+string wire. */
const LIGHT_SWITCH_INT_STRING_TYPES: ReadonlySet<number> = new Set<number>([
  DeviceType.INDOOR_OUTDOOR_CAMERA_1080P_NO_LIGHT,
  DeviceType.INDOOR_OUTDOOR_CAMERA_2K,
  DeviceType.INDOOR_OUTDOOR_CAMERA_1080P,
  DeviceType.OUTDOOR_PT_CAMERA,
  DeviceType.CAMERA2C,
  DeviceType.CAMERA2,
  DeviceType.CAMERA2_PRO,
  DeviceType.CAMERA2C_PRO,
  DeviceType.CAMERA3,
  DeviceType.CAMERA3C,
]);

/**
 * Resolve the on/off switch command for a device — a JSON control-payload OR a level-1 int+string
 * scalar — or `undefined` if this model's spotlight wire format is unknown (don't guess; let the
 * caller throw). The family→shape mapping is owned by {@link lightSwitchWire}.
 */
function switchCommand(on: boolean, ctx: CommandContext): Command | undefined {
  switch (lightSwitchWire(ctx)) {
    case "json":
      return setJson(LIGHT_CMD.FLOODLIGHT_SWITCH, { time: 0, type: 2, value: on ? 1 : 0 }, ctx);
    case "int-string-device-channel":
      // Live ON/OFF and fresh 1400 reads verified this layout on T8214 through T9000.
      return {
        kind: "p2p-int-string",
        cmd: LIGHT_CMD.FLOODLIGHT_SWITCH,
        value: on ? 1 : 0,
        valueSub: ctx.channel,
        channel: ctx.channel,
      };
    case "int-string":
      // Firmware pins these families to the level-1 int+string frame for 1400.
      return setScalar(LIGHT_CMD.FLOODLIGHT_SWITCH, on ? 1 : 0, ctx, "int-string");
    default:
      return undefined; // unknown model wire format — don't guess
  }
}

/**
 * A brightness/color-temp/master-enable intent. Forced to the level-2 `"direct-binary"` frame — the
 * only form captured for these params.
 *
 * TODO(L2-on-standalone): direct-binary needs a level-2 GCM key — standalone indoor/solo/outdoor-PT
 * cams never negotiate one, so these silently fail there (same class as the camera-power bug). Not
 * `"auto"`-downgraded: the level-1 wire for brightness/colorTemp is unconfirmed. Tracked in README
 * "Control-command encryption level".
 */
function directBinary(param: number, value: number, ctx: CommandContext): Command {
  return setScalar(param, value, ctx, "direct-binary");
}

/**
 * The switch frame, or a throw naming the device whose frame shape is unconfirmed.
 *
 * The refusal reason is the model, not the value, and a generated "not a valid value" cannot say that —
 * so the write throws it and `bindMembers` converts it, which keeps the derived `set` and the `on`/`off`
 * verbs beside it refusing with one message instead of two contradictory ones.
 */
function switchFrame(on: boolean, ctx: CommandContext): Command {
  const cmd = switchCommand(on, ctx);
  if (!cmd) throw new Error("light: unknown spotlight switch wire format");
  return cmd;
}

/** T9000 floodlights report the complete motion and schedule configurations. */
function rtcFloodlight(ctx: import("./types.js").AvailabilityContext): boolean {
  return isFloodLight(ctx) && isStation9000({ deviceType: ctx.stationDeviceType, model: ctx.stationModel });
}

/** Replace only existing requested fields, preserving every other reported setting verbatim. */
function lightConfigCommand(param: number, patch: Record<string, unknown>, ctx: CommandContext): Command {
  return parameterCommand(
    param,
    ctx,
    (raw) => {
      const cfg = compositeConfigs.get(param)?.(raw);
      if (
        Object.entries(patch).some(
          ([key, value]) =>
            ["enable", "brightness", "mode", "time"].includes(key) &&
            (typeof value !== "number" ||
              !Number.isInteger(value) ||
              value < 0 ||
              (key === "enable" && value > 1) ||
              (key === "brightness" && (value < 1 || value > 100)) ||
              (key === "time" && value < 1) ||
              (key === "mode" && value > 255)),
        )
      )
        throw new RangeError("Invalid light setting value");
      if (!cfg || Object.keys(patch).some((key) => !Object.hasOwn(cfg, key)))
        throw new Error("Light setting requires a valid reported full config with the requested fields");
      return setPayload(param, { ...cfg, ...patch }, ctx, 0);
    },
    Object.keys(patch),
  );
}

/** Read only a reported finite numeric field from a composite light configuration. */
function lightConfigNumber(raw: unknown, key: string): number | undefined {
  const value = configObject(raw)?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Read only the documented 0/1 light-config boolean. */
function lightConfigBool(raw: unknown, key: string): boolean | undefined {
  const value = lightConfigNumber(raw, key);
  return value === 0 || value === 1 ? value === 1 : undefined;
}

/** Accept a schedule array without manufacturing entries or replacing the rest of its config. */
function schedulePatch(value: boolean | number | string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(value));
  } catch {
    throw new Error("Light schedule must be a JSON array");
  }
  if (
    !Array.isArray(parsed) ||
    parsed.some(
      (entry) =>
        !entry ||
        typeof entry !== "object" ||
        Array.isArray(entry) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(entry)),
    )
  )
    throw new Error("Light schedule must be a JSON array of plain objects");
  return parsed;
}

/**
 * Every `light` feature, declared once. The property schema, the typed getters, the derived setters,
 * the intent routes and the descriptions all come out of this table.
 *
 * T9000 motion-light and schedule fields are read-merge-write controls over complete reported configs.
 * Other stations retain the explicit default-based `setAutoSpotlight` composite.
 *
 * Exported but NOT published: each entry states its wire id and the evidence it was confirmed on,
 * which the reference site does not carry.
 * @internal
 */
export const LIGHT_MEMBERS = {
  /** Motion-activated spotlight enablement, decoded from the full reported 1422 config. */
  motionLightEnabled: {
    param: LIGHT_CMD.MOTION_ACTIVATE_LIGHT,
    type: "bool",
    kind: "boolean",
    decodedKind: "boolean",
    requiresRead: true,
    retainWhenUnavailable: true,
    provenance: "verified",
    available: rtcFloodlight,
    decode: (raw) => lightConfigBool(raw, "enable"),
    description: "Motion-activated spotlight enabled; preserves the full reported configuration.",
    write: (v, ctx) => lightConfigCommand(1422, { enable: asBool(v) ? 1 : 0 }, ctx),
  },
  /** Motion-activated spotlight auto-off duration in seconds, preserving sibling fields. */
  motionLightDuration: {
    type: "number",
    kind: "seconds",
    readsFrom: "motionLightEnabled",
    readMergeWrite: true,
    requires: [1422],
    step: 1,
    decodedKind: "seconds",
    provenance: "verified",
    available: rtcFloodlight,
    min: 30,
    max: 900,
    decode: (raw) => lightConfigNumber(raw, "time"),
    description: "Motion-activated spotlight duration in seconds.",
    write: (v, ctx) => lightConfigCommand(1422, { time: Number(v) }, ctx),
  },
  /** Motion-activated spotlight brightness, preserving scheduling and location fields. */
  motionLightBrightness: {
    type: "number",
    kind: "percent",
    readsFrom: "motionLightEnabled",
    readMergeWrite: true,
    requires: [1422],
    step: 1,
    decodedKind: "percent",
    provenance: "verified",
    available: rtcFloodlight,
    min: 1,
    max: 100,
    decode: (raw) => lightConfigNumber(raw, "brightness"),
    description: "Motion-activated spotlight brightness.",
    write: (v, ctx) => lightConfigCommand(1422, { brightness: Number(v) }, ctx),
  },
  /** Reported motion-light scheduling mode; updates preserve the rest of the config. */
  motionLightMode: {
    type: "number",
    kind: "scalar",
    readsFrom: "motionLightEnabled",
    readMergeWrite: true,
    requires: [1422],
    step: 1,
    decodedKind: "scalar",
    provenance: "verified",
    available: rtcFloodlight,
    min: 0,
    max: 255,
    decode: (raw) => lightConfigNumber(raw, "mode"),
    description: "Motion-activated spotlight scheduling mode, as reported by the device.",
    write: (v, ctx) => lightConfigCommand(1422, { mode: Number(v) }, ctx),
  },
  /** Reported schedule entries as JSON, preserving the complete outer 1421 configuration. */
  lightSchedule: {
    param: 1421,
    type: "string",
    kind: "text",
    decodedKind: "text",
    requiresRead: true,
    retainWhenUnavailable: true,
    provenance: "verified",
    available: rtcFloodlight,
    decode: (raw) => {
      const schedule = configObject(raw)?.schedule;
      return Array.isArray(schedule) ? JSON.stringify(schedule) : undefined;
    },
    description: "Light schedule entries as JSON; preserves all other reported scheduling fields.",
    write: (v, ctx) => lightConfigCommand(1421, { schedule: schedulePatch(v) }, ctx),
  },

  /**
   * Whether the lamp is lit RIGHT NOW — the momentary switch, not a setting. Measured on a T8170: 1400
   * goes to `1` when a client lights the spotlight and back to `0` when that client stops, so the value
   * tracks whoever is streaming rather than a preference anyone set. The vendor app lights the lamp for a
   * live view and drops it on quitting.
   *
   * So it reads on whenever any client is watching. The setting a user changes and expects to persist
   * is {@link spotlightEnabled}.
   *
   * The switch refuses for a reason a value check cannot give — this model's frame SHAPE is unconfirmed —
   * so `switchFrame` throws that reason and `bindMembers` turns it into the rejection, rather than
   * letting the generated "not a valid value" blame a boolean that was never the problem.
   */
  isOn: {
    param: LIGHT_CMD.FLOODLIGHT_SWITCH,
    property: "light",
    writeAvailable: (ctx) => {
      if (!isStation9000({ deviceType: ctx.stationDeviceType, model: ctx.stationModel })) return true;
      const wire = lightSwitchWire(ctx);
      return wire === "json" || wire === "int-string-device-channel";
    },
    type: "bool",
    kind: "boolean",
    coerce: decodeLightSwitch,
    provenance: "verified",
    description:
      "Current light state (1400). Session-scoped behaviour was measured on T8170. " +
      "Manual spotlight writes and state readback were verified on T8214 attached to T9000.",
    observation: {
      event: "lightChanged",
      passiveReadback: true,
      reflects: (value, ctx) =>
        ctx.paramIds.has(LIGHT_CMD.FLOODLIGHT_SWITCH)
          ? {
              param: LIGHT_CMD.FLOODLIGHT_SWITCH,
              expected: asBool(value) ? 1 : 0,
              observed: asBool(value),
              lateEffectReadback: isFloodLight(ctx),
              replaceableState: isFloodLight(ctx),
            }
          : undefined,
      timeoutMs: 20_000,
    },
    write: (v, ctx) => switchFrame(asBool(v), ctx),
    boundedStateWrites: (ctx) =>
      isFloodLight(ctx) &&
      isStation9000({ deviceType: ctx.stationDeviceType, model: ctx.stationModel }) &&
      (ctx.paramIds?.has(LIGHT_CMD.FLOODLIGHT_SWITCH) ?? false),
    writeAs: "set",
    aliases: { on: true, off: false },
  },
  /**
   * Manual level for the spotlight, 1-100 — the floor is 1 rather than 0 because a 0 reads as "off" and
   * that is `isOn`'s job. The write is pinned to the level-2 direct-binary frame (`directBinary`),
   * the only shape captured for it, so a standalone camera that never negotiates a level-2 key cannot
   * set it even though the getter reads fine.
   */
  brightness: {
    param: LIGHT_CMD.SPOTLIGHT_BRIGHTNESS,
    type: "number",
    unit: "%",
    kind: "percent",
    provenance: "verified",
    min: BRIGHTNESS_MIN,
    max: BRIGHTNESS_MAX,
    description: "Manual brightness, range 1-100 (1401). Verified live (T8425 + T8124).",
    write: (v, ctx) => directBinary(LIGHT_CMD.SPOTLIGHT_BRIGHTNESS, Number(v), ctx),
  },
  /**
   * Warm-to-cool on a 0-100 scale — a `scalar`, not a percentage or a mired value, since 0 is one end
   * of a range rather than "none". `writeOnly`, so there is a setter and no getter at all: the device
   * accepts the setting and never reports it back.
   * Only tunable-white spotlights respond; a white-only model accepts the frame and does nothing.
   */
  colorTemp: {
    param: LIGHT_CMD.SPOTLIGHT_COLOR_TEMP,
    type: "number",
    kind: "scalar",
    provenance: "verified",
    writeOnly: true,
    min: 0,
    max: 100,
    description: "Colour temperature, 0 (warm) to 100 (cool). Not reported back, so it is write-only.",
    write: (v, ctx) => directBinary(LIGHT_CMD.SPOTLIGHT_COLOR_TEMP, Number(v), ctx),
  },
  /**
   * The master enable, one level above {@link isOn}: this decides whether the spotlight may light at all,
   * where `isOn` is the momentary switch. `writeAs` names the setter `setEnabled` rather than the
   * `setSpotlightEnabled` the key would derive, since the capability is already the spotlight.
   *
   * Reported, so it is a read as well as a write. ✅ Verified live on a T8170: the cloud device list
   * carries 1403, and its value tracks the vendor app's spotlight setting in both directions — `1` to `0`
   * when the setting is switched off, `0` to `1` when it is switched back on, so the polarity is direct
   * and 1 means enabled. The poll reports a param only when its PREVIOUS value differed, so the id is in
   * the record rather than newly appearing. The param dictionary names it `floodlightTotalSwitch`
   * (`app:FLOODLIGHT_TOTAL_SWITCH`) and lists the T8170 among its models.
   *
   * This is the switch a user changes and expects to STAY changed. {@link isOn} is a different fact:
   * the lamp being lit right now, driven by whichever
   * client is streaming — the vendor app lights it for a live view and drops it on quitting.
   */
  spotlightEnabled: {
    param: LIGHT_CMD.SPOTLIGHT_ENABLE,
    type: "bool",
    kind: "boolean",
    provenance: "verified",
    description:
      "The spotlight master switch, distinct from the on/off above — whether the spotlight may light at " +
      "all. Read verified live on a T8170 (param 1403, direct polarity: 1 = enabled).",
    write: (v, ctx) => directBinary(LIGHT_CMD.SPOTLIGHT_ENABLE, asBool(v) ? 1 : 0, ctx),
    writeAs: "setEnabled",
  },
} as const satisfies Members;

/** Models that report spotlight parameters without having a spotlight; the status LED is not light evidence. */
const NO_SPOTLIGHT_MODELS: ReadonlySet<string> = new Set(["T8171", "T8416"]);

export const LIGHT: CapabilityModule = {
  capability: "light",
  description: "Floodlight / spotlight manual switch and brightness.",
  members: LIGHT_MEMBERS,
  properties: propertiesOf(LIGHT_MEMBERS),
  /** Report values identify read triggers; only an information read establishes current state. */
  decodeState(signal) {
    if (signal.source !== "command-report" || signal.commandId !== LIGHT_CMD.FLOODLIGHT_SWITCH) return null;
    let value = signal.value;
    for (const key of ["payload", "data", "value"]) {
      if (value && typeof value === "object" && !Array.isArray(value) && key in value)
        value = (value as Record<string, unknown>)[key];
    }
    if (value === "") value = 0;
    if (value === "\u0001") value = 1;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return null;
    const decoded = decodeLightSwitch(value);
    return typeof decoded === "boolean" ? { params: { [LIGHT_CMD.FLOODLIGHT_SWITCH]: decoded ? "1" : "0" } } : null;
  },
  // `light` = a real SPOTLIGHT, detected only from genuine spotlight params — NOT 1045 (that's the
  // status LED, on every camera; it belongs to `camera`). Params: floodlight switch 1400, spotlight
  // brightness/enable 1401/1403, indoor-spot enable/bright 6080/6082. Plus explicit light model names.
  detection: {
    detect: (record) =>
      !NO_SPOTLIGHT_MODELS.has(record.model ?? "") &&
      [1400, 1401, 1403, 6080, 6082, 1413].some((param) => Object.hasOwn(record.params ?? {}, param)),
    modelHints: [/floodlight|wall.?light|spot.?light|search.?light/i],
  },
  /**
   * Only what the member table cannot express: `on`/`off` as no-argument verbs over the same wire as the
   * derived `set`, and the write-only auto-spotlight composite. The verbs stay UNDESCRIBED on purpose —
   * `set` is the method that takes the value, and describing all three would offer one state as three
   * controls. `async` is what turns `switchFrame`'s throw into the rejection a `Promise<void>`
   * caller expects, the same shape the derived setter gets from `bindMembers`.
   */
  actions({ ctx, sink }: MemberDeps): CapabilityActions {
    const dispatchSwitch = async (on: boolean): Promise<void> =>
      sink.dispatch(memberWrite("isOn", LIGHT_MEMBERS.isOn, on, ctx));
    return {
      ...(writeRoutable(LIGHT_MEMBERS.isOn, ctx)
        ? { on: () => dispatchSwitch(true), off: () => dispatchSwitch(false) }
        : {}),
      setAutoSpotlight: (on: boolean, opts?: AutoSpotlightOptions) =>
        dispatchParameterCommand(
          rtcFloodlight(ctx)
            ? lightConfigCommand(
                1422,
                {
                  enable: asBool(on) ? 1 : 0,
                  ...(opts?.brightness === undefined ? {} : { brightness: opts.brightness }),
                  ...(opts?.time === undefined ? {} : { time: opts.time }),
                  ...(opts?.mode === undefined ? {} : { mode: opts.mode }),
                },
                ctx,
              )
            : autoSpotlightCommand(asBool(on), ctx, opts),
          sink,
        ),
    };
  },
};
