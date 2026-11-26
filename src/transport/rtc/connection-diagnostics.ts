import type { RtcSessionCloseOrigin } from "./session.js";
import type { IceEstablishmentDiagnostics, IceEstablishmentRecorder } from "./ice-diagnostics.js";
import {
  diagnosticElapsedMs,
  diagnosticMonotonicTime,
  copySignalingBoundaryEvidence,
  hangupMessageEvidence,
  type RtcHangupSendOutcome,
  type RtcRemoteHangupEvidence,
  type RtcSignalingBoundaryEvidence,
  type SignalingBoundaryRecorder,
} from "./signaling-boundary-diagnostics.js";

import type { RtcInnerMessage } from "./signaling.js";

/** Observed milestones in one call attempt, in order of progress. */
const CONNECT_STAGES = [
  "unknown",
  "signing",
  "signaling_transport",
  "signaling_auth",
  "signaling_sent",
  "grant_received",
  "offer_received",
  "answer_sent",
  "ice_checking",
  "ice_connected",
  "peer_connected",
  "channel_open",
] as const;
export type RtcConnectStage = (typeof CONNECT_STAGES)[number];

/** Categories supported by signaling, peer, and local lifecycle observations. */
const CONNECT_FAILURE_CATEGORIES = [
  "signaling_rejected",
  "signaling_error",
  "signaling_closed",
  "grant_timeout",
  "offer_timeout",
  "socket_error",
  "peer_setup_error",
  "ice_failed",
  "peer_failed",
  "peer_closed",
  "remote_closed",
  "channel_error",
  "local_abort",
  "unknown",
] as const;
export type RtcConnectFailureCategory = (typeof CONNECT_FAILURE_CATEGORIES)[number];

export function finiteConnectFailure(value: RtcConnectFailureCategory | null): RtcConnectFailureCategory | null {
  return value !== null && CONNECT_FAILURE_CATEGORIES.includes(value) ? value : null;
}

export function finiteConnectStage(value: RtcConnectStage | null): RtcConnectStage | null {
  return value !== null && CONNECT_STAGES.includes(value) ? value : null;
}

/** Finite execution phases; no protocol payload or exception is retained. */
export type RtcConnectionStage =
  | "sign"
  | "signaling_transport"
  | "signaling_auth"
  | "call"
  | "grant"
  | "peer_init"
  | "offer"
  | "answer"
  | "command_channel"
  | "signaling"
  | "peer"
  | "call_retry";
export interface RtcConnectionStageEvent {
  stage: RtcConnectionStage;
  status: "started" | "succeeded" | "failed" | "observed";
  atMs: number | null;
}
export interface RtcConnectionStageEvidence {
  establishment?: IceEstablishmentDiagnostics;
  events: RtcConnectionStageEvent[];
  evicted: number;
  lastFailure: RtcConnectionStageEvent | null;
}

const STAGES: readonly RtcConnectionStage[] = [
  "sign",
  "signaling_transport",
  "signaling_auth",
  "call",
  "grant",
  "peer_init",
  "offer",
  "answer",
  "command_channel",
  "signaling",
  "peer",
  "call_retry",
];
const STATUSES: readonly RtcConnectionStageEvent["status"][] = ["started", "succeeded", "failed", "observed"];

/** Only the declared close-origin vocabulary survives an adapter read. */
export function connectionCloseOrigin(session: { readonly closeOrigin?: unknown }): RtcSessionCloseOrigin | null {
  try {
    const value = session.closeOrigin;
    return value === "local" ||
      value === "signaling_closed" ||
      value === "remote_hangup" ||
      value === "command_channel_closed" ||
      value === "peer_failed" ||
      value === "peer_closed" ||
      value === "grant_timeout" ||
      value === "offer_timeout"
      ? value
      : null;
  } catch {
    return null;
  }
}
export interface RtcConnectionRow {
  epoch: number;
  generation: number;
  role: "current" | "candidate";
  startedAtMs: number | null;
  endedAtMs: number | null;
  outcome: "opening" | "connected" | "connect_failed" | "connect_timeout" | "offer_timeout" | "closed_before_open";
  retirement: "closed" | "retired" | "router_reset" | null;
  closeOrigin: RtcSessionCloseOrigin | null;
  connectFailureCategory: RtcConnectFailureCategory | null;
  connectLastStage: RtcConnectStage | null;
  signalingBoundary: RtcSignalingBoundaryEvidence | null;
  stages: RtcConnectionStageEvidence | null;
}
export interface RtcConnectionDiagnostics {
  version: 1;
  incarnation: number;
  epoch: number;
  activeCap: 64;
  terminalCap: 32;
  eventCap: 32;
  activeCount: number;
  activeEvicted: number;
  terminalEvicted: number;
  active: RtcConnectionRow[];
  terminal: RtcConnectionRow[];
  failed: RtcFailedConnectionHistory;
}

const FAILED_CONNECTION_CAP = 32;
const STAGE_EVENT_CAP = 32;

/** Anonymous attempt identity shared by the primary and fallback candidate. */
export interface RenewalConnectionAttempt {
  originalSessionGeneration: number;
  attemptOrdinal: number;
  failureSequence: number | null;
}

export interface ConnectionFailureReference {
  sequence: number | null;
}

/**
 * A failed connection is identified by `(epoch, failureSequence)`, which matches a renewal row's
 * `(candidateConnectionEpoch, candidateConnectionFailureSequence)`. Its renewal reference uses
 * `(epoch, renewal.failureSequence)` to match `(ownerEpoch, sequence)` in renewal failure retention.
 * A `linked` row can outlive its target after eviction or a router reset. A join requires a
 * matching epoch and a retained renewal row with that sequence. `evictedFailures` counts the
 * discarded sequences in the current renewal epoch. In the reverse direction, sequences below
 * `oldestFailureSequence` have left the failed connection history.
 *
 * `unlinked` covers renewal candidates with no recorded renewal failure link, including attempts
 * still in flight, cancelled attempts, primary legs whose fallback succeeds, and attempts cut short
 * by an epoch change. Primary and fallback legs share `(epoch, originalSessionGeneration,
 * attemptOrdinal)`. A renewal row references only its final candidate.
 */
export interface RtcFailedConnectionRow extends RtcConnectionRow {
  outcome: "connect_failed" | "connect_timeout" | "offer_timeout" | "closed_before_open";
  retirement: NonNullable<RtcConnectionRow["retirement"]>;
  failureSequence: number;
  renewal: {
    originalSessionGeneration: number;
    attemptOrdinal: number;
    failureSequence: number | null;
  } | null;
  renewalLink: "linked" | "unlinked" | "not_renewal";
}

/**
 * Bounded history of connections retired before opening. Local cancellations and in-flight
 * connections retired by a router reset occupy slots. `retirement` and `closeOrigin` distinguish
 * those paths. The history survives router epoch changes.
 */
export interface RtcFailedConnectionHistory {
  cap: 32;
  eventCap: 64;
  retainedCount: number;
  totalRecorded: number;
  evicted: number;
  oldestFailureSequence: number | null;
  lastEviction: { failureSequence: number; endedAtMs: number | null; evictedAtMs: number | null } | null;
  recent: RtcFailedConnectionRow[];
}

/** Invalid clocks remain unknown and never affect operational execution. */
export function connectionDiagnosticTime(): number | null {
  try {
    const value = Date.now();
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

/** Fixed-storage stage evidence shared privately by a session and its router row. */
export class ConnectionStageRecorder {
  establishment?: IceEstablishmentRecorder;
  signaling?: SignalingBoundaryRecorder;
  hangup: RtcHangupSendOutcome | null = null;
  remoteHangup: RtcRemoteHangupEvidence | null = null;
  private signalingAuthenticatedAt: number | null = null;
  private lastAcceptedReauthAt: number | null = null;
  private lastAcceptedAuthResend = 0;
  private grantedAt: number | null = null;
  private commandChannelOpenedAt: number | null = null;
  failureCategory: RtcConnectFailureCategory | null = null;
  private progressIndex = 0;
  private readonly evidence: RtcConnectionStageEvidence = { events: [], evicted: 0, lastFailure: null };
  private readonly firstEvents: RtcConnectionStageEvent[] = [];
  private bringUpEvicted = 0;

  reach(stage: RtcConnectStage): void {
    this.progressIndex = Math.max(this.progressIndex, CONNECT_STAGES.indexOf(stage));
  }

  get lastStage(): RtcConnectStage {
    const peerStage = this.establishment?.connectStage ?? "unknown";
    return CONNECT_STAGES[Math.max(this.progressIndex, CONNECT_STAGES.indexOf(peerStage))]!;
  }

  readRemoteHangup(inner: RtcInnerMessage, channel: number, signMatches: boolean | null): RtcRemoteHangupEvidence {
    const at = diagnosticMonotonicTime();
    return {
      ...hangupMessageEvidence(inner, channel, signMatches),
      sinceGrantMs: diagnosticElapsedMs(this.grantedAt, at),
      sinceLastAcceptedReauthMs: diagnosticElapsedMs(this.lastAcceptedReauthAt, at),
      sinceSignalingAuthMs: diagnosticElapsedMs(this.signalingAuthenticatedAt, at),
      sinceCommandChannelOpenMs: diagnosticElapsedMs(this.commandChannelOpenedAt, at),
      signalingAuthResends: this.signaling?.authResends ?? null,
    };
  }

  signalingSnapshot(): RtcSignalingBoundaryEvidence {
    return (
      this.signaling?.snapshot(this.hangup, this.remoteHangup) ?? {
        sign: null,
        webSocket: null,
        hangup: this.hangup,
        remoteHangup: this.remoteHangup ? { ...this.remoteHangup } : null,
      }
    );
  }

  record(stage: RtcConnectionStage, status: RtcConnectionStageEvent["status"]): void {
    try {
      if (!STAGES.includes(stage) || !STATUSES.includes(status)) return;
      if (stage === "sign" && status === "started") this.reach("signing");
      if (stage === "signaling_transport" && status === "started") this.reach("signaling_transport");
      if (stage === "signaling_auth" && status === "started") this.reach("signaling_auth");
      if (stage === "call" && status === "succeeded") this.reach("signaling_sent");
      if (stage === "grant" && status === "observed") {
        this.reach("grant_received");
        this.grantedAt = diagnosticMonotonicTime();
      }
      if (stage === "answer" && status === "succeeded") this.reach("answer_sent");
      if (stage === "signaling_auth" && status === "succeeded") {
        const at = diagnosticMonotonicTime();
        const resends = this.signaling?.authResends ?? 0;
        if (this.signalingAuthenticatedAt === null) this.signalingAuthenticatedAt = at;
        else if (resends > this.lastAcceptedAuthResend) this.lastAcceptedReauthAt = at;
        this.lastAcceptedAuthResend = resends;
      }
      if (stage === "command_channel" && status === "observed") {
        this.reach("channel_open");
        this.commandChannelOpenedAt ??= diagnosticMonotonicTime();
      }
      if (stage === "call_retry" && status === "observed") {
        this.progressIndex = CONNECT_STAGES.indexOf("signaling_sent");
        this.establishment?.resetConnectProgress();
        this.grantedAt = null;
      }
      const event = { stage, status, atMs: connectionDiagnosticTime() };
      if (this.firstEvents.length < STAGE_EVENT_CAP) this.firstEvents.push(event);
      this.evidence.events.push(event);
      if (status === "failed") this.evidence.lastFailure = event;
      if (this.evidence.events.length > STAGE_EVENT_CAP) {
        this.evidence.events.shift();
        this.evidence.evicted = Math.min(Number.MAX_SAFE_INTEGER, this.evidence.evicted + 1);
        if (this.evidence.evicted > STAGE_EVENT_CAP)
          this.bringUpEvicted = Math.min(Number.MAX_SAFE_INTEGER, this.bringUpEvicted + 1);
      }
    } catch {}
  }

  /** Failed connections retain both ends of the timeline, with any omitted middle counted. */
  snapshot(bringUp = false): RtcConnectionStageEvidence {
    const events = bringUp
      ? [...this.firstEvents.slice(0, this.evidence.evicted), ...this.evidence.events]
      : this.evidence.events;
    return {
      ...(this.establishment ? { establishment: this.establishment.snapshot() } : {}),
      events: events.map((event) => ({ ...event })),
      evicted: bringUp ? this.bringUpEvicted : this.evidence.evicted,
      lastFailure: this.evidence.lastFailure ? { ...this.evidence.lastFailure } : null,
    };
  }
}

/** Internal row holds only finite evidence, never a session, identifier, callback or error. */
export interface ConnectionRecord extends Omit<RtcConnectionRow, "stages" | "signalingBoundary"> {
  stages: ConnectionStageRecorder | null;
  renewalAttempt: RenewalConnectionAttempt | null;
  failureReference: ConnectionFailureReference;
}

/** Bounded current and retired evidence; reset boundaries do not erase prior failures. */
export class ConnectionEvidenceRecorder {
  private readonly active = new Set<ConnectionRecord>();
  private readonly terminal: ConnectionRecord[] = [];
  private readonly failed: {
    row: Omit<RtcFailedConnectionRow, "renewal" | "renewalLink">;
    renewalAttempt: RenewalConnectionAttempt | null;
  }[] = [];
  private failedRecorded = 0;
  private failedEvicted = 0;
  private lastFailedEviction: RtcFailedConnectionHistory["lastEviction"] = null;
  private activeCount = 0;
  private activeEvicted = 0;
  private terminalEvicted = 0;

  start(
    epoch: number,
    generation: number,
    candidate: boolean,
    stages: ConnectionStageRecorder | null,
    renewalAttempt: RenewalConnectionAttempt | null = null,
  ): ConnectionRecord {
    const row: ConnectionRecord = {
      epoch,
      generation,
      role: candidate ? "candidate" : "current",
      startedAtMs: connectionDiagnosticTime(),
      endedAtMs: null,
      outcome: "opening",
      retirement: null,
      closeOrigin: null,
      connectFailureCategory: null,
      connectLastStage: null,
      stages,
      renewalAttempt,
      failureReference: { sequence: null },
    };
    try {
      this.activeCount = Math.min(Number.MAX_SAFE_INTEGER, this.activeCount + 1);
      this.active.add(row);
      if (this.active.size > 64) {
        this.active.delete(this.active.values().next().value!);
        this.activeEvicted = Math.min(Number.MAX_SAFE_INTEGER, this.activeEvicted + 1);
      }
    } catch {}
    return row;
  }

  retire(row: ConnectionRecord, retirement: NonNullable<RtcConnectionRow["retirement"]>, captureFailure = true): void {
    try {
      if (row.retirement !== null) return;
      row.retirement = retirement;
      row.endedAtMs = connectionDiagnosticTime();
      this.activeCount = Math.max(0, this.activeCount - 1);
      this.active.delete(row);
      this.terminal.push(row);
      if (this.terminal.length > 32) {
        this.terminal.shift();
        this.terminalEvicted = Math.min(Number.MAX_SAFE_INTEGER, this.terminalEvicted + 1);
      }
      if (captureFailure) this.captureFailure(row);
    } catch {}
  }

  /** Takes the failure snapshot once, after synchronous local close evidence is available. */
  captureFailure(record: ConnectionRecord): void {
    try {
      if (record.retirement === null || record.outcome === "connected" || record.failureReference.sequence !== null)
        return;
      const outcome =
        record.outcome === "opening"
          ? record.connectFailureCategory === null
            ? "closed_before_open"
            : "connect_failed"
          : record.outcome;
      const failureSequence = Math.min(Number.MAX_SAFE_INTEGER, this.failedRecorded + 1);
      const row = {
        ...this.copyRow(record, true),
        outcome,
        retirement: record.retirement,
        connectFailureCategory:
          outcome === "connect_timeout"
            ? record.connectFailureCategory
            : (finiteConnectFailure(record.connectFailureCategory ?? record.stages?.failureCategory ?? null) ??
              "unknown"),
        connectLastStage: record.connectLastStage ?? record.stages?.lastStage ?? null,
        failureSequence,
      };
      this.failed.push({ row, renewalAttempt: record.renewalAttempt });
      this.failedRecorded = failureSequence;
      record.failureReference.sequence = failureSequence;
      if (this.failed.length > FAILED_CONNECTION_CAP) {
        const { failureSequence, endedAtMs } = this.failed.shift()!.row;
        this.failedEvicted = Math.min(Number.MAX_SAFE_INTEGER, this.failedEvicted + 1);
        this.lastFailedEviction = { failureSequence, endedAtMs, evictedAtMs: connectionDiagnosticTime() };
      }
    } catch {}
  }

  private copyRow(record: ConnectionRecord, bringUp = false): RtcConnectionRow {
    const { stages, renewalAttempt: _attempt, failureReference: _reference, ...row } = record;
    return {
      ...row,
      stages: stages?.snapshot(bringUp) ?? null,
      signalingBoundary: copySignalingBoundaryEvidence(stages?.signalingSnapshot() ?? null),
    };
  }

  snapshot(incarnation: number, epoch: number): RtcConnectionDiagnostics {
    return {
      version: 1,
      incarnation,
      epoch,
      activeCap: 64,
      terminalCap: 32,
      eventCap: 32,
      activeCount: this.activeCount,
      activeEvicted: this.activeEvicted,
      terminalEvicted: this.terminalEvicted,
      active: [...this.active].map((row) => this.copyRow(row)),
      terminal: this.terminal.map((row) => this.copyRow(row)),
      failed: {
        cap: FAILED_CONNECTION_CAP,
        eventCap: 64,
        retainedCount: this.failed.length,
        totalRecorded: this.failedRecorded,
        evicted: this.failedEvicted,
        oldestFailureSequence: this.failed[0]?.row.failureSequence ?? null,
        lastEviction: this.lastFailedEviction ? { ...this.lastFailedEviction } : null,
        recent: this.failed.map(({ row, renewalAttempt }) => ({
          ...structuredClone(row),
          renewal: renewalAttempt ? { ...renewalAttempt } : null,
          renewalLink: renewalAttempt
            ? renewalAttempt.failureSequence === null
              ? "unlinked"
              : "linked"
            : row.role === "candidate"
              ? "unlinked"
              : "not_renewal",
        })),
      },
    };
  }
}
