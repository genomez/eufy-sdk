import {
  InventoryDecodeError,
  InventoryErrorRecorder,
  type InventoryError,
  type InventoryEvidence,
  type InventoryOperation,
} from "./inventory-evidence.js";
/** Modified for genomez S1 experimental source preview, 2026-10-17. */
/**
 * DeviceRegistry — the device list/record/capability-resolution collaborator behind {@link EufyMega}.
 *
 * The facade owns orchestration + event fan-out; this owns the resolution logic: fetching + merging
 * the (house-scoped, quirky) device list, overlaying a fresh param list per device, and resolving which
 * capability set a P2P frame's (station, channel) belongs to (a hot-path cache). Isolated here so the
 * tricky bits are unit-testable with a fake `mega` — the facade stays pure wiring. It never names a
 * capability or a wire; it maps records to the model's `resolveDevice`/`inspectParams`.
 */
import { MegaApiError, MegaHttpClient, OWNER_ONLY_CODE, SessionExpiredError } from "../transport/http/mega-client.js";
import { noopLogger, type Logger } from "../core/logger.js";
import {
  resolvedStationSn,
  stationChannels,
  stationOf,
  type StationChannel,
} from "../transport/p2p/station-channels.js";
import { classifyDevice, type DeviceClass, type EufyDevice, type RealtimeKind } from "../core/types.js";
import { inspectParams, resolveDevice, type Capability, type Codec, type DeviceInspection } from "../model/index.js";

/** The device-record shape {@link EufyMega.getDevice}/`commandContext` resolve a serial to. */
export interface DeviceRecord {
  deviceType?: number;
  model?: string;
  category?: string;
  /** The app-shown device name (`device_name`); see {@link CloudRecord.name}. */
  name?: string;
  /** Parent HomeBase serial when attached (topology signal; see {@link CloudRecord.parentSn}). */
  parentSn?: string;
  params: Record<number, string>;
  /** Per-param `update_time` in **unix seconds** (see {@link EufyDevice.paramUpdatedAt}). */
  paramUpdatedAt: Record<number, number>;
  /**
   * State the device reported over its realtime wire, as ids in its own param namespace.
   *
   * Kept apart from {@link params} rather than merged into it because the two differ in provenance and
   * staleness: cloud params are a slow server-side heartbeat snapshot, these are the device's own live
   * report. Capability detection reads only `params`, so a realtime id can never steer which
   * capabilities a device is judged to have.
   */
  dpParams?: Record<number, string>;
}

/**
 * One param that changed value between two polls — the input the facade turns into a
 * `source:"poll"` inbound signal. Carries the whole post-change param map so a capability that needs
 * sibling params to interpret the change can read them.
 */
export interface ParamChange {
  deviceSn: string;
  paramType: number;
  from: string;
  to: string;
  params: Record<number, string>;
}

/**
 * What one poll pass observed: params whose value moved, devices that joined or left the account, and
 * devices that merely re-reported. All four come from a single device-list fetch.
 */
export interface PollDiff {
  params: ParamChange[];
  added: EufyDevice[];
  removed: EufyDevice[];
  /**
   * Devices whose {@link EufyDevice.lastSeenMs} advanced since the previous pass — fresh proof the
   * device is alive, tracked apart from {@link params} because the cloud can re-stamp a param with an
   * unchanged VALUE. That is no state change to report, but it is a liveness signal. A device seen for
   * the first time is absent here: first sight is discovery, not a transition.
   */
  reported: EufyDevice[];
}

/**
 * One device as the previous poll pass SAW it — the values the next diff compares against, copied out of the
 * record rather than referencing it.
 *
 * The record travels along only so a departed device can still be reported whole; nothing reads its params.
 */
interface PolledState {
  device: EufyDevice;
  lastSeenMs?: number;
  params: Record<number, string>;
}

/** One `{param_type, param_value, update_time}` entry as the cloud delivers it, in either param list. */
interface RawParam {
  param_type?: number;
  param_value?: unknown;
  update_time?: unknown;
}

/**
 * Merge a raw param array into `params` (value) + `paramUpdatedAt` (freshness), in place.
 *
 * `update_time` is the wire's own **unix-seconds** stamp and is optional per entry, so a param without
 * one contributes a value and no timestamp rather than a zero — a fake `0` would read as "last seen in
 * 1970" and poison {@link lastSeenMsOf}. An entry with no `param_value` is skipped entirely rather than
 * stringified: `"undefined"` would be indistinguishable from a real value, and the id would still land
 * in `ctx.paramIds` and evidence-gate a typed read into existence. Shared by both param sources (the
 * device list and the per-device live list) so the two can never drift apart.
 */
function mergeParams(
  raw: readonly RawParam[] | undefined,
  params: Record<number, string>,
  paramUpdatedAt: Record<number, number>,
): void {
  for (const p of raw ?? []) {
    if (!p || p.param_type == null || p.param_value == null) continue;
    params[p.param_type] = String(p.param_value);
    const ts = Number(p.update_time);
    if (Number.isFinite(ts) && ts > 0) paramUpdatedAt[p.param_type] = ts;
  }
}

/**
 * The freshest param timestamp as **milliseconds**, or `undefined` when nothing was stamped — the
 * derivation behind {@link EufyDevice.lastSeenMs}. Converts from the wire's seconds exactly once, here.
 */
function lastSeenMsOf(paramUpdatedAt: Record<number, number>): number | undefined {
  let newest = 0;
  for (const ts of Object.values(paramUpdatedAt)) if (ts > newest) newest = ts;
  return newest > 0 ? newest * 1000 : undefined;
}

/**
 * A resolved {@link Codec} → the coarse {@link DeviceClass}.
 *
 * Derived rather than listed: `codecForType` already owns the DeviceType space and treats camera as the
 * residual bucket, so a newly-released SKU classifies correctly with no edit here. `lock`, `keypad` and
 * `display` collapse to `"other"` because `DeviceClass` is intentionally coarse — the precise kind is
 * named by the capabilities.
 */
const CLASS_BY_CODEC: Record<Codec, DeviceClass> = {
  station: "homebase",
  camera: "camera",
  sensor: "sensor",
  vacuum: "vacuum",
  mower: "mower",
  lock: "other",
  keypad: "other",
  light: "light",
  printer: "printer",
  display: "other",
};

/**
 * The coarse {@link DeviceClass} for a resolved codec, given how the device is driven.
 *
 * `camera` is the codec space's RESIDUAL bucket — anything in the security DeviceType range that no
 * other rule claimed, plus the final fallback for a record nothing recognised. That default is right
 * for a P2P device (the security ecosystem really is overwhelmingly cameras) and wrong for anything
 * else: a home appliance on secure MQTT that reaches the fallback is unclassified, not a camera. Those
 * report `"other"` rather than a confident wrong answer, on the same grounds as never shipping a
 * guessed param.
 */
function deviceClassOf(codec: Codec, realtime: RealtimeKind): DeviceClass {
  const cls = CLASS_BY_CODEC[codec];
  return cls === "camera" && realtime !== "p2p" ? "other" : cls;
}

export interface DeviceRegistryDeps {
  mega: MegaHttpClient;
  /** Current in-memory account identity; changes discard local receipt overlays. */
  accountIdentity?: () => string | undefined;
  /** Synchronous notification after a refreshed roster and its topology caches are installed. */
  onRoster?: () => void;
  /** Passive cloud ingress facts, before cached model construction or roster callbacks. */
  onCloudEvidence?: (
    device: string,
    params: Readonly<Record<number, string>>,
    times: Readonly<Record<number, number>>,
    receivedAtMs: number,
    reportedTimes?: Readonly<Record<number, number>>,
    rawParams?: readonly RawParam[],
  ) => void;
  /** Actual cloud parameter receipt, independent of vendor freshness timestamps. */
  onCloudParams?: (device: string, params: Readonly<Record<number, string>>) => void;
  /** Surface a non-fatal fetch error (a house/body query that failed) without aborting the merge. */
  onError: (e: unknown, inventoryError?: InventoryError) => void;
  /** Diagnostics sink for facts that are NOT errors — see the owner-gated overlay note on {@link DeviceRegistry.record}. */
  logger?: Logger;
}

/**
 * How long a fetched device list is reused for a per-device read that needs a fresher one.
 *
 * The list is account-wide (`get_house_list` plus one `get_devs_list` per house), so a caller resolving a
 * fleet must not trigger one fetch per device — measured on a 14-device account that turned 6 list requests
 * into 90 and a 2 s resolve into 25 s. Short enough that a read-through refresh still observes a change
 * (the default staleness window is longer than this), long enough that resolving a whole fleet costs one list.
 */
const LIST_REUSE_MS = 5_000;

/** Ambiguous removals require three successful missing refreshes spanning at least twenty minutes. */
const INVENTORY_MISSING_REFRESHES = 3;
const INVENTORY_MISSING_MS = 20 * 60_000;

/** Tolerated empties require bounded removal protection; unexpected wrappers are partial. */
function inventoryList(
  raw: unknown,
  field: string,
  operation: InventoryOperation,
  recorder: InventoryErrorRecorder,
): { rows: any[]; toleratedEmpty: boolean; partial: boolean } {
  const empty = { rows: [], toleratedEmpty: true, partial: false };
  if (raw === null || raw === undefined || raw === "") {
    recorder.tolerate(raw === "" ? "envelope_empty_string" : "envelope_null", operation);
    return empty;
  }
  if (Array.isArray(raw)) {
    if (raw.length) throw new InventoryDecodeError("envelope_array");
    recorder.tolerate("envelope_empty_array", operation);
    return empty;
  }
  if (!plainInventoryObject(raw)) throw new InventoryDecodeError("envelope_primitive");
  if (!(field in raw)) {
    const partial = Object.keys(raw).length > 0;
    recorder.tolerate(partial ? "field_missing_with_keys" : "field_missing", operation);
    return { ...empty, partial };
  }
  if (raw[field] === null) {
    recorder.tolerate("field_null", operation);
    return empty;
  }
  if (!Array.isArray(raw[field])) throw new InventoryDecodeError("field_not_array");
  return { rows: raw[field], toleratedEmpty: false, partial: false };
}

/** Excludes primitives and array-shaped rows from inventory decoding. */
function plainInventoryObject(raw: unknown): raw is Record<string, any> {
  return (
    raw !== null &&
    typeof raw === "object" &&
    (Object.getPrototypeOf(raw) === Object.prototype || Object.getPrototypeOf(raw) === null)
  );
}

export class DeviceRegistry {
  private readonly inventoryErrors = new InventoryErrorRecorder();
  private inventoryEvidence: InventoryEvidence | null = null;
  private lastCompleteSerials = new Set<string>();
  private readonly inventoryMisses = new Map<string, { refreshes: number; sinceMs: number }>();
  /** Failed queries and dropped rows block removals independently of bounded empty-shape retention. */
  private lastRefreshRemovalBlocked = false;
  private retainInventory(attempted: number, failed: number): void {
    const previous = this.inventoryEvidence;
    this.inventoryEvidence = {
      version: 1,
      generation: Math.min(Number.MAX_SAFE_INTEGER, (previous?.generation ?? 0) + 1),
      completedAtMs: Date.now(),
      quality: "retained",
      attempted,
      failed,
      lastCompleteSuccessMs: previous?.lastCompleteSuccessMs ?? null,
      rows: Object.fromEntries(
        this.devices.map((row) => [
          row.sn,
          {
            quality: "retained",
            lastSuccessfulObservationMs: previous?.rows[row.sn]?.lastSuccessfulObservationMs ?? null,
          },
        ]),
      ),
    };
    this.devices = [...this.devices];
    this.inventorySnapshots.set(this.devices, this.inventoryEvidence);
  }
  private inventorySnapshots = new WeakMap<EufyDevice[], InventoryEvidence>();
  evidenceFor(devices: EufyDevice[]) {
    return structuredClone(this.inventorySnapshots.get(devices) ?? null);
  }
  getInventoryErrors() {
    return this.inventoryErrors.diagnostics();
  }
  inventorySnapshot() {
    return { devices: [...this.devices], inventoryEvidence: structuredClone(this.inventoryEvidence) };
  }

  private readonly localReceiptMs = new Map<string, number>();
  private receiptAccount?: string;
  private readonly accountIdentity?: DeviceRegistryDeps["accountIdentity"];
  private readonly mega: MegaHttpClient;
  private readonly onError: (e: unknown, inventoryError?: InventoryError) => void;
  private readonly logger: Logger;
  private readonly onRoster?: () => void;
  private readonly onCloudEvidence?: DeviceRegistryDeps["onCloudEvidence"];
  private readonly onCloudParams?: DeviceRegistryDeps["onCloudParams"];
  private devices: EufyDevice[] = [];
  /** Conflicting duplicate topology cannot be made safe by the ordinary last-row merge. */
  private inventoryConflicts = new Set<string>();
  /** Per-(station, channel) capability cache for {@link capabilitiesForFrame}; `null` = negative hit. */
  private readonly frameCapsCache = new Map<string, ReadonlySet<Capability> | null>();
  /** {@link stationChannels} of {@link channelMapFor}, the roster it was computed over. */
  private channelMap = new Map<string, StationChannel>();
  private channelMapFor?: EufyDevice[];
  /**
   * Serials whose per-device param overlay has been refused. The call is owner-gated, so on a shared or
   * member account it fails for the whole life of the client — retrying it every refresh spends a request
   * to learn the same thing, and the answer is reported once rather than on every read.
   */
  private readonly overlayRefused = new Set<string>();
  /** One in-flight device-list fetch shared by every caller that wants a fresher list. See {@link refreshedList}. */
  private listInFlight?: Promise<EufyDevice[]>;
  /** When the device list was last fetched, so a burst of per-device reads shares one. See {@link refreshedList}. */
  private listFetchedAtMs = 0;
  /** Whether the owner-gated refusal has been reported. It is one fact about the account, so it is said once. */
  private overlayRefusalReported = false;
  /** Per-serial capability cache for {@link capabilitiesForDevice}; `null` = negative hit. */
  private readonly deviceCapsCache = new Map<string, ReadonlySet<Capability> | null>();
  /** Per-serial realtime state, keyed by param id in the device's own namespace (see {@link DeviceRecord.dpParams}). */
  private readonly dpParams = new Map<string, Record<number, string>>();
  /** Callers blocked in {@link awaitRealtimeState}, released by the device's first report. */
  private readonly stateWaiters = new Map<string, Set<() => void>>();
  /**
   * Whether the last {@link getDevices} lost at least one query. The house-scoped fetch tolerates a
   * failing house/body call so a partial outage still yields devices — but the result is then a
   * SUBSET, so a missing device is not a removal.
   */
  private lastRefreshPartial = false;
  /**
   * The roster {@link pollChanges} last diffed against, and whether it was complete.
   *
   * Held separately from {@link devices} because that cache is refreshed by anything that needs a
   * device — a host's own `getDevices()`, a command sink resolving a serial before an on-demand P2P
   * open. Diffing the shared cache in place would let any of those silently absorb the delta, and the
   * next poll would then see an unchanged account and emit nothing. `undefined` = never polled.
   *
   * It holds the VALUES the diff reads, never the records themselves. Sharing the records lets anything that
   * updates one in place rewrite the baseline before the next pass can diff against it — and the realtime
   * path does exactly that to `lastSeenMs`: a station's report stamps the record the baseline is holding, so
   * the next pass compares the cloud's older timestamp against a baseline already advanced to now and
   * reports nothing. Every device that reports over realtime loses its poll liveness signal that way.
   *
   * The params are copied for the same reason, against a mutation no current path performs: nothing writes
   * into a record's param map in place today (a realtime report lands in its own map, and a refetch rebuilds
   * the record), so that half is a latent hazard rather than an observed one — copied because the diff
   * cannot tell the difference and the cost is one shallow copy per device per pass.
   */
  private pollSnapshot?: { devices: Map<string, PolledState>; complete: boolean };

  constructor(deps: DeviceRegistryDeps) {
    this.accountIdentity = deps.accountIdentity;
    this.mega = deps.mega;
    this.onError = deps.onError;
    this.logger = deps.logger ?? noopLogger;
    this.onRoster = deps.onRoster;
    this.onCloudParams = deps.onCloudParams;
    this.onCloudEvidence = deps.onCloudEvidence;
  }

  /** The current device cache (last {@link getDevices} result). */
  list(): EufyDevice[] {
    this.syncReceiptAccount();
    return this.devices;
  }

  /** Detached, cache-only serials with conflicting bindings in the last roster refresh. */
  conflicts(): readonly string[] {
    return [...this.inventoryConflicts].sort();
  }

  /**
   * List + classify devices across all houses (mega API). Each device is tagged
   * with its API backend + realtime transport (see classifyDevice). Camera/
   * HomeBase records still appear here for inventory; driving them is P2P.
   *
   * A failing house/body query is tolerated so a partial outage still yields devices — but the result
   * is then a SUBSET, and devices it didn't return are KEPT from the previous list rather than dropped.
   * Replacing wholesale would empty the cache during an outage, breaking every serial lookup the
   * command sink and event fan-out depend on, and would then present the whole account as newly
   * discovered once the next refresh succeeded. {@link lastRefreshPartial} records that this happened.
   *
   * A **rejected session** is the one failure not tolerated that way, because it is not a subset of
   * anything: every query fails identically, so what is left to return is nothing on a fresh client — an
   * empty account that reads exactly like an account with no devices. The transport has already tried to
   * replace the token by logging in again, so reaching here means it could not, and the caller is the one
   * who has to know. It rejects; the devices it already knew stay known.
   */
  async getDevices(): Promise<EufyDevice[]> {
    this.syncReceiptAccount();
    // get_devs_list is quirkily house-scoped: the bare {} call returns a set
    // that the per-house calls may NOT, and vice-versa. Query {} AND every
    // house_id, then merge + dedupe by serial.
    const bodies: Array<object> = [{}];
    let partial = false;
    let toleratedEmpty = false;
    let attempted = 1,
      failed = 0,
      successfulLists = 0;
    const fresh = new Map<string, number>();
    try {
      const houses = await this.mega.post<{ house_infos?: Array<{ house_id: string }> }>(
        "house",
        "/app/house/get_house_list",
      );
      const list = inventoryList(houses, "house_infos", "house_list", this.inventoryErrors);
      toleratedEmpty ||= list.toleratedEmpty;
      partial ||= list.partial;
      const rows = list.rows;
      for (const h of rows) {
        if (!plainInventoryObject(h)) {
          this.inventoryErrors.tolerate("row_not_object", "house_list");
          partial = true;
          continue;
        }
        const houseId =
          typeof h.house_id === "number" && Number.isSafeInteger(h.house_id) ? String(h.house_id) : h.house_id;
        if (typeof houseId !== "string" || !houseId) {
          this.inventoryErrors.tolerate("row_missing_serial", "house_list");
          partial = true;
          continue;
        }
        bodies.push({ house_id: houseId });
      }
    } catch (e) {
      if (e instanceof SessionExpiredError) {
        this.retainInventory(attempted, failed + 1);
        throw e;
      }
      partial = true;
      failed++;
      this.onError(e, this.inventoryErrors.record(e, "house_list"));
    }

    const shadow: (() => void)[] = [];
    const seen = new Map<string, EufyDevice>();
    const bindings = new Map<string, string>();
    const conflicts = new Set<string>();
    for (const body of bodies) {
      let rows: any[];
      attempted++;
      try {
        const res = await this.mega.post<{ devices?: any[] }>("house", "/app/house/get_devs_list", body);
        const list = inventoryList(res, "devices", "device_list", this.inventoryErrors);
        toleratedEmpty ||= list.toleratedEmpty;
        partial ||= list.partial;
        rows = list.rows;
        successfulLists++;
      } catch (e) {
        if (e instanceof SessionExpiredError) {
          this.retainInventory(attempted, failed + 1);
          throw e;
        }
        partial = true;
        failed++;
        this.onError(e, this.inventoryErrors.record(e, "device_list"));
        continue;
      }
      for (const row of rows) {
        if (!plainInventoryObject(row)) {
          this.inventoryErrors.tolerate("row_not_object", "device_list");
          partial = true;
          continue;
        }
        const raw =
          typeof row.device_sn === "number" && Number.isSafeInteger(row.device_sn)
            ? { ...row, device_sn: String(row.device_sn) }
            : row;
        if (typeof raw.device_sn !== "string" || !raw.device_sn || raw.device_sn.length > 128) {
          this.inventoryErrors.tolerate("row_missing_serial", "device_list");
          partial = true;
          continue;
        }
        const binding = JSON.stringify([
          resolvedStationSn(raw, raw.device_sn),
          raw.device_channel ?? null,
          raw.device_model ?? null,
          raw.device_type ?? null,
        ]);
        const priorBinding = bindings.get(raw.device_sn);
        if (priorBinding !== undefined && priorBinding !== binding) conflicts.add(raw.device_sn);
        bindings.set(raw.device_sn, binding);
        const c = classifyDevice(raw);
        const params: Record<number, string> = {};
        const paramUpdatedAt: Record<number, number> = {};
        mergeParams(raw.params, params, paramUpdatedAt);
        const receivedAtMs = Date.now();
        fresh.set(raw.device_sn, receivedAtMs);
        shadow.push(() => this.onCloudEvidence?.(raw.device_sn, params, paramUpdatedAt, receivedAtMs, undefined, raw.params));
        const codec = resolveDevice({
          deviceType: raw.device_type,
          model: raw.device_model,
          category: raw.category,
          params,
        }).codec;
        seen.set(raw.device_sn, {
          sn: raw.device_sn,
          name: raw.device_name ?? raw.device_alias_name ?? raw.alias_name,
          model: raw.device_model,
          stationSn: resolvedStationSn(raw, raw.device_sn),
          p2pDid: raw.p2p_did,
          params,
          paramUpdatedAt,
          lastSeenMs: lastSeenMsOf(paramUpdatedAt),
          raw,
          deviceClass: deviceClassOf(codec, c.realtime),
          ...c,
        });
      }
    }
    const completedAtMs = Date.now();
    this.lastRefreshRemovalBlocked = partial;
    const retainedMissing = new Set<string>();
    for (const sn of this.lastCompleteSerials) {
      if (seen.has(sn)) {
        this.inventoryMisses.delete(sn);
        continue;
      }
      if (this.lastRefreshRemovalBlocked) continue;
      const miss = this.inventoryMisses.get(sn) ?? { refreshes: 0, sinceMs: completedAtMs };
      miss.refreshes = Math.min(INVENTORY_MISSING_REFRESHES, miss.refreshes + 1);
      this.inventoryMisses.set(sn, miss);
      if (
        toleratedEmpty &&
        (miss.refreshes < INVENTORY_MISSING_REFRESHES || completedAtMs - miss.sinceMs < INVENTORY_MISSING_MS)
      )
        retainedMissing.add(sn);
    }
    partial ||= retainedMissing.size > 0;
    this.lastRefreshPartial = partial;
    if (partial) for (const sn of this.inventoryConflicts) conflicts.add(sn);
    this.inventoryConflicts = conflicts;
    if (partial)
      for (const prev of this.devices)
        if (!seen.has(prev.sn) && (this.lastRefreshRemovalBlocked || retainedMissing.has(prev.sn)))
          seen.set(prev.sn, prev);
    this.syncReceiptAccount();
    this.devices = [...seen.values()];
    const previous = this.inventoryEvidence;
    this.inventoryEvidence = {
      version: 1,
      generation: Math.min(Number.MAX_SAFE_INTEGER, (previous?.generation ?? 0) + 1),
      completedAtMs,
      quality: !partial ? "complete" : successfulLists === 0 ? "retained" : "partial",
      attempted,
      failed,
      lastCompleteSuccessMs: !partial ? completedAtMs : (previous?.lastCompleteSuccessMs ?? null),
      rows: Object.fromEntries(
        this.devices.map((row) => [
          row.sn,
          {
            quality: fresh.has(row.sn) ? "fresh" : "retained",
            lastSuccessfulObservationMs:
              fresh.get(row.sn) ?? previous?.rows[row.sn]?.lastSuccessfulObservationMs ?? null,
          },
        ]),
      ),
    };
    this.inventorySnapshots.set(this.devices, this.inventoryEvidence);
    if (!partial) {
      this.lastCompleteSerials = new Set(seen.keys());
      this.inventoryMisses.clear();
      this.inventoryErrors.complete(completedAtMs);
    }
    for (const device of this.devices)
      device.lastSeenMs =
        Math.max(lastSeenMsOf(device.paramUpdatedAt ?? {}) ?? 0, this.localReceiptMs.get(device.sn) ?? 0) || undefined;
    if (!partial) for (const sn of this.localReceiptMs.keys()) if (!seen.has(sn)) this.localReceiptMs.delete(sn);
    // Device list changed → drop stale (station,channel)→caps and serial→caps entries. Params feed
    // capability resolution, so a refresh can legitimately change a device's capability set.
    this.frameCapsCache.clear();
    this.deviceCapsCache.clear();
    this.onRoster?.();
    for (const device of this.devices)
      if (bindings.has(device.sn) && Object.keys(device.params ?? {}).length)
        this.onCloudParams?.(device.sn, device.params!);
    for (const capture of shadow) capture();
    return this.devices;
  }

  /**
   * Re-fetch the device list once and report what changed: params whose VALUE moved, plus devices that
   * joined or left the account.
   *
   * Diffs the bulk list rather than polling devices one by one — `getDevices()` already refreshes the
   * whole account in one house-scoped pass, so per-device fetching would multiply requests for the same
   * data, and roster changes fall out of the same response for free.
   *
   * A param is a change only if it existed before with a different value. Newly-appeared params and
   * every param of a newly-appeared device are NOT changes: a device showing up for the first time is
   * discovery (reported as `added`), and treating its whole param set as changes would fire a burst of
   * phantom state events on the first poll.
   *
   * Both halves of the roster diff are gated on the baseline being trustworthy, in opposite directions.
   * `removed` is suppressed when this refresh lost a query or dropped a row. Missing rows after a
   * tolerated empty remain in the roster only within their refresh/time bounds, so an expired row can
   * leave even while another row remains temporarily retained. `added` is suppressed when the PREVIOUS snapshot was
   * incomplete, for the mirror-image reason: a device missing from a partial baseline is not new, and
   * announcing it would present a chunk of an existing account as freshly discovered.
   *
   * The very first pass reports no additions at all — the whole account is the baseline, not a
   * pairing burst. {@link getDevices} enumerates what exists.
   */
  async pollChanges(): Promise<PollDiff> {
    const base = this.pollSnapshot;
    const params: ParamChange[] = [];
    const added: EufyDevice[] = [];
    const reported: EufyDevice[] = [];
    const devices = await this.getDevices();
    for (const dev of devices) {
      const prev = base?.devices.get(dev.sn);
      if (!prev) {
        if (base?.complete) added.push(dev);
        continue;
      }
      if (dev.lastSeenMs !== undefined && (prev.lastSeenMs === undefined || dev.lastSeenMs > prev.lastSeenMs))
        reported.push(dev);
      const now = dev.params ?? {};
      const was = prev.params ?? {};
      for (const [key, to] of Object.entries(now)) {
        const paramType = Number(key);
        const from = was[paramType];
        if (from !== undefined && from !== to) params.push({ deviceSn: dev.sn, paramType, from, to, params: now });
      }
    }
    const present = new Set(devices.map((d) => d.sn));
    const removed =
      this.lastRefreshRemovalBlocked || !base
        ? []
        : [...base.devices.entries()].filter(([sn]) => !present.has(sn)).map(([, state]) => state.device);
    this.pollSnapshot = {
      devices: new Map(devices.map((d) => [d.sn, { device: d, lastSeenMs: d.lastSeenMs, params: { ...d.params } }])),
      complete: !this.lastRefreshPartial,
    };
    return { params, added, removed, reported };
  }

  /** Devices driven over eufy secure-MQTT — named positively (not "everything that isn't P2P"), so a
   * device on another realtime plane (e.g. a printer's `ankermake-mqtt`) is not swept onto this one. */
  mqttDevices(): EufyDevice[] {
    return this.devices.filter((d) => d.realtime === "smqtt");
  }

  /** Devices that require P2P (cameras/HomeBases). */
  p2pDevices(): EufyDevice[] {
    return this.devices.filter((d) => d.realtime === "p2p");
  }

  /** Read a cached parameter with realtime state taking precedence over the cloud list. Fetches nothing. */
  knownParam(sn: string, param: number): string | undefined {
    return this.dpParams.get(sn)?.[param] ?? this.require(sn).params?.[param];
  }

  /**
   * Resolve a serial to its cached {@link EufyDevice}, **throwing if it isn't loaded** — the loud
   * synchronous lookup the facade's command sink uses before asking a transport stack whether it claims
   * the device (`P2PCommandRouter.claimsDevice` / `MqttCommandRouter.claimsDevice`). A routing decision
   * must never fall back on a missing record (an unknown serial silently routing to the wrong transport
   * would misroute a fire-and-forget command with no error). Registry owns record resolution; the
   * transport stacks own the claim predicate over the record.
   */
  require(sn: string): EufyDevice {
    const dev = this.devices.find((d) => d.sn === sn);
    if (!dev) {
      throw new Error(`device ${sn} not loaded (have: ${this.devices.map((d) => d.sn).join(", ") || "none"})`);
    }
    return dev;
  }

  /**
   * Resolve a serial to a {@link DeviceRecord} with current params: starts from the device-list params, then
   * overlays a fresh `get_device_param_list` when that call is available to this account.
   *
   * The overlay is **owner-gated** — a shared or member account is refused it for every device, permanently,
   * which {@link OWNER_ONLY_CODE} identifies — so when it is unavailable the device list is the source
   * instead. Any OTHER failure is treated as transient: it falls back for that call but is retried next
   * time, because latching on a timeout would cost an entitled account its freshest source of params.
   *
   * A dead session is the exception: it is not a statement about the overlay's availability, and the fallback
   * runs over the same session, so it propagates rather than degrading to the params this call already held.
   * Serving those as current would report an expired token as a device that simply has not changed.
   *
   * The refusal is **logged, never surfaced as an error**. It is a normal property of a shared or member
   * account, not a fault: nothing failed that the SDK did not immediately handle, and the account holder
   * cannot grant themselves ownership.
   *
   * The list is account-wide, so a re-fetch is NOT per device: resolving a fleet calls this once per device,
   * and each one re-fetching would multiply one burst into N. {@link refreshedList} reuses a list younger
   * than {@link LIST_REUSE_MS} and coalesces concurrent fetches, which keeps resolving N devices at the cost
   * of one list while still letting a later refresh see a new value. That list is not owner-gated and carries the same
   * `{param_type, param_value, update_time}`, which makes it the fallback the overlay's own contract names.
   *
   * Shared by {@link EufyMega.getDevice} / {@link EufyMega.inspectDevice} / `commandContext`.
   */
  async record(sn: string): Promise<DeviceRecord> {
    if (!this.devices.length || this.overlayRefused.has(sn)) await this.refreshedList(sn);
    let dev = this.devices.find((d) => d.sn === sn);
    if (!dev) throw new Error(`device ${sn} not found (have: ${this.devices.map((d) => d.sn).join(", ")})`);

    const params: Record<number, string> = { ...(dev.params ?? {}) };
    const paramUpdatedAt: Record<number, number> = { ...(dev.paramUpdatedAt ?? {}) };
    if (!this.overlayRefused.has(sn)) {
      try {
        const live = await this.mega.getDeviceParamList<{ params?: RawParam[] }>(sn);
        mergeParams(live.params, params, paramUpdatedAt);
        const received: Record<number, string> = {};
        const reportedTimes: Record<number, number> = {};
        mergeParams(live.params, received, reportedTimes);
        if (Object.keys(received).length) {
          const receivedAtMs = Date.now();
          this.onCloudParams?.(sn, received);
          this.onCloudEvidence?.(sn, received, paramUpdatedAt, receivedAtMs, reportedTimes, live.params);
        }
      } catch (error) {
        if (error instanceof SessionExpiredError) throw error;
        if (error instanceof MegaApiError && error.code === OWNER_ONLY_CODE) {
          this.overlayRefused.add(sn);
          if (!this.overlayRefusalReported) {
            this.overlayRefusalReported = true;
            this.logger.debug(
              "[registry] per-device params are owner-gated for this account — reading params from the device list instead",
            );
          }
        }
        dev = (await this.refreshedList(sn)) ?? dev;
        Object.assign(params, dev.params ?? {});
        Object.assign(paramUpdatedAt, dev.paramUpdatedAt ?? {});
      }
    }

    const raw = dev.raw as Record<string, unknown> | undefined;
    const deviceType = typeof raw?.["device_type"] === "number" ? (raw["device_type"] as number) : undefined;
    const station = stationOf(dev);
    return {
      deviceType,
      model: dev.model,
      category: dev.category,
      name: dev.name,
      parentSn: station === sn ? undefined : station,
      params,
      paramUpdatedAt,
      dpParams: this.dpParams.get(sn),
    };
  }

  /**
   * Re-fetch the device list, coalescing concurrent callers onto one in-flight fetch and reusing one
   * younger than {@link LIST_REUSE_MS}. Answers with this serial's record from that list, or `undefined`.
   *
   * The list is account-wide (`get_house_list` plus one `get_devs_list` per house), so without this a refresh
   * cycle over N devices would multiply into N of those bursts — and every fetch clears the capability caches,
   * so they would stop working. One fetch serves every device that wants the same answer.
   *
   * This is the ONLY way a caller in a loop should ask for a fresher list. A convergence wait that polls
   * {@link getDevices} directly bypasses both the window and the coalescing, so one write whose param never
   * lands spends a whole account-wide burst per iteration, and concurrent transitions multiply that again.
   *
   * Only a fetch that RESOLVED opens the reuse window. {@link getDevices} tolerates a failing house/body
   * query as a partial and answers anyway, so an outage still holds the window on purpose — retrying per
   * device is how one outage becomes N bursts. What must not hold it is the one failure that rejects: a dead
   * session, which also propagates rather than degrading to `undefined`, because answering "no such device"
   * for an expired token is the same lie {@link getDevices} stopped telling, one level down.
   */
  async refreshedList(sn: string): Promise<EufyDevice | undefined> {
    if (Date.now() - this.listFetchedAtMs < LIST_REUSE_MS) return this.devices.find((d) => d.sn === sn);
    this.listInFlight ??= this.getDevices()
      .then((devices) => {
        this.listFetchedAtMs = Date.now();
        return devices;
      })
      .finally(() => {
        this.listInFlight = undefined;
      });
    try {
      return (await this.listInFlight).find((d) => d.sn === sn);
    } catch (e) {
      if (e instanceof SessionExpiredError) throw e;
      return undefined;
    }
  }

  /**
   * Record state a device reported over its realtime wire, merging into whatever it last reported.
   *
   * Merged rather than replaced because a report can be partial — a status frame that omits a field is
   * silent about it, not asserting it went away. Marks the device seen and drops its capability cache,
   * since a newly-reported id can widen the evidence-gated read surface.
   *
   * What lands here outranks the cloud half in {@link record}, and stays there until
   * {@link retireRealtimeParams} says the cloud has moved that id itself.
   */
  applyRealtimeParams(sn: string, params: Record<number, string>, receivedAtMs: number | null = Date.now()): void {
    if (!Object.keys(params).length) return;
    this.dpParams.set(sn, { ...this.dpParams.get(sn), ...params });
    if (receivedAtMs !== null) this.markSeen(sn, receivedAtMs);
    this.deviceCapsCache.delete(sn);
    const waiters = this.stateWaiters.get(sn);
    if (waiters) {
      this.stateWaiters.delete(sn);
      for (const resolve of waiters) resolve();
    }
  }

  /** Account replacement removes local receipt provenance, independently of RTC owner renewal. */
  private syncReceiptAccount(): void {
    if (!this.accountIdentity) return;
    const account = this.accountIdentity();
    if (account !== this.receiptAccount) {
      this.localReceiptMs.clear();
      for (const device of this.devices) device.lastSeenMs = lastSeenMsOf(device.paramUpdatedAt ?? {});
      this.receiptAccount = account;
    }
  }

  /** Receipt high-water mark only; does not change parameters, vendor timestamps or state waiters. */
  markSeen(sn: string, receivedAtMs: number): boolean {
    this.syncReceiptAccount();
    if (!Number.isSafeInteger(receivedAtMs) || receivedAtMs <= 0) return false;
    const device = this.devices.find((candidate) => candidate.sn === sn);
    if (!device || this.inventoryConflicts.has(sn) || this.inventoryConflicts.has(stationOf(device))) return false;
    const receipt = Math.max(this.localReceiptMs.get(sn) ?? 0, receivedAtMs);
    this.localReceiptMs.set(sn, receipt);
    if (receipt <= (device.lastSeenMs ?? 0)) return false;
    device.lastSeenMs = receipt;
    return true;
  }

  /**
   * Drop this device's reported value for these param ids, because the CLOUD has since been observed to
   * move them — {@link EufyMega} calls this with the ids of a poll diff.
   *
   * {@link record} joins the two halves by letting the report win, which is right only while the report
   * is the fresher of the two: the cloud list carries a pre-report value long after the device
   * volunteered the new one, so without that precedence an open door reads as closed. A poll diff on the
   * same id is the cloud stating a transition it observed, which ends the lag the report was standing in
   * for. Leaving the report in place would make it outrank the cloud permanently, and every later join
   * would revert that id to a value the cloud has already superseded.
   *
   * Ids alone, never a value: this says the report is out of date, not what replaced it. The replacement
   * is already in the cloud half, and writing it in here would put one value in two maps for the next
   * change to disagree about.
   *
   * The capability cache is deliberately NOT dropped: an id stops being remembered here, but the device
   * did report it, and evidence-gated reads are granted on having reported — retracting that would take
   * a getter away from a `Device` that legitimately earned it. The map itself stays for the same reason
   * even once emptied, since its presence is what {@link hasRealtimeState} answers "this device has
   * reported" from, and a device does not become one that never reported.
   */
  retireRealtimeParams(sn: string, paramTypes: readonly number[]): void {
    const reported = this.dpParams.get(sn);
    if (!reported) return;
    for (const paramType of paramTypes) delete reported[paramType];
  }

  /** Whether this device has reported any realtime state yet. */
  hasRealtimeState(sn: string): boolean {
    return !!this.dpParams.get(sn);
  }

  /**
   * Resolve once this device reports realtime state, or after `timeoutMs` — whichever comes first.
   *
   * Exists because the typed read getters are evidence-gated at BIND time: a device resolved before its
   * first report gets no getters, and would keep none however much state arrived afterwards. Resolving
   * (not rejecting) on timeout keeps a silent device merely read-less rather than unusable.
   */
  awaitRealtimeState(sn: string, timeoutMs: number): Promise<void> {
    if (this.hasRealtimeState(sn) || timeoutMs <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.stateWaiters.get(sn)?.delete(done);
        resolve();
      }, timeoutMs);
      timer.unref?.();
      const done = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const set = this.stateWaiters.get(sn) ?? new Set();
      set.add(done);
      this.stateWaiters.set(sn, set);
    });
  }

  /**
   * Inspect one device by serial: resolve its codec/capabilities, cross-reference every reported
   * `param_type` against the param dictionary, and emit a paste-ready `registry.ts` row plus
   * dictionary snippets for anything unknown.
   */
  async inspectDevice(sn: string): Promise<DeviceInspection> {
    return inspectParams(await this.record(sn), sn);
  }

  /**
   * The serial of the device a P2P frame belongs to, resolved by the same `(station, channel)` pair
   * as {@link capabilitiesForFrame} — the identity half of the same question.
   *
   * A frame-sourced semantic event carries the STATION only, which cannot say which attached device
   * reported it: a station fans several same-kind sensors out by channel, so two entry sensors on one
   * hub would emit indistinguishable events. The facade enriches the payload with this.
   */
  serialForFrame(stationSn: string, channel: number): string | undefined {
    return this.deviceForFrame(stationSn, channel)?.sn;
  }

  /**
   * The device a `(station, channel)` pair refers to — a station fans out to attached devices by
   * `device_channel`, while a standalone device is its own station at channel 0.
   *
   * A device claims a channel only when its record actually STATES one that no other device attached to
   * the same station also states ({@link stationChannels}). Treating a missing `device_channel` as 0, or
   * letting two claimants of one channel both hold it, leaves the winner to cloud list order — which a
   * partial refresh reorders — so the same frame resolves to different devices across refreshes. The resolved
   * serial decides where realtime state is written, not just which decoders may run, so an ambiguous answer
   * writes one device's params onto another.
   *
   * An attached device that names the channel wins over the station itself, which is what a station
   * fanning traffic out by channel means. A channel two attached devices both state belongs to one of them,
   * which cannot be told apart, so it answers nothing rather than the station. The station answers for
   * channel 0 only when nothing attached states it, which is also the standalone case (a device is its own
   * station).
   */
  private deviceForFrame(stationSn: string, channel: number): EufyDevice | undefined {
    const channels = this.stationChannelMap();
    let claimed = false;
    for (const d of this.devices) {
      if (d.sn === stationSn || stationOf(d) !== stationSn) continue;
      const c = channels.get(d.sn);
      if (c && "channel" in c && c.channel === channel) return d;
      if (c && "claimed" in c && c.claimed === channel) claimed = true;
    }
    if (claimed) return undefined;
    return channel === 0 ? this.devices.find((d) => d.sn === stationSn) : undefined;
  }

  /** {@link stationChannels} over the current roster, recomputed only when the roster itself is replaced. */
  private stationChannelMap(): Map<string, StationChannel> {
    if (this.channelMapFor !== this.devices) {
      this.channelMap = stationChannels(this.devices);
      this.channelMapFor = this.devices;
    }
    return this.channelMap;
  }

  /**
   * Resolve the capability set of the device a P2P frame belongs to — the `(station, channel)` pair
   * (a station fans out to attached devices by `device_channel`; a standalone device is its own
   * station at channel 0). Used to gate the p2p-frame escape-hatch decoders.
   *
   * Runs on the P2P data hot path, so it is synchronous over the already-cached device list (no
   * await / network) and memoized per (station, channel). Returns `undefined` when the device can't
   * be resolved yet — the caller then falls back to running every module.
   */

  capabilitiesForFrame(stationSn: string, channel: number): ReadonlySet<Capability> | undefined {
    const key = `${stationSn}:${channel}`;
    const cached = this.frameCapsCache.get(key);
    if (cached !== undefined) return cached ?? undefined;

    const dev = this.deviceForFrame(stationSn, channel);
    if (!dev) {
      this.frameCapsCache.set(key, null); // negative-cache; getDevices() clears it on refresh
      return undefined;
    }
    const caps = this.capsOf(dev);
    this.frameCapsCache.set(key, caps);
    return caps;
  }

  /**
   * The capability set of a device by serial — the disambiguator for **push / poll** events, whose ids
   * are namespaced per device family and therefore collide across families (a SmartDrop's tamper id is
   * a HomeBase's alarm id). Same role {@link capabilitiesForFrame} plays for P2P frames, keyed by
   * serial because a push carries `deviceSn` rather than a (station, channel).
   *
   * Synchronous over the cached device list and memoized; `undefined` when the serial isn't loaded, so
   * a caller can tell "device has no such capability" from "device unknown" and refuse to guess.
   */
  capabilitiesForDevice(sn: string): ReadonlySet<Capability> | undefined {
    const cached = this.deviceCapsCache.get(sn);
    if (cached !== undefined) return cached ?? undefined;
    const dev = this.devices.find((d) => d.sn === sn);
    if (!dev) {
      this.deviceCapsCache.set(sn, null);
      return undefined;
    }
    const caps = this.capsOf(dev);
    this.deviceCapsCache.set(sn, caps);
    return caps;
  }

  /** Resolve a record's capabilities the way `getDevice` does, so gating matches `device.has()`. */
  private capsOf(dev: EufyDevice): ReadonlySet<Capability> {
    const raw = (dev.raw ?? {}) as Record<string, any>;
    const station = stationOf(dev);
    return new Set(
      resolveDevice({
        deviceType: raw.device_type,
        model: dev.model,
        category: dev.category,
        parentSn: station === dev.sn ? undefined : station,
        params: dev.params ?? {},
      }).capabilities,
    );
  }
}
