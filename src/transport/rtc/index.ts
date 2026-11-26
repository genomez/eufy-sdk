/** Modified for genomez S1 experimental source preview, 2026-10-14. */
// The T9000 (HomeBase S1 Pro) command transport: WebRTC data channel, signalled through the portal's
// `/v1/rtc/ws/join` socket. Session-layer only — the command router that maps a `Command` onto a
// portal packet lives beside the P2P router and is not part of the public surface.
export * from "./commands.js";
export * from "./portal-packet.js";
export * from "./camera-info.js";
export * from "./scall-sdp.js";
export * from "./signaling.js";
export * from "./framer.js";
export * from "./ptcs-framer.js";
export * from "./peer.js";
export * from "./session.js";
export type { IceEstablishmentDiagnostics, EstablishmentDeadline } from "./ice-diagnostics.js";
export * from "./command-router.js";
export * from "./live.js";
export type {
  RtcConnectFailureCategory,
  RtcConnectStage,
  RtcConnectionDiagnostics,
  RtcConnectionRow,
  RtcConnectionStage,
  RtcConnectionStageEvent,
  RtcConnectionStageEvidence,
} from "./connection-diagnostics.js";

export type {
  RtcOwnerSessionEnd,
  RtcOwnerSessionEndCause,
  RtcOwnerSessionEndDiagnostics,
} from "./renewal-diagnostics.js";

export type {
  RtcHangupSendOutcome,
  RtcNetworkCauseCode,
  RtcRemoteHangupEvidence,
  RtcSignBoundaryEvidence,
  RtcSignErrorClass,
  RtcSignalingBoundaryEvidence,
  RtcWebSocketBoundaryEvidence,
} from "./signaling-boundary-diagnostics.js";

export { CATALOG_QUERY_COUNT_MAX } from "./event-table-candidate.js";
export type { EventTableReceipt } from "./event-table-candidate.js";
export type { PersonCropRow, RecentPersonCropOptions, RecentPersonCropResult } from "./recent-person-crops.js";
export type {
  PersonRosterRow,
  StationPersonRosterOptions,
  StationPersonRosterResult,
} from "./station-person-roster.js";

export type { EventThumbnailReceipt } from "./event-thumb-candidate.js";
export type { PlaybackReceipt, PlaybackSelectionOutcome } from "./event-playback-candidate.js";
