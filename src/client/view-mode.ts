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

export function newestViewModeSample(samples: readonly ViewModeSample[]): ViewModeSample {
  return samples.reduce((newest, candidate) =>
    (candidate.producerTimeMs ?? 0) > (newest.producerTimeMs ?? 0) ? candidate : newest,
  );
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

type ViewModeSource = "cloud_param" | "periodic_1103" | "station_information" | "timed_station_row" | "station_read";

export interface ViewModeObservationRow {
  readonly value: number;
  readonly source: ViewModeSource;
  readonly receivedAtMs: number;
  readonly producerTimeMs: number | null;
}

export interface ViewModeObservation {
  current: ViewModeObservationRow | null;
  recent: readonly ViewModeObservationRow[];
  /** Count of non-numeric delivery events, including repeated deliveries of the same row. */
  nonNumericCount: number;
}

export class ViewModeObservationError extends Error {
  override readonly name = "ViewModeObservationError";

  constructor(readonly reason: "unknown_camera" | "unsupported_target" | "station_busy") {
    super("View Mode observation unavailable");
  }
}

interface ViewModeHistory {
  current: ViewModeObservationRow | null;
  recent: ViewModeObservationRow[];
  nonNumericCount: number;
  state?: ViewModeState;
}

export class ViewModeObservations {
  private readonly cameras = new Map<string, ViewModeHistory>();

  record(
    key: string,
    sample: ViewModeSample,
    source: ViewModeSource,
    receivedAtMs: number,
    station?: ViewModeStationReceipt,
    currentCandidate = true,
  ): ViewModeObservationRow | undefined {
    let history = this.cameras.get(key);
    if (!history) this.cameras.set(key, (history = { current: null, recent: [], nonNumericCount: 0 }));
    const value = /^-?\d+$/.test(sample.raw) ? Number(sample.raw) : NaN;
    if (!Number.isSafeInteger(value)) {
      history.nonNumericCount++;
      return;
    }
    const row = Object.freeze({ value, source, receivedAtMs, producerTimeMs: sample.producerTimeMs ?? null });

    history.recent.unshift(row);
    history.recent.length = Math.min(history.recent.length, 8);
    if (currentCandidate) {
      const next = nextViewMode(key, history.state, sample, station);
      if (next && next !== history.state) {
        history.state = next;
        history.current = row;
      }
    }
    return row;
  }

  markRead(key: string, row: ViewModeObservationRow): ViewModeObservationRow {
    const read = Object.freeze({ ...row, source: "station_read" as const });
    const history = this.cameras.get(key);
    if (history) {
      const index = history.recent.indexOf(row);
      if (index >= 0) history.recent[index] = read;
      if (history.current === row) history.current = read;
    }
    return read;
  }

  snapshot(key: string): ViewModeObservation {
    const history = this.cameras.get(key);
    return {
      current: history?.current ?? null,
      recent: history?.recent.slice() ?? [],
      nonNumericCount: history?.nonNumericCount ?? 0,
    };
  }

  resetWatermarks(stationSn: string): void {
    for (const history of this.cameras.values()) {
      if (history.state?.stationSn === stationSn && history.state.timed)
        history.state = { ...history.state, timed: undefined };
    }
  }

  retain(keys: ReadonlySet<string>): void {
    for (const key of this.cameras.keys()) if (!keys.has(key)) this.cameras.delete(key);
  }
}
