export type ViewModeSource = "cloud_param" | "periodic_1103" | "station_information" | "timed_station_row" | "station_read";

export interface ViewModeSample {
  readonly value: number;
  readonly source: ViewModeSource;
  readonly receivedAtMs: number;
  readonly producerTimeMs: number | null;
}

export interface ViewModeObservation {
  current: ViewModeSample | null;
  recent: readonly ViewModeSample[];
}

export interface ViewModeRead {
  readBack: ViewModeSample | null;
  notificationCorrelation: "temporal-only";
}

export interface ViewModeWrite {
  acknowledged: boolean;
  resultCode: number | null;
  latencyMs: number | null;
  readBack: ViewModeSample | null;
  readStatus: "matched" | "different" | "missing" | "unavailable" | "not_attempted";
  notificationCorrelation: "temporal-only" | null;
}

export class ViewModeProbeError extends Error {
  override readonly name = "ViewModeProbeError";
  constructor(readonly reason: "unknown_camera" | "unsupported_target" | "ambiguous_target" | "station_busy", message: string) {
    super(message);
  }
}

export function viewModeSample(
  raw: unknown,
  source: ViewModeSource,
  receivedAtMs: number,
  producerSeconds: unknown,
): ViewModeSample | undefined {
  if (typeof raw !== "number" && (typeof raw !== "string" || !/^-?\d+$/.test(raw.trim()))) return;
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) return;
  const seconds =
    typeof producerSeconds === "string" && /^\d+$/.test(producerSeconds) ? Number(producerSeconds) : producerSeconds;
  const producerTimeMs = typeof seconds === "number" && seconds > 0 && Number.isSafeInteger(seconds * 1000)
    ? seconds * 1000
    : null;
  return Object.freeze({ value, source, receivedAtMs, producerTimeMs });
}

interface ViewModeHistory {
  current: ViewModeSample | null;
  recent: ViewModeSample[];
  lastTimedStation: number;
}

/** Raw probe observations are independent of the model's projected properties. */
export class ViewModeObservations {
  private readonly cameras = new Map<string, ViewModeHistory>();

  record(key: string, sample: ViewModeSample, replace?: ViewModeSample): void {
    let history = this.cameras.get(key);
    if (!history) this.cameras.set(key, (history = { current: null, recent: [], lastTimedStation: 0 }));
    const index = replace ? history.recent.indexOf(replace) : -1;
    if (index !== -1) {
      history.recent[index] = sample;
      if (history.current === replace) history.current = sample;
      return;
    }
    // A busy hub may have already rotated the read's frame out of the history.
    if (replace) return;
    history.recent.unshift(sample);
    history.recent.length = Math.min(history.recent.length, 8);
    const current = history.current;
    const cloud = sample.source === "cloud_param";
    if (cloud && current && current.source !== "cloud_param") return;
    if (!cloud && sample.producerTimeMs !== null) {
      if (sample.producerTimeMs < history.lastTimedStation) return;
      history.lastTimedStation = sample.producerTimeMs;
    }
    history.current = sample;
  }

  snapshot(key: string): ViewModeObservation {
    const history = this.cameras.get(key);
    return { current: history?.current ?? null, recent: history?.recent.slice() ?? [] };
  }

  retain(keys: ReadonlySet<string>): void {
    for (const key of this.cameras.keys()) if (!keys.has(key)) this.cameras.delete(key);
  }
}
