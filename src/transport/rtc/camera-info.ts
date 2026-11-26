import { PortalLinkType, type PortalResponse } from "./portal-packet.js";

/** Recognize the bounded information envelope without interpreting entries or their ownership. */
export function informationPayload(value: unknown): Record<string, unknown> | undefined {
  const candidates: unknown[] = [value];
  if (value && typeof value === "object" && !Array.isArray(value))
    candidates.push((value as Record<string, unknown>).payload);
  for (let candidate of candidates) {
    if (typeof candidate === "string") {
      try {
        candidate = JSON.parse(candidate);
      } catch {
        continue;
      }
    }
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const record = candidate as Record<string, unknown>;
    const lists = ["params", "db_bypass_str"].filter((key) => Object.hasOwn(record, key)).map((key) => record[key]);
    if (
      lists.length > 0 &&
      lists.every(
        (entries) =>
          Array.isArray(entries) &&
          entries.length <= 4096 &&
          entries.every((entry) => entry !== null && typeof entry === "object" && !Array.isArray(entry)),
      )
    )
      return record;
  }
  return undefined;
}

/** Qualify an information payload carried in a portal notify envelope. */
export function wrappedInformationPayload(frame: PortalResponse): Record<string, unknown> | undefined {
  if (frame.isResponse !== 0) return undefined;
  if (frame.commandId !== 1351 || frame.linkType !== PortalLinkType.NOTIFY || frame.cmd !== 1103) return undefined;
  if (!frame.data || typeof frame.data !== "object" || Array.isArray(frame.data)) return undefined;
  const envelope = frame.data as Record<string, unknown>;
  if (
    !Object.hasOwn(envelope, "cmd") ||
    typeof envelope.cmd !== "number" ||
    !Number.isSafeInteger(envelope.cmd) ||
    envelope.cmd !== frame.cmd ||
    !Object.hasOwn(envelope, "payload") ||
    Object.hasOwn(envelope, "params") ||
    Object.hasOwn(envelope, "db_bypass_str")
  )
    return undefined;
  const selected = envelope.payload;
  if (!selected || typeof selected !== "object" || Array.isArray(selected)) return undefined;
  if (["params", "db_bypass_str"].some((key) => key in selected && !Object.hasOwn(selected, key))) return undefined;
  const payload = informationPayload(selected);
  return payload === selected ? payload : undefined;
}
