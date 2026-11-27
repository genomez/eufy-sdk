import { performance } from "node:perf_hooks";

const LIMIT = 16;
const framingRejects = {
  portal_header: 0,
  portal_extent: 0,
  body_header: 0,
  body_extent: 0,
  codec: 0,
  annex_b: 0,
  parameter_sets: 0,
};
export type RtcLiveFramingReject = keyof typeof framingRejects;

export interface RtcLiveTiming {
  channel: number | null;
  startedAtMs: number;
  startSentMs: number | null;
  startResponseMs: number | null;
  firstPortalMediaMs: number | null;
  firstParsedVideoMs: number | null;
  firstUsableKeyframeMs: number | null;
  lastValidVideoMs: number | null;
  endedMs: number | null;
  framingRejects: Record<RtcLiveFramingReject, number>;
}

/** One interval per source, shared by all consumers of the station play slot. */
export class RtcLiveTimingRecorder {
  private readonly recent: { row: RtcLiveTiming; origin: number }[] = [];

  constructor(private readonly now = () => performance.now()) {}

  begin(channel: number) {
    const origin = this.now();
    const row: RtcLiveTiming = {
      channel: Number.isInteger(channel) && channel >= 0 && channel <= 255 ? channel : null,
      startedAtMs: Date.now(),
      startSentMs: null,
      startResponseMs: null,
      firstPortalMediaMs: null,
      firstParsedVideoMs: null,
      firstUsableKeyframeMs: null,
      lastValidVideoMs: null,
      endedMs: null,
      framingRejects: { ...framingRejects },
    };
    this.recent.push({ row, origin });
    if (this.recent.length > LIMIT) this.recent.shift();
    const offset = () => Math.floor(this.now() - origin);
    return {
      offset,
      startSent: (at: number) => (row.startSentMs ??= at),
      startResponse: () => (row.startResponseMs ??= offset()),
      portalMedia: () => (row.firstPortalMediaMs ??= offset()),
      parsedVideo: () => (row.firstParsedVideoMs ??= offset()),
      validVideo: (keyframe: boolean) => {
        const at = offset();
        row.lastValidVideoMs = at;
        if (keyframe) row.firstUsableKeyframeMs ??= at;
      },
      reject: (reason: RtcLiveFramingReject) => {
        row.framingRejects[reason] = Math.min(Number.MAX_SAFE_INTEGER, row.framingRejects[reason] + 1);
      },
      end: () => (row.endedMs ??= offset()),
    };
  }

  snapshot() {
    const now = this.now();
    return {
      limit: LIMIT,
      recent: this.recent.map(({ row, origin }) => ({
        ...row,
        lastValidVideoAgeMs: row.lastValidVideoMs === null ? null : Math.floor(now - origin) - row.lastValidVideoMs,
        framingRejects: { ...row.framingRejects },
      })),
    };
  }
}
