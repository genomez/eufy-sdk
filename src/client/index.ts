// Facade surface: the EufyMega client, its options/event types, and the
// freshestLanIp helper. The class + its declaration-merged event interface
// live together in eufy-mega.ts (declaration merging requires one module).
export * from "./eufy-mega.js";
export { ViewModeProbeError } from "./view-mode.js";
export type { ViewModeObservation, ViewModeRead, ViewModeSample, ViewModeSource, ViewModeWrite } from "./view-mode.js";
export type {
  RecordingPolicy,
  RecordingReadScope,
  RecordingReadOptions,
  RecordingPacing,
  RecordingReadReason,
  RecordingReadFailure,
  RecordingTimeStatus,
  RecordingKind,
  InternalRecordingRow,
  InternalPlaybackSelector,
  InternalCoverSelector,
  CatalogReadResult,
  CoverReadResult,
  RecordingDiagnostics,
  RecordingRowView,
} from "../transport/rtc/recordings.js";
export { projectRecordingRow } from "../transport/rtc/recordings.js";

export { guardConfirmationCapability } from "./guard-confirmation.js";
export type { GuardReceipt, GuardReason } from "./guard-confirmation.js";
