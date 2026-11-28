import { LiveHevcPoc } from "./live-hevc-poc.js";
import type { RtcLiveReorderMetric } from "./live-timing.js";

const MAX_HELD_FRAMES = 8;
const MAX_HELD_BYTES = 8 * 1024 * 1024;
const MAX_HOLD_MS = 500;

const DisableReason = { invalidHeader: 1, unsupportedPicture: 2, repeatedGaps: 3, unqualifiedCadence: 4 } as const;

interface ReorderOptions<T> {
  deliver: (frame: T) => void;
  rearm: () => void;
  record?: (metric: RtcLiveReorderMetric, value?: number) => void;
  now?: () => number;
}

/** Recover bounded POC inversions. Access units without pictures pass through even during a hold. */
export class RtcLiveReorder<T extends { data: Buffer; keyframe: boolean }> {
  private readonly parser = new LiveHevcPoc();
  private readonly held = new Map<number, T>();
  private readonly now: () => number;
  private readonly record: NonNullable<ReorderOptions<T>["record"]>;
  private timer?: ReturnType<typeof setTimeout>;
  private heldSince = 0;
  private heldBytes = 0;
  private expected = 1;
  private order?: { ppsId: number; modulus: number };
  private unitStep = false;
  private failedHolds = 0;
  private waitingForIdr = false;
  private disabled = false;
  private stopped = false;

  constructor(private readonly options: ReorderOptions<T>) {
    this.now = options.now ?? (() => performance.now());
    this.record = options.record ?? (() => {});
  }

  push(nals: readonly Buffer[], frame: T): void {
    if (this.stopped) return;
    if (this.timer && this.now() - this.heldSince >= MAX_HOLD_MS) this.failHold(true);
    if (this.disabled) {
      this.passThrough(frame);
      return;
    }
    const picture = this.parser.read(nals, this.order !== undefined);
    if (picture.kind === "invalid" || picture.kind === "unsupported") {
      if (this.order || frame.keyframe)
        this.disable(picture.kind === "invalid" ? DisableReason.invalidHeader : DisableReason.unsupportedPicture);
      this.passThrough(frame);
      return;
    }
    if (picture.kind === "idr") {
      if (this.held.size) this.failHold(false);
      if (this.disabled) {
        this.passThrough(frame);
        return;
      }
      if (!this.waitingForIdr) this.failedHolds = 0;
      const modulus = 2 ** picture.pocBits;
      if (this.order?.ppsId !== picture.ppsId || this.order.modulus !== modulus) this.unitStep = false;
      this.waitingForIdr = false;
      this.expected = 1;
      this.order = { ppsId: picture.ppsId, modulus };
      this.options.deliver(frame);
      return;
    }
    if (picture.kind !== "p" || !this.order) {
      this.options.deliver(frame);
      return;
    }
    if (this.waitingForIdr) {
      this.record("framesSkippedToResync");
      return;
    }
    const { modulus, ppsId } = this.order;
    if (picture.ppsId !== ppsId || 2 ** picture.pocBits !== modulus) {
      this.disable(DisableReason.unsupportedPicture);
      this.passThrough(frame);
      return;
    }
    const previous = this.expected - 1;
    const previousLsb = previous % modulus;
    let msb = previous - previousLsb;
    if (previousLsb - picture.lsb >= modulus / 2) msb += modulus;
    else if (picture.lsb - previousLsb > modulus / 2) msb -= modulus;
    const poc = msb + picture.lsb;
    if (poc < this.expected || this.held.has(poc)) {
      this.record("lateFramesDropped");
    } else if (poc - this.expected > MAX_HELD_FRAMES) {
      // Before POC 1 and 2 qualify the cadence, a far jump suggests a non-unit step: fall back, don't drop.
      if (!this.unitStep) this.failHold(false, frame);
      else this.record("outOfWindowFramesDropped");
    } else if (poc === this.expected) {
      this.expected++;
      this.options.deliver(frame);
      this.drain();
      if (this.expected >= 3) this.unitStep = true;
    } else {
      this.hold(poc, frame);
    }
  }

  stop(): void {
    this.stopped = true;
    this.clearHold();
  }

  private passThrough(frame: T): void {
    if (this.stopped) return;
    if (this.waitingForIdr && !frame.keyframe) {
      this.record("framesSkippedToResync");
      return;
    }
    this.waitingForIdr = false;
    this.options.deliver(frame);
  }

  /** Each POC in the eight-picture forward window occupies at most one slot. */
  private hold(poc: number, frame: T): void {
    if (this.heldBytes + frame.data.length > MAX_HELD_BYTES) {
      this.failHold(false, frame);
      return;
    }
    this.held.set(poc, frame);
    this.heldBytes += frame.data.length;
    this.record("maxHeldFrames", this.held.size);
    if (!this.timer) {
      this.heldSince = this.now();
      this.record("holdEvents");
      this.timer = setTimeout(() => this.failHold(true), MAX_HOLD_MS);
      this.timer.unref?.();
    }
  }

  private drain(): void {
    while (true) {
      const next = this.held.get(this.expected);
      if (!next) return;
      this.held.delete(this.expected++);
      this.heldBytes -= next.data.length;
      this.record("framesReordered");
      if (!this.held.size) {
        this.failedHolds = 0;
        this.clearHold();
      }
      this.options.deliver(next);
    }
  }

  private clearHold(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.record("maxHoldMs", Math.floor(this.now() - this.heldSince));
    }
    this.held.clear();
    this.heldBytes = 0;
  }

  /** A gap before the first contiguous POC 1 and 2 can be a legal cadence. */
  private failHold(timeout: boolean, overflow?: T): void {
    if (timeout) this.record("holdTimeouts");
    if (!this.unitStep) {
      this.disable(DisableReason.unqualifiedCadence);
      if (overflow) this.passThrough(overflow);
      return;
    }
    this.record("resyncs");
    this.record("framesSkippedToResync", this.held.size + Number(overflow !== undefined));
    this.clearHold();
    this.waitingForIdr = true;
    this.options.rearm();
    if (++this.failedHolds >= 2) this.disable(DisableReason.repeatedGaps);
  }

  /** Restore arrival-order forwarding if the profile cannot be qualified. */
  private disable(reason: number): void {
    this.disabled = true;
    this.record("holdDisabled");
    this.record("holdDisabledReason", reason);
    const held = [...this.held.values()];
    this.clearHold();
    for (const frame of held) {
      if (this.stopped) break;
      this.options.deliver(frame);
    }
  }
}
