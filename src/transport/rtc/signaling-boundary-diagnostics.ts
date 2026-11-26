import type { RtcInnerMessage } from "./signaling.js";

const NETWORK_CODES = [
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
] as const;
const TLS_CODES = [
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
];

export type RtcNetworkCauseCode = (typeof NETWORK_CODES)[number] | "tls" | "other";
export type RtcSignErrorClass =
  | "http_status"
  | "api_code"
  | "invalid_body"
  | "fetch_network"
  | "aborted_by_deadline"
  | "local_cancel"
  | "local_timer"
  | "unknown";
type RtcWebSocketErrorClass =
  "socket_create" | "socket_error" | "closed_before_open" | "closed_after_open" | "local_timer" | "local_cancel";
export type RtcHangupSendOutcome = "not_open" | "send_queued" | "send_failed";

export interface RtcSignBoundaryEvidence {
  errorClass: RtcSignErrorClass | null;
  httpStatus: number | null;
  apiCode: number | null;
  signBodyValid: boolean | null;
  causeCode: RtcNetworkCauseCode | null;
  durationMs: number | null;
}

export interface RtcWebSocketBoundaryEvidence {
  errorClass: RtcWebSocketErrorClass;
  closeCode: number | null;
  wasClean: boolean | null;
  causeCode: RtcNetworkCauseCode | null;
  /** Whether the router deadline had fired when the first socket failure or cancellation was observed. */
  afterConnectDeadline: boolean;
}

interface HangupMessageEvidence {
  fieldsPresent: boolean;
  envelopeCode: number | null;
  envelopeStatus: number | null;
  bodyCode: number | null;
  bodyStatus: number | null;
  /** The available protocol observations do not identify an inbound hangup's sender. */
  source: "unknown";
  /** Global indicates the message did not include a channel or sign. */
  scope: "session" | "global" | "mismatch" | "unknown";
}

export interface RtcRemoteHangupEvidence extends HangupMessageEvidence {
  sinceGrantMs: number | null;
  sinceLastAcceptedReauthMs: number | null;
  sinceSignalingAuthMs: number | null;
  sinceCommandChannelOpenMs: number | null;
  signalingAuthResends: number | null;
}

export interface RtcSignalingBoundaryEvidence {
  sign: RtcSignBoundaryEvidence | null;
  webSocket: RtcWebSocketBoundaryEvidence | null;
  hangup: RtcHangupSendOutcome | null;
  remoteHangup: RtcRemoteHangupEvidence | null;
}

interface SignObservation {
  startedAt: number | null;
  finished: boolean;
  result: RtcSignBoundaryEvidence;
}

interface WebSocketObservation {
  failure: RtcWebSocketBoundaryEvidence | null;
}

/** Diagnostic reads accept native event accessors and tolerate absent or throwing properties. */
function property(value: unknown, key: string): unknown {
  try {
    return value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

function boundedInteger(value: unknown, min: number, max: number): number | null {
  const number = safeInteger(value);
  return number !== null && number >= min && number <= max ? number : null;
}

/** Business codes are separate from identities and share a finite diagnostic range. */
const MAX_BUSINESS_CODE = 1_000_000;

/** Reads the outcome and scope of an incoming hangup without retaining message content. */
export function hangupMessageEvidence(
  inner: RtcInnerMessage,
  ownerChannel: number,
  signMatches: boolean | null,
): HangupMessageEvidence {
  const data = property(inner, "data");
  let body: unknown;
  if (typeof data === "string" && data.length <= 4096) {
    try {
      body = JSON.parse(data);
    } catch {}
  }
  const envelopeCode = property(inner, "code");
  const envelopeStatus = property(inner, "status");
  const bodyCode = property(body, "code");
  const bodyStatus = property(body, "status");
  const source = property(inner, "source") ?? property(inner, "origin");
  const channel = property(inner, "channelId");
  const sign = property(inner, "sessionId");
  const channelMatches = Number.isSafeInteger(channel) ? channel === ownerChannel : null;
  let scope: HangupMessageEvidence["scope"] = "unknown";
  if (channel === undefined && sign === undefined) scope = "global";
  else if (channelMatches === false || signMatches === false) scope = "mismatch";
  else if (channelMatches === true && signMatches === true) scope = "session";
  return {
    fieldsPresent: [envelopeCode, envelopeStatus, bodyCode, bodyStatus, source, channel, sign].some(
      (value) => value !== undefined,
    ),
    envelopeCode: boundedInteger(envelopeCode, -MAX_BUSINESS_CODE, MAX_BUSINESS_CODE),
    envelopeStatus: boundedInteger(envelopeStatus, -MAX_BUSINESS_CODE, MAX_BUSINESS_CODE),
    bodyCode: boundedInteger(bodyCode, -MAX_BUSINESS_CODE, MAX_BUSINESS_CODE),
    bodyStatus: boundedInteger(bodyStatus, -MAX_BUSINESS_CODE, MAX_BUSINESS_CODE),
    source: "unknown",
    scope,
  };
}

/** Converts runtime error codes to a fixed vocabulary without inspecting their text. */
function networkCauseCode(code: unknown): RtcNetworkCauseCode {
  const known = NETWORK_CODES.find((value) => value === code);
  if (known) return known;
  return typeof code === "string" &&
    code.length <= 64 &&
    (/^(?:CERT_|ERR_TLS_)[A-Z0-9_]+$/.test(code) || TLS_CODES.includes(code))
    ? "tls"
    : "other";
}

export function fetchNetworkCause(error: unknown): RtcNetworkCauseCode | null {
  const cause = property(error, "cause");
  return cause === undefined || cause === null ? null : networkCauseCode(property(cause, "code"));
}

export function diagnosticMonotonicTime(): number | null {
  try {
    const value = performance.now();
    return Number.isFinite(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

export function diagnosticElapsedMs(start: number | null, end: number | null): number | null {
  if (start === null || end === null) return null;
  const duration = Math.round(end - start);
  return Number.isSafeInteger(duration) && duration >= 0 ? duration : null;
}

export function copySignalingBoundaryEvidence(
  value: RtcSignalingBoundaryEvidence | null,
): RtcSignalingBoundaryEvidence | null {
  return value
    ? {
        sign: value.sign ? { ...value.sign } : null,
        webSocket: value.webSocket ? { ...value.webSocket } : null,
        hangup: value.hangup,
        remoteHangup: value.remoteHangup ? { ...value.remoteHangup } : null,
      }
    : null;
}

/** Latest sign and WebSocket observations for one signaling client. */
export class SignalingBoundaryRecorder {
  private sign: SignObservation | null = null;
  private webSocket: WebSocketObservation | null = null;
  private deadlineFired = false;
  authResends = 0;

  markConnectionDeadline(): void {
    this.deadlineFired = true;
  }

  startSign(): SignObservation {
    const observation: SignObservation = {
      startedAt: diagnosticMonotonicTime(),
      finished: false,
      result: {
        errorClass: null,
        httpStatus: null,
        apiCode: null,
        signBodyValid: null,
        causeCode: null,
        durationMs: null,
      },
    };
    this.sign = observation;
    return observation;
  }

  observeSignResponse(observation: SignObservation, response: unknown): void {
    if (!observation.finished) observation.result.httpStatus = boundedInteger(property(response, "status"), 100, 599);
  }

  /** Returns a numeric business rejection even if its value is outside the diagnostic range. */
  observeSignBody(observation: SignObservation, body: unknown): boolean {
    if (observation.finished) return false;
    const code = safeInteger(property(body, "code"));
    observation.result.apiCode = boundedInteger(code, -MAX_BUSINESS_CODE, MAX_BUSINESS_CODE);
    const sign = property(body, "data");
    observation.result.signBodyValid = code !== null && typeof sign === "string" && sign.length > 0;
    return code !== null && code !== 0;
  }

  finishSign(
    observation: SignObservation,
    errorClass: RtcSignErrorClass | null,
    causeCode: RtcNetworkCauseCode | null = null,
  ): void {
    if (observation.finished) return;
    observation.finished = true;
    observation.result.errorClass = errorClass;
    observation.result.causeCode = causeCode;
    observation.result.durationMs = diagnosticElapsedMs(observation.startedAt, diagnosticMonotonicTime());
  }

  cancelSign(): void {
    if (this.sign) this.finishSign(this.sign, this.deadlineFired ? "aborted_by_deadline" : "local_cancel");
  }

  startWebSocket(): WebSocketObservation {
    this.authResends = 0;
    this.webSocket = { failure: null };
    return this.webSocket;
  }

  failWebSocket(observation: WebSocketObservation, errorClass: RtcWebSocketErrorClass, error?: unknown): void {
    if (observation.failure) return;
    const socketError = errorClass === "socket_error" ? (property(error, "error") ?? error) : error;
    observation.failure = {
      errorClass,
      afterConnectDeadline: this.deadlineFired,
      closeCode: null,
      wasClean: null,
      causeCode:
        errorClass === "socket_error" || errorClass === "socket_create"
          ? networkCauseCode(property(property(socketError, "cause"), "code") ?? property(socketError, "code"))
          : null,
    };
  }

  observeWebSocketClose(observation: WebSocketObservation, event: unknown): void {
    if (observation !== this.webSocket || !observation.failure) return;
    const closeCode = boundedInteger(property(event, "code"), 1000, 4999);
    const wasClean = property(event, "wasClean");
    observation.failure.closeCode ??= closeCode;
    if (typeof wasClean === "boolean") observation.failure.wasClean ??= wasClean;
  }

  recordAuthResend(): void {
    this.authResends = Math.min(Number.MAX_SAFE_INTEGER, this.authResends + 1);
  }

  snapshot(
    hangup: RtcHangupSendOutcome | null,
    remoteHangup: RtcRemoteHangupEvidence | null,
  ): RtcSignalingBoundaryEvidence {
    return {
      sign: this.sign?.finished ? { ...this.sign.result } : null,
      webSocket: this.webSocket?.failure ? { ...this.webSocket.failure } : null,
      hangup,
      remoteHangup: remoteHangup ? { ...remoteHangup } : null,
    };
  }
}
