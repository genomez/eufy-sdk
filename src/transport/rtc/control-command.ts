import { buildIntStringCommandBody } from "../p2p/codec.js";
import { buildDirectBinaryBody } from "../p2p/write-commands.js";
import type { Command } from "../../core/contracts.js";
import { buildPortalHeader } from "./portal-packet.js";
import { isViewModeValue, VIEW_MODE_PARAM } from "./view-mode-command.js";

/** Command intents carried by the RTC portal control channel. */
export const RTC_CONTROL_COMMAND_KINDS: ReadonlySet<Command["kind"]> = new Set([
  "set-param",
  "p2p-station-scalar",
  "p2p-int-string",
  "set-json",
  "set-payload",
  "set-channel-payload",
  "raw-text",
]);

/**
 * Live-verified layouts from diagnostics/t9000-command-encodings-20261114/COMMAND_STATUS
 * (2026-11-14), plus the T8214/T9000 spotlight verification (2026-11-17).
 * Admission is per parameter and layout; unlisted routes stay read-only.
 */
export const T9000_VERIFIED_CONTROL_LAYOUTS = {
  "direct-binary": [1011, 1035, 1045, 1207, 1214, 1230, 1240, 1241, 1401, 1403, 1702, 1703, 1704, 1705, 1706, 1708],
  "station-132": [1249, 1250, 1251],
  "int-string": [1400],
  "raw-text": [2731],
} as const;

/** String-valued parameters must never be encoded as binary scalars. */
const STRING_PARAMS = new Set([1286, 1718, 2731]);

/** Ordinary control intents whose wire formats the RTC serializer owns. */
type RtcControlCommand = Extract<
  Command,
  {
    kind:
      | "set-param"
      | "p2p-station-scalar"
      | "p2p-int-string"
      | "set-json"
      | "set-payload"
      | "set-channel-payload"
      | "set-json-raw"
      | "raw-text";
  }
>;

/** Check the routed intent, including scalar shape, before acquiring a session. */
export function rtcCommandRoutable(cmd: Command): cmd is RtcControlCommand {
  if (!RTC_CONTROL_COMMAND_KINDS.has(cmd.kind)) return false;
  const id = "param" in cmd ? cmd.param : "cmd" in cmd ? cmd.cmd : undefined;
  if (id === undefined || !Number.isInteger(id) || id < 0 || id > 65535) return false;
  if (id === VIEW_MODE_PARAM && cmd.kind !== "set-channel-payload") return false;
  if (cmd.kind === "set-param" && cmd.form === "int-string") return false;
  if (cmd.kind === "set-json-raw") return false;
  if (cmd.kind === "set-channel-payload") {
    if (!Number.isInteger(cmd.channel) || cmd.channel < 0 || cmd.channel >= 255) return false;
    if (id === VIEW_MODE_PARAM)
      return (
        Object.keys(cmd.payload).length === 3 &&
        ["restore", "video_type", "transaction"].every((key) => Object.hasOwn(cmd.payload, key)) &&
        cmd.payload.restore === 1 &&
        isViewModeValue(cmd.payload.video_type) &&
        typeof cmd.payload.transaction === "string" &&
        /^\d{13}$/.test(cmd.payload.transaction)
      );
    return (
      id === 6250 &&
      Object.keys(cmd.payload).length === 1 &&
      Object.hasOwn(cmd.payload, "switch") &&
      (cmd.payload.switch === 0 || cmd.payload.switch === 1)
    );
  }
  if (cmd.kind === "p2p-int-string")
    return (
      (T9000_VERIFIED_CONTROL_LAYOUTS["int-string"] as readonly number[]).includes(id) &&
      (cmd.value === 0 || cmd.value === 1) &&
      Number.isInteger(cmd.channel) &&
      cmd.channel >= 0 &&
      cmd.channel < 255 &&
      cmd.valueSub === cmd.channel
    );
  if (cmd.kind === "raw-text")
    return (
      typeof cmd.text === "string" && (T9000_VERIFIED_CONTROL_LAYOUTS["raw-text"] as readonly number[]).includes(id)
    );
  if (cmd.kind === "set-param" || cmd.kind === "p2p-station-scalar") {
    const param = cmd.kind === "set-param" ? cmd.param : cmd.cmd;
    const layout = cmd.kind === "set-param" ? "direct-binary" : "station-132";
    return (
      (T9000_VERIFIED_CONTROL_LAYOUTS[layout] as readonly number[]).includes(param) &&
      !STRING_PARAMS.has(param) &&
      Number.isInteger(cmd.value) &&
      cmd.value >= 0 &&
      cmd.value <= 0xffffffff
    );
  }
  return true;
}

/** The ordinary intent's outer and semantic command ids. */
export function rtcCommandIds(cmd: Command): { outerCmd: number; innerCmd: number } {
  if (!rtcCommandRoutable(cmd)) throw new Error("RTC command kind or scalar shape is not routable");
  switch (cmd.kind) {
    case "set-json":
      return { outerCmd: 1700, innerCmd: cmd.param };
    case "set-payload":
    case "set-channel-payload":
      return { outerCmd: 1350, innerCmd: cmd.cmd };
    case "set-param":
      return { outerCmd: cmd.param, innerCmd: cmd.param };
    case "p2p-station-scalar":
    case "p2p-int-string":
    case "set-json-raw":
    case "raw-text":
      return { outerCmd: cmd.cmd, innerCmd: cmd.cmd };
    default:
      throw new Error("RTC command kind is not routable");
  }
}

/** Exact portal bytes; authenticated identity is injected only into the formats that require it. */
export function buildRtcControlPacket(cmd: Command, accountId: string, channel: number, segment: number): Buffer {
  const { outerCmd } = rtcCommandIds(cmd);
  let body: Buffer;
  switch (cmd.kind) {
    case "set-param":
    case "p2p-station-scalar": {
      body = buildDirectBinaryBody(cmd.value, accountId, cmd.kind === "set-param" ? channel : undefined);
      break;
    }
    case "p2p-int-string":
      if (channel !== cmd.channel) throw new RangeError("RTC int-string packet channel must match the intent");
      body = buildIntStringCommandBody(cmd.value, cmd.valueSub, accountId);
      break;
    case "raw-text":
      body = Buffer.from(cmd.text, "utf8");
      break;
    case "set-json-raw":
      body = Buffer.from(JSON.stringify({ account_id: accountId, ...cmd.data }));
      break;
    case "set-json":
      body = Buffer.from(
        JSON.stringify({ account_id: accountId, cmd: cmd.param, commandType: cmd.param, data: cmd.data }),
      );
      break;
    case "set-channel-payload":
      if (channel !== cmd.channel) throw new RangeError("RTC payload packet channel must match the intent");
      body = Buffer.from(
        JSON.stringify({ account_id: accountId, cmd: cmd.cmd, mChannel: channel, mValue3: 0, payload: cmd.payload }),
      );
      break;
    case "set-payload":
      body = Buffer.from(
        JSON.stringify({ account_id: accountId, cmd: cmd.cmd, mValue3: cmd.mValue3 ?? 0, payload: cmd.payload }),
      );
      break;
    default:
      throw new Error("RTC command kind is not routable");
  }
  return Buffer.concat([buildPortalHeader(outerCmd, body.length, channel, segment), body]);
}
