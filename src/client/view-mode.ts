export interface ViewModeSample {
  readonly raw: string;
  readonly producerTimeMs: number | undefined;
}

export type ViewModeReadFailure = "missing" | "inconsistent" | "different" | "stale" | "unavailable";

/** Command failure with no device identifiers or payload in its public message. */
export class ViewModeError extends Error {
  override readonly name = "ViewModeError";

  constructor(
    readonly code:
      | "command_not_sent"
      | "command_ack_timeout"
      | "command_expired_after_send"
      | "command_session_closed"
      | "command_rejected"
      | "view_mode_unconfirmed",
    readonly sendAttempted: boolean,
    readonly readStatus?: ViewModeReadFailure,
  ) {
    super(readStatus ? `View Mode read-back ${readStatus}` : "View Mode command failed");
  }
}

/** A safe integer is canonicalized without turning another wire value into mode 0 or 12. */
export function viewModeSample(raw: string, producerSeconds: unknown): ViewModeSample {
  const seconds =
    typeof producerSeconds === "string" && /^\d+$/.test(producerSeconds) ? Number(producerSeconds) : producerSeconds;
  const numeric = /^-?\d+$/.test(raw) ? Number(raw) : NaN;
  return {
    raw: Number.isSafeInteger(numeric) ? String(numeric) : raw,
    producerTimeMs:
      typeof seconds === "number" && seconds > 0 && Number.isSafeInteger(seconds * 1000) ? seconds * 1000 : undefined,
  };
}

/** The timed watermark survives an authoritative untimed read-back. */
export interface ViewModeState {
  readonly key: string;
  readonly raw: string;
  readonly stationSn?: string;
  readonly timed?: { producerTimeMs: number; receivedAtMonotonicMs: number };
}

export interface ViewModeStationReceipt {
  readonly stationSn: string;
  readonly receivedAtMonotonicMs: number;
  readonly readIssuedAtMonotonicMs?: number;
}

/** Only a station read issued after the timed sample was received can supersede it with untimed data. */
export function nextViewMode(
  key: string,
  previous: ViewModeState | undefined,
  sample: ViewModeSample,
  station?: ViewModeStationReceipt,
): ViewModeState | undefined {
  const current = previous?.key === key ? previous : undefined;
  const timed = current?.timed;
  const time = sample.producerTimeMs;
  if (!station && current?.stationSn) return;
  if (station && timed) {
    if (time === undefined) {
      const issued = station.readIssuedAtMonotonicMs;
      if (issued === undefined || issued <= timed.receivedAtMonotonicMs || station.receivedAtMonotonicMs < issued)
        return sample.raw === current?.raw ? current : undefined;
    } else if (time <= timed.producerTimeMs) {
      if (time < timed.producerTimeMs || sample.raw !== current?.raw) return;
      return current;
    }
  }
  return {
    key,
    raw: sample.raw,
    stationSn: station?.stationSn,
    timed:
      station && time !== undefined
        ? { producerTimeMs: time, receivedAtMonotonicMs: station.receivedAtMonotonicMs }
        : timed,
  };
}
