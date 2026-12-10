import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ConnectionEvidenceRecorder,
  ConnectionStageRecorder,
  connectionCloseOrigin,
  connectionDiagnosticTime,
  type ConnectionRecord,
} from "../connection-diagnostics.js";
import { RtcCommandRouter, type RtcCommandRouterDeps } from "../command-router.js";
import { RtcSession, type RtcSessionOptions } from "../session.js";
import {
  RtcSignError,
  RtcSignalingClient,
  type RtcInnerMessage,
  type RtcSignalingOptions,
  type SignalingSocketEvent,
} from "../signaling.js";
import { IceEstablishmentRecorder } from "../ice-diagnostics.js";
import type { RtcPeer } from "../peer.js";
import type { EufyDevice } from "../../../core/types.js";
import { buildPortalHeader, parsePortalHeader } from "../portal-packet.js";
import { consumeConnectionDeadline } from "../connection-deadline.js";

const SECRET = "synthetic-private-body-token-sdp";
const SN = "T9000P0000000000";
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** All operational seams are synchronous or fake promises; no native peer or socket is created. */
function fixture(overrides: Partial<RtcSessionOptions> = {}) {
  const trace: unknown[][] = [];
  const sig = Object.assign(new EventEmitter(), {
    isOpen: true,
    fetchSign: vi.fn(async () => {
      trace.push(["sign"]);
      return SECRET;
    }),
    connect: vi.fn(async () => {
      trace.push(["connect"]);
      sig.emit("message", { action: 1, code: 200 });
    }),
    sendCall: vi.fn((...args: unknown[]) => {
      trace.push(["call", ...args]);
    }),
    sendAck: vi.fn((...args: unknown[]) => {
      trace.push(["ack", ...args]);
    }),
    sendInfoSdp: vi.fn((...args: unknown[]) => {
      trace.push(["answer", ...args]);
    }),
    sendInfoCandidate: vi.fn((...args: unknown[]) => {
      trace.push(["candidate", ...args]);
    }),
    sendHangup: vi.fn((...args: unknown[]) => {
      trace.push(["hangup", ...args]);
    }),
    close: vi.fn(() => {
      trace.push(["sig-close"]);
      sig.isOpen = false;
    }),
  });
  let establishment!: IceEstablishmentRecorder;
  const peer = Object.assign(new EventEmitter(), {
    attachEstablishmentEvidence: (recorder: IceEstablishmentRecorder) => {
      establishment = recorder;
    },
    init: vi.fn(async (...args: unknown[]) => {
      trace.push(["init", ...args]);
    }),
    handleRemoteOffer: vi.fn(async (...args: unknown[]) => {
      trace.push(["offer", ...args]);
      return SECRET;
    }),
    answerAsScallJson: vi.fn((answer: string) => answer),
    addRemoteCandidate: vi.fn((...args: unknown[]) => {
      trace.push(["remote-candidate", ...args]);
    }),
    close: vi.fn(() => {
      trace.push(["peer-close"]);
    }),
  });
  const options: RtcSessionOptions = {
    authToken: SECRET,
    userId: SECRET,
    stationSn: SN,
    adminUserId: SECRET,
    shard: "us-pr",
    country: "US",
    createSignaling: () => sig as unknown as RtcSignalingClient,
    createPeer: () => peer as unknown as RtcPeer,
    sleep: async (ms) => {
      trace.push(["sleep", ms]);
    },
    maxCallRetries: 1,
    ...overrides,
  };
  const session = new RtcSession(options);
  const errors: Error[] = [];
  session.on("error", (error) => {
    errors.push(error);
    trace.push(["error", error]);
  });
  session.on("connected", () => trace.push(["connected"]));
  session.on("close", () => trace.push(["close"]));
  const hub = (dataType: string, data: object) => sig.emit("message", { dataType, data: JSON.stringify(data) });
  return { sig, peer, options, session, errors, trace, hub, establishment };
}

function routerFixture(
  configure?: (f: ReturnType<typeof fixture>, index: number, options: RtcSessionOptions) => void,
  overrides: Partial<RtcCommandRouterDeps> = {},
) {
  const sessions: ReturnType<typeof fixture>[] = [];
  const deps: RtcCommandRouterDeps = {
    identity: () => ({ authToken: SECRET, userId: SECRET }),
    shard: () => "us-pr",
    accountName: () => SECRET,
    findDevice: () => ({ sn: SN, stationSn: SN, model: "T9000" }) as EufyDevice,
    idleCloseMs: 1_000_000,
    connectTimeoutMs: 10,
    ...overrides,
    createSession: (options) => {
      const f = fixture({ maxCallRetries: options.maxCallRetries ?? 1, offerWaitMs: options.offerWaitMs });
      configure?.(f, sessions.length, options);
      sessions.push(f);
      return f.session;
    },
  };
  return { router: new RtcCommandRouter(deps), sessions };
}

function wireSignaling(f: ReturnType<typeof fixture>, overrides: Partial<RtcSignalingOptions> = {}) {
  const handlers = new Map<string, (event: SignalingSocketEvent) => void>();
  let readyState = 0;
  const send = vi.fn();
  const signaling = new RtcSignalingClient({
    ...f.options,
    fetch: async () => Response.json({ code: 0, data: SECRET }),
    createSocket: () => ({
      get readyState() {
        return readyState;
      },
      send,
      close: () => {
        readyState = 3;
      },
      addEventListener: (name, listener) => void handlers.set(name, listener),
    }),
    ...overrides,
  });
  f.session = new RtcSession({ ...f.options, createSignaling: () => signaling });
  return {
    open() {
      readyState = 1;
      handlers.get("open")!({});
    },
    fire: (name: string, event: SignalingSocketEvent) => handlers.get(name)!(event),
    message: (message: RtcInnerMessage) => signaling.emit("message", message, { msgid: "", data: "" }),
    send,
  };
}

function answerInformation(f: ReturnType<typeof fixture>) {
  const send = vi.fn((packet: Buffer) => {
    const h = parsePortalHeader(packet)!;
    f.peer.emit(
      "data",
      "notify",
      Buffer.concat([buildPortalHeader(h.commandId, 4, h.channel, h.segment, 1), Buffer.alloc(4)]),
      1,
    );
    const body = Buffer.from('{"params":[]}');
    f.peer.emit("data", "notify", Buffer.concat([buildPortalHeader(1103, body.length, 0, 0, 0), body]), 3);
    return true;
  });
  Object.assign(f.peer, { sendCommand: send });
  return send;
}

function renewalFixture(
  candidate: NonNullable<Parameters<typeof routerFixture>[0]>,
  overrides: Partial<RtcCommandRouterDeps> = {},
) {
  return routerFixture(
    (f, index, options) => {
      answerInformation(f);
      if (index === 0) f.sig.sendCall.mockImplementationOnce(() => void f.peer.emit("commandChannelOpen"));
      else candidate(f, index, options);
    },
    { connectTimeoutMs: 12_000, sessionRefreshMs: 30_000, ...overrides },
  );
}

afterEach(() => vi.restoreAllMocks());

describe("remote offer deadline", () => {
  it.each([false, true])("expires 3000 ms after grant and ignores late signaling (trickle %s)", async (trickle) => {
    vi.useFakeTimers();
    const f = fixture({ offerWaitMs: 3000 });
    const closed = vi.fn();
    f.session.on("close", closed);
    try {
      await f.session.connect();
      await vi.advanceTimersByTimeAsync(500);
      f.hub("scall", { status: 100, turn: {} });
      await vi.advanceTimersByTimeAsync(2999);
      if (trickle) f.hub("info", { candidate: "synthetic-candidate" });
      expect(closed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(closed).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: "rtc: remote offer did not arrive within 3000ms" }),
      );
      expect(f.session.getConnectionDiagnostics().establishment).toMatchObject({
        grantOfferOrder: "grant_only",
        deadlines: [{ kind: "offer", waitMs: 3000, remoteCandidatesReceived: trickle }],
      });
      expect(f.sig.sendHangup).toHaveBeenCalledOnce();
      expect(f.sig.close).toHaveBeenCalledOnce();
      expect(f.peer.close).toHaveBeenCalledOnce();

      f.hub("info", { sdp: SECRET });
      f.hub("info", { candidate: "late-candidate" });
      await vi.advanceTimersByTimeAsync(12_000);
      expect(f.peer.handleRemoteOffer).not.toHaveBeenCalled();
      expect(f.peer.addRemoteCandidate).toHaveBeenCalledTimes(trickle ? 1 : 0);
      expect(f.errors).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      f.session.close();
      vi.useRealTimers();
    }
  });

  it("accepts a just-in-time offer while peer setup is still pending", async () => {
    vi.useFakeTimers();
    const f = fixture({ offerWaitMs: 100 });
    const peerReady = Promise.withResolvers<void>();
    f.peer.init.mockReturnValueOnce(peerReady.promise);
    try {
      f.hub("scall", { status: 100, turn: {} });
      await vi.advanceTimersByTimeAsync(99);
      f.hub("info", { sdp: SECRET });
      await vi.advanceTimersByTimeAsync(101);
      expect(f.session.closeOrigin).toBeNull();
      expect(f.peer.handleRemoteOffer).not.toHaveBeenCalled();
      peerReady.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.peer.handleRemoteOffer).toHaveBeenCalledOnce();
      expect(f.session.getConnectionDiagnostics().establishment?.deadlines).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      peerReady.resolve();
      f.session.close();
      vi.useRealTimers();
    }
  });

  it("does not leave an initialized peer behind if setup finishes after expiry", async () => {
    vi.useFakeTimers();
    const f = fixture({ offerWaitMs: 100 });
    const peerReady = Promise.withResolvers<void>();
    f.peer.init.mockReturnValueOnce(peerReady.promise);
    try {
      f.hub("scall", { status: 100, turn: {} });
      await vi.advanceTimersByTimeAsync(100);
      expect(f.peer.close).toHaveBeenCalledTimes(1);
      peerReady.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.peer.close).toHaveBeenCalledTimes(2);
      expect(f.sig.sendHangup).toHaveBeenCalledOnce();
      expect(f.errors).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      peerReady.resolve();
      f.session.close();
      vi.useRealTimers();
    }
  });

  it("clears the previous offer timer and gives a retried call a fresh wait", async () => {
    vi.useFakeTimers();
    const f = fixture({ offerWaitMs: 100 });
    try {
      await f.session.connect();
      f.hub("scall", { status: 100, turn: {} });
      f.hub("info", { candidate: "previous-call-candidate" });
      await vi.advanceTimersByTimeAsync(80);
      f.hub("scall", { status: 408 });
      await vi.advanceTimersByTimeAsync(0);
      expect(f.sig.sendCall).toHaveBeenCalledTimes(2);
      f.hub("scall", { status: 100, turn: {} });
      await vi.advanceTimersByTimeAsync(99);
      expect(f.session.closeOrigin).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.session.closeOrigin).toBe("offer_timeout");
      expect(f.session.getConnectionDiagnostics().establishment?.deadlines).toMatchObject([
        { kind: "offer", waitMs: 100, remoteCandidatesReceived: false },
      ]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      f.session.close();
      vi.useRealTimers();
    }
  });

  it("does not start the offer wait when the offer arrives before the grant", async () => {
    vi.useFakeTimers();
    const f = fixture({ offerWaitMs: 100 });
    try {
      await f.session.connect();
      f.hub("info", { sdp: SECRET });
      f.hub("scall", { status: 100, turn: {} });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(f.session.closeOrigin).not.toBe("offer_timeout");
      expect(f.session.getConnectionDiagnostics().establishment?.deadlines).toEqual([]);
      expect(f.peer.handleRemoteOffer).toHaveBeenCalledOnce();
    } finally {
      f.session.close();
      vi.useRealTimers();
    }
  });

  it("keeps the first offer wait when a second grant arrives before it expires", async () => {
    vi.useFakeTimers();
    const f = fixture({ offerWaitMs: 100 });
    try {
      await f.session.connect();
      f.hub("scall", { status: 100, turn: {} });
      await vi.advanceTimersByTimeAsync(60);
      f.hub("scall", { status: 100, turn: {} });
      await vi.advanceTimersByTimeAsync(39);
      expect(f.session.closeOrigin).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.session.closeOrigin).toBe("offer_timeout");
      expect(f.session.getConnectionDiagnostics().establishment?.deadlines).toMatchObject([
        { kind: "offer", waitMs: 100, remoteCandidatesReceived: false },
      ]);
      expect(f.sig.sendHangup).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      f.session.close();
      vi.useRealTimers();
    }
  });

  it.each([undefined, 0, -1])("leaves the overall deadline in place with offer wait %s", async (offerWaitMs) => {
    vi.useFakeTimers();
    const { router } = routerFixture(
      (f) => f.sig.sendCall.mockImplementation(() => void f.hub("scall", { status: 100, turn: {} })),
      { offerWaitMs, connectTimeoutMs: 12_000 },
    );
    try {
      const opening = router.sessionFor(SN).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(11_999);
      expect(router.getConnectionDiagnostics().active[0]?.outcome).toBe("opening");
      await vi.advanceTimersByTimeAsync(1);
      expect(await opening).toMatchObject({ message: "rtc: session did not come up within 12000ms" });
      expect(router.getConnectionDiagnostics().failed.recent[0]).toMatchObject({
        outcome: "connect_timeout",
        stages: { establishment: { deadlines: [{ kind: "connection" }] } },
      });
    } finally {
      router.close();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });

  it("links consecutive offer failures past ordinal one and adopts the next verified renewal", async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    const { router, sessions } = renewalFixture((f, index) => {
      f.sig.sendCall.mockImplementation(() => {
        if (index === 3) f.peer.emit("commandChannelOpen");
        else {
          f.hub("scall", { status: 100, turn: {} });
          if (index === 2) f.hub("info", { format: "CANDIDATE", value: "synthetic-candidate" });
        }
      });
    }, { offerWaitMs: 3000 });
    try {
      (await router.sessionFor(SN)).release();
      await vi.advanceTimersByTimeAsync(33_100);
      expect(sessions).toHaveLength(2);
      await router.refreshInformation(SN);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sessions).toHaveLength(3);
      await router.refreshInformation(SN);
      await vi.advanceTimersByTimeAsync(27_100);
      expect(sessions).toHaveLength(4);
      expect(router.getSessionRefreshDiagnostics()).toMatchObject({ attempts: 3, failures: 2, successes: 1 });
      const retention = router.getSessionRefreshDiagnostics().failureRetention!;
      const failed = router.getConnectionDiagnostics().failed.recent;
      expect(failed).toHaveLength(2);
      expect(retention.recentFailures).toHaveLength(2);
      for (const [i, row] of failed.entries()) {
        const attemptOrdinal = i + 1;
        const summary = { waitMs: 3000, remoteCandidatesReceived: i === 1 };
        expect(row).toMatchObject({
          generation: i + 2,
          role: "candidate",
          outcome: "offer_timeout",
          closeOrigin: "offer_timeout",
          connectFailureCategory: "offer_timeout",
          connectLastStage: "grant_received",
          renewal: { originalSessionGeneration: 1, attemptOrdinal, failureSequence: attemptOrdinal },
          renewalLink: "linked",
          signalingBoundary: { hangup: "send_queued" },
          stages: { establishment: { deadlines: [{ kind: "offer", ...summary }] } },
        });
        expect(retention.recentFailures[i]).toMatchObject({
          sequence: attemptOrdinal,
          attemptOrdinal,
          candidateConnectionEpoch: row.epoch,
          candidateConnectionFailureSequence: row.failureSequence,
          failure: "offer_timeout",
          offerTimeout: summary,
        });
      }
      retention.recentFailures[1]!.offerTimeout!.waitMs = 1;
      expect(router.getSessionRefreshDiagnostics().failureRetention!.recentFailures[1]!.offerTimeout?.waitMs).toBe(
        3000,
      );
    } finally {
      router.close();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });

  it("ends a current-role reconnect early and opens a fresh session on the next acquisition", async () => {
    vi.useFakeTimers();
    const { router, sessions } = routerFixture(
      (f, index) => {
        f.sig.sendCall.mockImplementation(() => {
          if (index === 1) f.hub("scall", { status: 100, turn: {} });
          else f.peer.emit("commandChannelOpen");
        });
      },
      { offerWaitMs: 100, connectTimeoutMs: 12_000 },
    );
    try {
      (await router.sessionFor(SN)).release();
      sessions[0]!.sig.emit("close");
      const reconnect = router.sessionFor(SN).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(100);
      expect(await reconnect).toMatchObject({ message: "rtc: remote offer did not arrive within 100ms" });
      expect(router.getConnectionDiagnostics().failed.recent).toMatchObject([
        {
          role: "current",
          outcome: "offer_timeout",
          renewalLink: "not_renewal",
          signalingBoundary: { hangup: "send_queued" },
        },
      ]);
      (await router.sessionFor(SN)).release();
      expect(sessions).toHaveLength(3);
      expect(sessions[2]!.session.isConnected).toBe(true);
    } finally {
      router.close();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });
});

describe("passive RTC connection evidence", () => {
  it.each(["connection first", "renewal first"])("links the two failure histories, %s", async (order) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const pending = new Map<ConnectionRecord, ConnectionEvidenceRecorder>();
    const capture = ConnectionEvidenceRecorder.prototype.captureFailure;
    if (order === "renewal first") {
      vi.spyOn(ConnectionEvidenceRecorder.prototype, "captureFailure").mockImplementation(function (
        this: ConnectionEvidenceRecorder,
        row,
      ) {
        if (row.role === "candidate") pending.set(row, this);
        else capture.call(this, row);
      });
    }
    const { router } = routerFixture(
      (f, index) => {
        f.sig.sendCall.mockImplementation(() => {
          if (index === 0) f.peer.emit("commandChannelOpen");
          else f.hub("scall", { status: 486 });
        });
        answerInformation(f);
      },
      { connectTimeoutMs: 12_000, sessionRefreshMs: 270_000 },
    );
    try {
      router.close();
      const lease = await router.sessionFor(SN);
      lease.release();
      await vi.advanceTimersByTimeAsync(282_001);
      if (order === "renewal first") {
        expect(router.getSessionRefreshDiagnostics().failureRetention?.recentFailures[0]).toMatchObject({
          sequence: 1,
          candidateConnectionEpoch: 1,
          candidateConnectionFailureSequence: null,
        });
        expect(router.getConnectionDiagnostics().failed.recent).toEqual([]);
        expect(pending.size).toBe(1);
        for (const [row, recorder] of pending) capture.call(recorder, row);
      }
      const renewal = router.getSessionRefreshDiagnostics();
      expect(renewal.failureRetention?.recentFailures[0]?.sequence).toBe(1);
      for (const row of [
        renewal.lastAttempt,
        renewal.lastFailure,
        renewal.recent[0],
        renewal.failureRetention?.recentFailures[0],
      ]) {
        expect(row).toMatchObject({
          candidateSessionGeneration: 2,
          candidateConnectionEpoch: 1,
          candidateConnectionFailureSequence: 1,
        });
      }
      const failed = router.getConnectionDiagnostics().failed;
      expect(failed.recent).toMatchObject([
        {
          epoch: 1,
          generation: 2,
          outcome: "connect_timeout",
          failureSequence: 1,
          renewalLink: "linked",
          renewal: { attemptOrdinal: 1, originalSessionGeneration: 1, failureSequence: 1 },
        },
      ]);
      router.close();
      expect(router.getConnectionDiagnostics()).toMatchObject({ epoch: 2, failed });
      expect(router.getSessionRefreshDiagnostics().failureRetention).toMatchObject({
        ownerEpoch: 2,
        recentFailures: [],
      });
    } finally {
      router.close();
      vi.useRealTimers();
    }
  });

  it("captures a candidate retired through the session close handler before opening", async () => {
    vi.useFakeTimers();
    const { router, sessions } = renewalFixture((f) => {
      f.sig.sendCall.mockImplementationOnce(() => void f.sig.emit("close"));
    });
    try {
      (await router.sessionFor(SN)).release();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sessions[1]!.peer.close).toHaveBeenCalledOnce();
      expect(router.getConnectionDiagnostics().failed.recent).toMatchObject([
        {
          generation: 2,
          outcome: "closed_before_open",
          retirement: "closed",
          closeOrigin: "signaling_closed",
          connectFailureCategory: "signaling_closed",
          signalingBoundary: { hangup: "send_queued" },
        },
      ]);
    } finally {
      router.close();
      vi.useRealTimers();
    }
  });

  it.each(["failed", "success"] as const)(
    "keeps the primary and relay fallback under one renewal attempt when the fallback outcome is %s",
    async (outcome) => {
      vi.useFakeTimers();
      const policies: (string | undefined)[] = [];
      const { router } = renewalFixture(
        (f, index, options) => {
          policies.push(options.peer?.icePolicy);
          f.sig.sendCall.mockImplementationOnce(() => {
            if (index === 2 && outcome === "success") f.peer.emit("commandChannelOpen");
            else f.peer.emit("connectionState", "failed");
          });
        },
        { icePolicy: "all" },
      );
      try {
        (await router.sessionFor(SN)).release();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(policies).toEqual(["all", "relay"]);
        const renewal = router.getSessionRefreshDiagnostics();
        expect(renewal.lastAttempt).toMatchObject({
          outcome,
          originalSessionGeneration: 1,
          attemptOrdinal: 1,
          candidateSessionGeneration: 3,
          candidateConnectionEpoch: 0,
          candidateConnectionFailureSequence: outcome === "failed" ? 2 : null,
        });
        const failed = router.getConnectionDiagnostics().failed.recent;
        expect(failed.map(({ generation, failureSequence }) => [generation, failureSequence])).toEqual(
          outcome === "failed"
            ? [
                [2, 1],
                [3, 2],
              ]
            : [[2, 1]],
        );
        for (const row of failed) {
          expect(row).toMatchObject({
            epoch: 0,
            outcome: "closed_before_open",
            closeOrigin: "peer_failed",
            renewalLink: outcome === "failed" ? "linked" : "unlinked",
            renewal: {
              originalSessionGeneration: 1,
              attemptOrdinal: 1,
              failureSequence: outcome === "failed" ? 1 : null,
            },
          });
        }
        expect(renewal.failureRetention?.recentFailures).toMatchObject(
          outcome === "failed" ? [{ sequence: 1, candidateConnectionFailureSequence: 2 }] : [],
        );
      } finally {
        router.close();
        vi.useRealTimers();
      }
    },
  );

  it.each(["owner close", "router reset"] as const)(
    "keeps the in-flight candidate unlinked when renewal is stopped by %s",
    async (cause) => {
      vi.useFakeTimers();
      const { router, sessions } = renewalFixture(() => {});
      try {
        (await router.sessionFor(SN)).release();
        await vi.advanceTimersByTimeAsync(30_000);
        const before = router.getConnectionDiagnostics();
        expect(before.active).toEqual(
          expect.arrayContaining([expect.objectContaining({ generation: 2, role: "candidate", outcome: "opening" })]),
        );
        expect(before.failed.recent).toEqual([]);
        if (cause === "router reset") router.close();
        else sessions[0]!.sig.emit("close");
        await vi.advanceTimersByTimeAsync(0);
        const { epoch, failed, active } = router.getConnectionDiagnostics();
        expect(active).toEqual([]);
        expect(failed.recent).toMatchObject([
          {
            epoch: 0,
            generation: 2,
            outcome: "closed_before_open",
            retirement: cause === "router reset" ? "router_reset" : "retired",
            closeOrigin: "local",
            signalingBoundary: { hangup: "send_queued" },
            failureSequence: 1,
            renewalLink: "unlinked",
            renewal: { originalSessionGeneration: 1, attemptOrdinal: 1, failureSequence: null },
          },
        ]);
        const renewal = router.getSessionRefreshDiagnostics();
        expect(renewal.failureRetention).toMatchObject({
          ownerEpoch: epoch,
          cancelledCompletions: cause === "router reset" ? 0 : 1,
          recentFailures: [],
        });
        if (cause === "router reset") {
          expect(epoch).toBe(1);
          expect(renewal.lastAttempt).toBeNull();
        } else {
          expect(epoch).toBe(0);
          expect(renewal.lastAttempt).toMatchObject({
            outcome: "cancelled",
            candidateConnectionEpoch: 0,
            candidateConnectionFailureSequence: 1,
          });
        }
        router.close();
        expect(router.getConnectionDiagnostics().failed).toEqual(failed);
      } finally {
        router.close();
        vi.useRealTimers();
      }
    },
  );

  it("preserves connect and renewal when the failure snapshot throws during retirement", async () => {
    vi.useFakeTimers();
    const fault = new Error(SECRET);
    const snapshot = vi.spyOn(IceEstablishmentRecorder.prototype, "snapshot").mockImplementation(() => {
      throw fault;
    });
    const { router, sessions } = routerFixture(
      (f, index) => {
        answerInformation(f);
        f.sig.sendCall.mockImplementationOnce(() => {
          if (index === 0) f.peer.emit("error", fault);
          else if (index === 2) f.sig.emit("close");
          else f.peer.emit("commandChannelOpen");
        });
      },
      { icePolicyAtSessionCreation: () => (sessions.length < 2 ? "relay" : "all"), sessionRefreshMs: 30_000 },
    );
    try {
      await expect(router.sessionFor(SN)).rejects.toThrow("closed before the command channel opened");
      expect(snapshot).toHaveBeenCalled();
      const original = await router.sessionFor(SN);
      expect(original.session).toBe(sessions[1]!.session);
      original.release();
      snapshot.mockClear();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(snapshot).toHaveBeenCalled();
      expect(router.getSessionRefreshDiagnostics().lastAttempt).toMatchObject({
        candidateSessionGeneration: 4,
        outcome: "success",
        informationVerified: true,
      });
      const replacement = await router.sessionFor(SN);
      expect(replacement.session).toBe(sessions[3]!.session);
      replacement.release();
      snapshot.mockRestore();
      expect(router.getConnectionDiagnostics().terminal).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ generation: 1, outcome: "closed_before_open", retirement: "retired" }),
          expect.objectContaining({ generation: 3, outcome: "closed_before_open", retirement: "closed" }),
        ]),
      );
      expect(router.getConnectionDiagnostics().failed.recent).toEqual([]);
    } finally {
      router.close();
      vi.useRealTimers();
    }
  });

  it("retains failures across healthy churn, then evicts the oldest failure with its exact times", () => {
    const recorder = new ConnectionEvidenceRecorder();
    const clock = vi.spyOn(Date, "now").mockReturnValue(12);
    const retire = (epoch: number, generation: number, outcome: ConnectionRecord["outcome"]) => {
      const row = recorder.start(epoch, generation, false, null);
      row.outcome = outcome;
      recorder.retire(row, "retired");
      recorder.retire(row, "closed");
    };
    retire(0, 1, "connect_failed");
    for (let i = 1; i <= 200; i++) retire(1, i, "connected");
    expect(recorder.snapshot(1, 1)).toMatchObject({
      failed: {
        retainedCount: 1,
        totalRecorded: 1,
        evicted: 0,
        lastEviction: null,
        recent: [{ epoch: 0, generation: 1, outcome: "connect_failed", endedAtMs: 12, renewalLink: "not_renewal" }],
      },
    });
    clock.mockReturnValue(34);
    for (let i = 1; i <= 32; i++) retire(2, i, i === 32 ? "opening" : "connect_timeout");
    const { failed } = recorder.snapshot(1, 2);
    expect(failed).toMatchObject({
      cap: 32,
      retainedCount: 32,
      totalRecorded: 33,
      evicted: 1,
      oldestFailureSequence: 2,
      lastEviction: { failureSequence: 1, endedAtMs: 12, evictedAtMs: 34 },
    });
    expect(failed.recent.map(({ failureSequence }) => failureSequence)).toEqual(
      Array.from({ length: 32 }, (_, i) => i + 2),
    );
    expect(failed.recent.at(-1)?.outcome).toBe("closed_before_open");
  });

  it("freezes complete failure evidence and keeps early and late stages with exact omissions", () => {
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now++);
    const recorder = new ConnectionEvidenceRecorder();
    const stages = new ConnectionStageRecorder();
    const establishment = new IceEstablishmentRecorder("all");
    stages.establishment = establishment;
    const row = recorder.start(0, 1, false, stages);
    stages.record("sign", "started");
    stages.record("call", "succeeded");
    establishment.order("grant");
    establishment.initialized(true);
    establishment.order("offer");
    establishment.candidate("remote", SECRET);
    establishment.transition("ice", "checking");
    establishment.transition("connection", "connecting");
    establishment.selected({ local: "host", remote: SECRET });
    establishment.deadline("connection");
    for (let i = 0; i < 75; i++) {
      stages.record("signaling_auth", "observed");
      stages.record("call_retry", "observed");
    }
    stages.record("peer", "failed");
    stages.record(SECRET as never, "observed");
    row.outcome = "connect_timeout";
    row.closeOrigin = "local";
    const atRetirement = establishment.snapshot();
    recorder.retire(row, "retired");
    stages.record("offer", "observed");
    stages.hangup = "send_failed";
    establishment.transition("ice", "connected");
    row.closeOrigin = "peer_failed";
    const failed = recorder.snapshot(1, 0).failed.recent[0]!;
    expect(failed.closeOrigin).toBe("local");
    expect(failed.signalingBoundary?.hangup).toBeNull();
    expect(failed.stages?.establishment).toEqual(atRetirement);
    expect(failed.stages?.events).toHaveLength(64);
    expect(failed.stages?.evicted).toBe(153 - 64);
    expect(failed.stages?.events[0]).toEqual({ stage: "sign", status: "started", atMs: 1 });
    expect(failed.stages?.events.at(-1)).toEqual({ stage: "peer", status: "failed", atMs: 153 });
    expect(JSON.stringify(failed)).not.toContain(SECRET);
    failed.stages!.establishment!.candidates.remote.unknown = 999;
    failed.stages!.events[0]!.stage = "peer";
    expect(recorder.snapshot(1, 0).failed.recent[0]?.stages?.establishment).toEqual(atRetirement);
    expect(recorder.snapshot(1, 0).failed.recent[0]?.stages?.events[0]?.stage).toBe("sign");
  });

  it("records real busy stages and each terminal generation once across a cooldown cycle", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    const state = routerFixture(
      (f, index) => {
        f.sig.sendCall.mockImplementation(() => {
          if (index === 0 || index === 3) f.peer.emit("commandChannelOpen");
          else f.hub("scall", { status: 486 });
        });
        answerInformation(f);
      },
      { connectTimeoutMs: 12_000, sessionRefreshMs: 270_000 },
    );
    try {
      const lease = await state.router.sessionFor(SN);
      lease.release();
      await vi.advanceTimersByTimeAsync(282_001);
      await state.router.refreshInformation(SN);
      await vi.advanceTimersByTimeAsync(41_999);
      expect(state.router.getSessionRefreshDiagnostics().failures).toBe(2);
      await vi.advanceTimersByTimeAsync(59_999);
      await state.router.refreshInformation(SN);
      expect(state.sessions).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(state.router.getSessionRefreshDiagnostics()).toMatchObject({ attempts: 3, successes: 1, failures: 2 });
      const evidence = state.router.getConnectionDiagnostics();
      expect(evidence.active).toMatchObject([{ generation: 4, role: "current", outcome: "connected" }]);
      expect(evidence.terminal).toHaveLength(3);
      for (const row of evidence.terminal.filter((row) => row.role === "candidate")) {
        expect(row).toMatchObject({
          outcome: "connect_timeout",
          connectLastStage: "signaling_sent",
          connectFailureCategory: null,
          stages: { lastFailure: { stage: "call_retry", status: "failed" } },
        });
        expect(
          row.stages!.events.filter((event) => event.stage === "call_retry" && event.status === "failed"),
        ).toHaveLength(1);
      }
      expect(new Set(evidence.terminal.map((row) => row.generation)).size).toBe(3);
      expect(JSON.stringify(evidence)).not.toContain(SECRET);
    } finally {
      state.router.close();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });

  it("bounds active, terminal and stage storage, preserves independent failure and returns detached data", () => {
    const recorder = new ConnectionEvidenceRecorder();
    const stages = new ConnectionStageRecorder();
    stages.record("peer_init", "failed");
    for (let i = 0; i < 100; i++) stages.record("grant", "observed");
    stages.record(SECRET as never, "failed");
    stages.record("peer", SECRET as never);
    const rows = Array.from({ length: 100 }, (_, i) => recorder.start(0, i + 1, false, stages));
    const active = recorder.snapshot(1, 0);
    expect(active).toMatchObject({ activeCount: 100, activeEvicted: 36, terminalEvicted: 0 });
    expect(active.active).toHaveLength(64);
    expect(active.active[0]!.stages).toMatchObject({
      evicted: 69,
      lastFailure: { stage: "peer_init", status: "failed" },
    });
    expect(active.active[0]!.stages!.events).toHaveLength(32);
    for (const row of rows) {
      recorder.retire(row, "retired");
      recorder.retire(row, "closed");
    }
    const terminal = recorder.snapshot(1, 1);
    expect(terminal).toMatchObject({ activeCount: 0, terminalEvicted: 68, epoch: 1 });
    expect(terminal.terminal).toHaveLength(32);
    terminal.terminal[0]!.stages!.events.length = 0;
    terminal.terminal[0]!.stages!.lastFailure!.stage = "peer";
    expect(recorder.snapshot(1, 1).terminal[0]!.stages!.events).toHaveLength(32);
    expect(recorder.snapshot(1, 1).terminal[0]!.stages!.lastFailure!.stage).toBe("peer_init");
    expect(JSON.stringify(recorder.snapshot(1, 1))).not.toContain(SECRET);
  });

  it("keeps invalid or throwing clocks and close-origin adapters unknown", () => {
    vi.spyOn(Date, "now").mockReturnValue(NaN);
    expect(connectionDiagnosticTime()).toBeNull();
    vi.spyOn(Date, "now").mockImplementation(() => {
      throw Error(SECRET);
    });
    expect(connectionDiagnosticTime()).toBeNull();
    expect(connectionCloseOrigin({ closeOrigin: SECRET })).toBeNull();
    expect(
      connectionCloseOrigin({
        get closeOrigin() {
          throw Error(SECRET);
        },
      }),
    ).toBeNull();
  });

  it("records actual grant, init, offer, answer and synchronous channel opening with unchanged arguments", async () => {
    const f = fixture();
    await f.session.connect();
    const turn = { turn_addr: SECRET, turn_user: SECRET, turn_password: SECRET, turn_port: 3478 };
    f.hub("scall", { status: 100, turn });
    await flush();
    f.peer.handleRemoteOffer.mockImplementationOnce(async (...args) => {
      f.trace.push(["offer", ...args]);
      f.peer.emit("commandChannelOpen");
      return SECRET;
    });
    f.hub("info", { sdp: SECRET });
    await flush();
    expect(f.trace).toEqual([
      ["sign"],
      ["connect"],
      ["call", 0],
      ["init", turn],
      ["offer", SECRET],
      ["connected"],
      ["answer", SECRET, 0],
    ]);
    const events = f.session.getConnectionDiagnostics().events;
    for (const stage of ["grant", "command_channel"])
      expect(events).toContainEqual({ stage, status: "observed", atMs: expect.any(Number) });
    for (const stage of ["sign", "signaling_transport", "signaling_auth", "peer_init", "offer", "answer"])
      expect(events).toContainEqual({ stage, status: "succeeded", atMs: expect.any(Number) });
    expect(JSON.stringify(f.session.getConnectionDiagnostics())).not.toContain(SECRET);
    f.session.close();
  });

  it.each(["sign", "signaling_transport", "call", "peer_init", "offer", "answer"] as const)(
    "retains actual %s error identity and phase without changing propagation",
    async (stage) => {
      const f = fixture();
      const error = new Error(SECRET);
      if (stage === "sign") f.sig.fetchSign.mockRejectedValueOnce(error);
      if (stage === "signaling_transport") f.sig.connect.mockRejectedValueOnce(error);
      if (stage === "call")
        f.sig.sendCall.mockImplementationOnce(() => {
          throw error;
        });
      if (["sign", "signaling_transport", "call"].includes(stage)) {
        await expect(f.session.connect()).rejects.toBe(error);
        expect(f.errors).toEqual([]);
      } else {
        await f.session.connect();
        if (stage === "peer_init") f.peer.init.mockRejectedValueOnce(error);
        if (stage === "offer") f.peer.handleRemoteOffer.mockRejectedValueOnce(error);
        if (stage === "answer")
          f.sig.sendInfoSdp.mockImplementationOnce(() => {
            throw error;
          });
        if (stage === "peer_init") f.hub("scall", { status: 100, turn: {} });
        else f.hub("info", { sdp: SECRET });
        await flush();
        expect(f.errors).toEqual([error]);
        expect(f.errors[0]).toBe(error);
      }
      expect(f.session.getConnectionDiagnostics().lastFailure).toMatchObject({ stage, status: "failed" });
      expect(JSON.stringify(f.session.getConnectionDiagnostics())).not.toContain(SECRET);
      f.session.close();
    },
  );

  it("records authentication rejection and timeout without inventing a grant", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      f.sig.connect.mockImplementationOnce(async () => {
        f.sig.emit("message", { action: 1, code: 401, data: SECRET });
      });
      const connecting = f.session.connect().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await connecting).toBeInstanceOf(Error);
      expect(f.session.getConnectionDiagnostics().lastFailure?.stage).toBe("signaling_auth");
      expect(f.session.getConnectionDiagnostics().events.some((event) => event.stage === "grant")).toBe(false);
      f.session.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["peer_init", "offer"] as const)(
    "preserves synchronous %s throws from fake implementations",
    async (stage) => {
      const f = fixture();
      const error = new Error(SECRET);
      await f.session.connect();
      if (stage === "peer_init")
        f.peer.init.mockImplementationOnce(() => {
          throw error;
        });
      else
        f.peer.handleRemoteOffer.mockImplementationOnce(() => {
          throw error;
        });
      f.hub("info", { sdp: SECRET });
      await flush();
      expect(f.errors[0]).toBe(error);
      expect(f.session.getConnectionDiagnostics().lastFailure?.stage).toBe(stage);
      f.session.close();
    },
  );

  it("observes signaling and peer error events without changing their identity or source", () => {
    const f = fixture();
    const signalingError = new Error(SECRET);
    const peerError = new Error(SECRET);
    f.sig.emit("error", signalingError);
    expect(f.errors[0]).toBe(signalingError);
    expect(f.session.getConnectionDiagnostics().lastFailure?.stage).toBe("signaling");
    f.peer.emit("error", peerError);
    expect(f.errors[1]).toBe(peerError);
    expect(f.session.getConnectionDiagnostics().lastFailure?.stage).toBe("peer");
    f.session.close();
    f.sig.emit("error", new Error(SECRET));
    f.peer.emit("error", new Error(SECRET));
    expect(f.errors).toHaveLength(2);
  });

  it("ignores recorder failures while preserving retry and teardown trace", async () => {
    const f = fixture();
    vi.spyOn(ConnectionStageRecorder.prototype, "record").mockImplementation(() => {
      throw Error(SECRET);
    });
    await f.session.connect();
    f.hub("scall", { status: 486 });
    await flush();
    expect(f.trace).toEqual([
      ["sign"],
      ["connect"],
      ["call", 0],
      ["hangup", 0],
      ["peer-close"],
      ["sleep", 10_000],
      ["call", 0],
    ]);
    f.session.close();
    expect(f.trace.slice(-4)).toEqual([["hangup", 0], ["sig-close"], ["peer-close"], ["close"]]);
  });

  it("retains a late init failure on a terminal row after reset, without a new operational error", async () => {
    let rejectInit!: (error: Error) => void;
    const f = routerFixture((session) => {
      session.sig.sendCall.mockImplementationOnce(() => {
        session.peer.emit("commandChannelOpen");
        session.hub("scall", { status: 100, turn: {} });
      });
      session.peer.init.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectInit = reject;
          }),
      );
    });
    const lease = await f.router.sessionFor(SN);
    lease.release();
    await flush();
    f.router.close();
    rejectInit(new Error(SECRET));
    await flush();
    const snapshot = f.router.getConnectionDiagnostics();
    expect(snapshot).toMatchObject({ epoch: 1, active: [], activeCount: 0 });
    expect(snapshot.terminal[0]).toMatchObject({
      epoch: 0,
      generation: 1,
      outcome: "connected",
      retirement: "router_reset",
      closeOrigin: "local",
      stages: { lastFailure: { stage: "peer_init" } },
    });
    expect(f.sessions[0]!.errors).toEqual([]);
    expect(JSON.stringify(snapshot)).not.toContain(SECRET);
  });

  it.each(["ordinary", "hangup throws", "signaling throws", "peer throws", "observer throws"])(
    "preserves peer-init cause through synchronous current-owner error/drop: %s",
    async (mode) => {
      vi.useFakeTimers();
      const cause = new Error(SECRET);
      const error = new Error(`rtc: ${SN} did not come up within 10ms`, { cause });
      const onError = vi.fn(() => {
        if (mode === "observer throws") throw new Error(SECRET);
      });
      const f = routerFixture(
        (session) => {
          session.sig.sendCall.mockImplementationOnce(() => session.hub("scall", { status: 100, turn: {} }));
          session.peer.init.mockRejectedValueOnce(error);
          const fail = () => {
            throw new Error(SECRET);
          };
          if (mode === "hangup throws") session.sig.sendHangup.mockImplementationOnce(fail);
          if (mode === "signaling throws") session.sig.close.mockImplementationOnce(fail);
          if (mode === "peer throws") session.peer.close.mockImplementationOnce(fail);
        },
        { onError },
      );
      try {
        const opening = f.router.sessionFor(SN).catch((failure: unknown) => failure);
        await vi.advanceTimersByTimeAsync(0);
        const rejected = await opening;
        expect(rejected).toBe(error);
        expect((rejected as Error).cause).toBe(cause);
        expect(consumeConnectionDeadline(rejected)).toBe(false);
        expect(onError).toHaveBeenCalledExactlyOnceWith(error);
        expect(f.sessions[0]!.errors[0]).toBe(error);
        expect(f.sessions[0]!.sig.close).toHaveBeenCalledTimes(1);
        expect(f.sessions[0]!.peer.close).toHaveBeenCalledTimes(1);
        expect(f.sessions[0]!.session.listenerCount("connected")).toBe(1);
        expect(f.sessions[0]!.session.listenerCount("close")).toBe(1);
        expect(f.sessions[0]!.session.listenerCount("commandData")).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
        expect(f.router.getConnectionDiagnostics().terminal).toHaveLength(1);
        expect(f.router.getConnectionDiagnostics().terminal[0]).toMatchObject({
          outcome: "closed_before_open",
          closeOrigin: "peer_failed",
          stages: { lastFailure: { stage: "peer_init", status: "failed" } },
        });
        expect(JSON.stringify(f.router.getConnectionDiagnostics())).not.toContain(SECRET);
      } finally {
        f.router.close();
        expect(f.router.getConnectionDiagnostics().terminal).toHaveLength(1);
        vi.useRealTimers();
      }
    },
  );

  it("rejects an unsent command promptly with the original peer-build error", async () => {
    vi.useFakeTimers();
    const error = new Error(SECRET, { cause: new Error(SECRET) });
    const sends: ReturnType<typeof answerInformation>[] = [];
    const onError = vi.fn();
    const f = routerFixture(
      (session) => {
        sends.push(answerInformation(session));
        session.sig.sendCall.mockImplementationOnce(() => session.hub("scall", { status: 100, turn: {} }));
        session.peer.init.mockRejectedValueOnce(error);
      },
      { onError, connectTimeoutMs: 12_000 },
    );
    try {
      const command = f.router
        .dispatchCommand(SN, { kind: "set-json", param: 1400, channel: 255, data: { value: 0 } })
        .catch((failure: unknown) => failure);
      await vi.advanceTimersByTimeAsync(0);
      expect(await command).toBe(error);
      expect(onError).toHaveBeenCalledExactlyOnceWith(error);
      expect(sends[0]).not.toHaveBeenCalled();
      expect(f.router.getCommandDiagnostics().recent[0]!.sendAttemptedAtMs).toBeNull();
      expect(f.router.getConnectionDiagnostics()).toMatchObject({
        active: [],
        terminal: [{ outcome: "closed_before_open", stages: { lastFailure: { stage: "peer_init" } } }],
      });
      expect(f.sessions[0]!.peer.close).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      f.router.close();
      vi.useRealTimers();
    }
  });

  it.each(["ordinary", "signaling throws", "peer throws", "observer throws"])(
    "ends only a rejected replacement peer and keeps the original usable: %s",
    async (mode) => {
      vi.useFakeTimers();
      vi.setSystemTime(0);
      vi.spyOn(performance, "now").mockImplementation(() => Date.now());
      const error = new Error(SECRET, { cause: new Error(SECRET) });
      const onError = vi.fn();
      const sends: ReturnType<typeof answerInformation>[] = [];
      const f = routerFixture(
        (session, index) => {
          sends.push(answerInformation(session));
          session.sig.sendCall.mockImplementationOnce(() => {
            if (index === 0) session.peer.emit("commandChannelOpen");
            else session.hub("scall", { status: 100, turn: {} });
          });
          if (!index) return;
          session.peer.init.mockRejectedValueOnce(error);
          const fail = () => {
            throw new Error(SECRET);
          };
          if (mode === "signaling throws") session.sig.close.mockImplementationOnce(fail);
          if (mode === "peer throws") session.peer.close.mockImplementationOnce(fail);
          if (mode === "observer throws") session.session.on("error", fail);
        },
        { sessionRefreshMs: 270_000, connectTimeoutMs: 12_000, onError },
      );
      try {
        const lease = await f.router.sessionFor(SN);
        lease.release();
        await vi.advanceTimersByTimeAsync(270_000);
        expect(f.router.getSessionRefreshDiagnostics()).toMatchObject({
          attempts: 1,
          failures: 1,
          successes: 0,
          lastAttempt: {
            elapsedMs: 0,
            phase: "connect",
            failure: "other",
            connectFailureCategory: "peer_setup_error",
            connectLastStage: null,
            localSessionsOpenAtStart: 1,
            localSessionsOpenAtFinish: 1,
            localSessionsConnectingAtFinish: 0,
            localSessionsClosingAtFinish: 0,
            localActiveLeasesAtFinish: 0,
            sessionError: mode === "observer throws" ? null : "other",
            candidateCloseOrigin: "peer_failed",
          },
        });
        expect(onError).not.toHaveBeenCalled();
        expect(f.sessions[1]!.errors).toEqual([error]);
        expect(f.sessions[1]!.peer.close).toHaveBeenCalledTimes(1);
        expect(f.sessions[1]!.sig.close).toHaveBeenCalledTimes(1);
        expect(sends[1]).not.toHaveBeenCalled();
        expect(f.sessions[0]!.session.isConnected).toBe(true);
        expect(f.sessions[0]!.sig.close).not.toHaveBeenCalled();
        expect(f.router.informationRefreshReady(SN)).toBe(true);
        await f.router.refreshInformation(SN);
        expect(sends[0]).toHaveBeenCalledTimes(1);
        f.sessions[1]!.peer.emit("commandChannelOpen");
        f.sessions[1]!.hub("info", { sdp: SECRET });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(f.sessions).toHaveLength(2);
        const current = await f.router.sessionFor(SN);
        expect(current.session).toBe(f.sessions[0]!.session);
        current.release();
        const evidence = f.router.getConnectionDiagnostics();
        expect(evidence.active).toHaveLength(1);
        expect(evidence.terminal).toHaveLength(1);
        expect(evidence.terminal[0]).toMatchObject({
          generation: 2,
          role: "candidate",
          outcome: "closed_before_open",
          closeOrigin: "peer_failed",
          stages: { lastFailure: { stage: "peer_init", status: "failed" } },
        });
        expect(
          evidence.terminal[0]!.stages!.events.filter(
            (event) => event.stage === "peer_init" && event.status === "failed",
          ),
        ).toHaveLength(1);
        expect(JSON.stringify(evidence)).not.toContain(SECRET);
      } finally {
        f.router.close();
        expect(vi.getTimerCount()).toBe(0);
        vi.useRealTimers();
      }
    },
  );

  it.each([
    [
      "signaling_rejected",
      (f: ReturnType<typeof fixture>) => f.sig.fetchSign.mockRejectedValueOnce(new RtcSignError(SECRET, 403, 1)),
    ],
    ["signaling_error", (f: ReturnType<typeof fixture>) => f.sig.fetchSign.mockRejectedValueOnce(new Error(SECRET))],
    [
      "signaling_closed",
      (f: ReturnType<typeof fixture>) =>
        f.sig.sendCall.mockImplementationOnce(() => void f.sig.emit("close", 1006, SECRET)),
    ],
    [
      "ice_failed",
      (f: ReturnType<typeof fixture>) =>
        f.sig.sendCall.mockImplementationOnce(() => {
          Object.assign(f.peer, { hasFailedIce: () => true });
          f.peer.emit("connectionState", "failed");
        }),
    ],
    [
      "peer_failed",
      (f: ReturnType<typeof fixture>) =>
        f.sig.sendCall.mockImplementationOnce(() => {
          f.establishment.transition("ice", "connected");
          Object.assign(f.peer, {
            hasFailedIce: () => {
              throw new Error(SECRET);
            },
          });
          f.peer.emit("connectionState", "failed");
        }),
    ],
    [
      "peer_closed",
      (f: ReturnType<typeof fixture>) =>
        f.sig.sendCall.mockImplementationOnce(() => void f.peer.emit("connectionState", "closed")),
    ],
    [
      "remote_closed",
      (f: ReturnType<typeof fixture>) => f.sig.sendCall.mockImplementationOnce(() => void f.hub("hangup", {})),
    ],
    [
      "channel_error",
      (f: ReturnType<typeof fixture>) =>
        f.sig.sendCall.mockImplementationOnce(() => void f.peer.emit("error", new Error(SECRET))),
    ],
    ["local_abort", (f: ReturnType<typeof fixture>) => f.sig.sendCall.mockImplementationOnce(() => f.session.close())],
    [
      "unknown",
      (f: ReturnType<typeof fixture>) => vi.spyOn(f.session, "connect").mockRejectedValueOnce(new Error(SECRET)),
    ],
  ] as const)("records a finite %s through the state refresh connect path", async (category, configure) => {
    vi.useFakeTimers();
    const { router } = routerFixture(configure);
    try {
      const read = router.refreshInformation(SN).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(await read).toBeInstanceOf(Error);
      const snapshot = router.getConnectionDiagnostics();
      expect(snapshot.terminal).toHaveLength(1);
      expect(snapshot.terminal[0]).toMatchObject({ connectFailureCategory: category, connectLastStage: null });
      expect(JSON.stringify(snapshot)).not.toContain(SECRET);
    } finally {
      router.close();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });

  it.each([false, true])("records a native socket error (after open: %s)", async (opened) => {
    vi.useFakeTimers();
    let socket!: ReturnType<typeof wireSignaling>;
    const { router } = routerFixture((f) => {
      socket = wireSignaling(f);
    });
    try {
      const read = router.refreshInformation(SN).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      if (opened) socket.open();
      socket.fire("error", {
        reason: SECRET,
        error: new TypeError(SECRET, { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } }),
      });
      socket.fire("close", { code: 1006, wasClean: false, reason: SECRET });
      await vi.advanceTimersByTimeAsync(0);
      expect(await read).toBeInstanceOf(Error);
      const evidence = router.getConnectionDiagnostics();
      expect(evidence.terminal[0]).toMatchObject({
        connectFailureCategory: "socket_error",
        signalingBoundary: {
          webSocket: {
            errorClass: "socket_error",
            causeCode: "UND_ERR_CONNECT_TIMEOUT",
            afterConnectDeadline: false,
            closeCode: 1006,
            wasClean: false,
          },
          hangup: "not_open",
        },
      });
      expect(JSON.stringify(evidence)).not.toContain(SECRET);
    } finally {
      router.close();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });

  it("propagates a sign network failure through renewal without conflating it with the overall deadline", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const { router } = routerFixture(
      (f, index) => {
        if (!index) {
          f.sig.sendCall.mockImplementationOnce(() => void f.peer.emit("commandChannelOpen"));
          return;
        }
        wireSignaling(f, {
          fetch: async () => {
            await new Promise<void>((resolve) => setTimeout(resolve, 10_200));
            throw new TypeError(SECRET, { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } });
          },
        });
      },
      { sessionRefreshMs: 30_000, connectTimeoutMs: 12_000 },
    );
    try {
      (await router.sessionFor(SN)).release();
      await vi.advanceTimersByTimeAsync(40_200);
      const diagnostics = router.getSessionRefreshDiagnostics();
      expect(diagnostics.lastFailure).toMatchObject({
        failure: "other",
        connectFailureCategory: "signaling_error",
        signalingBoundary: {
          sign: { errorClass: "fetch_network", causeCode: "UND_ERR_CONNECT_TIMEOUT", durationMs: 10_200 },
          webSocket: null,
        },
      });
      expect(JSON.stringify(diagnostics)).not.toContain(SECRET);
    } finally {
      router.close();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });

  it.each(["sign", "webSocket"] as const)("captures a %s cleanup at the real renewal deadline", async (boundary) => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let wiring!: ReturnType<typeof wireSignaling>;
    const { router } = routerFixture(
      (f, index) => {
        if (!index) {
          f.sig.sendCall.mockImplementationOnce(() => void f.peer.emit("commandChannelOpen"));
          return;
        }
        wiring = wireSignaling(
          f,
          boundary === "sign"
            ? {
                fetch: async (_url, init) =>
                  new Promise<never>((_resolve, reject) => {
                    const signal = init!.signal!;
                    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
                  }),
              }
            : {},
        );
      },
      { sessionRefreshMs: 30_000, connectTimeoutMs: 12_000 },
    );
    try {
      (await router.sessionFor(SN)).release();
      await vi.advanceTimersByTimeAsync(42_000);
      const expected =
        boundary === "sign"
          ? {
              sign: { errorClass: "aborted_by_deadline", httpStatus: null, durationMs: 12_000 },
              webSocket: null,
            }
          : {
              sign: { errorClass: null, httpStatus: 200, signBodyValid: true },
              webSocket: { errorClass: "local_cancel", afterConnectDeadline: true, causeCode: null },
            };
      const renewal = router.getSessionRefreshDiagnostics();
      for (const row of [renewal.lastFailure, renewal.recent[0], renewal.failureRetention!.recentFailures[0]])
        expect(row).toMatchObject({
          failure: "connect_timeout",
          signalingBoundary: { ...expected, hangup: "not_open" },
        });
      renewal.lastFailure!.signalingBoundary!.sign!.httpStatus = 418;
      expect(router.getSessionRefreshDiagnostics().lastFailure!.signalingBoundary!.sign!.httpStatus).toBe(
        boundary === "sign" ? null : 200,
      );
      if (boundary === "webSocket") wiring.fire("close", { code: 1006, wasClean: false, reason: SECRET });
      expect(router.getConnectionDiagnostics().terminal[0]).toMatchObject({
        signalingBoundary: { ...expected, hangup: "not_open" },
      });
      expect(JSON.stringify(router.getConnectionDiagnostics())).not.toContain(SECRET);
    } finally {
      router.close();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });

  it.each([false, true])("captures a finite close event and its clean flag (opened: %s)", async (opened) => {
    vi.useFakeTimers();
    let socket!: ReturnType<typeof wireSignaling>;
    const { router } = routerFixture((f) => {
      socket = wireSignaling(f);
    });
    try {
      const read = router.refreshInformation(SN).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      if (opened) socket.open();
      socket.fire("close", { code: 1008, wasClean: true, reason: SECRET });
      await vi.advanceTimersByTimeAsync(0);
      expect(await read).toBeInstanceOf(Error);
      expect(router.getConnectionDiagnostics().terminal[0]?.signalingBoundary?.webSocket).toEqual({
        errorClass: opened ? "closed_after_open" : "closed_before_open",
        causeCode: null,
        afterConnectDeadline: false,
        closeCode: 1008,
        wasClean: true,
      });
    } finally {
      router.close();
      vi.useRealTimers();
    }
  });

  it.each([
    "signaling_sent",
    "grant_received",
    "offer_received",
    "answer_sent",
    "ice_checking",
    "ice_connected",
    "peer_connected",
    "channel_open",
  ] as const)("freezes %s before renewal timeout cleanup", async (stage) => {
    vi.useFakeTimers();
    const { router } = routerFixture(
      (f, index) => {
        f.sig.sendCall.mockImplementationOnce(() => {
          if (!index) {
            f.peer.emit("commandChannelOpen");
            return;
          }
          if (stage === "signaling_sent") return;
          if (stage !== "offer_received") f.hub("scall", { status: 100, turn: {} });
          if (stage !== "grant_received") f.hub("info", { sdp: SECRET });
        });
        if (!index) return;
        f.options.peer = { icePolicy: "relay" };
        f.sig.sendInfoSdp.mockImplementationOnce(() => {
          if (["ice_checking", "ice_connected", "peer_connected", "channel_open"].includes(stage))
            f.establishment.transition("ice", "checking");
          if (["ice_connected", "peer_connected", "channel_open"].includes(stage))
            f.establishment.transition("ice", "completed");
          if (["peer_connected", "channel_open"].includes(stage)) f.establishment.transition("connection", "connected");
          if (stage === "channel_open") f.establishment.commandChannelOpened();
        });
        f.peer.close.mockImplementationOnce(() => {
          f.establishment.transition("ice", "closed");
          f.establishment.transition("connection", "closed");
        });
      },
      { sessionRefreshMs: 30_000 },
    );
    try {
      const owner = await router.sessionFor(SN);
      owner.release();
      await vi.advanceTimersByTimeAsync(30_010);
      const renewal = router.getSessionRefreshDiagnostics();
      expect(renewal.lastFailure).toMatchObject({
        phase: "connect",
        failure: "connect_timeout",
        connectFailureCategory: null,
        connectLastStage: stage,
      });
      expect(renewal.failureRetention!.recentFailures[0]).toMatchObject({ connectLastStage: stage });
      expect(router.getConnectionDiagnostics().terminal[0]).toMatchObject({ connectLastStage: stage });
      const current = await router.sessionFor(SN);
      expect(current.session).toBe(owner.session);
      current.release();
    } finally {
      router.close();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });

  it.each([
    {
      label: "metadata absent",
      message: { data: SECRET },
      expected: {
        fieldsPresent: false,
        source: "unknown",
        scope: "global",
        envelopeCode: null,
        envelopeStatus: null,
        bodyCode: null,
        bodyStatus: null,
      },
    },
    {
      label: "session-scoped envelope and body codes",
      message: {
        channelId: 0,
        sessionId: SECRET,
        source: "DEVICE",
        code: 200,
        data: JSON.stringify({ code: -62, status: 408, secret: SECRET }),
      },
      expected: {
        fieldsPresent: true,
        source: "unknown",
        scope: "session",
        envelopeCode: 200,
        envelopeStatus: null,
        bodyCode: -62,
        bodyStatus: 408,
      },
    },
    {
      label: "unverified source label and envelope status",
      message: { source: "SERVER", status: 503 },
      expected: {
        fieldsPresent: true,
        source: "unknown",
        scope: "global",
        envelopeCode: null,
        envelopeStatus: 503,
        bodyCode: null,
        bodyStatus: null,
      },
    },
    {
      label: "identifier-sized business values",
      message: {
        code: Number.MAX_SAFE_INTEGER,
        status: -1_000_001,
        data: JSON.stringify({ code: 1_000_001, status: -1_000_000 }),
      },
      expected: {
        fieldsPresent: true,
        source: "unknown",
        scope: "global",
        envelopeCode: null,
        envelopeStatus: null,
        bodyCode: null,
        bodyStatus: -1_000_000,
      },
    },
    {
      label: "mismatched sign",
      message: { channelId: 0, sessionId: "different-sign", source: SECRET },
      expected: { fieldsPresent: true, source: "unknown", scope: "mismatch" },
    },
    {
      label: "mismatched channel",
      message: { channelId: 5, sessionId: SECRET },
      expected: { fieldsPresent: true, source: "unknown", scope: "mismatch" },
    },
    {
      label: "partial scope",
      message: { channelId: 0 },
      expected: { fieldsPresent: true, source: "unknown", scope: "unknown" },
    },
  ] as const)("records an owner end with $label and the failed renewal count", async ({ message, expected }) => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    vi.setSystemTime(0);
    let socket!: ReturnType<typeof wireSignaling>;
    const { router, sessions } = routerFixture(
      (f, index) => {
        if (!index) socket = wireSignaling(f);
        else f.sig.fetchSign.mockRejectedValueOnce(new Error(SECRET));
      },
      { sessionRefreshMs: 30_000 },
    );
    try {
      const opening = router.sessionFor(SN);
      await vi.advanceTimersByTimeAsync(0);
      socket.open();
      await vi.advanceTimersByTimeAsync(1);
      socket.message({ action: 1, code: 200 });
      await vi.advanceTimersByTimeAsync(1);
      socket.message({ dataType: "scall", data: '{ "status": 100, "turn": {} }' });
      await vi.advanceTimersByTimeAsync(1);
      sessions[0]!.peer.emit("commandChannelOpen");
      (await opening).release();
      await vi.advanceTimersByTimeAsync(25_000);
      socket.message({ action: 1, code: 200 });
      await vi.advanceTimersByTimeAsync(100);
      socket.message({ action: 1, code: 200 });
      await vi.advanceTimersByTimeAsync(5_400);
      expect(router.getOwnerSessionEndDiagnostics().recent).toEqual([]);
      socket.message({ dataType: "hangup", ...message });
      await vi.advanceTimersByTimeAsync(0);
      router.close();
      expect(router.getOwnerSessionEndDiagnostics()).toEqual({
        evicted: 0,
        recent: [
          {
            epoch: 0,
            sessionGeneration: 1,
            endedAtMs: 30_503,
            sessionAgeMs: 30_500,
            cause: "remote_hangup",
            hadFailedRenewal: true,
            failedRenewalCount: 1,
            remoteHangup: {
              envelopeCode: null,
              envelopeStatus: null,
              bodyCode: null,
              bodyStatus: null,
              ...expected,
              sinceGrantMs: 30_501,
              sinceLastAcceptedReauthMs: 5_500,
              sinceSignalingAuthMs: 30_502,
              sinceCommandChannelOpenMs: 30_500,
              signalingAuthResends: 1,
            },
          },
        ],
      });
      expect(JSON.stringify(router.getOwnerSessionEndDiagnostics())).not.toContain(SECRET);
      expect(JSON.stringify(router.getOwnerSessionEndDiagnostics())).not.toContain("different-sign");
      const owner = router.getConnectionDiagnostics().terminal.find((row) => row.generation === 1);
      expect(owner?.signalingBoundary).toMatchObject({
        hangup: "send_queued",
        remoteHangup: router.getOwnerSessionEndDiagnostics().recent[0]!.remoteHangup,
      });
    } finally {
      router.close();
      vi.useRealTimers();
    }
  });

  it.each([
    ["queued remote hangup", { dataType: "hangup" }, "remote_hangup"],
    ["other channel", { dataType: "hangup", channelId: 5 }, "session_error"],
    ["no observed remote signal", null, "session_error"],
  ] as const)("attributes an error-driven owner disposal with %s", async (_label, message, cause) => {
    const { router, sessions } = routerFixture((f) => {
      f.sig.sendCall.mockImplementationOnce(() => void f.peer.emit("commandChannelOpen"));
    });
    try {
      (await router.sessionFor(SN)).release();
      const f = sessions[0]!;
      if (message) f.sig.emit("message", message);
      f.peer.emit("error", new Error(SECRET));
      await flush();
      expect(router.getOwnerSessionEndDiagnostics().recent).toMatchObject([
        {
          cause,
          remoteHangup: cause === "remote_hangup" ? { scope: "global", fieldsPresent: false } : null,
        },
      ]);
      expect(router.getConnectionDiagnostics().terminal).toMatchObject([{ closeOrigin: "local" }]);
      expect(f.peer.close).toHaveBeenCalledTimes(1);
    } finally {
      router.close();
    }
  });

  it("records local abort when the opening caller cancels after command ownership is established", async () => {
    const controller = new AbortController();
    const reason = new Error(SECRET);
    const { router } = routerFixture((f) => {
      f.sig.sendCall.mockImplementationOnce(() => {
        f.peer.emit("commandChannelOpen");
        controller.abort(reason);
      });
    });
    try {
      await expect(router.sessionFor(SN, { signal: controller.signal })).rejects.toBe(reason);
      expect(router.getOwnerSessionEndDiagnostics().recent).toMatchObject([{ cause: "local_abort" }]);
    } finally {
      router.close();
    }
  });

  it("keeps the actual grant timer failure distinct from generic signaling errors", async () => {
    vi.useFakeTimers();
    const { router } = routerFixture(
      (f) => {
        f.options.peer = { icePolicy: "relay" };
        f.sig.sendCall.mockImplementationOnce(() => void f.hub("info", { sdp: SECRET }));
      },
      { connectTimeoutMs: 20_000 },
    );
    try {
      const ready = router.sessionFor(SN).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await ready).toBeInstanceOf(Error);
      expect(router.getConnectionDiagnostics().terminal[0]).toMatchObject({
        connectFailureCategory: "grant_timeout",
      });
    } finally {
      router.close();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });

  it("records a local hangup send throw as a send failure without altering disposal", async () => {
    const { router, sessions } = routerFixture((f) => {
      f.sig.sendCall.mockImplementationOnce(() => void f.peer.emit("commandChannelOpen"));
      f.sig.sendHangup.mockImplementationOnce(() => {
        throw new Error(SECRET);
      });
    });
    (await router.sessionFor(SN)).release();
    router.close();
    expect(sessions[0]!.sig.close).toHaveBeenCalledOnce();
    expect(sessions[0]!.peer.close).toHaveBeenCalledOnce();
    const snapshot = router.getConnectionDiagnostics().terminal[0]?.signalingBoundary;
    expect(snapshot?.hangup).toBe("send_failed");
    expect(JSON.stringify(snapshot)).not.toContain(SECRET);
  });

  it("records adoption and later shutdown of the new owner without carrying failed renewal counts", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { router, sessions } = routerFixture(
      (f) => {
        f.sig.sendCall.mockImplementationOnce(() => void f.peer.emit("commandChannelOpen"));
        answerInformation(f);
      },
      { sessionRefreshMs: 30_000 },
    );
    try {
      (await router.sessionFor(SN)).release();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sessions).toHaveLength(2);
      expect(router.getSessionRefreshDiagnostics().lastAttempt).toMatchObject({
        outcome: "success",
        localSessionsOpenAtStart: 1,
        localSessionsOpenAtFinish: 1,
      });
      await vi.advanceTimersByTimeAsync(100);
      router.close();
      expect(router.getOwnerSessionEndDiagnostics().recent).toMatchObject([
        { sessionGeneration: 1, sessionAgeMs: 30_000, cause: "replaced_by_renewal", failedRenewalCount: 0 },
        { sessionGeneration: 2, sessionAgeMs: 100, cause: "router_shutdown", failedRenewalCount: 0 },
      ]);
    } finally {
      router.close();
      vi.useRealTimers();
    }
  });

  it.each([
    ["idle_timeout", { idleCloseMs: 25 }, 25],
    ["keepalive_failure", { commandKeepaliveMs: 2_000 }, 2_000],
    ["information_failure", {}, 8_000],
  ] as const)("records the actual %s retirement call site", async (cause, overrides, elapsed) => {
    vi.useFakeTimers();
    const { router } = routerFixture((f) => {
      f.sig.sendCall.mockImplementationOnce(() => void f.peer.emit("commandChannelOpen"));
      Object.assign(f.peer, { sendRaw: () => false, sendCommand: () => true });
    }, overrides);
    try {
      (await router.sessionFor(SN)).release();
      const pending =
        cause === "information_failure" ? router.refreshInformation(SN).catch((error: unknown) => error) : undefined;
      await vi.advanceTimersByTimeAsync(elapsed);
      if (pending) expect(await pending).toBeInstanceOf(Error);
      expect(router.getOwnerSessionEndDiagnostics().recent).toMatchObject([
        { cause, sessionGeneration: 1, sessionAgeMs: elapsed, failedRenewalCount: 0 },
      ]);
    } finally {
      router.close();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });

  it("keeps the latest 16 detached owner endings across generation resets", async () => {
    vi.useFakeTimers();
    const { router, sessions } = routerFixture((f) => {
      f.sig.sendCall.mockImplementationOnce(() => void f.peer.emit("commandChannelOpen"));
    });
    try {
      for (let index = 0; index < 20; index++) {
        (await router.sessionFor(SN)).release();
        sessions.at(-1)!.session.close();
        router.close();
      }
      const evidence = router.getOwnerSessionEndDiagnostics();
      expect(evidence.evicted).toBe(4);
      expect(evidence.recent.map((row) => row.epoch)).toEqual(Array.from({ length: 16 }, (_, index) => index + 4));
      expect(evidence.recent.every((row) => row.sessionGeneration === 1 && row.cause === "local_close")).toBe(true);
      evidence.recent[0]!.cause = "unknown";
      expect(router.getOwnerSessionEndDiagnostics().recent[0]!.cause).toBe("local_close");
    } finally {
      router.close();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });

  it("counts the connecting and closing candidate only for its own station", async () => {
    vi.useFakeTimers();
    const observed: object[] = [];
    const { router } = routerFixture(
      (f, index) => {
        if (!index) f.sig.sendCall.mockImplementationOnce(() => void f.peer.emit("commandChannelOpen"));
        else
          f.peer.close.mockImplementationOnce(() => {
            observed.push(local.localSessionCounts(SN));
          });
      },
      { sessionRefreshMs: 30_000 },
    );
    const local = router as unknown as { localSessionCounts(sn: string): object };
    try {
      (await router.sessionFor(SN)).release();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(local.localSessionCounts(SN)).toEqual({ open: 1, connecting: 1, closing: 0, leases: 0 });
      expect(local.localSessionCounts("unrelated")).toEqual({ open: 0, connecting: 0, closing: 0, leases: 0 });
      const lease = await router.sessionFor(SN);
      await vi.advanceTimersByTimeAsync(10);
      expect(observed).toEqual([{ open: 1, connecting: 0, closing: 1, leases: 1 }]);
      expect(router.getSessionRefreshDiagnostics().lastFailure).toMatchObject({
        localSessionsOpenAtStart: 1,
        localSessionsConnectingAtStart: 0,
        localSessionsClosingAtStart: 0,
        localActiveLeasesAtStart: 0,
        localSessionsOpenAtFinish: 1,
        localSessionsConnectingAtFinish: 0,
        localSessionsClosingAtFinish: 0,
        localActiveLeasesAtFinish: 1,
      });
      lease.release();
    } finally {
      router.close();
      expect(local.localSessionCounts(SN)).toEqual({ open: 0, connecting: 0, closing: 0, leases: 0 });
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });

  it("distinguishes router timeout from phase failure and retains epochs across repeated close", async () => {
    vi.useFakeTimers();
    try {
      const f = routerFixture();
      const acquisition = f.router.sessionFor(SN).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(10);
      const error = await acquisition;
      expect(error).toBeInstanceOf(Error);
      expect(consumeConnectionDeadline(error)).toBe(true);
      expect(consumeConnectionDeadline(error)).toBe(false);
      f.router.close();
      f.router.close();
      const row = f.router.getConnectionDiagnostics().terminal[0]!;
      expect(row).toMatchObject({ epoch: 0, outcome: "connect_timeout", closeOrigin: "local" });
      expect(row.stages!.lastFailure).toBeNull();
      expect(f.router.getConnectionDiagnostics().epoch).toBe(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
