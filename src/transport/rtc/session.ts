/** Modified for genomez S1 experimental source preview, 2026-10-14. */
/**
 * One T9000 command session end to end: sign → signalling socket → `scall` → the hub's SDP offer →
 * our answer → ICE → DTLS → the command data channel open.
 *
 * The signalling exchange, as the portal runs it and as confirmed live:
 *
 *   → scall                          (action 3, channel 0)
 *   ← scall {status: 100, turn}      the hub granted the session and handed out TURN credentials
 *   ← info  {sdp | format:"SDP"}     the hub's offer, as scall JSON
 *   → info  {sdp}                    our answer, channel 0
 *   ↔ info  {candidate}              trickle ICE, channel 1; "" ends it
 *   ← scall {status: 200}            → ack
 *   ← scall {status: 486 | 408}      busy / timeout — hang up, back off, call again (bounded)
 *   ← hangup                         the hub ended it
 *
 * Both the signalling client and the peer are injectable, so the whole sequence is testable offline.
 */

import { EventEmitter } from "node:events";
import { OfferWaitTimeout } from "./connection-deadline.js";
import { IceEstablishmentRecorder } from "./ice-diagnostics.js";
import {
  ConnectionStageRecorder,
  type RtcConnectFailureCategory,
  type RtcConnectionStage,
  type RtcConnectionStageEvidence,
  type RtcConnectionStageEvent,
} from "./connection-diagnostics.js";
import { noopLogger, type Logger } from "../../core/logger.js";
import { RtcPeer, type RtcPeerOptions, type TurnConfig } from "./peer.js";
import { PortalLinkType } from "./portal-packet.js";
import type { RtcIngressGuard } from "./playback-ingress.js";
import { scallJsonToSdp, toWireCandidate } from "./scall-sdp.js";
import { RtcSignError, RtcSignalingClient, type RtcInnerMessage, type RtcSignalingOptions } from "./signaling.js";
import { copyRtcTransportDiagnostics, type RtcTransportDiagnostics } from "./transport-diagnostics.js";
import type { RtcRemoteHangupEvidence } from "./signaling-boundary-diagnostics.js";

/** First local entry point into session closure, without remote content. */
export type RtcSessionCloseOrigin =
  | "local"
  | "signaling_closed"
  | "remote_hangup"
  | "command_channel_closed"
  | "peer_failed"
  | "peer_closed"
  | "grant_timeout"
  | "offer_timeout";

export interface RtcSessionOptions extends RtcSignalingOptions {
  /** 0 = the hub itself; a camera channel for per-camera calls. */
  channelId?: number;
  peer?: RtcPeerOptions;
  /** Test seams. */
  createSignaling?: (opts: RtcSignalingOptions) => RtcSignalingClient;
  createPeer?: (opts: RtcPeerOptions) => RtcPeer;
  authTimeoutMs?: number;
  /** Time after a call grant to receive the remote SDP offer. Default 3000 ms; 0 disables. */
  offerWaitMs?: number;
  /** How many `486`/`408` retries before giving up. */
  maxCallRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface RtcSessionEvents {
  connected: [];
  turn: [turn: TurnConfig];
  close: [error?: Error];
  error: [err: Error];
  /** A frame off the command/notify path: portal packet bytes + the link type it arrived on. */
  commandData: [frame: Buffer, linkType: number];
  /** A frame off the live / playback / file path — media, for a per-camera session. */
  mediaData: [frame: Buffer, linkType: number];
  /** The hub echoed the portal keepalive on the command channel. */
  keepaliveEcho: [];
}

const CONNECT_CLOSE_CAUSES: Record<RtcSessionCloseOrigin, RtcConnectFailureCategory> = {
  local: "local_abort",
  signaling_closed: "signaling_closed",
  remote_hangup: "remote_closed",
  command_channel_closed: "channel_error",
  peer_failed: "peer_failed",
  peer_closed: "peer_closed",
  grant_timeout: "grant_timeout",
  offer_timeout: "offer_timeout",
};

const MEDIA_LINK_TYPES: ReadonlySet<number> = new Set([
  PortalLinkType.LIVE,
  PortalLinkType.PLAYBACK,
  PortalLinkType.FILE,
]);

interface CallPayload {
  status?: number;
  turn?: TurnConfig;
}

interface InfoPayload {
  format?: string;
  value?: string;
  candidate?: string;
  sdp?: string;
}

function remoteOffer(payload: InfoPayload): string | undefined {
  const sdp = payload.value ?? payload.sdp;
  if (typeof sdp === "string" && sdp && (payload.format === "SDP" || payload.sdp)) return sdp;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class RtcSession extends EventEmitter<RtcSessionEvents> {
  /** Thread ingress policy to the native receive boundary without changing session delivery. */
  attachIngressGuard(guard: RtcIngressGuard | undefined): void {
    this.peer.attachIngressGuard(guard);
  }
  private connectionEvidence = new ConnectionStageRecorder();
  private readonly establishment: IceEstablishmentRecorder;
  private pendingOffer?: InfoPayload;
  private grantTimer?: ReturnType<typeof setTimeout>;
  private offerTimer?: ReturnType<typeof setTimeout>;
  private readonly offerWaitMs: number;
  private remoteOfferReceived = false;
  private remoteCandidatesReceived = false;
  private readonly signaling: RtcSignalingClient;
  /** Selected ICE types only, when the native peer exposes a selected pair. */
  getSelectedIceCandidateTypes() {
    return this.peer.getSelectedIceCandidateTypes?.() ?? {};
  }
  private readonly peer: RtcPeer;
  private readonly channelId: number;
  private readonly logger: Logger;
  private readonly sleep: (ms: number) => Promise<void>;
  private turn?: TurnConfig;
  private authOk = false;
  private authRejected = false;
  private connected = false;
  private closed = false;
  private closure: RtcSessionCloseOrigin | null = null;
  /** Transient failure context survives synchronous error observers entering close(). */
  private peerInitFailure?: Error;
  private sdpHandled = false;
  private callRetries = 0;
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly opts: RtcSessionOptions) {
    super();
    this.channelId = opts.channelId ?? 0;
    const wait = opts.offerWaitMs ?? 0;
    this.offerWaitMs = Number.isInteger(wait) && wait >= 0 && wait <= 2_147_483_647 ? wait : 0;
    this.logger = opts.logger ?? noopLogger;
    this.sleep = opts.sleep ?? defaultSleep;
    this.signaling = (opts.createSignaling ?? ((o) => new RtcSignalingClient(o)))(opts);
    this.peer = (opts.createPeer ?? ((o) => new RtcPeer(o)))({ logger: this.logger, ...opts.peer });
    this.establishment = new IceEstablishmentRecorder(opts.peer?.icePolicy ?? "host-only");
    this.connectionEvidence.establishment = this.establishment;
    if (this.signaling instanceof RtcSignalingClient)
      this.connectionEvidence.signaling = this.signaling.boundaryDiagnostics;
    this.peer.attachEstablishmentEvidence?.(this.establishment);

    this.signaling.on("message", (inner) => {
      if (this.closed) return;
      if (inner.action === 1 && inner.code === 200) {
        this.note("signaling_auth", "succeeded");
        this.authOk = true;
      }
      if (inner.action === 1 && inner.code !== undefined && inner.code !== 200) {
        this.authRejected = true;
        this.note("signaling_auth", "failed");
      }
      let remoteHangup: RtcRemoteHangupEvidence | null = null;
      if (inner.dataType === "hangup") {
        try {
          const signMatches = this.signaling.matchesSessionSign?.(inner.sessionId) ?? null;
          remoteHangup = this.connectionEvidence.readRemoteHangup(inner, this.channelId, signMatches);
          this.connectionEvidence.remoteHangup ??= remoteHangup;
        } catch {}
      }
      const payload = this.readSignalingPayload(inner);
      this.chain = this.chain
        .then(() => this.onSignaling(inner.dataType, payload, remoteHangup))
        .catch((e: unknown) => {
          if (this.closed) return;
          this.emit("error", e instanceof Error ? e : new Error(String(e)));
        });
    });
    this.signaling.on("close", () => {
      this.closeWithOrigin("signaling_closed");
    });
    this.signaling.on("error", (e) => {
      if (!this.closed) {
        this.note("signaling", "failed", "signaling_error");
        this.emit("error", e);
      }
    });

    // The portal answers on channel 0 and trickles ICE on channel 1.
    // Trickled candidates ride the SAME channel as the session's SDP and scall, not a fixed channel 1.
    // The portal sends both its SDP answer and every candidate on `this.channel` (the session's own
    // channelId); pinning candidates to 1 while the session is channel 0 hands the hub candidates it
    // cannot bind to the DTLS association it just offered — ICE still comes up on the host pair, but
    // the handshake never completes because the answer and its transport parameters are split across
    // two channels.
    this.peer.on("iceCandidate", (c) => {
      if (!this.closed && this.signaling.isOpen) this.signaling.sendInfoCandidate(toWireCandidate(c), this.channelId);
    });
    this.peer.on("iceGatheringComplete", () => {
      if (!this.closed && this.signaling.isOpen) this.signaling.sendInfoCandidate("", this.channelId);
    });
    this.peer.on("commandChannelOpen", () => {
      if (this.connected || this.closed) return;
      this.note("command_channel", "observed");
      this.connected = true;
      this.clearOfferDeadline();
      this.logger.debug(`[rtc] command channel open`);
      this.emit("connected");
    });
    // The command channel IS the session: if it goes, stop reporting connected even when the peer
    // connection itself is still nominally up.
    this.peer.on("commandChannelClosed", () => {
      if (!this.connected || this.closed) return;
      this.logger.debug(`[rtc] command channel closed`);
      this.closeWithOrigin("command_channel_closed");
    });
    this.peer.on("connectionState", (state) => {
      if ((state === "failed" || state === "closed") && !this.closed) {
        this.closeWithOrigin(state === "failed" ? "peer_failed" : "peer_closed");
      }
    });
    this.peer.on("error", (e) => {
      if (!this.closed) {
        this.note("peer", "failed", "channel_error");
        this.emit("error", e);
      }
    });
    this.peer.on("keepaliveEcho", () => {
      if (!this.closed) this.emit("keepaliveEcho");
    });
    this.peer.on("data", (_label, frame, linkType) => {
      if (this.closed) return;
      if (MEDIA_LINK_TYPES.has(linkType)) this.emit("mediaData", frame, linkType);
      else this.emit("commandData", frame, linkType);
    });
  }

  /** @internal Share finite storage without adding operational callbacks or events. */
  attachConnectionEvidence(recorder: ConnectionStageRecorder): void {
    recorder.signaling = this.connectionEvidence.signaling;
    this.connectionEvidence = recorder;
    recorder.establishment = this.establishment;
  }

  /** Detached actual session execution evidence, without inspecting the peer or signaling client. */
  getConnectionDiagnostics(): RtcConnectionStageEvidence {
    return this.connectionEvidence.snapshot();
  }

  /** Recording failures cannot propagate into session execution. */
  private note(
    stage: RtcConnectionStage,
    status: RtcConnectionStageEvent["status"],
    category?: RtcConnectFailureCategory,
  ): void {
    try {
      if (category) this.connectionEvidence.failureCategory = category;
      this.connectionEvidence.record(stage, status);
    } catch {}
  }

  get isConnected(): boolean {
    return this.connected;
  }

  /** Detached peer counters and observed lifecycle flags; null when peer evidence is unavailable. */
  getTransportDiagnostics(): RtcTransportDiagnostics | null {
    let snapshot: RtcTransportDiagnostics;
    try {
      snapshot = copyRtcTransportDiagnostics(this.peer.getTransportDiagnostics());
    } catch {
      return null;
    }
    snapshot.channelReady = this.connected && !this.closed;
    snapshot.closed = this.closed;
    return snapshot;
  }

  /** Start the sequence; resolves once `scall` is sent. `connected` fires when the channel opens. */
  async connect(): Promise<void> {
    this.assertOpen();
    this.note("sign", "started");
    try {
      await this.signaling.fetchSign();
      this.note("sign", "succeeded");
    } catch (error) {
      this.note("sign", "failed", error instanceof RtcSignError ? "signaling_rejected" : "signaling_error");
      throw error;
    }
    this.assertOpen();
    this.note("signaling_transport", "started");
    try {
      await this.signaling.connect();
      this.note("signaling_transport", "succeeded");
    } catch (error) {
      this.note("signaling_transport", "failed", this.observedSocketError() ? "socket_error" : "signaling_error");
      throw error;
    }
    if (this.closed) this.signaling.close();
    this.assertOpen();
    this.note("signaling_auth", "started");
    try {
      await this.waitForAuth();
    } catch (error) {
      this.note("signaling_auth", "failed", this.authRejected ? "signaling_rejected" : "signaling_error");
      throw error;
    }
    this.assertOpen();
    this.logger.debug(`[rtc] authenticated — scall`);
    this.note("call", "started");
    try {
      this.signaling.sendCall(this.channelId);
      this.note("call", "succeeded");
    } catch (error) {
      this.note("call", "failed", "signaling_error");
      throw error;
    }
  }

  /** Send one portal packet; false when the command channel isn't open. */
  sendCommand(portalPacket: Buffer): boolean {
    return !this.closed && this.peer.sendCommand(portalPacket);
  }

  /** Send unframed bytes on the command channel (the portal's raw keepalive); false when not open. */
  sendRaw(bytes: Buffer): boolean {
    return !this.closed && this.peer.sendRaw(bytes);
  }

  /** First observed close origin; null while the session has never closed. */
  get closeOrigin(): RtcSessionCloseOrigin | null {
    return this.closure;
  }

  close(): void {
    this.closeWithOrigin("local");
  }

  /** Socket evidence is optional for injected signaling adapters. */
  private observedSocketError(): boolean {
    try {
      return this.signaling.hadSocketError === true;
    } catch {
      return false;
    }
  }

  /** Records the first close origin while preserving idempotent resource disposal. */
  private closeWithOrigin(origin: RtcSessionCloseOrigin, error?: OfferWaitTimeout): void {
    if (this.closed) return;
    const failure = this.peerInitFailure;
    this.closure = failure ? "peer_failed" : origin;
    this.closed = true;
    try {
      this.connectionEvidence.failureCategory = failure ? "peer_setup_error" : CONNECT_CLOSE_CAUSES[origin];
      if (!failure && origin === "signaling_closed" && this.observedSocketError())
        this.connectionEvidence.failureCategory = "socket_error";
      if (!failure && origin === "peer_failed" && this.peer.hasFailedIce?.() === true)
        this.connectionEvidence.failureCategory = "ice_failed";
    } catch {}
    this.clearGrantDeadline();
    this.clearOfferDeadline();
    this.pendingOffer = undefined;
    this.connected = false;
    try {
      if (this.signaling.isOpen) {
        this.connectionEvidence.hangup = "send_failed";
        this.signaling.sendHangup(this.channelId);
        this.connectionEvidence.hangup = "send_queued";
      } else {
        this.connectionEvidence.hangup = "not_open";
      }
    } catch {
      /* the socket may already be gone */
    }
    try {
      this.signaling.close();
    } finally {
      try {
        this.peer.close();
      } finally {
        const reason = failure ?? error;
        if (reason) this.emit("close", reason);
        else this.emit("close");
      }
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("RTC session closed");
  }

  /** A deferred non-host offer may wait at most fifteen seconds for its TURN grant. */
  private armGrantDeadline(): void {
    if (this.grantTimer) return;
    this.grantTimer = setTimeout(() => {
      this.establishment.deadline("turn_grant");
      this.note("grant", "failed", "grant_timeout");
      try {
        this.emit("error", new Error("RTC TURN grant timeout"));
      } finally {
        this.closeWithOrigin("grant_timeout");
      }
    }, 15_000);
  }

  /** Clear the current offer's deadline on grant, call retry or session disposal. */
  private clearGrantDeadline(): void {
    clearTimeout(this.grantTimer);
    this.grantTimer = undefined;
  }

  private clearOfferDeadline(): void {
    clearTimeout(this.offerTimer);
    this.offerTimer = undefined;
  }

  /** Observe grant and offer receipt before the serialized peer work, which can await native setup. */
  private readSignalingPayload(inner: RtcInnerMessage): (CallPayload & InfoPayload) | undefined {
    const { data, dataType } = inner;
    if (!data || (dataType !== "scall" && dataType !== "call" && dataType !== "info")) return;
    let payload: CallPayload & InfoPayload;
    try {
      const value = JSON.parse(data);
      if (!value || typeof value !== "object") return;
      payload = value;
    } catch {
      return;
    }
    if (dataType === "info") {
      if (payload.format === "CANDIDATE" || payload.candidate !== undefined) {
        const candidate = payload.format === "CANDIDATE" ? payload.value : payload.candidate;
        this.remoteCandidatesReceived ||= typeof candidate === "string" && candidate.length > 0;
      } else if (remoteOffer(payload)) {
        this.remoteOfferReceived = true;
        this.establishment.order("offer");
        this.clearOfferDeadline();
      }
    } else if (payload.status === 100 && payload.turn) {
      this.establishment.order("grant");
      if (this.offerWaitMs && !this.remoteOfferReceived && !this.connected && !this.offerTimer) {
        this.offerTimer = setTimeout(() => {
          const evidence = { waitMs: this.offerWaitMs, remoteCandidatesReceived: this.remoteCandidatesReceived };
          this.establishment.offerDeadline(evidence);
          this.note("offer", "failed", "offer_timeout");
          this.closeWithOrigin("offer_timeout", new OfferWaitTimeout(evidence));
        }, this.offerWaitMs);
      }
    } else if (payload.status === 486 || payload.status === 408) {
      this.clearOfferDeadline();
      this.remoteOfferReceived = false;
      this.remoteCandidatesReceived = false;
    }
    return payload;
  }

  private waitForAuth(): Promise<void> {
    if (this.closed) return Promise.reject(new Error("RTC session closed"));
    if (this.authOk) return Promise.resolve();
    const timeoutMs = this.opts.authTimeoutMs ?? 15_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.establishment.deadline("signaling_auth");
        cleanup();
        reject(new Error("RTC signalling auth timeout"));
      }, timeoutMs);
      const cleanup = (): void => {
        clearTimeout(timer);
        this.signaling.off("message", onMsg);
        this.off("close", onClose);
      };
      const onClose = (): void => {
        cleanup();
        reject(new Error("RTC session closed"));
      };
      const onMsg = (inner: RtcInnerMessage): void => {
        if (inner.action === 1 && inner.code === 200) {
          this.authOk = true;
          cleanup();
          resolve();
        }
      };
      this.signaling.on("message", onMsg);
      this.once("close", onClose);
    });
  }

  private async onSignaling(
    dataType: RtcInnerMessage["dataType"],
    payload: (CallPayload & InfoPayload) | undefined,
    remoteHangup: RtcRemoteHangupEvidence | null,
  ): Promise<void> {
    if (this.closed) return;
    if (dataType === "hangup") {
      this.connectionEvidence.remoteHangup = remoteHangup;
      this.closeWithOrigin("remote_hangup");
      return;
    }
    if (!payload) return;
    switch (dataType) {
      case "scall":
      case "call":
        await this.onCall(payload);
        return;
      case "info":
        await this.onInfo(payload);
        return;
      default:
        return;
    }
  }

  private async onCall(payload: CallPayload): Promise<void> {
    if (this.closed) return;
    const status = payload.status;
    if (status === 100 && payload.turn) {
      this.clearGrantDeadline();
      this.note("grant", "observed");
      this.callRetries = 0;
      this.turn = payload.turn;
      this.emit("turn", payload.turn);
      this.note("peer_init", "started");
      try {
        await this.peer.init(payload.turn);
        this.note("peer_init", "succeeded");
      } catch (error) {
        this.note("peer_init", "failed", "peer_setup_error");
        if (this.closed) return;
        this.peerInitFailure = error instanceof Error ? error : new Error(String(error));
        try {
          this.emit("error", this.peerInitFailure);
        } finally {
          try {
            this.closeWithOrigin("peer_failed");
          } finally {
            this.peerInitFailure = undefined;
          }
        }
        return;
      }
      if (this.closed) this.peer.close();
      else if (this.pendingOffer) {
        const offer = this.pendingOffer;
        this.pendingOffer = undefined;
        await this.onInfo(offer);
      }
      return;
    }
    if (status === 200) {
      this.signaling.sendAck(this.channelId);
      return;
    }
    if (status === 486 || status === 408) {
      this.clearGrantDeadline();
      this.note("call_retry", "observed");
      this.callRetries++;
      this.logger.warn(`[rtc] scall ${status}, retry ${this.callRetries}`);
      try {
        this.signaling.sendHangup(this.channelId);
      } catch {
        /* not fatal */
      }
      this.peer.close();
      this.sdpHandled = false;
      this.pendingOffer = undefined;
      this.turn = undefined;
      this.connected = false;
      if (this.callRetries > (this.opts.maxCallRetries ?? 3)) {
        this.note("call_retry", "failed", "signaling_rejected");
        this.emit("error", new Error(`RTC scall ${status} after ${this.callRetries - 1} retries`));
        return;
      }
      await this.sleep(Math.min(5_000 + this.callRetries * 5_000, 30_000));
      if (!this.closed) {
        this.note("call", "started");
        try {
          this.signaling.sendCall(this.channelId);
          this.note("call", "succeeded");
        } catch (error) {
          this.note("call", "failed", "signaling_error");
          throw error;
        }
      }
    }
  }

  private async onInfo(payload: InfoPayload): Promise<void> {
    if (this.closed) return;
    // Trickle ICE in either of the two shapes the portal has used.
    if (payload.format === "CANDIDATE") {
      if (payload.value) this.peer.addRemoteCandidate(payload.value);
      return;
    }
    if (payload.candidate !== undefined) {
      if (payload.candidate) this.peer.addRemoteCandidate(payload.candidate);
      return;
    }
    const sdpText = remoteOffer(payload);
    if (!sdpText || this.sdpHandled) return;
    try {
      this.connectionEvidence.reach("offer_received");
    } catch {}
    if (!this.turn && (this.opts.peer?.icePolicy === "all" || this.opts.peer?.icePolicy === "relay")) {
      this.pendingOffer ??= payload;
      this.armGrantDeadline();
      return;
    }
    this.note("offer", "observed");
    this.sdpHandled = true;
    if (!this.turn) {
      // The hub normally grants (scall 100) before it offers; the peer initialises without TURN
      // under host-only ICE anyway, so an offer-first hub is not fatal.
      this.note("peer_init", "started");
      try {
        await this.peer.init();
        this.note("peer_init", "succeeded");
      } catch (error) {
        this.note("peer_init", "failed", "peer_setup_error");
        throw error;
      }
      if (this.closed) {
        this.peer.close();
        return;
      }
    }
    let offer: string;
    try {
      offer = scallJsonToSdp(JSON.parse(sdpText));
    } catch {
      offer = sdpText;
    }
    this.note("offer", "started");
    let answer: string;
    try {
      answer = await this.peer.handleRemoteOffer(offer);
      this.note("offer", "succeeded");
    } catch (error) {
      this.note("offer", "failed", "peer_setup_error");
      throw error;
    }
    if (this.closed) {
      this.peer.close();
      return;
    }
    this.note("answer", "started");
    try {
      this.signaling.sendInfoSdp(this.peer.answerAsScallJson(answer), this.channelId);
      this.note("answer", "succeeded");
    } catch (error) {
      this.note("answer", "failed", "signaling_error");
      throw error;
    }
    this.logger.debug(`[rtc] answered the hub's offer`);
  }
}
