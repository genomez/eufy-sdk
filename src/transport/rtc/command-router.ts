/** Modified for genomez S1 experimental source preview, 2026-10-17. */
/**
 * RTC command router — drives a **HomeBase Professional S1 (T9000)** over the portal's WebRTC data
 * channel instead of P2P.
 *
 * The T9000 has no reachable P2P endpoint (every `device.set` over P2P times out), but it accepts the
 * app/portal's control channel: sign → WS join → scall → SDP answer → ICE → DTLS → SCTP data channels,
 * with commands riding `WebrtcDataChannel` as portal packets (see `portal-packet.ts`).
 *
 * ⚠️ ICE policy MUST be `relay` (or `all` with the relay reachable): the hub completes DTLS **only
 * through TURN**. On a host-only pair ICE connects and the DTLS handshake times out, every time
 * (measured on firmware 4.4.0.4, 2026-09-25 — a full night of negatives that all traced back to a
 * host-only default). The relay is granted by the hub itself in the scall `status:100` reply.
 *
 * `set-payload` intents use the `1350` envelope with `{account_id, cmd, mValue3, payload}`.
 * `set-json` intents use the `1700` envelope with `{account_id, cmd, commandType, data}`.
 * Station commands use channel `255`; attached-device commands preserve their device channel while
 * sharing the parent station's connection and member identity. Direct binary scalars, channel-less
 * station scalars, bare JSON and exact UTF-8 text use their own outer command ids.
 *
 * One session per station, reused across commands and closed after {@link RtcCommandRouterDeps.idleCloseMs}
 * of inactivity. Sends on a session are serialised. An ACK must arrive on the command link with the
 * response flag, expected outer command, channel and matching request segment. A control-payload
 * request may instead complete on its correlated JSON result: notify link, notify envelope, inner
 * command, channel and segment must all match. Receipt does not establish physical movement.
 * A capability-declared passive write may request one information read on a report or missing ACK;
 * the injected decoder confirms its expected value within the original command deadline.
 */
import {
  CommandEvidenceRecorder,
  RtcCommandRejection,
  commandHeaderSample,
  commandOutcome,
  type CommandEvidence,
  type CommandTargetContext,
  type PostTimeoutStatus,
} from "./command-diagnostics.js";
import { observeTimedOutCommand, selectedTransportSnapshot } from "./command-transport-evidence.js";
import {
  ConnectionEvidenceRecorder,
  ConnectionStageRecorder,
  connectionCloseOrigin,
  connectionDiagnosticTime,
  finiteConnectFailure,
  type ConnectionFailureReference,
  type ConnectionRecord,
  type RenewalConnectionAttempt,
} from "./connection-diagnostics.js";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { projectPersonCrop, type RecentPersonCropOptions, type RecentPersonCropResult } from "./recent-person-crops.js";
import {
  projectPersonRosterRow,
  type StationPersonRosterOptions,
  type StationPersonRosterResult,
} from "./station-person-roster.js";
import { performance } from "node:perf_hooks";
import { StationWorkScheduler, StationWorkError, type StationWorkDiagnostics } from "./station-work-scheduler.js";
import {
  commandObservation,
  type CommandExecutionContext,
  type CommandReceipt,
  type CommandStatus,
  type Command,
} from "../../core/contracts.js";
import type { EufyDevice } from "../../core/types.js";
import type { Logger } from "../../core/logger.js";
import { RtcSession, type RtcSessionOptions } from "./session.js";
import { PORTAL_KEEPALIVE } from "./portal-keepalive.js";
import {
  buildPortalPacket,
  parsePortalPacket,
  PortalLinkType,
  SegmentCounter,
  type PortalResponse,
} from "./portal-packet.js";
import {
  copyRenewalEvidence,
  renewalFailure,
  retainedRenewalFailure,
  type RenewalEvidence,
  type RenewalPhase,
  type RenewalFailure,
  type RenewalFailureRetention,
  type RtcOwnerSessionEnd,
  type RtcOwnerSessionEndCause,
  type RtcOwnerSessionEndDiagnostics,
} from "./renewal-diagnostics.js";
import { markRetiredInformationRead, markRenewalInformationRead } from "./retired-information-read.js";
import { connectionDeadline, OfferWaitTimeout, type OfferWaitEvidence } from "./connection-deadline.js";
import { informationPayload, wrappedInformationPayload } from "./camera-info.js";
import { RtcLive, type RtcLiveConsumer } from "./live.js";
import { RtcLiveTimingRecorder } from "./live-timing.js";
import { openReadableFromConsumer } from "../p2p/readable-egress.js";
import type { Consumer } from "../p2p/shared-live-source.js";
import { rtcSnapshot } from "./snapshot.js";
import type { FfmpegLevel } from "../ffmpeg.js";
import type { MediaProvider, LiveStreamConsumer } from "../../core/contracts.js";

import { buildRtcControlPacket, rtcCommandIds, rtcCommandRoutable } from "./control-command.js";
import { isViewModeValueForModel, isViewModeWriteTarget, VIEW_MODE_PARAM } from "./view-mode-command.js";
import { PORTAL_STATION_CHANNEL } from "./commands.js";
import { collectStorageCandidate } from "./storage-candidate.js";
import {
  collectThumbnail,
  selectThumbnail,
  thumbnailShapes,
  type ThumbnailShapes,
  type EventThumbnailReceipt,
  type ThumbnailImageResult,
} from "./event-thumb-candidate.js";
import {
  collectEventTableCandidate,
  eventRowKeyShape,
  type EventTableReceipt,
  type EventTableName,
} from "./event-table-candidate.js";
import { eventRowCodes } from "./event-row-codes.js";
import {
  EventPlaybackCandidate,
  PLAYBACK_ADMISSION_GATES,
  reservePlaybackSelectors,
  selectPlayback,
  type PlaybackReceipt,
  type PlaybackAdmissionGate,
} from "./event-playback-candidate.js";
import { PlaybackIngress } from "./playback-ingress.js";
import { downloadCaptureMs } from "./event-download-experiment.js";
import {
  CATALOG_QUERY_COUNT,
  CATALOG_QUERY_COUNT_MAX,
  CATALOG_MIN_ATTEMPT_MS,
  CATALOG_TIMEOUT_MS,
  COVER_START_GAP_MS,
  OWNER_OBSERVE_MS,
  READ_QUIET_MS,
  RENEWAL_RESERVE_MS,
  normalizeRecordingRows,
  recordingAccountNamespace,
  verifyRecordingSelector,
  verifyPlaybackSelector,
  type InternalPlaybackSelector,
  recordingPacing,
  type RecordingPacing,
  type RecordingPolicy,
  type RecordingReadScope,
  type RecordingReadOptions,
  type CatalogReadResult,
  type CoverReadResult,
  type InternalCoverSelector,
  type RecordingReadFailure,
  type RecordingReadReason,
} from "./recordings.js";
import {
  InformationReadEvidence,
  informationReadFailure,
  informationReadSources,
  type InformationOperationEvidence,
  type InformationExchangeOutcome,
  type InformationReadProvenance,
  type InformationReadSource,
  type RtcReadDiagnostics,
} from "./read-diagnostics.js";

/** The control envelope carrying an opaque commandType and data object. */
const PORTAL_CMD_CONTROL_PAYLOAD = 1700;

/** The envelope carrying a control command's correlated JSON result. */
const PORTAL_CMD_NOTIFY_PAYLOAD = 1351;

/** Renewal busy cooldowns wait 60, 120, 240, then at most 300 seconds. */
export const RTC_BUSY_RENEWAL_COOLDOWN_MS = 60_000;
export const RTC_BUSY_RENEWAL_MAX_COOLDOWN_MS = 300_000;

/** Minimum start-to-start interval for a retry of a pre-open transport failure. */
const RENEWAL_RETRY_MS = 30_000;
/** Minimum quiet time after a pre-open transport failure. */
const RENEWAL_TRANSPORT_RETRY_QUIET_MS = 15_000;
/** Maximum proactive attempts per owner, including the initial attempt. */
const RENEWAL_MAX_ATTEMPTS = 9;
/** Do not start retries at this age, leaving room for the full replacement deadline. */
const RENEWAL_RETRY_CUTOFF_MS = 560_000;

export interface RtcIdentity {
  authToken: string;
  userId: string;
  /** The cloud `user_id` the gtoken derives from (falls back to `userId`). */
  accountUserId?: string;
  /** The `gtoken` header value, when the caller already derives it (same as its HTTP calls). */
  gtoken?: string;
}

export interface RtcCommandRouterDeps {
  /** Schema admission injected by the facade; string-valued slots cannot accept binary scalar bodies. */
  scalarParamAllowed?: (param: number) => boolean;
  /** Verified target and channel ownership for ordinary int-plus-string control. */
  intStringTargetAllowed?: (device: EufyDevice, station: EufyDevice, channel: number) => boolean;
  channelPayloadTargetAllowed?: (device: EufyDevice, station: EufyDevice, channel: number, cmd: number) => boolean;
  recordings?: RecordingPolicy;
  /** Cache-only lifecycle, correction and topology checks, repeated before send and commit. */
  recordingsAllowed?: (scope: RecordingReadScope) => boolean;
  recordingsTopology?: () => unknown;
  /** The logged-in session's credentials; `undefined` while logged out. */
  identity: () => RtcIdentity | undefined;
  /** The mega shard the account signs on (`"ie-pr"`, `"eu-pr"`, `"us-pr"`) — picks the smart host. */
  shard: () => string;
  /** ISO country sent on the sign request (default `US`). */
  country?: string;
  /** The acting account name commands attribute themselves to (`user_name`). */
  accountName: () => string;
  /** Resolve a device record by serial (model, adminUserId, stationSn). */
  findDevice: (sn: string) => EufyDevice | undefined;
  logger?: Logger;
  /** `relay` (default) or `all`. Never `host-only` — see the module doc. */
  icePolicy?: "relay" | "all";
  icePolicyAtSessionCreation?: () => "relay" | "all" | undefined;
  /** Information/ordinary-command ACK timeout and passive fallback-read trigger (default 8 s). */
  ackTimeoutMs?: number;
  /** Passive command ACK acceptance window, independent of information reads (default 12 s). */
  commandAckTimeoutMs?: number;
  /** Whole command deadline, including session acquisition, queueing and ACK (default 20 s; maximum 60 s). */
  commandTimeoutMs?: number;
  /**
   * How long to wait for the session to come up (default 12 s). A healthy hub answers in ~2 s; the
   * default sits under the ~15 s timeout a typical host applies to a service call, so a hub outage
   * surfaces as this router's own error rather than the caller's timeout.
   */
  connectTimeoutMs?: number;
  /** Remote SDP offer deadline after grant. Defaults to 0 ms (disabled). */
  offerWaitMs?: number;
  /** Maximum call retries during session setup (the session default is preserved when omitted). */
  maxCallRetries?: number;
  /** Close an idle station session after this long (default 60 s). */
  idleCloseMs?: number;
  /** Optional proactive replacement age with bounded health-gated retries. Zero disables replacement (default). */
  sessionRefreshMs?: number;
  recordingTimeZone?: string;
  /** Raw command-session keepalive interval; zero or omitted disables it (default), otherwise 1–120 seconds. */
  commandKeepaliveMs?: number;
  onError?: (e: Error) => void;
  /** Passive command evidence; callbacks never participate in transport admission. */
  observeCommand?: (device: string) =>
    | {
        sent: () => void;
        response: (receipt: CommandReceipt) => void;
        finish: (receipt: CommandReceipt) => void;
      }
    | undefined;
  /** Current command-session transport, separate from any attached device. */
  onTransport?: (station: string, state: "connected" | "disconnected") => void;
  /** New decoded live-source media, before consumer buffering. */
  observeLiveMedia?: (device: string) => (() => void) | undefined;
  /** Validated inbound frames from the current station session. */
  onFrame?: (
    stationSn: string,
    frame: PortalResponse,
    identity: {
      sessionGeneration: number;
      sequence: number;
      receivedAtMonotonicMs: number;
      readGeneration?: number;
      readIssuedAtMonotonicMs?: number;
    },
  ) => void;
  /** Current command-session lifecycle, separate from runtime teardown. */
  onSessionClosed?: (stationSn: string) => void;
  onSessionReplaced?: (stationSn: string) => void;
  onSessionConnected?: (stationSn: string) => void;
  /** Injected report recognizer requests one information read for the targeted command. */
  requestsCommandReadback?: (stationSn: string, deviceSn: string, command: Command, frame: PortalResponse) => boolean;
  /** Injected state decoder confirms only the information read's target parameter. */
  confirmsCommand?: (stationSn: string, deviceSn: string, command: Command, frame: PortalResponse) => boolean;
  /** ffmpeg for the live still (default `ffmpeg` on PATH). */
  ffmpegPath?: string;
  ffmpegLogLevel?: FfmpegLevel;
  /** Session factory (tests inject a fake). */
  createSession?: (opts: RtcSessionOptions) => RtcSession;
}

interface StationSession {
  playbackRecoveryBlocked?: boolean;
  icePolicy: "relay" | "all";
  relayFallback?: StationSession;
  playbackSelectors: Set<number>;
  playbackObservation?: PlaybackIngress;
  storageCandidateOwner: { identity: RtcIdentity; accountId: string; model: string | undefined };
  session: RtcSession;
  connectionRecord: ConnectionRecord;
  localClosing?: boolean;
  localOpenedAtMs?: number | null;
  wasCommandOwner?: boolean;
  failedRenewals?: number;
  generation: number;
  lastInformationReceivedAtMs?: number;
  liveTarget?: string;
  liveTargetAmbiguous?: boolean;
  seg: SegmentCounter;
  ready: Promise<void>;
  /** Serialises command and information exchanges on the shared station session. */
  scheduler: StationWorkScheduler;
  pendingExchanges: number;
  idle?: ReturnType<typeof setTimeout>;
  /** Holders (a live view) that keep the session from idle-closing. */
  leases: number;
  /** A failed information exchange prevents another temporal-only read on this generation. */
  informationTainted?: boolean;
  connectedAtMs?: number;
  connectedAtMonotonicMs?: number;
  /** Finite event category; the original Error is never retained. */
  lastSessionError?: RenewalFailure;
  /** A later signaling error does not erase an observed busy reply. */
  busySessionError?: boolean;
  /** A non-busy event prevents a later busy event from hiding a mixed failure. */
  nonBusySessionError?: boolean;
  refreshTimer?: ReturnType<typeof setTimeout>;
  /** Deadline captured when the current renewal timer is armed. */
  refreshDueMonotonicMs?: number;
  keepalive?: {
    timer: ReturnType<typeof setInterval>;
    earlyTimer?: ReturnType<typeof setTimeout>;
    onEcho: () => void;
  };
  refreshPending?: boolean;
  refreshAttempts?: number;
  /** Completed attempts before this cycle; diagnostic ordinals remain generation-wide. */
  refreshCycleStart?: number;
  refreshBusyCooldownMs?: number;
  /** A retry deadline and the failure boundary for a fresh read on the original session. */
  refreshRetry?: { dueAtMonotonicMs: number; failedAtMonotonicMs: number; busyCooldown: boolean; userId?: string };
  /** Successful complete read on this generation; ACK alone is insufficient. */
  lastInformationRead?: {
    startedAtMs: number;
    finishedAtMs: number;
    startedAtMonotonicMs: number;
    finishedAtMonotonicMs: number;
  };
  replacement?: { controller: AbortController; candidate?: StationSession; settled: Promise<void> };
  /** Set only immediately before locally retiring a healthy owner after verified adoption. */
  renewalSuccessorGeneration?: number;
  idleWaiters: Set<() => void>;
  diagnosticRetirement: Set<(reason: PostTimeoutStatus) => void>;
  detach: () => void;
}

/** Count-only command-session keepalive evidence; zero means no echo has been observed. */
export interface RtcKeepaliveDiagnostics {
  enabled: boolean;
  sent: number;
  echoed: number;
  missedEchoDrops: number;
  sendFailureDrops: number;
  lastEchoAtMs: number;
}

/** Finite observations of proactive station-session replacements. */
export interface RtcSessionRefreshDiagnostics {
  attempts: number;
  successes: number;
  failures: number;
  deferred: number;
  lastStartedAtMs: number | null;
  lastFinishedAtMs: number | null;
  lastSessionAgeMs: number | null;
  lastOutcome: "success" | "failed" | "cancelled" | null;
  lastAttempt: RenewalEvidence | null;
  lastFailure: RenewalEvidence | null;
  /** Completed attempts in chronological order, retaining at most 32 detached rows. */
  recent: RenewalEvidence[];
  evicted: number;
  /** Versioned failure-only evidence; absent when ownership counters are unavailable. */
  failureRetention?: RenewalFailureRetention;
}

interface LiveSlot {
  sn: string;
  ready: Promise<RtcLive>;
  controller: AbortController;
  pending: number;
  attached: boolean;
  release?: () => void;
  live?: RtcLive;
}

/** Bounds the complete information read, including connection and queue waiting. */
export interface InformationRefreshOptions {
  signal?: AbortSignal;
  /** Local diagnostics for this caller. */
  source?: InformationReadSource;
  /** Wait within the read deadline for an already running renewal before acquiring a lease. */
  waitForRenewal?: boolean;
  priority?: "late-check" | "report" | "routine";
  notBeforeMonotonicMs?: number;
  /** Positive integer milliseconds, at most 60 seconds; defaults to 15 seconds. */
  timeoutMs?: number;
}

/** An accepted request followed or preceded by a notification in the same read window. */
export interface InformationRefreshResult {
  frame: PortalResponse;
  notificationCorrelation: "temporal-only";
  sentAtMs?: number;
  sentAtMonotonicMs?: number;
  completedAtMonotonicMs?: number;
  sessionGeneration?: number;
  currentAtArrival?: boolean;
  attempt?: number;
  acquisitionId?: number;
  receivedSequence?: number;
  informationReceivedAtMs?: number;
}

/** Await work without retaining an abort listener after either side settles. */
function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const aborted = () => {
      signal.removeEventListener("abort", aborted);
      reject(signal.reason ?? new Error("RTC operation aborted"));
    };
    signal.addEventListener("abort", aborted, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", aborted);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", aborted);
        reject(error);
      },
    );
    if (signal.aborted) aborted();
  });
}

/** Anonymous process-local ordinal; never derived from connection or account data. */
let nextRefreshOwnerIncarnation = 0;

/** Ordered rotation shared across routers and replacement sessions, with three attempts per table. */
const EVENT_PERSON_PROBE_TABLES = ["person_basic_info", "record_crop_picture_info"] as const;
type EventPersonProbeTable = (typeof EVENT_PERSON_PROBE_TABLES)[number];
const eventPersonProbeAttempts: Record<EventPersonProbeTable, number> = {
  person_basic_info: 0,
  record_crop_picture_info: 0,
};
/** Per-table row limits halve after receive rejection, with a minimum of five rows. */
const eventPersonProbeRowCounts: Record<EventPersonProbeTable, number> = {
  person_basic_info: 100,
  record_crop_picture_info: 20,
};
let nextEventPersonProbeTable = 0;

/** Eligibility and each skip reason are logged at most once across routers for the process. */
const loggedEventPersonProbeStates = new Set<string>();

/** Process-wide diagnostic counters; summaries are emitted on changed activity at most hourly. */
const eventPersonProbeCounts = {
  disabled: 0,
  attempt_cap: 0,
  owner_changed: 0,
  session_already_probed: 0,
  no_event_rows: 0,
  refunded: 0,
};
let eventPersonProbeSummaryAt: number | undefined;
/** Counts attempted outcome writes so an unwritable destination cannot replenish the volume budget. */
let eventPersonProbeRefundedLines = 0;

type EventPersonProbeRefusal =
  | "aborted"
  | "no_session"
  | "disconnected"
  | "not_connected_yet"
  | "information_tainted"
  | "leases"
  | "pending_exchanges"
  | "scheduler_busy"
  | "replacement"
  | "refresh_pending"
  | "live_view"
  | "event_table_probe"
  | "playback_probe"
  | "reply_table_full"
  | "owner_not_continuous"
  | "renewal_soon"
  | "run_gate";

interface RecordingAttemptBudget {
  catalog?: number;
  coverFinished?: number;
  covers: number[];
  nextBefore?: number | null;
  tableFinished?: number;
  finished?: number;
  lastWasCover?: boolean;
}

export class RtcCommandRouter {
  private recordingPacing = recordingPacing({});
  private readonly informationOwners = new WeakMap<InformationRefreshResult, StationSession>();
  private readonly shadowReads = new WeakMap<
    StationSession,
    {
      readGeneration: number;
      readIssuedAtMonotonicMs: number;
      receive: (
        frame: PortalResponse | undefined,
        linkType: number,
        receivedAtMs: number,
        currentAtArrival: boolean,
        sequence?: number,
      ) => void;
    }
  >();
  private readonly informationReceiptTimes = new WeakMap<object, number>();
  private readonly recordingReads = new Map<string, AbortController>();
  /** Distinct event-table row shapes already logged; bounded so a long run logs at most a few lines. */
  private readonly loggedEventRowShapes = new Set<string>();
  private readonly eventPersonProbeSessions = new WeakSet<RtcSession>();
  private readonly eventPersonProbes = new Map<string, { controller: AbortController; finished: Promise<void> }>();

  /** Opt-in with EUFY_EVENT_PERSON_PROBE=1: one bounded 2-second read per session, three attempts per table per process. */
  private probeEventPersons(stationSn: string, owner: StationSession): void {
    const table = EVENT_PERSON_PROBE_TABLES.map(
      (_, offset) =>
        EVENT_PERSON_PROBE_TABLES[(nextEventPersonProbeTable + offset) % EVENT_PERSON_PROBE_TABLES.length]!,
    ).find((table) => eventPersonProbeAttempts[table] < 3);
    const reason =
      process.env.EUFY_EVENT_PERSON_PROBE !== "1"
        ? "disabled"
        : table === undefined
          ? "attempt_cap"
          : this.sessions.get(stationSn) !== owner
            ? "owner_changed"
            : this.eventPersonProbeSessions.has(owner.session)
              ? "session_already_probed"
              : undefined;
    if (reason) {
      this.countEventPersonProbe(reason);
      this.logEventPersonProbeOnce(`skipped reason=${reason}`);
      return;
    }
    if (table === undefined) return;
    this.logEventPersonProbeOnce("eligible");
    this.eventPersonProbeSessions.add(owner.session);
    const attempt = ++eventPersonProbeAttempts[table];
    const count = eventPersonProbeRowCounts[table];
    nextEventPersonProbeTable = (EVENT_PERSON_PROBE_TABLES.indexOf(table) + 1) % EVENT_PERSON_PROBE_TABLES.length;
    /** Refused or pre-empted probes return their attempt and session mark for later idle admission. */
    const refund = () => {
      eventPersonProbeAttempts[table] = Math.max(0, eventPersonProbeAttempts[table] - 1);
      this.eventPersonProbeSessions.delete(owner.session);
    };
    void this.readEventCandidate(stationSn, { timeoutMs: 2000, queryCount: count }, undefined, table).then(
      (receipt) => {
        if (receipt.outcome === "receive_rejected")
          eventPersonProbeRowCounts[table] = Math.max(5, Math.floor(eventPersonProbeRowCounts[table] / 2));
        const refunded = receipt.outcome === "busy/not_admitted" || receipt.outcome === "abandoned";
        if (refunded) {
          refund();
          this.countEventPersonProbe("refunded");
          if (eventPersonProbeRefundedLines >= 50) {
            this.logEventPersonProbeOnce("refunded_lines_suppressed after=50");
            return;
          }
          eventPersonProbeRefundedLines++;
        }
        this.logEventPersonDiagnostic(
          `table=${table} outcome=${receipt.outcome}${receipt.refusal ? ` refusal=${receipt.refusal}` : ""} elapsedMs=${receipt.elapsedMs} rows=${receipt.rowCount} resultCode=${receipt.resultCode} compressedBytes=${receipt.compressedBytes} decompressedBytes=${receipt.decompressedBytes} count=${count} ownerContinuous=${receipt.ownerContinuous} generationContinuous=${receipt.generationContinuous} refunded=${refunded} attempt=${attempt}/3`,
        );
      },
      (error: unknown) => {
        let errorName = "Unknown";
        try {
          const name = error == null ? "Unknown" : error.constructor.name;
          if (/^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(name)) errorName = name;
        } catch {}
        this.logEventPersonDiagnostic(
          `table=${table} outcome=error errorName=${errorName} count=${count} attempt=${attempt}/3`,
        );
      },
    );
  }

  /** Fixed probe states have process-wide deduplication after a successful write. */
  private logEventPersonProbeOnce(state: string): void {
    if (loggedEventPersonProbeStates.has(state)) return;
    if (this.logEventPersonDiagnostic(state)) loggedEventPersonProbeStates.add(state);
  }

  /** Changed counters are reported opportunistically without a timer or work on quiet reads. */
  private countEventPersonProbe(reason: keyof typeof eventPersonProbeCounts): void {
    eventPersonProbeCounts[reason]++;
    const now = performance.now();
    if (eventPersonProbeSummaryAt !== undefined && now - eventPersonProbeSummaryAt < 3_600_000) return;
    if (
      this.logEventPersonDiagnostic(
        `skip_counts disabled=${eventPersonProbeCounts.disabled} attempt_cap=${eventPersonProbeCounts.attempt_cap} owner_changed=${eventPersonProbeCounts.owner_changed} session_already_probed=${eventPersonProbeCounts.session_already_probed} no_event_rows=${eventPersonProbeCounts.no_event_rows} refunded=${eventPersonProbeCounts.refunded}`,
      )
    )
      eventPersonProbeSummaryAt = now;
  }

  /** Abort optional person diagnostics and expose lease cleanup before foreground admission. */
  private preemptEventPersonProbe(stationSn: string): Promise<void> | undefined {
    const probe = this.eventPersonProbes.get(stationSn);
    probe?.controller.abort();
    return probe?.finished;
  }

  /** Only a row count and value-free schema are appended; filesystem failure is isolated from the read. */
  private logEventPersonKeys(table: EventPersonProbeTable, rows: readonly unknown[]): void {
    try {
      this.logEventPersonDiagnostic(`table=${table} row keys ${eventRowKeyShape(rows, true)}`);
    } catch {}
  }

  /** EUFY_EVENT_DIAGNOSTICS=1 enables timestamped person-table diagnostics; filesystem failures are isolated. */
  private logEventPersonDiagnostic(line: string): boolean {
    if (process.env.EUFY_EVENT_DIAGNOSTICS !== "1") return false;
    try {
      appendFileSync(
        process.env.EUFY_EVENT_ROW_KEYS_FILE ?? "/tmp/eufy-event-row-keys.log",
        `${new Date().toISOString()} [rtc] person_probe ${line}\n`,
        { mode: 0o600 },
      );
      return true;
    } catch {
      return false;
    }
  }

  /** EUFY_EVENT_DIAGNOSTICS=1 enables row-shape and event-code diagnostics; both are off by default. */
  private logEventRowKeys(rows: readonly unknown[]): void {
    if (process.env.EUFY_EVENT_DIAGNOSTICS !== "1") return;
    if (this.loggedEventRowShapes.size >= 4) return;
    try {
      const shape = eventRowKeyShape(rows);
      // Dedupe on the set of names only, so type/count variation cannot use up the four lines.
      const names = new Set(
        shape
          .replace(/^rows=\d+ /, "")
          .split(" ")
          .map((entry) => entry.replace(/x\d+$/, "").replace(/:[a-z]+$/, "")),
      );
      const key = [...names].sort().join(" ");
      if (this.loggedEventRowShapes.has(key)) return;
      this.loggedEventRowShapes.add(key);
      const line = `[rtc] event table row keys ${shape}`;
      const info = this.deps.logger?.info?.bind(this.deps.logger) ?? console.info;
      info(line);
      appendFileSync(
        process.env.EUFY_EVENT_ROW_KEYS_FILE ?? "/tmp/eufy-event-row-keys.log",
        `${new Date().toISOString()} ${line}\n`,
        { mode: 0o600 },
      );
    } catch {
      // Diagnostics never affect the catalog read.
    }
  }
  private readonly recordingAttempts = new Map<string, RecordingAttemptBudget>();
  private readonly recordingDemandAt = new Map<string, number>();
  private readonly connectionEvidence = new ConnectionEvidenceRecorder();
  private readonly eventTableProbes = new Map<string, AbortController>();
  private readonly playbackProbes = new Map<
    string,
    { controller: AbortController; candidate: EventPlaybackCandidate; finished?: Promise<void> }
  >();
  private readonly playbackHolds = new Map<
    string,
    {
      settled: Promise<{ reconnectOutcome: "connected" | "failed" | "timed_out"; reconnectDurationMs: number }>;
      finish: (outcome: "connected" | "failed" | "timed_out") => void;
    }
  >();
  private readonly playbackReconnect = { attempts: 0, connected: 0, failed: 0, timedOut: 0 };
  private playbackUnresolved = false;
  private playbackMarker?: (unresolved: boolean) => void;
  private playbackHealth = {
    failureTaints: 0,
    failureDrops: 0,
    normalReestablishments: 0,
    ordinaryReads: 0,
    latchPersistenceFailures: 0,
  };
  private playbackFailureStation?: string;
  private playbackFailedOwner?: StationSession;
  private playbackReestablishedAt?: number;
  private readonly eventThumbReplies = new Map<string, { owner: StationSession; expiresAtMs: number }>();
  private lastEventTableTransaction = 0;
  private readonly eventTableObservers = new Map<RtcSession, (decodedBytes: number, frame: PortalResponse) => void>();
  private readonly eventTableReplies = new Map<
    string,
    { owner: StationSession; expiresAtMs: number; table?: EventTableName }
  >();
  private readonly storageCandidateSessions = new WeakSet<StationSession>();
  private commandEvidence = new CommandEvidenceRecorder();
  private readonly readEvidence = new InformationReadEvidence();
  private readonly readEpoch = randomUUID();
  private nextInformationOperation = 0;
  private readonly sessions = new Map<string, StationSession>();
  private readonly localSessions = new Map<string, Set<StationSession>>();
  private readonly lives = new Map<string, LiveSlot>();
  private readonly workOwners = new Map<string, StationWorkScheduler>();
  private nextReadAttempt = 0;
  private nextReceivedSequence = 0;
  private readonly receivedMessages = new WeakMap<Buffer, { sequence: number; receivedAtMonotonicMs: number }>();
  private readonly stationOrdinals = new WeakMap<StationWorkScheduler, number>();
  private nextStationOrdinal = 0;
  private schedulerTotals = new StationWorkScheduler().snapshot();
  private readonly trackedWorkOwners = new WeakSet<StationWorkScheduler>();

  private readonly refreshOwnerIncarnation = ++nextRefreshOwnerIncarnation;
  private epoch = 0;
  private nextSessionGeneration = 0;
  private refreshStats: RtcSessionRefreshDiagnostics = this.emptyRefreshStats();
  private readonly renewalConnectionFailures = new WeakMap<object, ConnectionFailureReference>();
  private readonly ownerSessionEnds: RtcOwnerSessionEndDiagnostics = { evicted: 0, recent: [] };
  private readonly liveTiming = new RtcLiveTimingRecorder();
  private keepaliveStats: RtcKeepaliveDiagnostics;

  constructor(private readonly deps: RtcCommandRouterDeps) {
    const interval = deps.sessionRefreshMs ?? 0;
    if (!Number.isSafeInteger(interval) || (interval !== 0 && (interval < 30_000 || interval > 600_000)))
      throw new RangeError("RTC session refresh must be zero or between 30000 and 600000 milliseconds");
    const keepaliveMs = deps.commandKeepaliveMs ?? 0;
    if (!Number.isSafeInteger(keepaliveMs) || (keepaliveMs !== 0 && (keepaliveMs < 1_000 || keepaliveMs > 120_000)))
      throw new RangeError("RTC command keepalive must be zero or between 1000 and 120000 milliseconds");
    this.keepaliveStats = this.emptyKeepaliveStats();
  }

  /** Detached bounded bring-up evidence retained across router resets. */
  getConnectionDiagnostics() {
    return {
      ...this.connectionEvidence.snapshot(this.refreshOwnerIncarnation, this.epoch),
      liveTiming: this.liveTiming.snapshot(),
    };
  }

  /** Detached counters; reading them creates no connection or timer. */
  getKeepaliveDiagnostics(): RtcKeepaliveDiagnostics {
    return { ...this.keepaliveStats };
  }

  private emptyKeepaliveStats(): RtcKeepaliveDiagnostics {
    return {
      enabled: (this.deps.commandKeepaliveMs ?? 0) > 0,
      sent: 0,
      echoed: 0,
      missedEchoDrops: 0,
      sendFailureDrops: 0,
      lastEchoAtMs: 0,
    };
  }

  /** Recent established owner endings, retained across router resets. */
  getOwnerSessionEndDiagnostics(): RtcOwnerSessionEndDiagnostics {
    return {
      evicted: this.ownerSessionEnds.evicted,
      recent: this.ownerSessionEnds.recent.map((entry) => ({
        ...entry,
        remoteHangup: entry.remoteHangup ? { ...entry.remoteHangup } : null,
      })),
    };
  }

  /** Ends an established owner once, before disposal callbacks can enter a second close path. */
  private recordOwnerSessionEnd(st: StationSession, cause: RtcOwnerSessionEndCause): RtcOwnerSessionEnd | undefined {
    if (!st.wasCommandOwner) return;
    st.wasCommandOwner = false;
    const endedAtMs = connectionDiagnosticTime();
    const openedAtMs = st.localOpenedAtMs ?? null;
    const failedRenewalCount = st.failedRenewals ?? 0;
    const remoteHangup = cause === "remote_hangup" ? st.connectionRecord.stages?.remoteHangup : undefined;
    const end: RtcOwnerSessionEnd = {
      epoch: st.connectionRecord.epoch,
      sessionGeneration: st.generation,
      endedAtMs,
      sessionAgeMs: endedAtMs !== null && openedAtMs !== null ? Math.max(0, endedAtMs - openedAtMs) : null,
      cause,
      hadFailedRenewal: failedRenewalCount > 0,
      failedRenewalCount,
      remoteHangup: remoteHangup ? { ...remoteHangup } : null,
    };
    this.ownerSessionEnds.recent.push(end);
    if (this.ownerSessionEnds.recent.length > 16) {
      this.ownerSessionEnds.recent.shift();
      this.ownerSessionEnds.evicted = Math.min(Number.MAX_SAFE_INTEGER, this.ownerSessionEnds.evicted + 1);
    }
    return end;
  }

  /** Detached counters for bounded session replacement attempts. */
  getSessionRefreshDiagnostics(): RtcSessionRefreshDiagnostics {
    const copy = <T extends Pick<RenewalEvidence, "signalingBoundary" | "candidateConnectionFailureSequence">>(
      row: T,
    ): T => ({
      ...copyRenewalEvidence(row),
      candidateConnectionFailureSequence:
        this.renewalConnectionFailures.get(row)?.sequence ?? row.candidateConnectionFailureSequence,
    });
    const retention = this.refreshStats.failureRetention;
    const safeRetention =
      retention &&
      Number.isSafeInteger(retention.ownerIncarnation) &&
      retention.ownerIncarnation > 0 &&
      [
        retention.ownerEpoch,
        retention.failedCompletions,
        retention.cancelledCompletions,
        retention.evictedFailures,
      ].every((value) => Number.isSafeInteger(value) && value >= 0);
    return {
      ...this.refreshStats,
      failureRetention: safeRetention
        ? { ...retention, recentFailures: retention.recentFailures.map(copy) }
        : undefined,
      lastAttempt: this.refreshStats.lastAttempt ? copy(this.refreshStats.lastAttempt) : null,
      lastFailure: this.refreshStats.lastFailure ? copy(this.refreshStats.lastFailure) : null,
      recent: this.refreshStats.recent.map(copy),
    };
  }

  private emptyRefreshStats(): RtcSessionRefreshDiagnostics {
    return {
      attempts: 0,
      successes: 0,
      failures: 0,
      deferred: 0,
      lastStartedAtMs: null,
      lastFinishedAtMs: null,
      lastSessionAgeMs: null,
      lastOutcome: null,
      lastAttempt: null,
      lastFailure: null,
      recent: [],
      evicted: 0,
      failureRetention: {
        version: 1,
        ownerIncarnation: this.refreshOwnerIncarnation,
        ownerEpoch: this.epoch,
        failedCompletions: 0,
        cancelledCompletions: 0,
        evictedFailures: 0,
        recentFailures: [],
      },
    };
  }

  /** Passive, bounded information-exchange observations without connection identifiers. */
  getReadDiagnostics(): RtcReadDiagnostics {
    return { ...this.readEvidence.snapshot(), readEpoch: this.readEpoch };
  }

  /** Detached control-operation evidence; reading it starts no operation. */
  getCommandDiagnostics() {
    return {
      ...this.commandEvidence.snapshot(),
      epoch: this.epoch,
      schedulerTotals: {
        ...this.schedulerTotals,
        queued: [...this.workOwners.values()].reduce((sum, owner) => sum + owner.snapshot().queued, 0),
        active: [...this.workOwners.values()].reduce((sum, owner) => sum + owner.snapshot().active, 0),
        oldestWaitMs: [...this.workOwners.values()].reduce<number | null>((oldest, owner) => {
          const value = owner.snapshot().oldestWaitMs;
          return value === null ? oldest : Math.max(oldest ?? 0, value);
        }, null),
      },
      scheduler: [...this.workOwners.values()].map((owner, index) => ({
        station: this.stationOrdinals.get(owner) ?? index + 1,
        ...owner.snapshot(),
      })),
    };
  }

  /** Existing anonymous command context; lookup does not create or retain an untouched target. */
  getCommandTarget(sn: string): CommandTargetContext | undefined {
    return this.commandEvidence.lookupTarget(sn);
  }

  /** Current station ownership only; lookup creates no session or command work. */
  getSessionScope(sn: string): { station: string; sessionGeneration: number } | undefined {
    const station = this.deps.findDevice(sn)?.stationSn || sn;
    const session = this.sessions.get(station);
    return session ? { station, sessionGeneration: session.generation } : undefined;
  }

  /** A T9000 station itself. */
  static claimsDevice(dev: EufyDevice): boolean {
    return /^T9000/i.test(dev.model ?? "") && (!dev.stationSn || dev.stationSn === dev.sn);
  }

  /** A device attached to a T9000 station and sharing its control channel. */
  static claimsMedia(dev: EufyDevice, stationOf: (sn: string) => EufyDevice | undefined): boolean {
    if (!dev.stationSn || dev.stationSn === dev.sn) return false;
    const station = stationOf(dev.stationSn);
    return !!station && RtcCommandRouter.claimsDevice(station);
  }

  /** Validated command budget shared by facade queueing and the transport exchange. */
  get commandTimeoutMs(): number {
    const timeoutMs = this.deps.commandTimeoutMs ?? 20_000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000)
      throw new RangeError("RTC command timeout must be an integer between 1 and 60000 milliseconds");
    return timeoutMs;
  }

  /** Accumulate detached scheduler counter deltas throughout the router epoch. */
  private trackWorkOwner(owner: StationWorkScheduler): void {
    if (this.trackedWorkOwners.has(owner)) return;
    this.trackedWorkOwners.add(owner);
    let previous = owner.snapshot();
    const epoch = this.epoch;
    owner.onChange = (current) => {
      if (epoch !== this.epoch) return;
      for (const key of Object.keys(current) as (keyof StationWorkDiagnostics)[]) {
        if (key === "queued" || key === "active" || key === "oldestWaitMs") continue;
        if (key === "highWater")
          this.schedulerTotals.highWater = Math.max(this.schedulerTotals.highWater, current.highWater);
        else this.schedulerTotals[key] += current[key] - previous[key];
      }
      previous = current;
      if (current.queued)
        for (const [sn, st] of this.sessions) {
          if (st.scheduler !== owner) continue;
          if (current.active) this.playbackProbes.get(sn)?.controller.abort();
          if (current.active || current.queued > 1) this.preemptRecordingReads(sn);
        }
    };
  }

  /** One bounded owner exists before acquisition and survives the single establishment-only relay handoff. */
  private workOwner(stationSn: string): StationWorkScheduler {
    let owner = this.workOwners.get(stationSn);
    if (!owner) {
      if (this.workOwners.size >= 32) {
        const idle = [...this.workOwners].find(([sn, value]) => value.idle && !this.sessions.has(sn));
        if (idle) this.workOwners.delete(idle[0]);
        else throw new StationWorkError("queue_full");
      }
      owner = new StationWorkScheduler();
      this.trackWorkOwner(owner);
      this.stationOrdinals.set(owner, ++this.nextStationOrdinal);
      this.workOwners.set(stationSn, owner);
    }
    return owner;
  }

  /** Record a preparation terminal without a queue timestamp or a send marker. */
  recordUnsentReceipt(status: CommandStatus, execution: CommandExecutionContext): CommandReceipt {
    const evidence = this.commandEvidence.begin("preparation", "attached", 0, 1700);
    Object.assign(evidence, {
      profileVersion: execution.profile,
      intent: execution.intent ?? null,
      origin: execution.origin ?? "caller",
      parentAttempt: execution.parentAttempt ?? null,
      preparationWaitMs: Math.max(0, performance.now() - execution.bornAtMs),
      admissionElapsedMs: Math.max(0, performance.now() - execution.bornAtMs),
      admissionBudgetMs: execution.sendByMs - execution.bornAtMs,
      activeBudgetMs: 12_000,
      totalBudgetMs: execution.totalByMs - execution.bornAtMs,
      terminalReason: status,
    });
    this.commandEvidence.finish(
      evidence,
      status === "validation_failed"
        ? "other"
        : status === "acknowledged" || status === "pending_accepted"
          ? "other"
          : status,
    );
    return Object.freeze({
      status,
      sendAttempted: false,
      effect: "unconfirmed",
      attempt: evidence.attempt,
      intent: execution.intent,
    });
  }

  /** Callback failures cannot enter command authority, result classification or cleanup paths. */
  private observeCommand(device: string) {
    try {
      const observer = this.deps.observeCommand?.(device);
      if (!observer) return undefined;
      return {
        sent: () => {
          try {
            observer.sent();
          } catch {}
        },
        response: (receipt: CommandReceipt) => {
          try {
            observer.response(receipt);
          } catch {}
        },
        finish: (receipt: CommandReceipt) => {
          try {
            observer.finish(receipt);
          } catch {}
        },
      };
    } catch {
      return undefined;
    }
  }

  /** Parent transport metadata cannot interrupt session lifecycle or command cleanup. */
  private transportState(station: string, state: "connected" | "disconnected"): void {
    try {
      this.deps.onTransport?.(station, state);
    } catch {}
  }

  /** Media observation is optional and cannot affect source acquisition or frame delivery. */
  private observeLiveMedia(device: string): (() => void) | undefined {
    try {
      const observer = this.deps.observeLiveMedia?.(device);
      return observer
        ? () => {
            try {
              observer();
            } catch {}
          }
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** Preserve the throwing command API while receipt execution exposes finite outcomes. */
  async dispatchCommand(
    sn: string,
    cmd: Command,
    options: {
      deadlineAtMs?: number;
      onSent?: (sentAtMs: number) => void;
      execution?: CommandExecutionContext;
      intent?: { replacementKey?: string; isCurrent?: () => boolean };
      onResponse?: (receipt: CommandReceipt) => void;
    } = {},
  ): Promise<void> {
    this.preemptRecordingReads(this.deps.findDevice(sn)?.stationSn || sn);
    this.eventTableProbes.get(this.deps.findDevice(sn)?.stationSn || sn)?.abort();
    this.playbackProbes.get(this.deps.findDevice(sn)?.stationSn || sn)?.controller.abort();
    if (!options.execution) {
      await this.dispatchLegacyCommand(sn, cmd, options);
      return;
    }
    const receipt = await this.dispatchCommandWithReceipt(sn, cmd, options);
    if (receipt.status === "acknowledged") return;
    if (receipt.rejectionCode !== undefined)
      throw new RtcCommandRejection(
        this.deps.findDevice(sn)?.stationSn || sn,
        rtcCommandIds(cmd).innerCmd,
        receipt.rejectionCode,
      );
    throw new Error(receipt.status);
  }

  /** Return immutable per-attempt evidence under a frozen bounded admission profile. */
  async dispatchCommandWithReceipt(
    sn: string,
    cmd: Command,
    options: {
      deadlineAtMs?: number;
      onSent?: (sentAtMs: number) => void;
      execution?: CommandExecutionContext;
      intent?: { replacementKey?: string; isCurrent?: () => boolean };
      onResponse?: (receipt: CommandReceipt) => void;
      onInformation?: (information: InformationRefreshResult) => void;
    } = {},
  ): Promise<CommandReceipt> {
    this.preemptRecordingReads(this.deps.findDevice(sn)?.stationSn || sn);
    this.eventTableProbes.get(this.deps.findDevice(sn)?.stationSn || sn)?.abort();
    this.playbackProbes.get(this.deps.findDevice(sn)?.stationSn || sn)?.controller.abort();
    const context = options.execution ? Object.freeze({ ...options.execution }) : undefined;
    if (!context) {
      return this.dispatchLegacyCommand(sn, cmd, options);
    }
    const observer = this.observeCommand(sn);
    const finalize = (receipt: CommandReceipt): CommandReceipt => {
      observer?.finish(receipt);
      return receipt;
    };
    const now = performance.now();
    const observation = commandObservation(cmd);
    const valid =
      context.profile === "bounded-state-v1" &&
      [context.bornAtMs, context.sendByMs, context.totalByMs].every(Number.isFinite) &&
      context.bornAtMs >= 0 &&
      context.bornAtMs <= now &&
      context.sendByMs > context.bornAtMs &&
      context.sendByMs <= context.bornAtMs + 60_000 &&
      context.totalByMs <= context.bornAtMs + 72_000 &&
      context.totalByMs - context.sendByMs >= 12_000 - 0.001 &&
      observation?.passiveReadback === true &&
      observation.replaceableState === true &&
      (cmd.kind === "set-json" || cmd.kind === "set-payload");
    if (!valid)
      return finalize(
        Object.freeze({
          status: "validation_failed",
          sendAttempted: false,
          effect: "unconfirmed",
          intent: context.intent,
        }),
      );
    const dev = this.deps.findDevice(sn);
    const stationSn = dev?.stationSn || sn;
    const station = this.deps.findDevice(stationSn);
    const identity = this.deps.identity();
    const channel = stationSn === sn ? PORTAL_STATION_CHANNEL : cmd.channel;
    if (
      !dev ||
      !station ||
      !RtcCommandRouter.claimsDevice(station) ||
      !identity ||
      !Number.isInteger(channel) ||
      channel < 0 ||
      channel > 255 ||
      (stationSn !== sn && channel === 255)
    )
      return finalize(
        Object.freeze({
          status: "validation_failed",
          sendAttempted: false,
          effect: "unconfirmed",
          intent: context.intent,
        }),
      );
    const member = ((station.raw ?? {}) as { member?: { admin_user_id?: unknown } }).member;
    const adminUserId = (typeof member?.admin_user_id === "string" && member.admin_user_id) || identity.userId;
    const { outerCmd, innerCmd } = rtcCommandIds(cmd);
    const evidenceEpoch = this.epoch;
    const evidence = this.commandEvidence.begin(sn, stationSn === sn ? "station" : "attached", innerCmd, outerCmd);
    Object.assign(evidence, {
      profileVersion: context.profile,
      intent: context.intent ?? null,
      parentAttempt: context.parentAttempt ?? null,
      authorizingRead: context.authorizingRead ?? null,
      readStartedAgeMs: context.readStartedAgeMs ?? null,
      readFinishedAgeMs: context.readFinishedAgeMs ?? null,
      origin: context.origin ?? "caller",
      preparationWaitMs: context.preparationWaitMs ?? Math.max(0, now - context.bornAtMs),
      admissionBudgetMs: context.sendByMs - context.bornAtMs,
      activeBudgetMs: 12_000,
      totalBudgetMs: context.totalByMs - context.bornAtMs,
      expectedChannel: channel,
    });
    let status: CommandReceipt["status"] = "acknowledged";
    let sentAtMonotonicMs: number | undefined;
    let responseLatencyMs: number | undefined;
    let st: StationSession | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let queuedAtMs: number | undefined;
    const controller = new AbortController();
    const signal = context.signal ? AbortSignal.any([controller.signal, context.signal]) : controller.signal;
    const assertAuthority = () => {
      signal.throwIfAborted();
      if (context.isCurrent?.() === false) throw new StationWorkError("superseded_before_send");
      const current = performance.now();
      if (current >= context.sendByMs || current + 12_000 > context.totalByMs)
        throw new StationWorkError("expired_before_send");
      if (context.wallExpiresAtMs !== undefined) {
        const uncertainty = context.clockUncertaintyMs;
        const offset = context.wallOffsetMs;
        if (
          !Number.isFinite(context.wallExpiresAtMs) ||
          uncertainty === undefined ||
          !Number.isFinite(uncertainty) ||
          uncertainty < 0 ||
          uncertainty > 1_000 ||
          offset === undefined ||
          !Number.isFinite(offset) ||
          Date.now() >= context.wallExpiresAtMs - uncertainty ||
          Math.abs(Date.now() - current - offset) > Math.max(1, uncertainty)
        )
          throw new StationWorkError("expired_before_send");
      }
    };
    try {
      assertAuthority();
      timer = setTimeout(
        () => controller.abort(new StationWorkError("expired_before_send")),
        Math.max(0, context.sendByMs - performance.now()),
      );
      const owner = this.workOwner(stationSn);
      queuedAtMs = performance.now();
      this.commandEvidence.markTiming(evidence, "queuedAtMicros");
      evidence.phase = "queue";
      await owner.enqueue({
        target: sn,
        kind: "write",
        origin: context.origin,
        replacementKey: context.replacementKey,
        sendByMs: context.sendByMs,
        signal,
        isCurrent: context.isCurrent,
        sendAttempted: () => evidence.sendAttemptedAtMs !== null,
        onQueued: (depth, ahead) => {
          evidence.queueDepthAtEnqueue = depth;
          evidence.targetsAheadAtEnqueue = ahead;
        },
        run: async (ownerSignal) => {
          const exchangeSignal = AbortSignal.any([signal, ownerSignal]);
          const acquireStart = performance.now();
          // Selection ends queue waiting; a slow or failed connect is acquisition time, not queue contention.
          evidence.queueWaitMs = Math.max(0, acquireStart - queuedAtMs!);
          try {
            st = await this.stationSession(stationSn, adminUserId, identity, exchangeSignal);
          } finally {
            evidence.acquisitionWaitMs = performance.now() - acquireStart;
          }
          st.pendingExchanges++;
          this.commandEvidence.markTiming(evidence, "acquiredAtMicros");
          try {
            assertAuthority();
            exchangeSignal.throwIfAborted();
            evidence.sessionGeneration = st.generation;
            evidence.sessionAgeMs = Math.max(0, Date.now() - (st.connectedAtMs ?? Date.now()));
            evidence.admissionElapsedMs = performance.now() - context.bornAtMs;
            const segment = st.seg.next();
            evidence.expectedSegment = segment;
            const payload =
              cmd.kind === "set-json"
                ? { account_id: adminUserId, cmd: cmd.param, commandType: cmd.param, data: cmd.data }
                : { account_id: adminUserId, cmd: cmd.cmd, mValue3: cmd.mValue3 ?? 0, payload: cmd.payload };
            const packet = buildPortalPacket({ commandId: outerCmd, channel, segment, payload });
            assertAuthority();
            exchangeSignal.throwIfAborted();
            const selectedAt = performance.now();
            clearTimeout(timer);
            timer = setTimeout(
              () => controller.abort(new Error("RTC command ACK timed out; outcome unknown")),
              Math.min(12_000, context.totalByMs - selectedAt),
            );
            await this.sendAwaitAck(
              stationSn,
              st,
              packet,
              outerCmd,
              innerCmd,
              channel,
              segment,
              exchangeSignal,
              evidence,
              Date.now(),
              Date.now() + Math.min(60_000, context.totalByMs - selectedAt),
              undefined,
              () => {
                sentAtMonotonicMs = performance.now();
                evidence.originalRelativeSendAgeMs =
                  context.originalSentAtMonotonicMs === undefined
                    ? null
                    : Math.max(0, sentAtMonotonicMs - context.originalSentAtMonotonicMs);
                evidence.admissionRemainingAtSendMs = Math.max(0, context.sendByMs - sentAtMonotonicMs);
                evidence.totalRemainingAtSendMs = Math.max(0, context.totalByMs - sentAtMonotonicMs);
                observer?.sent();
                options.onSent?.(Date.now());
              },
              true,
              (response) => {
                responseLatencyMs = response.responseLatencyMs;
                observer?.response(response);
                options.onResponse?.(response);
              },
            );
          } finally {
            clearTimeout(timer);
            st.pendingExchanges--;
            this.release(stationSn, st);
          }
        },
      });
    } catch (error) {
      const sent = evidence.sendAttemptedAtMs !== null;
      if (evidence.matchedAcks + evidence.matchedResults > 0)
        status = evidence.rejectionCode === null ? "acknowledged" : "rejected";
      else if (error instanceof StationWorkError)
        status = sent && error.reason === "closed_before_send" ? "closed_after_send" : error.reason;
      else if (context.signal?.aborted) status = sent ? "cancelled_after_send" : "cancelled_before_send";
      else {
        const outcome = commandOutcome(error);
        status =
          outcome === "success"
            ? "acknowledged"
            : outcome === "closed"
              ? sent
                ? "closed_after_send"
                : "closed_before_send"
              : outcome === "other"
                ? sent
                  ? "closed_after_send"
                  : "connect_timeout"
                : outcome;
      }
    } finally {
      clearTimeout(timer);
      if (queuedAtMs !== undefined && evidence.queueWaitMs === null)
        evidence.queueWaitMs = Math.max(0, performance.now() - queuedAtMs);
      evidence.admissionElapsedMs ??= Math.max(0, performance.now() - context.bornAtMs);
      evidence.terminalReason = status;
      evidence.effect =
        evidence.sendAttemptedAtMs !== null &&
        status !== "acknowledged" &&
        status !== "rejected" &&
        status !== "not_sent"
          ? "unknown"
          : "unconfirmed";
      if (evidenceEpoch === this.epoch)
        this.commandEvidence.finish(evidence, status === "acknowledged" ? "success" : status);
    }
    return finalize(
      Object.freeze({
        status,
        sendAttempted: evidence.sendAttemptedAtMs !== null,
        effect: evidence.effect,
        attempt: evidence.attempt,
        intent: context.intent,
        superseded: context.isCurrent?.() === false,
        rejectionCode: evidence.rejectionCode ?? undefined,
        responseLatencyMs,
        sentAtMs: evidence.sendAttemptedAtMs ?? undefined,
        sentAtMonotonicMs,
        sessionGeneration: evidence.sessionGeneration ?? undefined,
      }),
    );
  }

  /** Dispatch within the configured budget and any earlier absolute deadline. */
  private async dispatchLegacyCommand(
    sn: string,
    cmd: Command,
    options: {
      deadlineAtMs?: number;
      onSent?: (sentAtMs: number) => void;
      intent?: { replacementKey?: string; isCurrent?: () => boolean };
      onResponse?: (receipt: CommandReceipt) => void;
      onInformation?: (information: InformationRefreshResult) => void;
    } = {},
  ): Promise<CommandReceipt> {
    const owner = this.workOwner(this.deps.findDevice(sn)?.stationSn || sn);
    const budget = this.commandTimeoutMs;
    const deadlineAtMs = options.deadlineAtMs ?? Date.now() + budget;
    if (!Number.isSafeInteger(deadlineAtMs) || deadlineAtMs < 0)
      throw new RangeError("RTC command deadline must be a non-negative integer timestamp");
    const timeoutMs = Math.min(budget, deadlineAtMs - Date.now());
    if (timeoutMs <= 0) throw new Error("RTC command timed out before send");
    if (!rtcCommandRoutable(cmd)) throw new Error("RTC command kind or scalar shape is not routable");
    const scalar = cmd.kind === "set-param" ? cmd.param : cmd.kind === "p2p-station-scalar" ? cmd.cmd : undefined;
    if (scalar !== undefined && this.deps.scalarParamAllowed?.(scalar) === false)
      throw new Error("RTC string parameter cannot accept a binary scalar");
    const dev = this.deps.findDevice(sn);
    const stationSn = dev?.stationSn || sn;
    const station = this.deps.findDevice(stationSn);
    if (!dev || !station || !RtcCommandRouter.claimsDevice(station))
      throw new Error("RTC command requires a known T9000 station or attached device");
    const channel = stationSn === sn ? PORTAL_STATION_CHANNEL : cmd.channel;
    if (
      !Number.isInteger(channel) ||
      channel < 0 ||
      channel > PORTAL_STATION_CHANNEL ||
      (stationSn !== sn && channel === PORTAL_STATION_CHANNEL)
    )
      throw new RangeError("RTC command requires a valid device channel");
    if (
      stationSn !== sn &&
      cmd.kind !== "set-payload" &&
      cmd.kind !== "set-json" &&
      (dev.raw as { device_channel?: number } | undefined)?.device_channel !== channel
    )
      throw new RangeError("RTC command channel must match the reported device channel");
    const intStringControl = cmd.kind === "p2p-int-string";
    if (intStringControl && !this.deps.intStringTargetAllowed?.(dev, station, channel))
      throw new Error("RTC int-string command requires a verified target");
    const channelPayload = cmd.kind === "set-channel-payload";
    const viewMode = channelPayload && cmd.cmd === VIEW_MODE_PARAM;
    const channelPayloadAllowed = (device: EufyDevice, parent: EufyDevice) =>
      !channelPayload ||
      ((!viewMode ||
        (device.sn !== parent.sn &&
          isViewModeWriteTarget(device.model, parent.model) &&
          isViewModeValueForModel(device.model, cmd.payload.video_type))) &&
        this.deps.channelPayloadTargetAllowed?.(device, parent, channel, cmd.cmd) === true);
    if (!channelPayloadAllowed(dev, station)) throw new Error("RTC channel payload requires a verified target");
    const passiveReadback = commandObservation(cmd)?.passiveReadback === true;
    const identity = this.deps.identity();
    if (!identity) throw new Error("RTC command cannot run: not logged in");
    const member = ((station.raw ?? {}) as { member?: { admin_user_id?: unknown } }).member;
    const adminUserId = (typeof member?.admin_user_id === "string" && member.admin_user_id) || identity.userId;
    const assertOwner = () => {
      const currentIdentity = this.deps.identity();
      const currentDevice = this.deps.findDevice(sn);
      const currentStation = this.deps.findDevice(stationSn);
      const currentMember = (currentStation?.raw as { member?: { admin_user_id?: string } } | undefined)?.member;
      if (
        !currentIdentity ||
        currentIdentity.userId !== identity.userId ||
        currentIdentity.authToken !== identity.authToken ||
        !currentDevice ||
        (currentDevice.stationSn || sn) !== stationSn ||
        !currentStation ||
        !RtcCommandRouter.claimsDevice(currentStation) ||
        (currentMember?.admin_user_id || currentIdentity.userId) !== adminUserId ||
        (intStringControl && !this.deps.intStringTargetAllowed?.(currentDevice, currentStation, channel)) ||
        !channelPayloadAllowed(currentDevice, currentStation) ||
        (stationSn !== sn &&
          cmd.kind !== "set-payload" &&
          cmd.kind !== "set-json" &&
          (currentDevice.raw as { device_channel?: number } | undefined)?.device_channel !== channel)
      )
        throw new Error("RTC command owner changed before send");
    };
    const evidenceEpoch = this.epoch;
    const { outerCmd, innerCmd } = rtcCommandIds(cmd);
    const evidence = this.commandEvidence.begin(sn, stationSn === sn ? "station" : "attached", innerCmd, outerCmd);
    evidence.expectedChannel = channel;
    const observer = this.observeCommand(sn);
    let outcome: ReturnType<typeof commandOutcome> = "success";
    const deadline = new AbortController();
    let sent = false;
    let sentAtMonotonicMs: number | undefined;
    let receipt!: CommandReceipt;
    const timerArmedAtMs = Date.now();
    const diagnosticDeadlineAtMs = Math.min(deadlineAtMs, timerArmedAtMs + timeoutMs);
    const timer = setTimeout(
      () =>
        deadline.abort(
          new Error(
            sent &&
              passiveReadback &&
              evidence.matchedAcks === 0 &&
              evidence.sendAttemptedAtMs !== null &&
              Date.now() >= evidence.sendAttemptedAtMs + (this.deps.commandAckTimeoutMs ?? 12_000)
              ? "RTC command ACK timed out; outcome unknown"
              : sent
                ? "RTC command timed out after send; outcome unknown"
                : "RTC command timed out before send",
          ),
        ),
      timeoutMs,
    );
    let st: StationSession | undefined;
    let acknowledged: { error?: Error } | undefined;
    let run: Promise<void> | undefined;
    const successfulAck = Promise.withResolvers<void>();
    try {
      st = await this.stationSession(stationSn, adminUserId, identity, deadline.signal);
      st.pendingExchanges++;
      this.commandEvidence.markTiming(evidence, "acquiredAtMicros");
      deadline.signal.throwIfAborted();
      evidence.sessionGeneration = st.generation;
      evidence.phase = "queue";
      evidence.sessionAgeMs = Math.max(0, Date.now() - (st.connectedAtMs ?? Date.now()));
      const segment = st.seg.next();
      evidence.expectedSegment = segment;
      const packet = buildRtcControlPacket(cmd, adminUserId, channel, segment);
      const current = st;
      this.commandEvidence.markTiming(evidence, "queuedAtMicros");
      run = owner.enqueue({
        target: sn,
        kind: "write",
        replacementKey: options.intent?.replacementKey,
        replaceUnsent: false,
        isCurrent: options.intent?.isCurrent,
        sendByMs: performance.now() + Math.max(0, deadlineAtMs - Date.now()),
        signal: deadline.signal,
        run: async () => {
          deadline.signal.throwIfAborted();
          assertOwner();
          if (options.intent?.isCurrent?.() === false) throw new StationWorkError("superseded_before_send");
          if (Date.now() >= deadlineAtMs) throw new Error("RTC command timed out before send");
          await this.sendAwaitAck(
            stationSn,
            current,
            packet,
            outerCmd,
            innerCmd,
            channel,
            segment,
            deadline.signal,
            evidence,
            timerArmedAtMs,
            diagnosticDeadlineAtMs,
            passiveReadback
              ? {
                  afterAck: intStringControl,
                  requested: (frame: PortalResponse) =>
                    !intStringControl && this.deps.requestsCommandReadback?.(stationSn, sn, cmd, frame) === true,
                  acknowledged: (error?: Error) => {
                    acknowledged = { error };
                    evidence.transportAtFinish = selectedTransportSnapshot(current.session);
                    if (error) successfulAck.reject(error);
                    if (!error) {
                      successfulAck.resolve();
                    }
                  },
                  read: async (signal: AbortSignal) => {
                    if (current.informationTainted) return false;
                    const result = await this.readInformation(current, adminUserId, current.seg.next(), signal);
                    return this.deps.confirmsCommand?.(stationSn, sn, cmd, result.frame) === true;
                  },
                }
              : undefined,
            () => {
              sent = true;
              sentAtMonotonicMs = performance.now();
              observer?.sent();
              options.onSent?.(Date.now());
            },
            false,
            (receipt) => {
              if (viewMode && receipt.status === "acknowledged") acknowledged = {};
              observer?.response(receipt);
              options.onResponse?.(receipt);
            },
            viewMode || (cmd.kind === "set-payload" && cmd.requireAcknowledgement === true),
          );
          if (!viewMode || !options.onInformation || current.informationTainted) return;
          // The paired information read stays in this station's write slot.
          let information: InformationRefreshResult;
          try {
            assertOwner();
            deadline.signal.throwIfAborted();
            if (options.intent?.isCurrent?.() === false || this.sessions.get(stationSn) !== current) return;
            information = await this.readInformation(current, adminUserId, current.seg.next(), deadline.signal);
          } catch {
            return;
          }
          if (this.informationResultCurrent(stationSn, information)) options.onInformation(information);
        },
      });
      await untilAborted(Promise.race([run, successfulAck.promise]), deadline.signal);
    } catch (error) {
      let failure =
        error instanceof StationWorkError && error.reason === "expired_before_send"
          ? new Error("RTC command timed out before send")
          : error;
      if (deadline.signal.aborted && acknowledged && !acknowledged.error) {
        outcome = "success";
      } else {
        if (deadline.signal.aborted && acknowledged?.error) failure = acknowledged.error;
        outcome = commandOutcome(failure);
        throw failure;
      }
    } finally {
      receipt = Object.freeze({
        status:
          outcome === "success"
            ? "acknowledged"
            : outcome === "rejected"
              ? "rejected"
              : outcome === "ack_timeout"
                ? "ack_timeout"
                : outcome === "expired_after_send"
                  ? "expired_after_send"
                  : outcome === "connect_timeout"
                    ? "connect_timeout"
                    : "not_sent",
        sendAttempted: sent,
        effect: "unconfirmed",
        rejectionCode: evidence.rejectionCode ?? undefined,
        sessionGeneration: evidence.sessionGeneration ?? undefined,
        sentAtMs: evidence.sendAttemptedAtMs ?? undefined,
        sentAtMonotonicMs,
      });
      observer?.finish(receipt);
      if (evidenceEpoch === this.epoch) this.commandEvidence.finish(evidence, outcome);
      const current = st;
      const releaseExchange = () => {
        clearTimeout(timer);
        if (current) {
          current.pendingExchanges--;
          this.release(stationSn, current);
        }
      };
      if (run && acknowledged) void run.then(releaseExchange, releaseExchange);
      else releaseExchange();
    }
    return receipt;
  }

  /** At most sixteen issued transactions, retained for sixty seconds after waiter completion. */
  private pruneEventTableReplies(): void {
    const now = performance.now();
    for (const [file, reply] of this.eventThumbReplies) {
      if (reply.expiresAtMs <= now) this.eventThumbReplies.delete(file);
    }
    for (const [transaction, reply] of this.eventTableReplies) {
      if (reply.expiresAtMs <= now) this.eventTableReplies.delete(transaction);
    }
  }

  /** Suppress only the expected notify envelope and table for an exchange issued by this owner. */
  private isEventTableReply(owner: StationSession, frame: PortalResponse): boolean {
    if (!this.eventTableReplies.size && !this.eventThumbReplies.size) return false;
    this.pruneEventTableReplies();
    if (
      frame.linkType === PortalLinkType.NOTIFY &&
      frame.commandId === 1308 &&
      frame.channel === 255 &&
      frame.isResponse === 0
    ) {
      const body = frame.data as Record<string, unknown> | undefined;
      return !!body && typeof body.file === "string" && this.eventThumbReplies.get(body.file)?.owner === owner;
    }
    if (
      frame.linkType !== PortalLinkType.NOTIFY ||
      frame.commandId !== 1306 ||
      frame.channel !== 255 ||
      frame.isResponse !== 0
    )
      return false;
    const body = frame.data;
    if (!body || typeof body !== "object" || Array.isArray(body)) return false;
    const value = body as Record<string, unknown>;
    return (
      value.cmd === 10000 &&
      typeof value.transaction === "string" &&
      value.table === (this.eventTableReplies.get(value.transaction)?.table ?? "history_record_info") &&
      this.eventTableReplies.get(value.transaction)?.owner === owner
    );
  }

  /** Foreground work cancels optional collectors before acquiring a lease or entering the scheduler. */
  preemptRecordingReads(stationSn?: string): void {
    if (stationSn !== undefined) {
      if (this.sessions.has(stationSn)) this.recordingDemandAt.set(stationSn, performance.now());
      this.recordingReads.get(stationSn)?.abort();
      this.preemptEventPersonProbe(stationSn);
    } else {
      for (const sn of this.sessions.keys()) this.preemptRecordingReads(sn);
    }
  }

  /** Original local frame receipt, shared by passive state and successful refresh processing. */
  informationFrameReceivedAtMs(frame: PortalResponse): number | undefined {
    return this.informationReceiptTimes.get(frame);
  }

  /** Successful information must still belong to the connected current owner at processing time. */
  informationResultCurrent(stationSn: string, result: InformationRefreshResult): boolean {
    const st = this.sessions.get(stationSn);
    return (
      !!st?.session.isConnected &&
      result.currentAtArrival === true &&
      result.sessionGeneration === st.generation &&
      this.storageCandidateOwnerMatches(stationSn, st)
    );
  }

  /** A healthy local adoption superseded this exact result, and its successor remains the current owner. */
  informationResultSupersededByRenewal(stationSn: string, result: InformationRefreshResult): boolean {
    const owner = this.informationOwners.get(result);
    const current = this.sessions.get(stationSn);
    return (
      owner?.renewalSuccessorGeneration !== undefined &&
      owner.renewalSuccessorGeneration === current?.generation &&
      owner.connectionRecord.epoch === this.epoch &&
      owner.session.closeOrigin === "local" &&
      current?.session.isConnected === true &&
      result.currentAtArrival === true &&
      this.storageCandidateOwnerMatches(stationSn, current)
    );
  }

  /** Every admission check is cache-only and is repeated inside the idle scheduler turn. */
  private recordingGate(
    scope: RecordingReadScope,
    own = false,
    cover = false,
    foreground = false,
  ): RecordingReadReason | undefined {
    const policy = this.deps.recordings;
    if (!policy?.enabled) return "disabled";
    if (scope.identityKey?.length !== 32) return "store_unavailable";
    const allowed = new Set(policy.allowedCameras);
    const identity = this.deps.identity();
    const account = identity?.accountUserId ?? identity?.userId;
    if (
      !account ||
      recordingAccountNamespace(scope.identityKey, account) !== scope.accountNamespace ||
      scope.stationSn !== policy.stationBinding ||
      allowed.size < 1 ||
      scope.cameraSns.size !== allowed.size ||
      [...scope.cameraSns].some((sn) => !allowed.has(sn))
    )
      return "scope_invalid";
    if (this.playbackHolds.has(scope.stationSn)) return "busy";
    const station = this.deps.findDevice(scope.stationSn);
    if (!station || !RtcCommandRouter.claimsDevice(station)) return "scope_invalid";
    for (const sn of allowed) {
      const camera = this.deps.findDevice(sn);
      if (!camera || camera.stationSn !== station.sn) return "scope_invalid";
    }
    if (this.deps.recordingsAllowed?.(scope) === false) return "busy";
    const st = this.sessions.get(scope.stationSn);
    if (
      !st?.session.isConnected ||
      st.connectedAtMonotonicMs === undefined ||
      !this.storageCandidateOwnerMatches(scope.stationSn, st)
    )
      return "owner_unavailable";
    if (st.informationTainted || !st.lastInformationRead) return "owner_unhealthy";
    if (performance.now() - st.connectedAtMonotonicMs < (foreground ? 5000 : OWNER_OBSERVE_MS)) return "observing";
    if (
      this.playbackActive() ||
      this.playbackUnresolved ||
      this.lives.has(scope.stationSn) ||
      this.eventTableProbes.has(scope.stationSn) ||
      st.replacement ||
      st.refreshPending ||
      st.leases !== (own ? 1 : 0) ||
      st.pendingExchanges !== (own ? 1 : 0) ||
      (own ? st.scheduler.snapshot().queued !== 0 : !st.scheduler.idle) ||
      (!own && this.recordingReads.has(scope.stationSn))
    )
      return "busy";
    if (!foreground && performance.now() - (this.recordingDemandAt.get(scope.stationSn) ?? -Infinity) < READ_QUIET_MS)
      return "quiet_period";
    const renewalMonotonic = st.refreshDueMonotonicMs ?? this.renewalDueMonotonicMs(st);
    if (!foreground && renewalMonotonic - performance.now() <= CATALOG_TIMEOUT_MS + RENEWAL_RESERVE_MS)
      return "renewal_due";
    this.pruneEventTableReplies();
    if (this.eventTableReplies.size + this.eventThumbReplies.size >= 16) return "reply_capacity";
    if (foreground) return;
    const budget = this.recordingAttempts.get(scope.stationSn);
    const coverToCover = cover && budget?.lastWasCover;
    const quiet = coverToCover ? this.recordingPacing.coverQuietMs : READ_QUIET_MS;
    const gap = coverToCover ? this.recordingPacing.coverGapMs : cover ? COVER_START_GAP_MS : READ_QUIET_MS;
    if (performance.now() - (budget?.finished ?? -Infinity) < quiet) return "quiet_period";
    if (performance.now() - (budget?.coverFinished ?? -Infinity) < gap) return "quiet_period";
    return;
  }

  /** Atomically replace runtime cover pacing; null resets defaults without changing admission history. */
  setRecordingPacing(update: Partial<RecordingPacing> | null = null): RecordingPacing {
    this.recordingPacing = recordingPacing(update, this.recordingPacing);
    return { ...this.recordingPacing };
  }

  /** One count-parameterized station query; never acquires, reconnects or retries an owner. */
  readRecordingCatalog(scope: RecordingReadScope, opts: RecordingReadOptions = {}): Promise<CatalogReadResult> {
    return this.readRecording(scope, undefined, opts) as Promise<CatalogReadResult>;
  }

  /** One sealed observed path, without a table reread or a newest-image fallback. */
  readRecordingCover(
    scope: RecordingReadScope,
    selector: InternalCoverSelector,
    opts: RecordingReadOptions = {},
  ): Promise<CoverReadResult> {
    if (!selector || typeof selector !== "object")
      return Promise.resolve({ status: "unavailable", reason: "selector_invalid" });
    return this.readRecording(scope, selector, opts) as Promise<CoverReadResult>;
  }

  private async readRecording(
    input: RecordingReadScope,
    selector: InternalCoverSelector | undefined,
    opts: RecordingReadOptions,
  ): Promise<CatalogReadResult | CoverReadResult> {
    const personProbe = input?.stationSn ? this.preemptEventPersonProbe(input.stationSn) : undefined;
    if (personProbe) await personProbe;
    const failure = (
      reason: RecordingReadReason,
      status: RecordingReadFailure["status"] = "deferred",
    ): RecordingReadFailure => ({ status, reason });
    const started = performance.now();
    const queryCount = opts.queryCount ?? CATALOG_QUERY_COUNT;
    if (
      !Number.isInteger(queryCount) ||
      queryCount < 1 ||
      queryCount > CATALOG_QUERY_COUNT_MAX ||
      (selector && opts.queryCount !== undefined)
    )
      return failure("invalid_options", "unavailable");
    const timeout = opts.timeoutMs ?? CATALOG_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > CATALOG_TIMEOUT_MS)
      return failure("invalid_options", "unavailable");
    if (
      opts.beforeRecordId !== undefined &&
      (selector || !Number.isSafeInteger(opts.beforeRecordId) || opts.beforeRecordId <= 1)
    )
      return failure("invalid_options", "unavailable");
    if (opts.signal?.aborted) return failure("aborted", "unavailable");
    if (input?.identityKey?.length !== 32) return failure("store_unavailable", "unavailable");
    try {
      const scope: RecordingReadScope = {
        ...input,
        identityKey: Uint8Array.from(input.identityKey),
        cameraSns: new Set(input.cameraSns),
      };
      const selected = selector ? { ...selector } : undefined;
      const gate = this.recordingGate(scope, false, !!selected);
      if (gate)
        return failure(
          gate,
          ["disabled", "scope_invalid", "store_unavailable"].includes(gate) ? "unavailable" : "deferred",
        );
      if (selected && !verifyRecordingSelector(scope, selected)) return failure("selector_invalid", "unavailable");
      if (selected && this.eventThumbReplies.has(selected.thumbPath)) return failure("selector_reserved");
      const budget: RecordingAttemptBudget = this.recordingAttempts.get(scope.stationSn) ?? { covers: [] };
      const continuation = opts.beforeRecordId !== undefined;
      if (continuation && started - (budget.tableFinished ?? -Infinity) < COVER_START_GAP_MS)
        return failure("quiet_period");
      if (continuation && (budget.catalog === undefined || opts.beforeRecordId !== budget.nextBefore))
        return failure("invalid_options", "unavailable");
      budget.covers = budget.covers.filter((time) => started - time < 60_000);
      if (
        selected
          ? !!this.recordingPacing.coverRatePerMinute && budget.covers.length >= this.recordingPacing.coverRatePerMinute
          : !continuation && started - (budget.catalog ?? -Infinity) < CATALOG_MIN_ATTEMPT_MS
      )
        return failure("rate_limited");
      const st = this.sessions.get(scope.stationSn)!;
      const generation = st.generation;
      const topology = this.deps.recordingsTopology?.();
      const controller = new AbortController();
      const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
      const deadlineMs = started + timeout;
      const timer = setTimeout(() => controller.abort("deadline"), Math.max(0, deadlineMs - performance.now()));
      const continuity = () => ({
        ownerContinuous: st.session.isConnected && this.storageCandidateOwnerMatches(scope.stationSn, st),
        generationContinuous: this.sessions.get(scope.stationSn) === st && st.generation === generation,
      });
      const watch = setInterval(() => {
        try {
          if (
            !continuity().ownerContinuous ||
            !continuity().generationContinuous ||
            this.deps.recordingsAllowed?.(scope) === false ||
            this.deps.recordingsTopology?.() !== topology
          )
            controller.abort();
        } catch {
          controller.abort();
        }
      }, 10);
      const transaction = String(
        (this.lastEventTableTransaction = Math.max(Date.now(), this.lastEventTableTransaction + 1)),
      );
      this.recordingAttempts.set(scope.stationSn, budget);
      if (selected) budget.covers.push(started);
      else if (continuation) {
        budget.nextBefore = null;
      } else {
        budget.catalog = started;
        budget.nextBefore = null;
      }
      this.recordingReads.set(scope.stationSn, controller);
      st.leases++;
      st.pendingExchanges++;
      if (st.idle) clearTimeout(st.idle);
      let exchange: Promise<CatalogReadResult | CoverReadResult> | undefined;
      let eventRowsRead = false;
      const outcome = (value: EventTableReceipt["outcome"]): RecordingReadFailure =>
        failure(
          value === "abandoned"
            ? "aborted"
            : value === "owner_changed"
              ? "owner_changed"
              : value.includes("timeout")
                ? "timeout"
                : value === "send_refused"
                  ? "send_refused"
                  : "invalid_reply",
          "unavailable",
        );
      try {
        const result = await st.scheduler.enqueue({
          target: scope.stationSn,
          kind: "read",
          priority: "routine",
          sendByMs: deadlineMs,
          signal,
          run: (sharedSignal) => {
            exchange = (async () => {
              const gate = this.recordingGate(scope, true, !!selected);
              if (
                gate ||
                signal.aborted ||
                sharedSignal.aborted ||
                performance.now() >= deadlineMs ||
                this.deps.recordingsTopology?.() !== topology
              )
                return failure(gate ?? "aborted");
              const activeSignal = AbortSignal.any([signal, sharedSignal]);
              const observation = {
                subscribe: (observe: (bytes: number, frame: PortalResponse) => void) => {
                  this.eventTableObservers.set(st.session, observe);
                  return () => {
                    if (this.eventTableObservers.get(st.session) === observe)
                      this.eventTableObservers.delete(st.session);
                  };
                },
                issued: () => {
                  if (selected) this.eventThumbReplies.set(selected.thumbPath, { owner: st, expiresAtMs: Infinity });
                  else this.eventTableReplies.set(transaction, { owner: st, expiresAtMs: Infinity });
                },
              };
              let result: CatalogReadResult | CoverReadResult;
              if (selected) {
                const image = await collectThumbnail(
                  st.session,
                  st.storageCandidateOwner.accountId,
                  st.seg.next(),
                  selected.thumbPath,
                  activeSignal,
                  deadlineMs,
                  continuity,
                  observation,
                );
                result =
                  image.outcome === "success" && image.jpeg
                    ? { status: "ok", jpeg: image.jpeg }
                    : outcome(image.outcome);
              } else {
                let normalized: CatalogReadResult | undefined;
                const table = await collectEventTableCandidate(
                  st.session,
                  st.storageCandidateOwner.accountId,
                  st.seg.next(),
                  transaction,
                  activeSignal,
                  deadlineMs,
                  continuity,
                  observation,
                  (rows, envelopeValid) => {
                    eventRowsRead = true;
                    this.logEventRowKeys(rows);
                    eventRowCodes.writeRows(rows, this.deps.recordingTimeZone, scope.stationSn);
                    normalized = normalizeRecordingRows(
                      rows,
                      scope,
                      scope.identityKey,
                      Date.now(),
                      this.deps.recordingTimeZone,
                      queryCount,
                    );
                    if (normalized.status === "ok") {
                      normalized.page.consistent &&= envelopeValid;
                      if (
                        continuation &&
                        (normalized.page.newestRecordId === null ||
                          normalized.page.newestRecordId >= opts.beforeRecordId!)
                      )
                        normalized.page.consistent = false;
                      budget.nextBefore = normalized.page.consistent ? normalized.page.nextBefore : null;
                    }
                  },
                  opts.beforeRecordId,
                  queryCount,
                );
                result =
                  (table.outcome === "success" || table.outcome === "empty") && normalized
                    ? normalized
                    : outcome(table.outcome);
              }
              if (activeSignal.aborted)
                return failure(activeSignal.reason === "deadline" ? "timeout" : "aborted", "unavailable");
              if (!continuity().ownerContinuous || !continuity().generationContinuous)
                return failure("owner_changed", "unavailable");
              if (performance.now() >= deadlineMs) return failure("timeout", "unavailable");
              if (this.deps.recordingsAllowed?.(scope) === false || this.deps.recordingsTopology?.() !== topology)
                return failure("scope_invalid", "unavailable");
              return result;
            })();
            return exchange;
          },
        });
        if (signal.aborted) return failure(signal.reason === "deadline" ? "timeout" : "aborted", "unavailable");
        if (!continuity().ownerContinuous || !continuity().generationContinuous)
          return failure("owner_changed", "unavailable");
        if (this.deps.recordingsAllowed?.(scope) === false || this.deps.recordingsTopology?.() !== topology)
          return failure("scope_invalid", "unavailable");
        return result;
      } catch {
        if (exchange) await exchange.catch(() => {});
        return failure(
          signal.reason === "deadline" || performance.now() >= deadlineMs ? "timeout" : "aborted",
          "unavailable",
        );
      } finally {
        clearTimeout(timer);
        clearInterval(watch);
        const issued = selected
          ? this.eventThumbReplies.get(selected.thumbPath)
          : this.eventTableReplies.get(transaction);
        if (issued?.owner === st) issued.expiresAtMs = performance.now() + 60_000;
        if (!selected) budget.tableFinished = performance.now();
        budget.finished = performance.now();
        budget.lastWasCover = !!selected;
        if (selected || opts.beforeRecordId !== undefined) budget.coverFinished = performance.now();
        if (this.recordingReads.get(scope.stationSn) === controller) this.recordingReads.delete(scope.stationSn);
        st.pendingExchanges--;
        this.release(scope.stationSn, st);
        if (eventRowsRead) {
          this.logEventPersonProbeOnce("armed");
          setImmediate(() => this.probeEventPersons(scope.stationSn, st));
        } else if (!selected) {
          this.countEventPersonProbe("no_event_rows");
          this.logEventPersonProbeOnce("trigger_skipped reason=no_event_rows");
        }
      }
    } catch {
      return failure("scope_invalid", "unavailable");
    }
  }

  /** One opt-in table read on an existing idle owner; absolute deadline, no acquisition or retry. */
  configurePlaybackSafety(unresolved: boolean, marker: (unresolved: boolean) => void, armed = true): void {
    this.playbackUnresolved ||= unresolved;
    this.playbackMarker = armed ? marker : undefined;
    for (const st of this.sessions.values()) {
      if (this.playbackUnresolved) this.guardUnresolvedPlayback(st);
      else if (!armed) {
        st.session.attachIngressGuard(undefined);
        st.playbackObservation = undefined;
      } else if (!st.playbackObservation) this.observePlaybackOwner(st);
    }
  }

  /** A stored-playback capture is running on some station. */
  playbackActive(): boolean {
    return this.playbackProbes.size > 0;
  }

  /** Fixed counters expose normal taint/drop/re-establishment without retaining public identities. */
  getPlaybackSafetyDiagnostics() {
    return {
      ...this.playbackHealth,
      unresolved:
        this.playbackUnresolved ||
        this.playbackHolds.size > 0 ||
        [...this.sessions.values()].some((st) => st.playbackRecoveryBlocked),
      reconnect: { ...this.playbackReconnect },
      active: this.playbackProbes.size > 0,
      reestablishedAgeMs:
        this.playbackReestablishedAt === undefined
          ? null
          : Math.max(0, Math.floor(performance.now() - this.playbackReestablishedAt)),
    };
  }

  private observePlaybackOwner(st: StationSession): void {
    const guard = new PlaybackIngress({
      observeOnly: true,
      liveTargetAmbiguous: () => st.liveTargetAmbiguous === true,
      end: () => {},
      media: () => {},
    });
    st.playbackObservation = guard;
    st.session.attachIngressGuard(guard);
  }

  private guardUnresolvedPlayback(st: StationSession): void {
    const guard = new PlaybackIngress({ end: () => {}, media: () => {} });
    st.session.attachIngressGuard(guard);
  }

  /**
   * Probes require one-use authority; clips require sealed selection authority on an existing owner.
   * Age renewal is optional, with no documented hard expiry; clip leases defer it inside expected duration plus 20 seconds.
   */
  async readEventPlaybackCandidate(
    stationSn: string,
    opts: {
      enabled?: boolean;
      clip?: {
        scope: RecordingReadScope;
        selector: InternalPlaybackSelector;
        video: (data: Buffer, timing?: { nativeTimestamp: number }) => void;
        file?: (data: Buffer) => void;
        mediaReady?: (receipt: PlaybackReceipt) => void;
        experiment?: import("./playback-telemetry.js").PlaybackExperiment;
        transferSpeed?: 1 | 2;
        timelineOriginMs?: number;
      };
      signal?: AbortSignal;
      timeoutMs?: number;
      deadlineMs?: number;
      cameras?: ReadonlySet<string>;
      excluded?: ReadonlySet<string>;
      fresh?: () => boolean;
      beforeDispatch?: () => void;
      nativeMessage?: (direction: "in" | "out", message: unknown) => void;
    } = {},
  ): Promise<PlaybackReceipt> {
    const personProbe = this.preemptEventPersonProbe(stationSn);
    if (personProbe) await personProbe;
    const started = performance.now();
    let recordingAdmission: RecordingReadReason | undefined;
    if (opts.clip) {
      if (!verifyPlaybackSelector(opts.clip.scope, opts.clip.selector) || opts.clip.scope.stationSn !== stationSn)
        throw Object.assign(new Error("Playback selection unavailable"), { reason: "not_found" });
      this.preemptRecordingReads(stationSn);
      recordingAdmission = this.recordingGate(opts.clip.scope, false, false, true);
    }
    this.preemptRecordingReads(stationSn);
    const download = opts.clip?.experiment?.mode === "download";
    const captureMs = download
      ? downloadCaptureMs(opts.clip!.selector.expectedMs)
      : opts.clip
        ? Math.min(2147452647, opts.clip.selector.expectedMs * 3 + 15000)
        : 8000;
    const timeout = opts.timeoutMs ?? (opts.clip ? captureMs + 16000 : 24000);
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > (opts.clip ? 2147483647 : 24000))
      throw new RangeError("Playback deadline invalid");
    const deadlineMs = Math.min(started + timeout, opts.deadlineMs ?? started + timeout);
    const st = this.sessions.get(stationSn);
    const generation = st?.generation;
    const continuous = () =>
      !!st &&
      st.session.isConnected &&
      this.sessions.get(stationSn) === st &&
      st.generation === generation &&
      this.storageCandidateOwnerMatches(stationSn, st);
    const controller = new AbortController();
    const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
    const renewalAt = () => this.renewalDueMonotonicMs(st);
    const startAllowed = () =>
      continuous() &&
      opts.fresh?.() === true &&
      !st!.informationTainted &&
      !st!.playbackRecoveryBlocked &&
      !st!.replacement &&
      (!st!.refreshPending || (!!opts.clip && candidate.receipt.startAttempted)) &&
      (!this.playbackProbes.has(stationSn) || (st!.leases === 1 && st!.pendingExchanges === 1)) &&
      st!.scheduler.snapshot().queued === 0 &&
      (!!opts.clip || renewalAt() > deadlineMs + 5000);
    let clipUnresolved = false;
    let clipFinished = false;
    const candidate = new EventPlaybackCandidate({
      nativeMessage: opts.nativeMessage,
      experiment: opts.clip?.experiment,
      transferSpeed: opts.clip?.transferSpeed,
      timelineOriginMs: opts.clip?.timelineOriginMs,
      timeZone: this.deps.recordingTimeZone,
      transient: !!opts.clip,
      captureMs,
      expectedMs: opts.clip?.selector.expectedMs,
      video: opts.clip?.video,
      file: opts.clip?.file,
      camera: opts.clip?.selector.cameraSn,
      deadlineMs,
      continuous,
      startAllowed,
      signal,
      send: (packet) => !!st && st.session.sendCommand(packet),
      segment: () => st!.seg.next(),
      account: st?.storageCandidateOwner.accountId ?? "",
      marker: (value) => {
        if (opts.clip) return;
        if (!this.playbackMarker) throw new Error("Playback marker unavailable");
        try {
          this.playbackMarker(value);
        } catch (error) {
          this.playbackHealth.latchPersistenceFailures++;
          throw error;
        }
      },
      latch: (value) => {
        if (opts.clip) {
          clipUnresolved = value;
          if (value && clipFinished && st && this.sessions.get(stationSn) === st)
            void this.reconnectPlayback(stationSn, st);
        } else this.playbackUnresolved = value;
      },
      liveAllowed: () =>
        !this.playbackUnresolved &&
        !!this.lives.get(stationSn)?.live &&
        this.sessions.get(stationSn) === st &&
        !st!.liveTargetAmbiguous,
    });
    const observation = st?.playbackObservation;
    candidate.receipt.playbackObservation = observation?.observationEvidence();
    if (recordingAdmission && ["disabled", "scope_invalid", "store_unavailable"].includes(recordingAdmission)) {
      const gate = recordingAdmission as PlaybackAdmissionGate;
      candidate.receipt.admissionGateName = gate;
      candidate.receipt.admissionGate = PLAYBACK_ADMISSION_GATES.indexOf(gate);
      return candidate.observe();
    }
    const admission = [
      () => !opts.enabled,
      () => !this.playbackMarker,
      () => !opts.cameras?.size,
      () => !opts.clip && !opts.excluded?.size,
      () => this.playbackUnresolved,
      () => !st,
      () => !continuous(),
      () => opts.signal?.aborted,
      () => !observation,
      () => performance.now() - observation!.observedSinceMs < (opts.clip ? 5000 : 60000),
      () => !observation!.ordinaryFrames,
      () => !observation!.keepalives,
      () => !observation!.prestartSafe(),
      () => !st!.lastInformationRead,
      () => st!.connectedAtMs === undefined,
      () => st!.informationTainted,
      () => st!.leases !== 0,
      () => st!.pendingExchanges !== 0,
      () => !st!.scheduler.idle,
      () => st!.replacement,
      () => st!.refreshPending,
      () => this.lives.has(stationSn),
      () => this.playbackProbes.size,
      () => this.eventTableProbes.size,
      () => !opts.clip && renewalAt() - performance.now() < 30000,
      () => !startAllowed(),
    ].findIndex((blocked) => !!blocked());
    if (admission !== -1) {
      candidate.receipt.admissionGate = admission + 1;
      candidate.receipt.admissionGateName = PLAYBACK_ADMISSION_GATES[admission + 1]!;
      return candidate.observe();
    }
    if (recordingAdmission) {
      const gates: Partial<Record<RecordingReadReason, PlaybackAdmissionGate>> = {
        busy: "recording_busy",
        observing: "observation_window",
        renewal_due: "renewal_soon",
        owner_unhealthy: "no_information",
        owner_unavailable: "no_owner",
        reply_capacity: "reply_capacity",
      };
      const gate: PlaybackAdmissionGate = this.playbackHolds.has(stationSn)
        ? "reconnect_hold"
        : (gates[recordingAdmission] ?? "scope_invalid");
      candidate.receipt.admissionGateName = gate;
      candidate.receipt.admissionGate = PLAYBACK_ADMISSION_GATES.indexOf(gate);
      return candidate.observe();
    }
    if (!st) return candidate.observe();
    candidate.mark("admissionGrantedMs");
    const selectedIce = st.session.getSelectedIceCandidateTypes?.();
    candidate.receipt.selectedIceCandidateType = selectedIce?.local;
    candidate.receipt.selectedRemoteIceCandidateType = selectedIce?.remote;
    opts.beforeDispatch?.();
    st.session.attachIngressGuard(candidate.ingress);
    let finishPlayback!: () => void;
    const finished = new Promise<void>((resolve) => {
      finishPlayback = resolve;
    });
    this.playbackProbes.set(stationSn, { controller, candidate, finished });
    st.leases++;
    st.pendingExchanges++;
    if (st.idle) clearTimeout(st.idle);
    const timer = setTimeout(() => controller.abort("deadline"), Math.max(0, deadlineMs - performance.now()));
    let exchange: Promise<void> | undefined;
    this.lastEventTableTransaction = Math.max(Date.now(), this.lastEventTableTransaction + 1);
    const transaction = String(this.lastEventTableTransaction);
    try {
      await st.scheduler.enqueue({
        target: stationSn,
        kind: "read",
        priority: "routine",
        sendByMs: deadlineMs,
        run: () =>
          (exchange = (async () => {
            if (!startAllowed() || signal.aborted) return;
            if (opts.clip) {
              const selection = opts.clip.selector;
              if (selection.begin * 1000 + selection.expectedMs > Date.now() - 10000) {
                candidate.end("time_refused");
                return;
              }
              const selectors = reservePlaybackSelectors(st.playbackSelectors);
              if (!selectors) return;
              candidate.receipt.selectionOutcome = "selected";
              await candidate.capture(selection, selectors);
              return;
            }
            let rows: unknown[] = [];
            const tableDeadline = Math.min(deadlineMs - 15000, performance.now() + 8000);
            const tableTimer = setTimeout(
              () => controller.abort("deadline"),
              Math.max(0, tableDeadline - performance.now()),
            );
            let table: EventTableReceipt;
            try {
              table = await collectEventTableCandidate(
                st.session,
                st.storageCandidateOwner.accountId,
                st.seg.next(),
                transaction,
                signal,
                tableDeadline,
                () => ({ ownerContinuous: continuous(), generationContinuous: continuous() }),
                {
                  subscribe: (observer) => {
                    this.eventTableObservers.set(st.session, observer);
                    return () => {
                      this.eventTableObservers.delete(st.session);
                    };
                  },
                  issued: () => {
                    this.eventTableReplies.set(transaction, { owner: st, expiresAtMs: Number.POSITIVE_INFINITY });
                  },
                },
                (value) => {
                  rows = value;
                },
              );
            } finally {
              clearTimeout(tableTimer);
            }
            if (table.outcome !== "success" || !startAllowed() || signal.aborted) return;
            const selected = selectPlayback(
              rows,
              opts.cameras!,
              opts.excluded!,
              Date.now(),
              this.deps.recordingTimeZone,
            );
            candidate.receipt.selectionOutcome = selected.selectionOutcome;
            if (selected.selectionOutcome !== "selected") {
              candidate.end("time_refused");
              return;
            }
            const selectors = reservePlaybackSelectors(st.playbackSelectors);
            if (!selectors) return;
            await candidate.capture(selected, selectors);
          })()),
      });
    } catch {
      if (exchange) {
        try {
          await exchange;
        } catch {}
      }
      candidate.end("owner_changed");
    } finally {
      candidate.finalize();
      st.pendingExchanges--;
    }
    let receipt: PlaybackReceipt;
    try {
      receipt = await candidate.observe(!!opts.clip);
      if (opts.clip && receipt.captureOutcome === "eof" && receipt.boundedMediaObserved) {
        try {
          candidate.mark("mediaReadyMs");
          receipt.timeline = { ...candidate.receipt.timeline };
          opts.clip.mediaReady?.(structuredClone(receipt));
        } catch {}
      }
    } finally {
      clearTimeout(timer);
      const issued = this.eventTableReplies.get(transaction);
      if (issued) issued.expiresAtMs = performance.now() + 60000;
      this.playbackProbes.delete(stationSn);
      candidate.ingress.stopExpiry();
      try {
        this.release(stationSn, st);
      } finally {
        clipFinished = true;
        if (opts.clip && (clipUnresolved || (download && candidate.receipt.startAttempted)))
          void this.reconnectPlayback(stationSn, st);
        finishPlayback();
      }
    }
    if (opts.clip) {
      if (!receipt.startAttempted && receipt.captureOutcome === "not_admitted") {
        receipt.admissionGate = PLAYBACK_ADMISSION_GATES.indexOf("start_not_allowed");
        receipt.admissionGateName = "start_not_allowed";
      }
      const reconnect = this.playbackHolds.get(stationSn);
      Object.assign(
        receipt,
        reconnect ? await reconnect.settled : { reconnectOutcome: "not_needed", reconnectDurationMs: 0 },
      );
    }
    candidate.mark("releaseSettledMs");
    receipt.timeline = { ...candidate.receipt.timeline };
    return receipt;
  }

  /** Dynamic policy is evaluated only for a new shared session, with a closed fallback. */
  private sessionIcePolicy(): "relay" | "all" {
    try {
      const value = this.deps.icePolicyAtSessionCreation?.();
      if (value === "relay" || value === "all") return value;
    } catch {}
    return this.deps.icePolicy ?? "relay";
  }

  /** Retire uncertain playback ownership with one bounded replacement and no persistent state. */
  private reconnectPlayback(sn: string, original: StationSession) {
    const existing = this.playbackHolds.get(sn);
    if (existing) return existing.settled;
    const started = performance.now();
    const deferred = Promise.withResolvers<{
      reconnectOutcome: "connected" | "failed" | "timed_out";
      reconnectDurationMs: number;
    }>();
    let done = false;
    const finish = (outcome: "connected" | "failed" | "timed_out") => {
      if (done) return;
      done = true;
      clearTimeout(cap);
      if (outcome !== "connected" && this.sessions.get(sn) === original) {
        this.cancelRefresh(sn, original);
        original.playbackRecoveryBlocked = true;
        this.guardUnresolvedPlayback(original);
      }
      this.playbackHolds.delete(sn);
      this.playbackReconnect[outcome === "timed_out" ? "timedOut" : outcome]++;
      this.deps.logger?.info?.(`[rtc] playback reconnect ${outcome}`);
      deferred.resolve({
        reconnectOutcome: outcome,
        reconnectDurationMs: Math.max(0, Math.round(performance.now() - started)),
      });
    };
    const cap = setTimeout(() => finish("timed_out"), 60_000);
    this.playbackHolds.set(sn, { settled: deferred.promise, finish });
    this.playbackReconnect.attempts++;
    void this.replaceSession(sn, original, true).then(
      () =>
        finish(
          this.sessions.get(sn) !== original && this.sessions.get(sn)?.session.isConnected ? "connected" : "failed",
        ),
      () => finish("failed"),
    );
    return deferred.promise;
  }

  /** Live starts and foreground playback wait only for the current station's bounded recovery. */
  private async waitForPlaybackReconnect(sn: string, signal?: AbortSignal): Promise<void> {
    const hold = this.playbackHolds.get(sn);
    if (hold) await untilAborted(hold.settled, signal);
  }

  /** Full-duration capture holds optional refreshes until same-owner cleanup has finished. */
  playbackFullClipActive(): boolean {
    return [...this.playbackProbes.values()].some(({ candidate }) => candidate.fullClip);
  }

  /** One opt-in table read on an existing idle owner; absolute deadline, no acquisition or retry. */
  readEventTableCandidate(
    stationSn: string,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<EventTableReceipt> {
    return this.readEventCandidate(stationSn, opts);
  }

  /** Newest crop metadata over FULL_TABLE on an existing idle owner; no acquisition, keepalive or retry. */
  async readRecentPersonCrops(stationSn: string, opts: RecentPersonCropOptions = {}): Promise<RecentPersonCropResult> {
    return this.readPersonTable(stationSn, opts, "record_crop_picture_info", 20, projectPersonCrop);
  }

  /** Sanitized roster over FULL_TABLE on an existing idle owner; no acquisition, keepalive or retry. */
  async readStationPersonRoster(
    stationSn: string,
    opts: StationPersonRosterOptions = {},
  ): Promise<StationPersonRosterResult> {
    return this.readPersonTable(stationSn, opts, "person_basic_info", 100, projectPersonRosterRow);
  }

  /** Strict person-table reads share admission, bounded collection and final receipt validation. */
  private async readPersonTable<Row>(
    stationSn: string,
    opts: RecentPersonCropOptions,
    table: EventPersonProbeTable,
    defaultCount: number,
    projectRow: (raw: unknown) => Row,
  ): Promise<{ outcome: EventTableReceipt["outcome"]; rows?: Row[] }> {
    const count = opts.count ?? defaultCount;
    const timeoutMs = opts.timeoutMs ?? 2000;
    if (
      !Number.isSafeInteger(count) ||
      count < 1 ||
      count > 100 ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 2000
    )
      throw new RangeError(
        `${table === "record_crop_picture_info" ? "Crop" : "Roster"} read options are outside their bounds`,
      );
    let rows: Row[] | undefined;
    const receipt = await this.readEventCandidate(
      stationSn,
      { ...opts, timeoutMs, queryCount: count },
      undefined,
      table,
      (raw, envelopeValid) => {
        if (envelopeValid && raw.length <= count) rows = raw.map(projectRow);
      },
    );
    if (receipt.outcome !== "success" && receipt.outcome !== "empty") return { outcome: receipt.outcome };
    return rows ? { outcome: receipt.outcome, rows } : { outcome: "invalid_reply" };
  }

  /** One table followed by at most one stored JPEG on the same admitted owner. */
  async readEventThumbnailCandidate(
    stationSn: string,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<EventThumbnailReceipt & { jpeg?: Buffer; raw?: Buffer }> {
    const thumb: { file?: string; image?: ThumbnailImageResult; table?: EventTableReceipt; shapes?: ThumbnailShapes } =
      {};
    const result = await this.readEventCandidate(stationSn, opts, thumb);
    const success = result.outcome === "success" && !!thumb.image?.jpeg;
    const raw =
      result.outcome === "invalid_reply" &&
      result.ownerContinuous &&
      result.generationContinuous &&
      !opts.signal?.aborted &&
      !!thumb.image &&
      performance.now() < thumb.image.deadlineMs
        ? thumb.image?.raw
        : undefined;
    return {
      contentDiagnostics: thumb.image?.contentDiagnostics ?? null,
      ...(raw ? { raw } : {}),
      outcome: result.outcome,
      elapsedMs: result.elapsedMs,
      tableElapsedMs: thumb.table?.elapsedMs ?? null,
      imageElapsedMs: thumb.image?.elapsedMs ?? null,
      rowCount: thumb.table?.rowCount ?? result.rowCount,
      shapes: thumb.shapes ?? thumbnailShapes([]),
      imageBytes: success ? thumb.image!.jpeg!.length : (raw?.length ?? null),
      jpegValid: success,
      width: thumb.image?.contentDiagnostics?.width ?? null,
      height: thumb.image?.contentDiagnostics?.height ?? null,
      tableResultCode: thumb.table?.resultCode ?? result.resultCode,
      imageResultCode: thumb.image?.resultCode ?? null,
      ownerContinuous: result.ownerContinuous,
      generationContinuous: result.generationContinuous,
      ...(success ? { jpeg: thumb.image!.jpeg } : {}),
    };
  }

  /** Person probes cancel through the collector, retaining scheduler ownership until exchange cleanup completes. */
  private async readEventCandidate(
    stationSn: string,
    opts: { signal?: AbortSignal; timeoutMs?: number; queryCount?: number },
    thumb?: { file?: string; image?: ThumbnailImageResult; table?: EventTableReceipt; shapes?: ThumbnailShapes },
    personProbe?: EventPersonProbeTable,
    onPersonRows?: (rows: unknown[], envelopeValid: boolean) => void,
  ): Promise<EventTableReceipt & { refusal?: EventPersonProbeRefusal }> {
    if (!personProbe) this.preemptRecordingReads(stationSn);
    const started = performance.now();
    const limit = thumb ? 16_000 : 8_000;
    const timeoutMs = opts.timeoutMs ?? limit;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > limit)
      throw new RangeError("Event probe timeout is outside its bound");
    this.pruneEventTableReplies();
    const st = this.sessions.get(stationSn);
    const generation = st?.generation;
    const continuity = () => ({
      ownerContinuous: !!st && st.session.isConnected && this.storageCandidateOwnerMatches(stationSn, st),
      generationContinuous: !!st && this.sessions.get(stationSn) === st && st.generation === generation,
    });
    const refused = (refusal: EventPersonProbeRefusal): EventTableReceipt & { refusal?: EventPersonProbeRefusal } => ({
      outcome: "busy/not_admitted",
      ...(personProbe ? { refusal } : {}),
      elapsedMs: Math.max(0, Math.round(performance.now() - started)),
      compressedBytes: null,
      decompressedBytes: 0,
      rowCount: null,
      fieldTypes: {},
      resultCode: null,
      ...continuity(),
    });
    if (opts.signal?.aborted) return refused("aborted");
    if (!st) return refused("no_session");
    if (!st.session.isConnected) return refused("disconnected");
    if (st.connectedAtMs === undefined) return refused("not_connected_yet");
    if (st.informationTainted) return refused("information_tainted");
    if (st.leases !== 0) return refused("leases");
    if (st.pendingExchanges !== 0) return refused("pending_exchanges");
    if (!st.scheduler.idle) return refused("scheduler_busy");
    if (st.replacement) return refused("replacement");
    if (st.refreshPending) return refused("refresh_pending");
    if (this.lives.has(stationSn)) return refused("live_view");
    if (this.eventTableProbes.has(stationSn)) return refused("event_table_probe");
    if (this.playbackProbes.has(stationSn)) return refused("playback_probe");
    if (this.eventTableReplies.size + this.eventThumbReplies.size >= 16) return refused("reply_table_full");
    if (!continuity().ownerContinuous) return refused("owner_not_continuous");
    if (this.renewalDueMonotonicMs(st) - performance.now() <= 8_000) return refused("renewal_soon");
    const controller = new AbortController();
    const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
    const deadlineMs = started + timeoutMs;
    const tableDeadlineMs = Math.min(deadlineMs, started + 8_000);
    const tableTimer = setTimeout(() => controller.abort("deadline"), Math.max(0, tableDeadlineMs - performance.now()));
    const timer = setTimeout(() => controller.abort("deadline"), Math.max(0, deadlineMs - performance.now()));
    this.eventTableProbes.set(stationSn, controller);
    const personFinished = personProbe ? Promise.withResolvers<void>() : undefined;
    if (personFinished) this.eventPersonProbes.set(stationSn, { controller, finished: personFinished.promise });
    this.lastEventTableTransaction = Math.max(Date.now(), this.lastEventTableTransaction + 1);
    const transaction = String(this.lastEventTableTransaction);
    st.leases++;
    st.pendingExchanges++;
    if (st.idle) clearTimeout(st.idle);
    let result: (EventTableReceipt & { refusal?: EventPersonProbeRefusal }) | undefined;
    let exchange: Promise<EventTableReceipt> | undefined;
    try {
      result = await st.scheduler.enqueue({
        target: stationSn,
        kind: "read",
        priority: "routine",
        sendByMs: deadlineMs,
        signal: personProbe ? undefined : signal,
        run: async () => {
          if (signal.aborted) return refused("aborted");
          if (performance.now() >= deadlineMs) return refused("run_gate");
          if (!continuity().ownerContinuous || !continuity().generationContinuous)
            return refused("owner_not_continuous");
          if (this.lives.has(stationSn)) return refused("live_view");
          if (
            personProbe &&
            (st.informationTainted ||
              st.replacement ||
              st.refreshPending ||
              st.leases !== 1 ||
              st.pendingExchanges !== 1 ||
              st.scheduler.snapshot().queued !== 0 ||
              this.renewalDueMonotonicMs(st) - performance.now() <= 8_000)
          )
            return refused("run_gate");
          if (this.eventTableReplies.size + this.eventThumbReplies.size >= 16) return refused("reply_table_full");
          const observe = (observe: (decodedBytes: number, frame: PortalResponse) => void) => {
            this.eventTableObservers.set(st.session, observe);
            return () => {
              if (this.eventTableObservers.get(st.session) === observe) this.eventTableObservers.delete(st.session);
            };
          };
          exchange = (async () => {
            const table = await collectEventTableCandidate(
              st.session,
              st.storageCandidateOwner.accountId,
              st.seg.next(),
              transaction,
              signal,
              tableDeadlineMs,
              continuity,
              {
                subscribe: observe,
                issued: () =>
                  this.eventTableReplies.set(transaction, {
                    owner: st,
                    expiresAtMs: Number.POSITIVE_INFINITY,
                    table: personProbe ?? "history_record_info",
                  }),
              },
              thumb
                ? (rows) => {
                    thumb.shapes = thumbnailShapes(rows);
                    thumb.file = selectThumbnail(rows);
                  }
                : personProbe
                  ? (onPersonRows ?? ((rows) => this.logEventPersonKeys(personProbe, rows)))
                  : undefined,
              undefined,
              personProbe ? (opts.queryCount ?? eventPersonProbeRowCounts[personProbe]) : 20,
              personProbe ?? "history_record_info",
            );
            clearTimeout(tableTimer);
            if (!thumb) return table;
            thumb.table = table;
            if (table.outcome !== "success") return table;
            if (performance.now() >= tableDeadlineMs) return { ...table, outcome: "timeout" };
            if (!thumb.file) return { ...table, outcome: "invalid_reply" };
            // The only active scheduler job/lease is this invocation. Re-admit before the image send.
            if (
              signal.aborted ||
              performance.now() >= deadlineMs ||
              !continuity().ownerContinuous ||
              !continuity().generationContinuous ||
              st.informationTainted ||
              st.replacement ||
              st.refreshPending ||
              this.lives.has(stationSn) ||
              st.leases !== 1 ||
              st.pendingExchanges !== 1 ||
              st.scheduler.snapshot().queued !== 0 ||
              this.renewalDueMonotonicMs(st) - performance.now() <= 8_000 ||
              this.eventTableReplies.size + this.eventThumbReplies.size >= 16 ||
              this.eventThumbReplies.has(thumb.file)
            )
              return { ...table, outcome: signal.aborted ? "abandoned" : "busy/not_admitted" };
            const imageFile = thumb.file;
            thumb.image = await collectThumbnail(
              st.session,
              st.storageCandidateOwner.accountId,
              st.seg.next(),
              imageFile,
              signal,
              Math.min(deadlineMs, performance.now() + 8_000),
              continuity,
              {
                subscribe: observe,
                issued: () =>
                  this.eventThumbReplies.set(imageFile, { owner: st, expiresAtMs: Number.POSITIVE_INFINITY }),
              },
            );
            return { ...table, outcome: thumb.image.outcome };
          })();
          return exchange;
        },
      });
    } catch {
      result = exchange
        ? await exchange
        : { ...refused("run_gate"), outcome: performance.now() >= deadlineMs ? "timeout" : "abandoned" };
    } finally {
      clearTimeout(timer);
      clearTimeout(tableTimer);
      if (thumb?.file && thumb.image) {
        const imageReply = this.eventThumbReplies.get(thumb.file);
        if (imageReply) {
          if (thumb.image?.outcome === "send_refused") this.eventThumbReplies.delete(thumb.file);
          else imageReply.expiresAtMs = performance.now() + 60_000;
        }
      }
      const issued = this.eventTableReplies.get(transaction);
      if (issued) {
        if ((thumb?.table ?? result)?.outcome === "send_refused") this.eventTableReplies.delete(transaction);
        else issued.expiresAtMs = performance.now() + 60_000;
      }
      if (this.eventTableProbes.get(stationSn) === controller) this.eventTableProbes.delete(stationSn);
      st.pendingExchanges--;
      this.release(stationSn, st);
      if (this.eventPersonProbes.get(stationSn)?.controller === controller) this.eventPersonProbes.delete(stationSn);
      personFinished?.resolve();
    }
    const current = continuity();
    if (result.outcome === "success" || result.outcome === "empty") {
      if (!current.ownerContinuous || !current.generationContinuous)
        result = { ...result, outcome: "owner_changed", rowCount: null, fieldTypes: {} };
      else if (
        signal.aborted ||
        performance.now() >= deadlineMs ||
        (thumb?.image && performance.now() >= thumb.image.deadlineMs)
      )
        result = {
          ...result,
          outcome:
            signal.reason === "deadline" ||
            performance.now() >= deadlineMs ||
            (thumb?.image && performance.now() >= thumb.image.deadlineMs)
              ? "timeout"
              : "abandoned",
          rowCount: null,
          fieldTypes: {},
        };
    }
    return { ...result, ...current, elapsedMs: Math.max(0, Math.round(performance.now() - started)) };
  }

  /** One investigative storage read on an existing idle session, with no acquisition or retry. */
  async readStorageCandidate(
    stationSn: string,
    opts: InformationRefreshOptions & { ownerMatches?: () => boolean } = {},
  ) {
    this.preemptRecordingReads(stationSn);
    const timeoutMs = opts.timeoutMs ?? 8_000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15_000)
      throw new RangeError("Storage candidate timeout must be between 1 and 15000 milliseconds");
    opts.signal?.throwIfAborted();
    const device = this.deps.findDevice(stationSn);
    if (!device || !RtcCommandRouter.claimsDevice(device))
      throw new Error("Storage candidate requires a T9000 station");
    const st = this.sessions.get(stationSn);
    if (!st || !st.session.isConnected || st.informationTainted)
      throw new Error("Storage candidate requires an existing healthy session");
    if (st.leases !== 0 || st.replacement) throw new Error("Storage candidate session busy");
    if (this.storageCandidateSessions.has(st)) throw new Error("Storage candidate already attempted on this session");
    const identity = this.deps.identity();
    if (!identity) throw new Error("Storage candidate requires existing login");
    const member = ((device.raw ?? {}) as { member?: { admin_user_id?: unknown } }).member;
    const accountId = (typeof member?.admin_user_id === "string" && member.admin_user_id) || identity.userId;
    if (!this.storageCandidateOwnerMatches(stationSn, st))
      throw new Error("Storage candidate session ownership changed");
    if (opts.ownerMatches && !opts.ownerMatches()) throw new Error("Storage telemetry ownership changed");
    const deadline = new AbortController();
    const signal = opts.signal ? AbortSignal.any([opts.signal, deadline.signal]) : deadline.signal;
    const timer = setTimeout(() => deadline.abort(new Error("Storage candidate deadline expired")), timeoutMs);
    st.leases++;
    st.pendingExchanges++;
    if (st.idle) clearTimeout(st.idle);
    let exchangeStarted = false;
    let run: Promise<Awaited<ReturnType<typeof collectStorageCandidate>>> | undefined;
    try {
      run = st.scheduler.enqueue({
        target: stationSn,
        kind: "read",
        priority: "routine",
        sendByMs: performance.now() + timeoutMs,
        signal,
        run: async () => {
          signal.throwIfAborted();
          if (this.sessions.get(stationSn) !== st || !st.session.isConnected)
            throw new Error("Storage candidate session retired");
          if (!this.storageCandidateOwnerMatches(stationSn, st))
            throw new Error("Storage candidate session ownership changed");
          if (opts.ownerMatches && !opts.ownerMatches()) throw new Error("Storage telemetry ownership changed");
          exchangeStarted = true;
          return collectStorageCandidate(
            st.session,
            accountId,
            st.seg.next(),
            signal,
            () => this.storageCandidateSessions.add(st),
            stationSn,
            () =>
              this.sessions.get(stationSn) === st &&
              this.storageCandidateOwnerMatches(stationSn, st) &&
              (!opts.ownerMatches || opts.ownerMatches()),
          );
        },
      });
      return await untilAborted(run, signal);
    } catch (error) {
      if (exchangeStarted && run) return await run;
      throw error;
    } finally {
      clearTimeout(timer);
      st.pendingExchanges--;
      this.release(stationSn, st);
    }
  }

  private storageCandidateOwnerMatches(sn: string, st: StationSession): boolean {
    const device = this.deps.findDevice(sn);
    const identity = this.deps.identity();
    if (
      !device ||
      !identity ||
      device.sn !== sn ||
      !RtcCommandRouter.claimsDevice(device) ||
      device.model !== st.storageCandidateOwner.model
    )
      return false;
    const owner = st.storageCandidateOwner.identity;
    if (
      identity.authToken !== owner.authToken ||
      identity.userId !== owner.userId ||
      identity.accountUserId !== owner.accountUserId ||
      identity.gtoken !== owner.gtoken
    )
      return false;
    const member = ((device.raw ?? {}) as { member?: { admin_user_id?: unknown } }).member;
    const account = (typeof member?.admin_user_id === "string" && member.admin_user_id) || identity.userId;
    return account === st.storageCandidateOwner.accountId;
  }

  /** Automatic reads require an existing untainted session; selected callers may queue behind active exchanges. */
  informationRefreshReady(stationSn: string, allowBusy = false): boolean {
    const st = this.sessions.get(stationSn);
    return (
      !!st?.session.isConnected &&
      st.connectedAtMs !== undefined &&
      !st.informationTainted &&
      (allowBusy ||
        st.pendingExchanges === 0 ||
        (st.pendingExchanges === 1 &&
          (this.recordingReads.get(stationSn)?.signal.aborted === true || this.eventPersonProbes.has(stationSn))))
    );
  }

  /** Refresh information on a station, preserving the notification's temporal-only correlation. */
  async refreshInformation(stationSn: string, opts: InformationRefreshOptions = {}): Promise<InformationRefreshResult> {
    this.preemptRecordingReads(stationSn);
    const personProbe = this.preemptEventPersonProbe(stationSn);
    if (personProbe) await personProbe;
    const timeoutMs = opts.timeoutMs ?? 15_000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000)
      throw new RangeError("RTC information timeout must be an integer between 1 and 60000 milliseconds");
    opts.signal?.throwIfAborted();
    const device = this.deps.findDevice(stationSn);
    if (!device || !RtcCommandRouter.claimsDevice(device))
      throw new Error("RTC information requires a supported station");
    const deadline = new AbortController();
    const signal = opts.signal ? AbortSignal.any([opts.signal, deadline.signal]) : deadline.signal;
    const timer = setTimeout(() => deadline.abort(new Error("RTC information read timed out")), timeoutMs);
    const epoch = this.epoch;
    const startedAtMs = Date.now();
    const readId = ++this.nextInformationOperation;
    const source = opts.source && informationReadSources.includes(opts.source) ? opts.source : "unknown";
    let acquisitionId = readId;
    let phase: InformationOperationEvidence["phase"] = "acquisition";
    let failure: InformationOperationEvidence["failure"] = null;
    let completed = false;
    const transmission = { attempted: false };
    let observedSession: StationSession | undefined;
    let exchangeOwner: StationSession | undefined;
    let operationError: unknown;
    let lease: Awaited<ReturnType<RtcCommandRouter["sessionFor"]>> | undefined;
    try {
      const renewal = opts.waitForRenewal ? this.sessions.get(stationSn)?.replacement : undefined;
      if (renewal) await untilAborted(renewal.settled, signal);
      signal.throwIfAborted();
      const acquiring = this.sessionFor(stationSn, { signal });
      observedSession = this.sessions.get(stationSn);
      lease = await acquiring;
      phase = "queue";
      signal.throwIfAborted();
      const st = this.sessions.get(stationSn);
      if (!st || st.session !== lease.session) throw new Error("RTC information session closed");
      st.pendingExchanges++;
      exchangeOwner = st;
      const current = lease;
      const run = st.scheduler.enqueue({
        target: stationSn,
        kind: "read",
        mergeKey: "information",
        readId,
        onReadQueued: (owner) => {
          acquisitionId = owner ?? readId;
        },
        priority: opts.priority,
        notBeforeMs: opts.notBeforeMonotonicMs,
        sendByMs: performance.now() + Math.max(0, timeoutMs - (Date.now() - startedAtMs)),
        signal,
        run: async (sharedSignal) => {
          sharedSignal.throwIfAborted();
          if (this.sessions.get(stationSn) !== st || !st.session.isConnected)
            throw new Error("RTC information session closed");
          if (st.informationTainted) throw new Error("RTC information read unavailable until the session retires");
          phase = "exchange";
          return this.readInformation(
            st,
            current.accountId,
            current.seg.next(),
            sharedSignal,
            "current",
            transmission,
            {
              acquisitionId: readId,
              source,
            },
          );
        },
      });
      const result = await untilAborted(run, signal);
      this.informationOwners.set(result, st);
      completed = true;
      return result;
    } catch (error) {
      failure = informationReadFailure(error);
      if (
        error instanceof Error &&
        failure === "session_closed" &&
        !signal.aborted &&
        epoch === this.epoch &&
        observedSession?.renewalSuccessorGeneration !== undefined &&
        observedSession.renewalSuccessorGeneration === this.sessions.get(stationSn)?.generation &&
        observedSession.session.closeOrigin === "local" &&
        this.sessions.get(stationSn)?.session.isConnected === true &&
        this.storageCandidateOwnerMatches(stationSn, this.sessions.get(stationSn)!)
      )
        markRenewalInformationRead(error);
      operationError = error;
      throw error;
    } finally {
      if (epoch === this.epoch) {
        const finishedAtMs = Date.now();
        this.readEvidence.recordOperation({
          acquisitionId,
          source,
          joined: acquisitionId !== readId,
          sessionGeneration: (exchangeOwner ?? observedSession)?.generation,
          startedAtMs,
          finishedAtMs,
          elapsedMs: Math.max(0, finishedAtMs - startedAtMs),
          phase,
          outcome: completed ? "success" : "failed",
          attempted: transmission.attempted,
          failure,
          sessionError: observedSession?.lastSessionError ?? null,
          closeOriginAtFinish: observedSession?.session.closeOrigin ?? null,
        });
      }
      clearTimeout(timer);
      if (exchangeOwner) exchangeOwner.pendingExchanges--;
      lease?.release();
      if (
        operationError instanceof Error &&
        failure === "information_response_timeout" &&
        transmission.attempted &&
        !signal.aborted &&
        epoch === this.epoch &&
        observedSession?.informationTainted &&
        observedSession.leases === 0 &&
        !observedSession.session.isConnected &&
        this.sessions.get(stationSn) !== observedSession
      )
        markRetiredInformationRead(operationError);
    }
  }

  /** One receive identity prevents the decoder and read subscriber from counting a packet twice. */
  private receivedIdentity(bytes: Buffer): { sequence: number; receivedAtMonotonicMs: number } {
    let identity = this.receivedMessages.get(bytes);
    if (!identity) {
      identity = { sequence: ++this.nextReceivedSequence, receivedAtMonotonicMs: performance.now() };
      this.receivedMessages.set(bytes, identity);
    }
    return identity;
  }

  /** Wait for both the request's ACK and a qualified information notification on the current session. */
  private readInformation(
    st: StationSession,
    accountId: string,
    segment: number,
    signal: AbortSignal,
    purpose: "current" | "replacement" = "current",
    transmission?: { attempted: boolean },
    provenance?: InformationReadProvenance,
  ): Promise<InformationRefreshResult> {
    if (!accountId.trim() || Buffer.byteLength(accountId) > 128)
      return Promise.reject(new Error("RTC information account unavailable"));
    return new Promise((resolve, reject) => {
      let acknowledged = false;
      let information: PortalResponse | undefined;
      let settled = false;
      let attempted = false;
      const startedAtMs = Date.now();
      const startedAtMonotonicMs = performance.now();
      let sentAtMs = startedAtMs;
      let sentAtMonotonicMs = performance.now();
      const attempt = ++this.nextReadAttempt;
      const sessionAgeMs = Math.max(0, startedAtMs - (st.connectedAtMs ?? startedAtMs));
      const otherLeases = Math.max(0, st.leases - 1);
      let receivedFrames = 0;
      let invalidPortalFrames = 0;
      let otherCommandFrames = 0;
      let matchedAcknowledgments = 0;
      let informationFrames = 0;
      let otherInformationFrames = 0;
      let unmatchedAcknowledgments = 0;
      let invalidInformation = 0;
      let ackElapsedMs: number | null = null;
      let ackAtMonotonicMs: number | undefined;
      let wrappedSeen = false;
      let informationElapsedMs: number | null = null;
      let informationReceivedAtMs: number | null = null;
      let currentAtArrival: boolean | null = null;
      let receivedSequence: number | undefined;
      const finish = (
        error?: unknown,
        outcome: InformationExchangeOutcome = error === undefined ? "success" : "error",
      ) => {
        if (settled) return;
        settled = true;
        const finishedAtMs = Date.now();
        this.readEvidence.record(
          {
            purpose,
            ...provenance,
            startedAtMs,
            finishedAtMs,
            elapsedMs: Math.max(0, finishedAtMs - startedAtMs),
            sessionAgeMs,
            sessionGeneration: st.generation,
            informationReceivedAtMs,
            currentAtArrival,
            otherLeases,
            outcome,
            attempted,
            acknowledged,
            informationReceived: information !== undefined,
            ackElapsedMs,
            informationElapsedMs,
            receivedFrames,
            invalidPortalFrames,
            otherCommandFrames,
            matchedAcknowledgments,
            informationFrames,
            otherInformationFrames,
            unmatchedAcknowledgments,
            invalidInformation,
          },
          {
            sendToAckMs:
              ackAtMonotonicMs === undefined ? null : Math.max(0, Math.round(ackAtMonotonicMs - sentAtMonotonicMs)),
            ackToFinishMs:
              ackAtMonotonicMs === undefined || outcome === "success"
                ? null
                : Math.max(0, Math.round(performance.now() - ackAtMonotonicMs)),
            wrappedSeen,
            pendingFragments:
              outcome !== "success" && attempted
                ? (st.session.getTransportDiagnostics?.()?.framing?.pendingFragments ?? 0)
                : 0,
          },
        );
        if (error !== undefined && attempted) {
          st.informationTainted = true;
          if (this.playbackMarker && purpose === "current") {
            this.playbackHealth.failureTaints++;
            this.playbackFailureStation = [...this.sessions].find(([, owner]) => owner === st)?.[0];
            this.playbackFailedOwner = st;
          }
        }
        if (error === undefined) {
          st.lastInformationRead = {
            startedAtMs,
            finishedAtMs,
            startedAtMonotonicMs,
            finishedAtMonotonicMs: performance.now(),
          };
          if (this.playbackMarker && purpose === "current") this.playbackHealth.ordinaryReads++;
        }
        if (this.shadowReads.get(st)?.readGeneration === attempt) this.shadowReads.delete(st);
        clearTimeout(timer);
        st.session.off("close", onClose);
        st.session.off("error", onError);
        signal.removeEventListener("abort", onAbort);
        if (error !== undefined) reject(error);
        else
          resolve({
            frame: information!,
            notificationCorrelation: "temporal-only",
            sentAtMs,
            sentAtMonotonicMs,
            completedAtMonotonicMs: performance.now(),
            sessionGeneration: st.generation,
            currentAtArrival: currentAtArrival === true,
            attempt,
            ...(provenance && { acquisitionId: provenance.acquisitionId }),
            receivedSequence,
            informationReceivedAtMs: informationReceivedAtMs ?? undefined,
          });
      };
      const receive = (
        frame: PortalResponse | undefined,
        linkType: number,
        receivedAtMs: number,
        isCurrent: boolean,
        sequence?: number,
      ) => {
        if (signal.aborted || !st.session.isConnected) return;
        receivedFrames++;
        if (!frame) {
          invalidPortalFrames++;
          return;
        }
        if (frame.commandId !== 1103) {
          otherCommandFrames = Math.min(Number.MAX_SAFE_INTEGER, otherCommandFrames + 1);
          if (attempted && !wrappedSeen) wrappedSeen = wrappedInformationPayload(frame) !== undefined;
          return;
        }
        if (linkType === 1 && frame.isResponse === 1 && frame.channel === 255 && frame.segment === segment) {
          matchedAcknowledgments++;
          ackAtMonotonicMs ??= performance.now();
          if (frame.errCode !== 0) {
            finish(new Error("RTC information request rejected"), "rejected");
            return;
          }
          acknowledged = true;
          ackElapsedMs ??= Math.max(0, Date.now() - startedAtMs);
        } else if (sequence !== undefined) {
          informationFrames++;
          information = frame;
          receivedSequence = sequence;
          informationReceivedAtMs ??= receivedAtMs;
          currentAtArrival ??= isCurrent;
          st.lastInformationReceivedAtMs = informationReceivedAtMs;
          informationElapsedMs ??= Math.max(0, Date.now() - startedAtMs);
        } else if (frame.isResponse === 1) {
          unmatchedAcknowledgments++;
        } else if (frame.isResponse === 0) {
          invalidInformation++;
        } else {
          otherInformationFrames++;
        }
        if (acknowledged && information) finish();
      };
      const onClose = () => finish(new Error("RTC information session closed"), "closed");
      const onError = (error: Error) => finish(error);
      const onAbort = () => finish(signal.reason ?? new Error("RTC information read aborted"), "aborted");
      const timer = setTimeout(
        () => finish(new Error("RTC information response timed out"), "timeout"),
        Math.min(8_000, this.deps.ackTimeoutMs ?? 8_000),
      );
      st.session.on("close", onClose);
      st.session.on("error", onError);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
        return;
      }
      try {
        const packet = buildPortalPacket({
          commandId: 1103,
          channel: 255,
          segment,
          payload: { value: 255, value1: 0, account_id: accountId },
        });
        sentAtMs = Date.now();
        sentAtMonotonicMs = performance.now();
        this.shadowReads.set(st, { readGeneration: attempt, readIssuedAtMonotonicMs: sentAtMonotonicMs, receive });
        attempted = true;
        if (transmission) transmission.attempted = true;
        if (!st.session.sendCommand(packet)) finish(new Error("RTC information send failed"), "send_failed");
      } catch (error) {
        finish(error ?? new Error("RTC information send failed"));
      }
    });
  }

  /** Tear down every station session (logout / shutdown). */
  close(): void {
    this.epoch++;
    for (const hold of this.playbackHolds.values()) hold.finish("failed");
    for (const controller of this.recordingReads.values()) controller.abort();
    this.recordingReads.clear();
    this.recordingAttempts.clear();
    this.recordingDemandAt.clear();
    for (const owner of this.workOwners.values()) owner.close();
    this.workOwners.clear();
    this.schedulerTotals = new StationWorkScheduler().snapshot();
    const slots = [...this.lives.values()];
    this.lives.clear();
    let failure: unknown;
    for (const slot of slots) {
      slot.controller.abort(new Error("RTC router closed"));
      try {
        slot.live?.close(new Error("RTC router closed"));
      } catch (error) {
        failure ??= error;
      }
    }
    this.commandEvidence.close();
    for (const [sn, st] of this.sessions) this.drop(sn, st, "router_shutdown");
    this.readEvidence.clear();
    this.eventTableObservers.clear();
    this.eventTableReplies.clear();
    this.eventThumbReplies.clear();
    this.commandEvidence = new CommandEvidenceRecorder();
    this.nextSessionGeneration = 0;
    this.refreshStats = this.emptyRefreshStats();
    this.keepaliveStats = this.emptyKeepaliveStats();
    if (failure !== undefined) throw failure;
  }

  private sendAwaitAck(
    sn: string,
    st: StationSession,
    packet: Buffer,
    outerCmd: number,
    innerCmd: number,
    channel: number,
    segment: number,
    signal: AbortSignal,
    evidence: CommandEvidence,
    timerArmedAtMs: number,
    diagnosticDeadlineAtMs: number,
    readback:
      | {
          afterAck?: boolean;
          requested: (frame: PortalResponse) => boolean;
          read: (signal: AbortSignal) => Promise<boolean>;
          acknowledged: (error?: Error) => void;
        }
      | undefined,
    onSend: () => void,
    bounded = false,
    onResponse?: (receipt: CommandReceipt) => void,
    requireCommandAck = false,
  ): Promise<void> {
    signal.throwIfAborted();
    if (this.sessions.get(sn) !== st || !st.session.isConnected)
      return Promise.reject(new Error("RTC session closed before command send"));
    evidence.phase = "exchange";
    this.commandEvidence.markTiming(evidence, "exchangeStartedAtMicros");
    const timeoutMs = this.deps.ackTimeoutMs ?? 8_000;
    const acceptanceMs = bounded
      ? 12_000
      : readback
        ? Math.max(timeoutMs, this.deps.commandAckTimeoutMs ?? 12_000)
        : timeoutMs;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let sentAtMonotonicMs: number | undefined;
      let ackTimedOut = false;
      let fallbackTriggered = false;
      let reading = false;
      let readsStarted = 0;
      let earlyRead = false;
      let postAckReadPending = false;
      let finishAck: (() => void) | undefined;
      const controller = new AbortController();
      const readSignal = AbortSignal.any([signal, controller.signal]);
      const timeoutError = () => new Error("RTC command ACK timed out; outcome unknown");
      // A report-triggered read may precede the effect, so the missing ACK permits one more.
      const startReadback = () => {
        if (!readback || reading || settled) return;
        if (!postAckReadPending && readsStarted >= (fallbackTriggered && earlyRead ? 2 : 1)) return;
        postAckReadPending = false;
        if (!fallbackTriggered) earlyRead = true;
        readsStarted++;
        reading = true;
        evidence.readbackAttempts++;
        const finishReadback = (confirmed: boolean) => {
          reading = false;
          if (settled || signal.aborted || !st.session.isConnected || this.sessions.get(sn) !== st) return;
          if (confirmed) {
            evidence.confirmedByReadback++;
            cleanup();
            resolve();
          } else if (postAckReadPending) startReadback();
          else if (finishAck) finishAck();
          else if (fallbackTriggered) {
            startReadback();
            if (ackTimedOut && !reading) failAckTimeout();
          }
        };
        void readback.read(readSignal).then(finishReadback, () => finishReadback(false));
      };
      const onData = (frame: Buffer, linkType: number) => {
        evidence.receivedFrames++;
        const p = parsePortalPacket(frame, linkType);
        if (!p) {
          evidence.invalidFrames++;
          return;
        }
        this.commandEvidence.recordHeader(
          evidence,
          commandHeaderSample(p, linkType, outerCmd, innerCmd, channel, segment),
        );
        if (p.channel === channel && readback?.requested(p)) startReadback();
        if (ackTimedOut || settled || finishAck) return;
        if (p.segment !== segment) {
          evidence.otherSegments++;
          return;
        }
        if (p.channel !== channel) {
          evidence.otherChannels++;
          return;
        }
        if (linkType !== 1 && linkType !== 3) {
          evidence.otherLinks++;
          return;
        }
        const acknowledgement = linkType === 1 && p.commandId === outerCmd && p.isResponse === 1;
        const notification =
          !requireCommandAck &&
          outerCmd === PORTAL_CMD_CONTROL_PAYLOAD &&
          linkType === 3 &&
          p.commandId === PORTAL_CMD_NOTIFY_PAYLOAD &&
          p.isResponse === 0 &&
          p.cmd === innerCmd &&
          typeof p.data === "object" &&
          p.data !== null &&
          !Array.isArray(p.data) &&
          "payload" in p.data &&
          typeof p.data.payload === "object" &&
          p.data.payload !== null &&
          !Array.isArray(p.data.payload);
        if (!acknowledgement && !notification) {
          if (
            (linkType === 1 && p.commandId !== outerCmd) ||
            (linkType === 3 && (outerCmd !== PORTAL_CMD_CONTROL_PAYLOAD || p.commandId !== PORTAL_CMD_NOTIFY_PAYLOAD))
          )
            evidence.otherEnvelopes++;
          else if ((linkType === 1 && p.isResponse !== 1) || (linkType === 3 && p.isResponse !== 0))
            evidence.otherResponseFlags++;
          else if (p.cmd !== innerCmd) evidence.otherParameters++;
          else evidence.invalidResultPayloads++;
          return;
        }
        if (acknowledgement) evidence.matchedAcks++;
        else evidence.matchedResults++;
        const error = p.errCode && p.errCode !== 0 ? new RtcCommandRejection(sn, innerCmd, p.errCode) : undefined;
        if (error) evidence.rejectionCode = p.errCode!;
        if (sentAtMonotonicMs !== undefined)
          onResponse?.({
            status: error ? "rejected" : "acknowledged",
            sendAttempted: true,
            effect: "unconfirmed",
            rejectionCode: error?.code,
            responseLatencyMs: Math.max(0, performance.now() - sentAtMonotonicMs),
          });
        readback?.acknowledged(error);
        finishAck = () => {
          cleanup();
          if (error) reject(error);
          else {
            this.deps.logger?.debug?.(`[rtc] cmd ${innerCmd} acked`);
            resolve();
          }
        };
        if (!error && readback?.afterAck) {
          postAckReadPending = true;
          startReadback();
        }
        if (!reading) finishAck();
      };
      const onClose = () => {
        cleanup();
        reject(new Error(`RTC session closed while waiting for cmd ${innerCmd} ACK`));
      };
      const onAbort = () => {
        if (finishAck) finishAck();
        else if (signal.reason instanceof Error && signal.reason.message === timeoutError().message) failAckTimeout();
        else {
          cleanup();
          reject(signal.reason ?? new Error("RTC command aborted"));
        }
      };
      const fallbackTimer = setTimeout(() => {
        fallbackTriggered = true;
        if (!finishAck) startReadback();
      }, timeoutMs);
      const timer = setTimeout(() => {
        if (finishAck) {
          if (!reading) finishAck();
          return;
        }
        ackTimedOut = true;
        startReadback();
        if (reading) return;
        failAckTimeout();
      }, acceptanceMs);
      const failAckTimeout = () => {
        cleanup();
        observeTimedOutCommand(
          st.session,
          evidence,
          this.commandEvidence,
          st.diagnosticRetirement,
          outerCmd,
          innerCmd,
          channel,
          segment,
        );
        reject(timeoutError());
      };
      const cleanup = () => {
        settled = true;
        controller.abort(new Error("RTC command exchange completed"));
        evidence.transportAtFinish = selectedTransportSnapshot(st.session);
        clearTimeout(fallbackTimer);
        clearTimeout(timer);
        st.session.off("commandData", onData);
        st.session.off("close", onClose);
        signal.removeEventListener("abort", onAbort);
        this.touch(sn, st);
      };
      st.session.on("commandData", onData);
      st.session.on("close", onClose);
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        signal.throwIfAborted();
        evidence.transportBeforeSend = selectedTransportSnapshot(st.session);
        evidence.sendAttemptedAtMs = Date.now();
        sentAtMonotonicMs = performance.now();
        this.commandEvidence.markTiming(evidence, "sendAttemptedAtMicros");
        const remaining = diagnosticDeadlineAtMs - evidence.sendAttemptedAtMs;
        evidence.remainingBudgetAtSendMs =
          evidence.sendAttemptedAtMs >= timerArmedAtMs && Number.isSafeInteger(remaining)
            ? Math.max(0, remaining)
            : null;
        onSend();
        const accepted = st.session.sendCommand(packet);
        evidence.channelAccepted = accepted;
        if (!accepted) {
          cleanup();
          reject(new Error(`RTC command channel not open, cmd ${innerCmd} not sent`));
        }
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  private async stationSession(
    sn: string,
    adminUserId: string,
    identity: RtcIdentity,
    signal?: AbortSignal,
    selected?: StationSession,
    singleAttempt = false,
  ): Promise<StationSession> {
    signal?.throwIfAborted();
    let st = selected ?? this.sessions.get(sn);
    if (!st) {
      // A diagnostic may open the shared station session; it keeps normal call retries for later
      // commands. Only the diagnostic's own relay fallback is skipped below.
      st = this.createStationSession(sn, adminUserId, identity);
      this.sessions.set(sn, st);
    }
    st.leases++;
    const openingEpoch = this.epoch;
    if (st.idle) clearTimeout(st.idle);
    try {
      await untilAborted(st.ready, signal);
      st.connectedAtMs ??= Date.now();
      this.armRefresh(sn, st);
      signal?.throwIfAborted();
      if (this.sessions.get(sn) !== st || !st.session.isConnected) throw new Error("RTC session closed while opening");
      if (
        this.playbackFailureStation === sn &&
        this.playbackFailedOwner &&
        this.playbackFailedOwner !== st &&
        this.playbackHealth.failureDrops > this.playbackHealth.normalReestablishments
      ) {
        this.playbackHealth.normalReestablishments++;
        this.playbackReestablishedAt = performance.now();
      }
      this.armKeepalive(sn, st);
    } catch (e) {
      this.release(sn, st);
      const current = this.sessions.get(sn);
      if (
        !singleAttempt &&
        st.icePolicy !== "relay" &&
        !signal?.aborted &&
        openingEpoch === this.epoch &&
        this.deps.identity()?.userId === identity.userId &&
        (!current || current === st || current === st.relayFallback) &&
        st.connectionRecord.outcome !== "connected"
      ) {
        if (!st.relayFallback) {
          st.relayFallback = this.createStationSession(sn, adminUserId, identity, false, "relay");
          this.sessions.set(sn, st.relayFallback);
          this.drop(sn, st);
        }
        return this.stationSession(sn, adminUserId, identity, signal, st.relayFallback);
      }
      if (st.leases === 0 && st.scheduler.snapshot().queued === 0)
        this.drop(sn, st, signal?.aborted ? "local_abort" : "unknown");
      throw e;
    }
    return st;
  }

  /** Counts station sessions in this process. Closing covers synchronous disposal of local wrappers. */
  private localSessionCounts(sn: string) {
    let open = 0;
    let connecting = 0;
    let closing = 0;
    let leases = 0;
    for (const st of this.localSessions.get(sn) ?? []) {
      if (st.localClosing || connectionCloseOrigin(st.session) !== null) closing++;
      else if (st.session.isConnected) open++;
      else connecting++;
      leases += st.leases;
    }
    return { open, connecting, closing, leases };
  }

  private forgetLocalSession(sn: string, st: StationSession): void {
    const sessions = this.localSessions.get(sn);
    sessions?.delete(st);
    if (sessions?.size === 0) this.localSessions.delete(sn);
  }

  /** Local tracking ends when synchronous session disposal completes. */
  private closeLocalSession(sn: string, st: StationSession): void {
    st.localClosing = true;
    try {
      st.session.close();
    } finally {
      this.forgetLocalSession(sn, st);
    }
  }

  /** Create one session without making it the current command owner. */
  private createStationSession(
    sn: string,
    adminUserId: string,
    identity: RtcIdentity,
    replacement = false,
    icePolicy = this.sessionIcePolicy(),
    renewalAttempt?: RenewalConnectionAttempt,
  ): StationSession {
    const maxCallRetries = replacement ? 0 : this.deps.maxCallRetries;
    if (
      maxCallRetries !== undefined &&
      (!Number.isSafeInteger(maxCallRetries) || maxCallRetries < 0 || maxCallRetries > 3)
    )
      throw new RangeError("RTC call retries must be an integer between 0 and 3");
    const session = (this.deps.createSession ?? ((o: RtcSessionOptions) => new RtcSession(o)))({
      authToken: identity.authToken,
      userId: identity.userId,
      accountUserId: identity.accountUserId,
      gtoken: identity.gtoken,
      stationSn: sn,
      adminUserId,
      shard: this.deps.shard() as never,
      country: this.deps.country ?? "US",
      channelId: 0,
      maxCallRetries,
      offerWaitMs: this.deps.offerWaitMs,
      logger: this.deps.logger,
      peer: { logger: this.deps.logger, icePolicy },
    });
    const stages = session instanceof RtcSession ? new ConnectionStageRecorder() : null;
    if (stages) session.attachConnectionEvidence(stages);
    const connectTimeoutMs = this.deps.connectTimeoutMs ?? 12_000;
    const created: StationSession = {
      icePolicy,
      playbackSelectors: new Set([1]),
      storageCandidateOwner: {
        identity: { ...identity },
        accountId: adminUserId,
        model: this.deps.findDevice(sn)?.model,
      },
      session,
      generation: ++this.nextSessionGeneration,
      connectionRecord: this.connectionEvidence.start(
        this.epoch,
        this.nextSessionGeneration,
        replacement,
        stages,
        renewalAttempt,
      ),
      seg: new SegmentCounter(),
      ready: Promise.resolve(),
      scheduler: replacement ? new StationWorkScheduler() : this.workOwner(sn),
      pendingExchanges: 0,
      leases: 0,
      idleWaiters: new Set(),
      diagnosticRetirement: new Set(),
      detach: () => {},
    };
    const local = this.localSessions.get(sn) ?? new Set<StationSession>();
    local.add(created);
    this.localSessions.set(sn, local);
    if (this.playbackUnresolved) this.guardUnresolvedPlayback(created);
    else if (this.playbackMarker) this.observePlaybackOwner(created);
    if (replacement) this.stationOrdinals.set(created.scheduler, ++this.nextStationOrdinal);
    created.scheduler.onIdle = () => {
      if (this.sessions.get(sn) !== created) return;
      if (created.leases === 0) for (const notify of [...created.idleWaiters]) notify();
      this.touch(sn, created);
    };
    const onData = (bytes: Buffer, linkType: number) => {
      const current = this.sessions.get(sn) === created;
      const read = this.shadowReads.get(created);
      if ((!current && !read) || !session.isConnected) return;
      this.receivedMessages.delete(bytes);
      const receivedAtMs = Date.now();
      const frame = parsePortalPacket(bytes, linkType);
      const information =
        frame?.commandId === 1103 && frame.isResponse === 0 && informationPayload(frame.data) !== undefined;
      let identity: ReturnType<RtcCommandRouter["receivedIdentity"]> | undefined;
      if (frame && current) {
        this.eventTableObservers.get(session)?.(bytes.length, frame);
        if (!this.isEventTableReply(created, frame)) {
          this.informationReceiptTimes.set(frame, receivedAtMs);
          identity = this.receivedIdentity(bytes);
          this.deps.onFrame?.(sn, frame, {
            sessionGeneration: created.generation,
            ...identity,
            ...(information && read
              ? { readGeneration: read.readGeneration, readIssuedAtMonotonicMs: read.readIssuedAtMonotonicMs }
              : undefined),
          });
        }
      }
      // Complete an exchange only after the standing handler has applied the report.
      if (read && this.shadowReads.get(created) === read) {
        const sequence =
          information && (linkType === 1 || linkType === 3)
            ? (identity ?? this.receivedIdentity(bytes)).sequence
            : undefined;
        read.receive(frame, linkType, receivedAtMs, current, sequence);
      }
    };
    const onConnected = () => {
      created.localOpenedAtMs ??= connectionDiagnosticTime();
      if (this.sessions.get(sn) === created) {
        created.wasCommandOwner = true;
        this.transportState(sn, "connected");
      }
    };
    const onError = (error: Error) => {
      created.lastSessionError = renewalFailure(error);
      if (created.lastSessionError === "signaling_486") created.busySessionError = true;
      else created.nonBusySessionError = true;
      if (this.sessions.get(sn) === created) {
        if (icePolicy === "relay" || created.connectionRecord.outcome !== "opening") {
          const record = created.connectionRecord;
          if (record.outcome === "opening")
            record.connectFailureCategory = finiteConnectFailure(record.stages?.failureCategory ?? null) ?? "unknown";
          this.drop(sn, created, "session_error");
        }
        this.deps.onError?.(error);
      }
    };
    const onClose = (error?: Error) => {
      if (error instanceof OfferWaitTimeout) {
        const record = created.connectionRecord;
        record.outcome = "offer_timeout";
        record.connectFailureCategory = "offer_timeout";
        record.connectLastStage = record.stages?.lastStage ?? "unknown";
      }
      this.forgetLocalSession(sn, created);
      const origin = connectionCloseOrigin(session);
      created.connectionRecord.closeOrigin = origin;
      this.recordOwnerSessionEnd(created, origin === "local" ? "local_close" : (origin ?? "unknown"));
      this.connectionEvidence.retire(created.connectionRecord, "closed");
      for (const stop of [...created.diagnosticRetirement]) stop("session_closed");
      if (created.idle) clearTimeout(created.idle);
      this.cancelRefresh(sn, created);
      created.detach();
      if (this.sessions.get(sn) === created) {
        if (replacement || icePolicy === "relay" || created.connectedAtMs !== undefined) {
          this.sessions.delete(sn);
          created.scheduler.close();
          if (this.workOwners.get(sn) === created.scheduler) this.workOwners.delete(sn);
        }
        this.transportState(sn, "disconnected");
        this.deps.onSessionClosed?.(sn);
      }
    };
    created.detach = () => {
      this.stopKeepalive(created);
      session.off("commandData", onData);
      session.off("connected", onConnected);
      session.off("error", onError);
      session.off("close", onClose);
    };
    session.on("commandData", onData);
    session.on("connected", onConnected);
    session.on("error", onError);
    session.on("close", onClose);
    created.ready = this.bringUp(sn, created, connectTimeoutMs, icePolicy).then(() => {
      created.connectedAtMs = Date.now();
      created.connectedAtMonotonicMs = performance.now();
      if (this.sessions.get(sn) === created) {
        this.transportState(sn, "connected");
        this.deps.onSessionConnected?.(sn);
      }
    });
    return created;
  }

  /** The initial replacement or next retry deadline, on the same clock as station work. */
  private renewalDueMonotonicMs(st: StationSession | undefined): number {
    const interval = this.deps.sessionRefreshMs ?? 0;
    return (
      st?.refreshRetry?.dueAtMonotonicMs ??
      (interval && st?.connectedAtMonotonicMs !== undefined ? st.connectedAtMonotonicMs + interval : Infinity)
    );
  }

  /**
   * The initial replacement uses the configured age. All proactive retries require a fresh
   * complete read after the latest failure and fit within the owner's attempt and age limits.
   */
  private canRefresh(sn: string, st: StationSession): boolean {
    const attempts = st.refreshAttempts ?? 0;
    if (st.informationTainted || !st.session.isConnected) return false;
    if (attempts === 0) return true;
    const now = performance.now();
    const retry = st.refreshRetry;
    if (
      attempts >= RENEWAL_MAX_ATTEMPTS ||
      retry === undefined ||
      st.connectedAtMonotonicMs === undefined ||
      Math.max(now, retry.dueAtMonotonicMs) >= st.connectedAtMonotonicMs + RENEWAL_RETRY_CUTOFF_MS
    ) {
      st.refreshPending = false;
      return false;
    }
    if (retry.busyCooldown && !this.storageCandidateOwnerMatches(sn, st)) {
      st.refreshRetry = undefined;
      return false;
    }
    const read = st.lastInformationRead;
    return (
      (retry.userId === undefined || this.deps.identity()?.userId === retry.userId) &&
      read !== undefined &&
      read.startedAtMonotonicMs > retry.failedAtMonotonicMs &&
      now >= read.finishedAtMonotonicMs &&
      now - read.finishedAtMonotonicMs <= 30_000
    );
  }

  /** Schedule the cycle or busy cooldown, deferring while a lease or scheduled operation holds it. */
  private armRefresh(sn: string, st: StationSession): void {
    const interval = this.deps.sessionRefreshMs ?? 0;
    if (
      !interval ||
      st.refreshTimer ||
      !this.canRefresh(sn, st) ||
      st.replacement ||
      st.connectedAtMonotonicMs === undefined ||
      this.sessions.get(sn) !== st
    )
      return;
    const now = performance.now();
    const delay = Math.max(0, Math.ceil(this.renewalDueMonotonicMs(st) - now));
    st.refreshDueMonotonicMs = now + delay;
    st.refreshTimer = setTimeout(() => {
      st.refreshTimer = undefined;
      st.refreshDueMonotonicMs = undefined;
      if (this.sessions.get(sn) !== st || !this.canRefresh(sn, st)) return;
      this.preemptRecordingReads(sn);
      if (st.leases > 0 || !st.scheduler.idle) {
        if (!st.refreshPending) this.refreshStats.deferred++;
        st.refreshPending = true;
        return;
      }
      st.refreshPending = false;
      void this.replaceSession(sn, st);
    }, delay);
    st.refreshTimer.unref?.();
  }

  /** Wait only for existing operations; no request or command is replayed. */
  private waitForIdle(st: StationSession, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (st.leases === 0 && st.scheduler.idle) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        st.idleWaiters.delete(done);
        signal.removeEventListener("abort", aborted);
      };
      const done = () => {
        cleanup();
        resolve();
      };
      const aborted = () => {
        cleanup();
        reject(signal.reason);
      };
      st.idleWaiters.add(done);
      signal.addEventListener("abort", aborted, { once: true });
    });
  }

  /**
   * Verify a relay replacement within fifteen seconds, or an all attempt plus relay fallback within
   * thirty seconds, and adopt it only between operations.
   * A verified candidate blocked by a lease may be retried after its cooldown and a fresh original read.
   */
  private async replaceSession(sn: string, original: StationSession, playback = false): Promise<void> {
    this.preemptRecordingReads(sn);
    if (this.sessions.get(sn) !== original || original.replacement || (!playback && !this.canRefresh(sn, original)))
      return;
    const cycleAttempts = (original.refreshAttempts ?? 0) - (original.refreshCycleStart ?? 0);
    const retryProof = cycleAttempts > 0 ? original.lastInformationRead : undefined;
    if (original.refreshRetry?.busyCooldown) {
      original.refreshCycleStart = original.refreshAttempts;
    }
    original.refreshAttempts = (original.refreshAttempts ?? 0) + 1;
    const attemptOrdinal = original.refreshAttempts;
    const connectionAttempt: RenewalConnectionAttempt = {
      originalSessionGeneration: original.generation,
      attemptOrdinal,
      failureSequence: null,
    };
    original.refreshRetry = undefined;
    const epoch = this.epoch;
    const started = Date.now();
    const startedAtMonotonicMs = performance.now();
    const originalSessionAgeMs = Math.max(
      0,
      Math.floor(startedAtMonotonicMs - (original.connectedAtMonotonicMs ?? startedAtMonotonicMs)),
    );
    const localAtStart = this.localSessionCounts(sn);
    const settled = Promise.withResolvers<void>();
    const replacement: NonNullable<StationSession["replacement"]> = {
      controller: new AbortController(),
      settled: settled.promise,
    };
    original.replacement = replacement;
    const signal = replacement.controller.signal;
    const icePolicy = this.sessionIcePolicy();
    const timeout = setTimeout(
      () => {
        replacement.candidate?.connectionRecord.stages?.establishment?.deadline("replacement");
        replacement.controller.abort(new Error("RTC session replacement timed out"));
      },
      icePolicy === "relay" ? 15_000 : 30_000,
    );
    this.refreshStats.attempts++;
    this.refreshStats.lastStartedAtMs = started;
    this.refreshStats.lastSessionAgeMs = originalSessionAgeMs;
    let adopted = false;
    let adoptedAtMs: number | null = null;
    let phase: RenewalPhase = "connect";
    let failure: RenewalFailure | null = null;
    let connectRecord: ConnectionRecord | undefined;
    let offerTimeout: OfferWaitEvidence | undefined;
    let informationVerified = false;
    let candidateDisconnectedAtAdoption = false;
    let replacementUserId: string | undefined;
    let outcome: RtcSessionRefreshDiagnostics["lastOutcome"] = "failed";
    try {
      const identity = this.deps.identity();
      if (!identity) throw new Error("RTC session replacement unavailable");
      replacementUserId = identity.userId;
      const member = ((this.deps.findDevice(sn)?.raw ?? {}) as { member?: { admin_user_id?: unknown } }).member;
      const accountId = (typeof member?.admin_user_id === "string" && member.admin_user_id) || identity.userId;
      let candidate: StationSession;
      try {
        candidate = this.createStationSession(sn, accountId, identity, true, icePolicy, connectionAttempt);
        replacement.candidate = candidate;
        connectRecord = candidate.connectionRecord;
        await untilAborted(candidate.ready, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (
          icePolicy === "relay" ||
          epoch !== this.epoch ||
          this.sessions.get(sn) !== original ||
          (!playback && (renewalFailure(error) === "signaling_486" || replacement.candidate?.busySessionError))
        )
          throw error;
        if (replacement.candidate) this.drop(sn, replacement.candidate);
        connectRecord = undefined;
        candidate = this.createStationSession(sn, accountId, identity, true, "relay", connectionAttempt);
        replacement.candidate = candidate;
        connectRecord = candidate.connectionRecord;
        await untilAborted(candidate.ready, signal);
      }
      signal.throwIfAborted();
      phase = "information";
      await this.readInformation(candidate, accountId, candidate.seg.next(), signal, "replacement");
      informationVerified = true;
      phase = "idle";
      await this.waitForIdle(original, signal);
      signal.throwIfAborted();
      phase = "adoption";
      const ownerReady =
        epoch === this.epoch &&
        this.sessions.get(sn) === original &&
        original.leases === 0 &&
        original.scheduler.idle &&
        this.deps.identity()?.userId === identity.userId;
      if (!ownerReady || !candidate.session.isConnected) {
        candidateDisconnectedAtAdoption = ownerReady;
        throw new Error("RTC session replacement superseded");
      }
      original.replacement = undefined;
      this.sessions.set(sn, candidate);
      candidate.wasCommandOwner = true;
      this.transportState(sn, "connected");
      candidate.connectionRecord.role = "current";
      this.deps.onSessionReplaced?.(sn);
      this.trackWorkOwner(candidate.scheduler);
      this.workOwners.set(sn, candidate.scheduler);
      this.armKeepalive(sn, candidate);
      adoptedAtMs = Date.now();
      adopted = true;
      outcome = "success";
      this.armRefresh(sn, candidate);
      this.touch(sn, candidate);
      if (original.session.isConnected && !original.informationTainted && original.lastSessionError === undefined)
        original.renewalSuccessorGeneration = candidate.generation;
      this.drop(sn, original, "replaced_by_renewal");
    } catch (error) {
      failure = renewalFailure(error);
      if (error instanceof OfferWaitTimeout) offerTimeout = error.evidence;
      if (epoch !== this.epoch || this.sessions.get(sn) !== original) outcome = "cancelled";
      else original.failedRenewals = Math.min(Number.MAX_SAFE_INTEGER, (original.failedRenewals ?? 0) + 1);
    } finally {
      const candidateConnected = replacement.candidate?.session.isConnected === true;
      const candidateCloseOrigin = replacement.candidate?.session.closeOrigin ?? null;
      clearTimeout(timeout);
      if (original.replacement === replacement) original.replacement = undefined;
      if (!adopted && replacement.candidate) this.drop(sn, replacement.candidate);
      if (epoch === this.epoch) {
        const finishedAtMonotonicMs = performance.now();
        if (adopted) this.refreshStats.successes++;
        else this.refreshStats.failures++;
        this.refreshStats.lastFinishedAtMs = Date.now();
        this.refreshStats.lastOutcome = outcome;
        const localAtFinish = this.localSessionCounts(sn);
        const candidateRecord = replacement.candidate?.connectionRecord;
        const candidateFailure = candidateRecord?.failureReference;
        const evidence: RenewalEvidence = {
          attemptOrdinal,
          retryProofStartedAtMs: retryProof?.startedAtMs ?? null,
          retryProofFinishedAtMs: retryProof?.finishedAtMs ?? null,
          startedAtMs: started,
          finishedAtMs: this.refreshStats.lastFinishedAtMs,
          elapsedMs: Math.max(0, this.refreshStats.lastFinishedAtMs - started),
          originalSessionAgeMs,
          originalSessionGeneration: original.generation,
          candidateSessionGeneration: replacement.candidate?.generation ?? null,
          candidateConnectionEpoch: candidateRecord?.epoch ?? null,
          candidateConnectionFailureSequence: candidateFailure?.sequence ?? null,
          candidateInformationReceivedAtMs: replacement.candidate?.lastInformationReceivedAtMs ?? null,
          adoptedAtMs,
          originalLeasesAtFinish: original.leases,
          localSessionsOpenAtStart: localAtStart.open,
          localSessionsConnectingAtStart: localAtStart.connecting,
          localSessionsClosingAtStart: localAtStart.closing,
          localActiveLeasesAtStart: localAtStart.leases,
          localSessionsOpenAtFinish: localAtFinish.open,
          localSessionsConnectingAtFinish: localAtFinish.connecting,
          localSessionsClosingAtFinish: localAtFinish.closing,
          localActiveLeasesAtFinish: localAtFinish.leases,
          connectFailureCategory:
            phase === "connect" && failure !== null && failure !== "connect_timeout"
              ? (connectRecord?.connectFailureCategory ?? "unknown")
              : null,
          connectLastStage:
            phase === "connect" && (failure === "connect_timeout" || failure === "offer_timeout")
              ? (connectRecord?.connectLastStage ?? "unknown")
              : null,
          signalingBoundary: connectRecord?.stages?.signalingSnapshot() ?? null,
          ...(offerTimeout ? { offerTimeout } : {}),
          candidateConnected,
          candidateCloseOrigin,
          sessionError: replacement.candidate?.lastSessionError ?? null,
          informationVerified,
          phase,
          outcome,
          failure,
        };
        if (candidateFailure) this.renewalConnectionFailures.set(evidence, candidateFailure);
        this.refreshStats.lastAttempt = evidence;
        this.refreshStats.recent.push(evidence);
        if (this.refreshStats.recent.length > 32) {
          this.refreshStats.recent.shift();
          this.refreshStats.evicted += 1;
        }
        if (!adopted) this.refreshStats.lastFailure = evidence;
        const retention = this.refreshStats.failureRetention;
        if (retention && outcome === "failed") {
          retention.failedCompletions = Math.min(Number.MAX_SAFE_INTEGER, retention.failedCompletions + 1);
          const entry = retainedRenewalFailure(evidence, retention.failedCompletions);
          if (candidateFailure) this.renewalConnectionFailures.set(entry, candidateFailure);
          retention.recentFailures.push(entry);
          connectionAttempt.failureSequence = entry.sequence;
          if (retention.recentFailures.length > 32) {
            retention.recentFailures.shift();
            retention.evictedFailures = Math.min(Number.MAX_SAFE_INTEGER, retention.evictedFailures + 1);
          }
        } else if (retention && outcome === "cancelled") {
          retention.cancelledCompletions = Math.min(Number.MAX_SAFE_INTEGER, retention.cancelledCompletions + 1);
        }
        const candidate = replacement.candidate;
        const preOpenOpaqueFailure =
          phase === "connect" &&
          failure === "other" &&
          !candidateConnected &&
          candidate !== undefined &&
          candidate.connectionRecord.outcome !== "connected" &&
          (evidence.sessionError === null || evidence.sessionError === "other");
        const attemptsInCycle = attemptOrdinal - (original.refreshCycleStart ?? 0);
        const knownConnectFailure =
          phase === "connect" &&
          (failure === "connect_timeout" ||
            failure === "offer_timeout" ||
            failure === "session_closed" ||
            failure === "signaling_408");
        const signalingBusy = failure === "signaling_486" || candidate?.busySessionError === true;
        const initialSignalingBusy =
          phase === "connect" && signalingBusy && attemptsInCycle === 1 && !candidate?.nonBusySessionError;
        const informationFailed = phase === "information";
        const informationRejected = informationFailed && failure === "request_rejected";
        const verifiedLeaseTimeout =
          phase === "idle" && failure === "replacement_timeout" && informationVerified && original.leases > 0;
        const leaseBlocked =
          verifiedLeaseTimeout && candidateConnected && candidateCloseOrigin === null && evidence.sessionError === null;
        const lostVerifiedCandidate =
          !playback && ((verifiedLeaseTimeout && !candidateConnected) || candidateDisconnectedAtAdoption);
        const retryVerifiedCandidate =
          (leaseBlocked || lostVerifiedCandidate) &&
          replacementUserId !== undefined &&
          this.deps.identity()?.userId === replacementUserId;
        const retryableFailure = preOpenOpaqueFailure || knownConnectFailure || retryVerifiedCandidate;
        if (
          outcome === "failed" &&
          failure !== "cancelled" &&
          this.sessions.get(sn) === original &&
          original.session.isConnected &&
          !original.informationTainted
        ) {
          if (!playback && ((signalingBusy && !initialSignalingBusy) || informationRejected)) {
            if (this.storageCandidateOwnerMatches(sn, original)) {
              original.refreshBusyCooldownMs = Math.min(
                (original.refreshBusyCooldownMs ?? RTC_BUSY_RENEWAL_COOLDOWN_MS / 2) * 2,
                RTC_BUSY_RENEWAL_MAX_COOLDOWN_MS,
              );
              original.refreshRetry = {
                dueAtMonotonicMs: finishedAtMonotonicMs + original.refreshBusyCooldownMs,
                failedAtMonotonicMs: finishedAtMonotonicMs,
                busyCooldown: true,
              };
            }
          } else if (
            initialSignalingBusy ||
            (!signalingBusy &&
              (playback ? attemptsInCycle === 1 && retryableFailure : retryableFailure || informationFailed))
          ) {
            original.refreshRetry = {
              dueAtMonotonicMs:
                retryVerifiedCandidate || initialSignalingBusy
                  ? finishedAtMonotonicMs + RENEWAL_RETRY_MS
                  : Math.max(
                      startedAtMonotonicMs + RENEWAL_RETRY_MS,
                      finishedAtMonotonicMs + RENEWAL_TRANSPORT_RETRY_QUIET_MS,
                    ),
              failedAtMonotonicMs: finishedAtMonotonicMs,
              busyCooldown: false,
              userId: retryVerifiedCandidate ? replacementUserId : undefined,
            };
          }
        }
      }
      settled.resolve();
    }
  }

  /** Cancel only this generation's timer and replacement, preserving another current owner. */
  private cancelRefresh(sn: string, st: StationSession): void {
    if (st.refreshTimer) clearTimeout(st.refreshTimer);
    st.refreshTimer = undefined;
    st.refreshDueMonotonicMs = undefined;
    const pending = st.replacement;
    if (pending) {
      st.replacement = undefined;
      pending.controller.abort(new Error("RTC session replacement cancelled"));
      if (pending.candidate) this.drop(sn, pending.candidate);
    }
  }

  /**
   * One bounded bring-up: the session is up when its command channel opens, and it fails — with the
   * session closed and every listener gone — when `connect()` throws, the session closes first, or the
   * deadline passes. A single promise, so an early failure cannot leave a second one rejecting unheard.
   */
  private bringUp(sn: string, st: StationSession, connectTimeoutMs: number, icePolicy: "relay" | "all"): Promise<void> {
    const { session, connectionRecord: record } = st;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error, outcome: ConnectionRecord["outcome"] = err ? "connect_failed" : "connected") => {
        if (settled) return;
        record.outcome = outcome;
        if (outcome === "connect_timeout") record.connectLastStage = record.stages?.lastStage ?? "unknown";
        else if (err) {
          record.connectFailureCategory ??= finiteConnectFailure(record.stages?.failureCategory ?? null) ?? "unknown";
        }
        settled = true;
        clearTimeout(timer);
        session.off("connected", onConnected);
        session.off("close", onClose);
        session.off("error", onError);
        if (err) {
          try {
            this.closeLocalSession(sn, st);
          } catch {
            /* already gone */
          }
          reject(err);
        } else {
          this.deps.logger?.info?.(`[rtc] command channel up (${icePolicy})`);
          resolve();
        }
      };
      const onConnected = () => finish();
      const onError = (error: Error) => finish(error);
      const onClose = (error?: Error) =>
        finish(
          error ?? new Error("rtc: control session closed before the command channel opened"),
          error instanceof OfferWaitTimeout ? "offer_timeout" : "closed_before_open",
        );
      const timer = setTimeout(() => {
        record.stages?.signaling?.markConnectionDeadline();
        record.stages?.establishment?.deadline("connection");
        finish(connectionDeadline(sn, connectTimeoutMs), "connect_timeout");
      }, connectTimeoutMs);
      session.once("connected", onConnected);
      session.once("close", onClose);
      if (icePolicy !== "relay") session.once("error", onError);
      Promise.resolve()
        .then(() => {
          if (!settled) return session.connect();
        })
        .catch((e: unknown) => finish(e instanceof Error ? e : new Error(String(e))));
    });
  }

  private touch(sn: string, st: StationSession): void {
    if (st.idle) clearTimeout(st.idle);
    if (this.sessions.get(sn) !== st) return;
    if (st.leases > 0) return; // a live view holds the session open
    if (st.informationTainted) {
      this.drop(sn, st, "information_failure");
      return;
    }
    this.armRefresh(sn, st);
    const idleMs = this.deps.idleCloseMs ?? 60_000;
    st.idle = setTimeout(() => this.drop(sn, st, "idle_timeout"), idleMs);
    st.idle.unref?.();
  }

  /**
   * The station's session for media that must ride the SAME session as the commands (one RTC session per
   * account), with a lease that keeps it from idle-closing until released.
   */
  async sessionFor(
    stationSn: string,
    opts: { signal?: AbortSignal } = {},
  ): Promise<{
    session: RtcSession;
    seg: SegmentCounter;
    accountId: string;
    qualifyLiveTarget?: (device: string) => boolean;
    release: () => void;
  }> {
    const dev = this.deps.findDevice(stationSn);
    const identity = this.deps.identity();
    if (!identity) throw new Error("RTC session requires login");
    const member = ((dev?.raw ?? {}) as { member?: { admin_user_id?: unknown } }).member;
    const accountId = (typeof member?.admin_user_id === "string" && member.admin_user_id) || identity.userId;
    const st = await this.stationSession(stationSn, accountId, identity, opts.signal);
    let released = false;
    return {
      session: st.session,
      seg: st.seg,
      accountId,
      qualifyLiveTarget: (device) => {
        if (st.liveTarget !== undefined && st.liveTarget !== device) st.liveTargetAmbiguous = true;
        st.liveTarget = device;
        return !st.liveTargetAmbiguous;
      },
      release: () => {
        if (released) return;
        released = true;
        this.release(stationSn, st);
      },
    };
  }

  /** Share the station's fixed play slot with consumers of the same camera. */
  private async attachLive(sn: string, signal?: AbortSignal): Promise<RtcLiveConsumer> {
    signal?.throwIfAborted();
    const dev = this.deps.findDevice(sn);
    if (!dev?.stationSn) throw new Error("RTC live target is not attached to a station");
    const raw = (dev.raw ?? {}) as { device_channel?: unknown };
    const channel = typeof raw.device_channel === "number" ? raw.device_channel : Number(raw.device_channel);
    if (!Number.isInteger(channel)) throw new Error("RTC live target has no device channel");
    const stationSn = dev.stationSn;
    this.preemptRecordingReads(stationSn);
    this.eventTableProbes.get(stationSn)?.abort();
    const playback = this.playbackProbes.get(stationSn);
    playback?.controller.abort();
    if (playback?.candidate.fullClip) await playback.finished;
    signal?.throwIfAborted();
    if (this.playbackHolds.has(stationSn)) await this.waitForPlaybackReconnect(stationSn, signal);
    if (this.playbackUnresolved || this.sessions.get(stationSn)?.playbackRecoveryBlocked)
      throw new Error("playback_slot_uncertain");
    let entry = this.lives.get(stationSn);
    if (entry && entry.sn !== sn) throw new Error("rtc live: station play slot already in use by another camera");
    if (!entry) {
      const observeMedia = this.observeLiveMedia(sn);
      const controller = new AbortController();
      const created: LiveSlot = {
        sn,
        controller,
        pending: 0,
        attached: false,
        ready: this.sessionFor(stationSn, { signal: controller.signal }).then((lease) => {
          created.release = lease.release;
          if (controller.signal.aborted || this.lives.get(stationSn) !== created) {
            lease.release();
            throw new Error("rtc live: closed while opening the station play slot");
          }
          const unambiguous = lease.qualifyLiveTarget?.(sn) === true;
          this.sessions.get(stationSn)?.playbackObservation?.liveStarted();
          return (created.live = new RtcLive({
            session: lease.session,
            seg: lease.seg,
            stationSn,
            channel,
            accountId: lease.accountId,
            logger: this.deps.logger,
            timing: this.liveTiming,
            onSourceMedia: () => {
              if (
                unambiguous &&
                this.lives.get(stationSn) === created &&
                this.sessions.get(stationSn)?.session === lease.session
              )
                observeMedia?.();
            },
            onIdle: () => {
              const owner = this.sessions.get(stationSn);
              if (owner?.session === lease.session) owner.playbackObservation?.liveEnded();
              if (this.lives.get(stationSn) === created) this.lives.delete(stationSn);
              lease.release();
            },
          }));
        }),
      };
      entry = created;
      this.lives.set(stationSn, entry);
    }
    entry.pending++;
    try {
      const live = await untilAborted(
        entry.ready,
        signal ? AbortSignal.any([signal, entry.controller.signal]) : entry.controller.signal,
      );
      signal?.throwIfAborted();
      if (this.lives.get(stationSn) !== entry) throw new Error("rtc live: station play slot was released");
      const consumer = live.attach();
      entry.attached = true;
      return consumer;
    } finally {
      entry.pending--;
      // One cancelled waiter must not revoke another reader or an existing live view.
      if (entry.pending === 0 && !entry.attached) {
        if (this.lives.get(stationSn) === entry) this.lives.delete(stationSn);
        entry.controller.abort(new Error("RTC live acquisition ended without a consumer"));
        entry.release?.();
      }
    }
  }

  /** Timed-out queries quarantine their channel/subcommand for at most 45 seconds. */
  private readonly retiredPayloadQueries = new WeakMap<RtcSession, Set<string>>();

  /**
   * Serialized SET_PAYLOAD query scoped to the station owner and device channel. Diagnostic reads
   * neither cancel optional probes nor retry connection setup; the query command is never replayed.
   */
  async payloadQuery(
    sn: string,
    subCmd: number,
    opts: { timeoutMs?: number; diagnostic?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const timeoutMs = opts.timeoutMs ?? 15_000;
    if (
      !Number.isInteger(subCmd) ||
      subCmd < 0 ||
      subCmd > 65535 ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 60_000
    )
      throw new RangeError("Invalid RTC payload query options");
    const dev = this.deps.findDevice(sn);
    const stationSn = dev?.stationSn || sn;
    const station = this.deps.findDevice(stationSn);
    const identity = this.deps.identity();
    const channel = stationSn === sn ? 255 : (dev?.raw as { device_channel?: number } | undefined)?.device_channel;
    if (
      !dev ||
      !station ||
      !RtcCommandRouter.claimsDevice(station) ||
      !identity ||
      channel === undefined ||
      !Number.isInteger(channel) ||
      channel < 0 ||
      channel > 255 ||
      (stationSn !== sn && channel === 255)
    )
      throw new Error("RTC payload query requires a known device channel and authenticated station");
    if (opts.diagnostic && !this.workOwner(stationSn).idle)
      throw new Error("RTC diagnostic query requires an idle station");
    if (!opts.diagnostic) {
      this.preemptRecordingReads(stationSn);
      this.eventTableProbes.get(stationSn)?.abort();
      this.playbackProbes.get(stationSn)?.controller.abort();
    }
    const member = (station.raw as { member?: { admin_user_id?: string } } | undefined)?.member;
    const accountId = member?.admin_user_id || identity.userId;
    const ownsIdentity = () => {
      const current = this.deps.identity();
      const currentDevice = this.deps.findDevice(sn);
      const currentStation = this.deps.findDevice(stationSn);
      const currentMember = (currentStation?.raw as { member?: { admin_user_id?: string } } | undefined)?.member;
      return (
        current?.userId === identity.userId &&
        current?.authToken === identity.authToken &&
        !!currentDevice &&
        (currentDevice.stationSn || sn) === stationSn &&
        !!currentStation &&
        RtcCommandRouter.claimsDevice(currentStation) &&
        (currentMember?.admin_user_id || current?.userId) === accountId &&
        (stationSn === sn || (currentDevice.raw as { device_channel?: number } | undefined)?.device_channel === channel)
      );
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("RTC payload query timed out")), timeoutMs);
    let st: StationSession | undefined;
    try {
      st = await this.stationSession(stationSn, accountId, identity, controller.signal, undefined, opts.diagnostic);
      st.pendingExchanges++;
      const current = st;
      const queryKey = `${channel}:${subCmd}`;
      if (opts.diagnostic && !current.scheduler.idle) throw new Error("RTC diagnostic query requires an idle station");
      return await this.workOwner(stationSn).enqueue({
        target: sn,
        kind: "read",
        signal: controller.signal,
        sendByMs: performance.now() + timeoutMs,
        run: async () => {
          controller.signal.throwIfAborted();
          if (
            this.sessions.get(stationSn) !== current ||
            !current.session.isConnected ||
            !ownsIdentity() ||
            (this.deps.findDevice(sn)?.stationSn || sn) !== stationSn
          )
            throw new Error("RTC payload query owner changed");
          if (this.retiredPayloadQueries.get(current.session)?.has(queryKey))
            throw new Error("RTC payload query retired during reply quarantine");
          const segment = current.seg.next();
          return new Promise<Record<string, unknown>>((resolve, reject) => {
            const cleanup = () => {
              current.session.off("commandData", onData);
              current.session.off("close", onClose);
              controller.signal.removeEventListener("abort", onAbort);
            };
            const fail = (error: Error) => {
              cleanup();
              reject(error);
            };
            const onClose = () => fail(new Error("RTC payload query session closed"));
            const onAbort = () => {
              let retired = this.retiredPayloadQueries.get(current.session);
              if (!retired) this.retiredPayloadQueries.set(current.session, (retired = new Set()));
              retired.add(queryKey);
              const retirement = retired;
              const clearRetirement = () => {
                clearTimeout(quarantine);
                current.session.off("commandData", onLateData);
                current.session.off("close", clearRetirement);
                retirement.delete(queryKey);
              };
              const onLateData = (packet: Buffer, link: number) => {
                const frame = parsePortalPacket(packet, link);
                if (
                  !frame ||
                  this.sessions.get(stationSn) !== current ||
                  !ownsIdentity() ||
                  link !== PortalLinkType.NOTIFY ||
                  frame.commandId !== PORTAL_CMD_NOTIFY_PAYLOAD ||
                  frame.isResponse !== 0 ||
                  frame.channel !== channel ||
                  frame.cmd !== subCmd ||
                  (frame.segment !== segment && frame.segment !== 0)
                )
                  return;
                const data = frame.data as { payload?: unknown; code?: number } | undefined;
                if (
                  (typeof data?.code === "number" && data.code !== 0) ||
                  (data?.payload && typeof data.payload === "object" && !Array.isArray(data.payload))
                )
                  clearRetirement();
              };
              const quarantine = setTimeout(clearRetirement, 45_000);
              quarantine.unref?.();
              current.session.on("commandData", onLateData);
              current.session.once("close", clearRetirement);
              fail(new Error("RTC payload query timed out"));
            };
            const onData = (packet: Buffer, link: number) => {
              const frame = parsePortalPacket(packet, link);
              if (!frame || this.sessions.get(stationSn) !== current || !ownsIdentity() || frame.channel !== channel)
                return;
              if (
                link === PortalLinkType.COMMAND &&
                frame.commandId === 1350 &&
                frame.isResponse === 1 &&
                frame.segment === segment &&
                frame.errCode !== 0
              )
                return fail(new Error(`RTC payload query rejected: ${frame.errCode}`));
              if (
                link !== PortalLinkType.NOTIFY ||
                frame.commandId !== PORTAL_CMD_NOTIFY_PAYLOAD ||
                frame.isResponse !== 0 ||
                frame.cmd !== subCmd ||
                (frame.segment !== segment && frame.segment !== 0)
              )
                return;
              const data = frame.data as { payload?: unknown; code?: number } | undefined;
              if (opts.diagnostic) {
                // A discovery read returns the whole matching reply body, whatever its shape or code.
                cleanup();
                resolve({ data: frame.data ?? null });
                return;
              }
              if (typeof data?.code === "number" && data.code !== 0)
                return fail(new Error(`RTC payload query rejected: ${data.code}`));
              if (!data?.payload || typeof data.payload !== "object" || Array.isArray(data.payload)) return;
              cleanup();
              resolve(data.payload as Record<string, unknown>);
            };
            current.session.on("commandData", onData);
            current.session.on("close", onClose);
            controller.signal.addEventListener("abort", onAbort, { once: true });
            try {
              const packet = buildRtcControlPacket(
                { kind: "set-payload", cmd: subCmd, payload: {}, mValue3: 0, channel },
                accountId,
                channel,
                segment,
              );
              if (!current.session.sendCommand(packet)) fail(new Error("RTC payload query was not sent"));
            } catch {
              fail(new Error("RTC payload query send failed"));
            }
          });
        },
      });
    } finally {
      clearTimeout(timer);
      if (st) {
        st.pendingExchanges--;

        this.release(stationSn, st);
      }
    }
  }

  /**
   * A {@link MediaProvider} for a camera on a T9000: live video over the station's control channel
   * (HEVC Annex B). SET_PAYLOAD queries share the command scheduler. Recording and talkback are refused.
   */
  mediaProviderFor(sn: string): MediaProvider {
    const unsupported = (what: string) =>
      new Error(`${what} is not available for a T9000 camera over the control channel`);
    const attach = (signal?: AbortSignal): Promise<RtcLiveConsumer> => this.attachLive(sn, signal);
    const openReadable: NonNullable<MediaProvider["openReadable"]> = async (opts) => {
      const signal = opts?.signal;
      const consumer = await attach(signal);
      try {
        signal?.throwIfAborted();
        const readable = openReadableFromConsumer(consumer as unknown as Consumer, opts);
        const onAbort = () => readable.destroy();
        const detachAbort = () => signal?.removeEventListener("abort", onAbort);
        readable.once("close", detachAbort);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) {
          onAbort();
          signal.throwIfAborted();
        }
        return readable;
      } catch (error) {
        consumer.detach();
        throw error;
      }
    };
    return {
      live: async (opts): Promise<LiveStreamConsumer> => {
        const signal = opts?.signal;
        const consumer = await attach(signal);
        const onAbort = () => consumer.detach();
        const onStop = () => signal?.removeEventListener("abort", onAbort);
        consumer.once("stop", onStop);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) {
          consumer.detach();
          signal.throwIfAborted();
        }
        return consumer;
      },
      openReadable,
      snapshotLive: (opts) =>
        rtcSnapshot((signal) => openReadable({ signal }), {
          signal: opts?.signal,
          timeoutMs: opts?.timeoutMs,
          executable: this.deps.ffmpegPath,
          level: this.deps.ffmpegLogLevel,
          logger: this.deps.logger,
        }),
      record: async () => {
        throw unsupported("record");
      },
      recordFragments: () => {
        throw unsupported("recordFragments");
      },
      talkback: async () => {
        throw unsupported("talkback");
      },
      p2pQuery: (subCmd, opts) => this.payloadQuery(sn, subCmd, opts),
    } as MediaProvider;
  }

  private release(sn: string, st: StationSession): void {
    st.leases = Math.max(0, st.leases - 1);
    if (st.leases === 0 && st.scheduler.idle) for (const notify of [...st.idleWaiters]) notify();
    this.touch(sn, st);
  }

  /**
   * Watch only the connected current owner, without acquiring a lease or extending its idle deadline.
   * Intervals above two seconds include a one-second probe; its echo is due at the first interval tick.
   * A failed send or an unechoed previous send retires it; subsequent operations acquire a new session.
   */
  private armKeepalive(sn: string, st: StationSession): void {
    const interval = this.deps.commandKeepaliveMs ?? 0;
    if (!interval || st.keepalive || this.sessions.get(sn) !== st || !st.session.isConnected) return;
    let awaitingEcho = false;
    const onEcho = () => {
      if (!awaitingEcho || this.sessions.get(sn) !== st || !st.session.isConnected) return;
      awaitingEcho = false;
      this.keepaliveStats.echoed++;
      this.keepaliveStats.lastEchoAtMs = Date.now();
    };
    st.session.on("keepaliveEcho", onEcho);
    const tick = () => {
      if (this.sessions.get(sn) !== st || !st.session.isConnected) {
        this.stopKeepalive(st);
        return;
      }
      if (awaitingEcho) {
        this.keepaliveStats.missedEchoDrops++;
        this.drop(sn, st, "keepalive_failure");
        return;
      }
      awaitingEcho = true;
      try {
        if (st.session.sendRaw(PORTAL_KEEPALIVE)) {
          this.keepaliveStats.sent++;
          return;
        }
      } catch {}
      this.keepaliveStats.sendFailureDrops++;
      this.drop(sn, st, "keepalive_failure");
    };
    const timer = setInterval(tick, interval);
    const earlyTimer = interval > 2000 ? setTimeout(tick, 1000) : undefined;
    st.keepalive = { timer, earlyTimer, onEcho };
    timer.unref?.();
    earlyTimer?.unref?.();
  }

  /** Remove the current generation's timer and echo listener on every retirement path. */
  private stopKeepalive(st: StationSession): void {
    if (!st.keepalive) return;
    clearInterval(st.keepalive.timer);
    clearTimeout(st.keepalive.earlyTimer);
    st.session.off("keepaliveEcho", st.keepalive.onEcho);
    st.keepalive = undefined;
  }

  private drop(sn: string, st: StationSession, cause: RtcOwnerSessionEndCause = "unknown"): void {
    const end = this.recordOwnerSessionEnd(st, cause);
    if (this.playbackMarker && this.playbackFailedOwner === st && this.sessions.get(sn) === st)
      this.playbackHealth.failureDrops++;
    this.connectionEvidence.retire(
      st.connectionRecord,
      st.connectionRecord.epoch !== this.epoch ? "router_reset" : "retired",
      false,
    );
    try {
      for (const stop of [...st.diagnosticRetirement]) stop("retired");
      this.cancelRefresh(sn, st);
      if (st.idle) clearTimeout(st.idle);
      if (this.sessions.get(sn) === st || this.sessions.get(sn)?.scheduler !== st.scheduler) st.scheduler.close();
      if (this.workOwners.get(sn) === st.scheduler && this.sessions.get(sn) === st) this.workOwners.delete(sn);
      if (this.sessions.get(sn) === st) {
        this.sessions.delete(sn);
        this.transportState(sn, "disconnected");
        this.deps.onSessionClosed?.(sn);
      }
      st.detach();
      try {
        this.closeLocalSession(sn, st);
      } catch {
        /* already gone */
      }
    } finally {
      const origin = connectionCloseOrigin(st.session);
      st.connectionRecord.closeOrigin = origin;
      this.connectionEvidence.captureFailure(st.connectionRecord);
      if (end && cause === "session_error") {
        const remoteHangup = st.connectionRecord.stages?.remoteHangup;
        if (origin && origin !== "local") end.cause = origin;
        else if (remoteHangup?.scope === "session" || remoteHangup?.scope === "global") end.cause = "remote_hangup";
        if (end.cause === "remote_hangup" && remoteHangup) end.remoteHangup = { ...remoteHangup };
      }
    }
  }
}
