import { consumeRetiredInformationRead } from "../retired-information-read.js";
import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EufyDevice } from "../../../core/types.js";
import { RtcCommandRouter, type RtcIdentity } from "../command-router.js";
import { buildPortalHeader, parsePortalHeader } from "../portal-packet.js";
import type { RtcSession, RtcSessionOptions } from "../session.js";

const SN = "T9000P0000000001";
class Session extends EventEmitter {
  isConnected = false;
  closed = false;
  autoOpen = true;
  answer = true;
  ackOnly = false;
  rejectionCode = 0;
  sends = 0;
  lastSegment = 0;
  constructor(readonly options: RtcSessionOptions) {
    super();
  }
  async connect() {
    if (this.autoOpen) this.open();
  }
  open() {
    if (!this.closed) {
      this.isConnected = true;
      this.emit("connected");
    }
  }
  close() {
    if (!this.closed) {
      this.closed = true;
      this.isConnected = false;
      this.emit("close");
    }
  }
  sendCommand(packet: Buffer) {
    if (!this.isConnected) return false;
    this.sends++;
    this.lastSegment = parsePortalHeader(packet)!.segment;
    if (this.answer) {
      const h = parsePortalHeader(packet)!;
      const result = Buffer.alloc(4);
      result.writeInt32LE(this.rejectionCode);
      this.emit("commandData", Buffer.concat([buildPortalHeader(h.commandId, 4, h.channel, h.segment, 1), result]), 1);
      if (this.ackOnly || this.rejectionCode) return true;
      const body = Buffer.from('{"params":[]}');
      this.emit("commandData", Buffer.concat([buildPortalHeader(1103, body.length, 0, 0, 0), body]), 3);
    }
    return true;
  }
}
function setup(
  options: {
    enabled?: boolean;
    refreshMs?: number;
    idle?: number;
    icePolicy?: "all" | "relay";
    identity?: () => RtcIdentity | undefined;
    configure?: (s: Session, index: number) => void;
  } = {},
) {
  const sessions: Session[] = [];
  const onFrame = vi.fn();
  const router = new RtcCommandRouter({
    identity: options.identity ?? (() => ({ authToken: "synthetic", userId: "synthetic-user" })),
    shard: () => "us-pr",
    accountName: () => "synthetic",
    findDevice: () => ({ sn: SN, model: "T9000", stationSn: SN }) as EufyDevice,
    icePolicy: options.icePolicy,
    sessionRefreshMs: options.enabled === false ? 0 : (options.refreshMs ?? 270_000),
    idleCloseMs: options.idle ?? 1_000_000,
    connectTimeoutMs: 12_000,
    onFrame,
    createSession: (o) => {
      const s = new Session(o);
      options.configure?.(s, sessions.length);
      sessions.push(s);
      return s as unknown as RtcSession;
    },
  });
  return { router, sessions, onFrame };
}
const tick = () => vi.advanceTimersByTimeAsync(0);
async function open(router: RtcCommandRouter) {
  const lease = await router.sessionFor(SN);
  lease.release();
}

async function prepareLeaseBlockedReplacement(options: Parameters<typeof setup>[0] = {}) {
  const state = setup({
    ...options,
    configure: (session, index) => {
      if (index === 1) session.autoOpen = false;
      options.configure?.(session, index);
    },
  });
  await open(state.router);
  await vi.advanceTimersByTimeAsync(270_000);
  const lease = await state.router.sessionFor(SN);
  state.sessions[1]!.open();
  await tick();
  return { ...state, lease };
}

function busySetup(outcomes: string[] = [], options: Parameters<typeof setup>[0] = {}) {
  return setup({
    idle: 100_000_000,
    ...options,
    configure: (session, index) => {
      const outcome = outcomes[index - 1] ?? "busy";
      if (outcome === "information_timeout") session.answer = false;
      else if (outcome === "request_rejected") session.rejectionCode = 1351;
      else if (outcome === "information_486") {
        session.sendCommand = () => {
          session.emit("error", new Error("RTC scall 486 after 0 retries"));
          return true;
        };
      } else if (index && outcome !== "success") {
        session.connect = async () => {
          if (outcome === "connect_timeout") return;
          if (outcome === "session_closed") return session.close();
          if (outcome === "emitted" || outcome === "busy-then-other") {
            session.emit("error", new Error("RTC scall 486 after 0 retries"));
            if (outcome === "busy-then-other") session.emit("error", new Error("synthetic peer failure"));
            return;
          }
          throw new Error(
            outcome === "signaling_408" ? "RTC scall 408 after 0 retries" : "RTC scall 486 after 0 retries",
          );
        };
      }
      options.configure?.(session, index);
    },
  });
}

async function finishBusyBudget(state: ReturnType<typeof setup>) {
  await vi.advanceTimersByTimeAsync(12_000);
  await vi.advanceTimersByTimeAsync(1);
  await state.router.refreshInformation(SN);
  const first = state.router.getSessionRefreshDiagnostics().lastFinishedAtMs!;
  await vi.advanceTimersByTimeAsync(Math.max(0, first + 30_000 - Date.now()));
  await vi.advanceTimersByTimeAsync(12_000);
}

async function busyCooldownRead(state: ReturnType<typeof setup>, cooldown: number) {
  const exhausted = state.router.getSessionRefreshDiagnostics().lastFinishedAtMs!;
  await vi.advanceTimersByTimeAsync(Math.max(0, exhausted + cooldown - 1 - Date.now()));
  await state.router.refreshInformation(SN);
  await tick();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  vi.spyOn(performance, "now").mockImplementation(() => Date.now());
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("busy-only renewal cooldown", () => {
  it.each(["busy", "emitted"])("reopens an exhausted %s budget after 60 seconds and a fresh read", async (mode) => {
    const state = busySetup([mode, mode, "success"]);
    await open(state.router);
    await vi.advanceTimersByTimeAsync(270_000);
    await finishBusyBudget(state);
    expect(state.sessions).toHaveLength(3);
    await busyCooldownRead(state, 60_000);
    expect(state.sessions).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.sessions).toHaveLength(4);
    expect(state.router.getSessionRefreshDiagnostics()).toMatchObject({ attempts: 3, failures: 2, successes: 1 });
    expect(state.router.getSessionRefreshDiagnostics().recent.map((row) => row.attemptOrdinal)).toEqual([1, 2, 3]);
    expect(state.sessions.map((session) => session.sends)).toEqual([2, 0, 0, 1]);
    const evidence = state.router.getConnectionDiagnostics();
    expect(evidence.active.map((row) => row.generation)).toEqual([4]);
    expect(evidence.terminal.map((row) => row.generation).sort()).toEqual([1, 2, 3]);
    state.router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["busy", "emitted", "busy-then-other", "request_rejected", "information_486"])(
    "uses the busy cooldown after %s follows a clean connection timeout",
    async (mode) => {
      const state = busySetup(["connect_timeout", mode, "success"]);
      await open(state.router);
      await vi.advanceTimersByTimeAsync(282_001);
      await state.router.refreshInformation(SN);
      await vi.advanceTimersByTimeAsync(29_999);
      const failure = state.router.getSessionRefreshDiagnostics().lastFailure!;
      expect(failure.attemptOrdinal).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      await state.router.refreshInformation(SN);
      await busyCooldownRead(state, 60_000);
      expect(state.sessions).toHaveLength(3);
      expect(state.sessions[0]!.closed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(state.router.getSessionRefreshDiagnostics().lastAttempt).toMatchObject({
        attemptOrdinal: 3,
        startedAtMs: failure.finishedAtMs + 60_000,
        outcome: "success",
      });
      state.router.close();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("does not fall back to a relay candidate immediately after an all-policy 486", async () => {
    const state = busySetup(["busy", "success"], { icePolicy: "all" });
    await open(state.router);
    await vi.advanceTimersByTimeAsync(270_001);
    expect(state.sessions).toHaveLength(2);
    expect(state.router.getSessionRefreshDiagnostics().lastFailure?.failure).toBe("signaling_486");
    await state.router.refreshInformation(SN);
    await vi.advanceTimersByTimeAsync(29_998);
    expect(state.sessions).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.router.getSessionRefreshDiagnostics().lastAttempt).toMatchObject({
      attemptOrdinal: 2,
      startedAtMs: 300_000,
      outcome: "success",
    });
    state.router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("doubles busy cooldowns within the retry window", async () => {
    const state = busySetup([], { refreshMs: 30_000 });
    await open(state.router);
    await vi.advanceTimersByTimeAsync(30_000);
    for (const cooldown of [60_000, 120_000, 240_000]) {
      await finishBusyBudget(state);
      const before = state.sessions.length;
      await busyCooldownRead(state, cooldown);
      expect(state.sessions).toHaveLength(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(state.sessions).toHaveLength(before + 1);
    }
    await vi.advanceTimersByTimeAsync(1);
    await state.router.refreshInformation(SN);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(state.router.getSessionRefreshDiagnostics().recent.map((row) => row.originalSessionAgeMs)).toEqual([
      30_000, 60_000, 120_000, 150_000, 270_000, 300_000, 540_000,
    ]);
    expect(state.sessions[0]!.closed).toBe(false);
    state.router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["missing", "stale", "before exhaustion", "tainted", "disconnected"])(
    "requires healthy original read evidence: %s",
    async (health) => {
      const state = busySetup();
      await open(state.router);
      await vi.advanceTimersByTimeAsync(270_000);
      await finishBusyBudget(state);
      if (health === "stale") {
        await vi.advanceTimersByTimeAsync(1);
        await state.router.refreshInformation(SN);
      }
      if (health === "tainted") {
        state.sessions[0]!.answer = false;
        const failed = state.router.refreshInformation(SN).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(8_000);
        await failed;
      }
      if (health === "disconnected") state.sessions[0]!.isConnected = false;
      await vi.advanceTimersByTimeAsync(90_000);
      expect(state.sessions).toHaveLength(3);
      state.router.close();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["userId", "authToken", "missing"])("cancels cooldown when identity changes: %s", async (field) => {
    const original = { authToken: "synthetic", userId: "synthetic-user" };
    let identity: RtcIdentity | undefined = original;
    const state = busySetup([], { identity: () => identity });
    await open(state.router);
    await vi.advanceTimersByTimeAsync(270_000);
    await finishBusyBudget(state);
    await busyCooldownRead(state, 60_000);
    identity = field === "missing" ? undefined : { ...original, [field]: "changed-synthetic" };
    await vi.advanceTimersByTimeAsync(1);
    identity = original;
    await state.router.refreshInformation(SN);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(state.sessions).toHaveLength(3);
    state.router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["lease", "scheduler"])("defers cooldown renewal while the %s is busy", async (holder) => {
    const state = busySetup(["busy", "busy", "success"]);
    await open(state.router);
    await vi.advanceTimersByTimeAsync(270_000);
    await finishBusyBudget(state);
    await busyCooldownRead(state, 60_000);
    const lease = holder === "lease" ? await state.router.sessionFor(SN) : undefined;
    const scheduler = (
      state.router as unknown as {
        sessions: Map<string, { scheduler: import("../station-work-scheduler.js").StationWorkScheduler }>;
      }
    ).sessions.get(SN)!.scheduler;
    let release!: () => void;
    const job =
      holder === "scheduler"
        ? scheduler.enqueue({
            target: "synthetic",
            kind: "read",
            sendByMs: Infinity,
            run: () =>
              new Promise<void>((resolve) => {
                release = resolve;
              }),
          })
        : undefined;
    await vi.advanceTimersByTimeAsync(1);
    expect(state.sessions).toHaveLength(3);
    lease?.release();
    if (job) {
      release();
      await job;
    }
    await tick();
    expect(state.sessions).toHaveLength(4);
    expect(state.router.getSessionRefreshDiagnostics().successes).toBe(1);
    state.router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["success", "peer close", "router close"])(
    "resets the backoff for a new generation after %s",
    async (ending) => {
      const state = busySetup(["busy", "busy", "success"]);
      await open(state.router);
      await vi.advanceTimersByTimeAsync(270_000);
      await finishBusyBudget(state);
      await busyCooldownRead(state, 60_000);
      if (ending === "success") await vi.advanceTimersByTimeAsync(1);
      else {
        if (ending === "router close") state.router.close();
        else state.sessions[0]!.close();
        await open(state.router);
      }
      const adopted = state.sessions.at(-1)!;
      expect(adopted.closed).toBe(false);
      await vi.advanceTimersByTimeAsync(270_000);
      await finishBusyBudget(state);
      const before = state.sessions.length;
      await busyCooldownRead(state, 60_000);
      expect(state.sessions).toHaveLength(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(state.sessions).toHaveLength(before + 1);
      expect(state.router.getSessionRefreshDiagnostics().lastAttempt?.attemptOrdinal).toBe(3);
      state.router.close();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

describe("bounded proactive RTC session replacement", () => {
  it.each([false, true])("marks only a retired timed-out read (other lease: %s)", async (held) => {
    const { router, sessions } = setup({ enabled: false });
    await open(router);
    const other = held ? await router.sessionFor(SN) : undefined;
    sessions[0]!.answer = false;
    const read = router.refreshInformation(SN).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(8_000);
    const error = await read;
    expect(error).toBeInstanceOf(Error);
    expect(consumeRetiredInformationRead(error)).toBe(!held);
    expect(consumeRetiredInformationRead(error)).toBe(false);
    expect(sessions[0]!.closed).toBe(!held);
    other?.release();
    expect(sessions[0]!.closed).toBe(true);
    expect(consumeRetiredInformationRead(error)).toBe(false);
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("snapshots both owners and adopts only the verified candidate with unknown fake stage evidence", async () => {
    const { router, sessions } = setup({
      configure: (s, index) => {
        if (index === 1) s.autoOpen = false;
      },
    });
    await open(router);
    await vi.advanceTimersByTimeAsync(270_000);
    expect(
      router
        .getConnectionDiagnostics()
        .active.map((row) => ({ generation: row.generation, role: row.role, stages: row.stages })),
    ).toEqual([
      { generation: 1, role: "current", stages: null },
      { generation: 2, role: "candidate", stages: null },
    ]);
    sessions[1]!.open();
    await tick();
    expect(router.getConnectionDiagnostics().active).toMatchObject([
      { generation: 2, role: "current", outcome: "connected", stages: null },
    ]);
    expect(router.getConnectionDiagnostics().terminal).toMatchObject([
      { generation: 1, retirement: "retired", stages: null },
    ]);
    router.close();
    const snapshot = router.getConnectionDiagnostics();
    expect(snapshot.epoch).toBe(1);
    expect(snapshot.terminal).toHaveLength(2);
    expect(snapshot.activeCount).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not grant retirement proof after caller cancellation", async () => {
    const { router, sessions } = setup({ enabled: false });
    await open(router);
    sessions[0]!.answer = false;
    const abort = new AbortController();
    const read = router.refreshInformation(SN, { signal: abort.signal }).catch((e: unknown) => e);
    await tick();
    abort.abort(new Error("RTC information response timed out"));
    const error = await read;
    expect(consumeRetiredInformationRead(error)).toBe(false);
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is opt-in and leaves an idle-close-only session unchanged", async () => {
    const { router, sessions } = setup({ enabled: false });
    await open(router);
    await vi.advanceTimersByTimeAsync(400_000);
    expect(sessions).toHaveLength(1);
    expect(router.getSessionRefreshDiagnostics().attempts).toBe(0);
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("verifies an early ACK and information before adopting, then retires only the old generation", async () => {
    const { router, sessions, onFrame } = setup();
    await open(router);
    await vi.advanceTimersByTimeAsync(270_000);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]!.closed).toBe(true);
    expect(sessions[1]!.closed).toBe(false);
    expect(sessions[1]!.sends).toBe(1);
    expect(sessions[1]!.options.maxCallRetries).toBe(0);
    expect(router.getSessionRefreshDiagnostics()).toMatchObject({
      attempts: 1,
      successes: 1,
      failures: 0,
      lastSessionAgeMs: 270_000,
      lastOutcome: "success",
    });
    expect(router.getSessionRefreshDiagnostics().lastAttempt).toMatchObject({
      originalSessionGeneration: 1,
      candidateSessionGeneration: 2,
      candidateInformationReceivedAtMs: 270_000,
      adoptedAtMs: 270_000,
      phase: "adoption",
      outcome: "success",
      failure: null,
      informationVerified: true,
    });
    expect(router.getReadDiagnostics().recent[0]).toMatchObject({
      purpose: "replacement",
      sessionGeneration: 2,
      informationReceivedAtMs: 270_000,
      currentAtArrival: false,
    });
    expect(onFrame).not.toHaveBeenCalled();
    const lease = await router.sessionFor(SN);
    expect(lease.session).toBe(sessions[1]);
    lease.release();
    sessions[0]!.emit("close");
    const again = await router.sessionFor(SN);
    expect(again.session).toBe(sessions[1]);
    again.release();
    await router.dispatchCommand(SN, { kind: "set-json", param: 1400, data: { value: 0 }, channel: 255 });
    expect(router.getCommandDiagnostics().recent[0]).toMatchObject({
      sessionGeneration: 2,
      expectedSegment: 2,
      expectedChannel: 255,
      outcome: "success",
    });
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retains the original after a silent candidate and needs a fresh read before retrying", async () => {
    const { router, sessions } = setup({
      configure: (s, index) => {
        if (index) s.answer = false;
      },
    });
    await open(router);
    await vi.advanceTimersByTimeAsync(278_000);
    expect(sessions[0]!.closed).toBe(false);
    expect(sessions[1]!.closed).toBe(true);
    expect(sessions[0]!.sends).toBe(0);
    expect(sessions[1]!.sends).toBe(1);
    expect(router.getSessionRefreshDiagnostics()).toMatchObject({ attempts: 1, failures: 1, lastOutcome: "failed" });
    expect(router.getSessionRefreshDiagnostics().lastFailure).toMatchObject({
      originalSessionGeneration: 1,
      candidateSessionGeneration: 2,
      candidateInformationReceivedAtMs: null,
      adoptedAtMs: null,
      phase: "information",
      failure: "information_timeout",
      candidateConnected: true,
      informationVerified: false,
    });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(sessions).toHaveLength(2);
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds a candidate that never connects and retains the original", async () => {
    const { router, sessions } = setup({
      configure: (s, index) => {
        if (index) s.autoOpen = false;
      },
    });
    await open(router);
    await vi.advanceTimersByTimeAsync(285_000);
    expect(sessions[1]!.closed).toBe(true);
    expect(sessions[0]!.closed).toBe(false);
    expect(router.getSessionRefreshDiagnostics().failures).toBe(1);
    expect(router.getSessionRefreshDiagnostics().lastFailure).toMatchObject({
      phase: "connect",
      failure: "connect_timeout",
      candidateConnected: false,
    });
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("records an ACK-only candidate without inventing information arrival or adoption", async () => {
    const { router, sessions } = setup({
      configure: (session, index) => {
        if (index) session.ackOnly = true;
      },
    });
    await open(router);
    await vi.advanceTimersByTimeAsync(278_000);
    expect(router.getReadDiagnostics().lastFailure).toMatchObject({
      sessionGeneration: 2,
      acknowledged: true,
      informationReceived: false,
      informationReceivedAtMs: null,
      currentAtArrival: null,
      outcome: "timeout",
    });
    expect(router.getSessionRefreshDiagnostics().lastFailure).toMatchObject({
      originalSessionGeneration: 1,
      candidateSessionGeneration: 2,
      candidateInformationReceivedAtMs: null,
      adoptedAtMs: null,
      informationVerified: false,
    });
    expect(sessions[0]!.closed).toBe(false);
    expect(sessions[0]!.sends).toBe(0);
    expect(sessions[1]!.sends).toBe(1);
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("defers preparation while a media lease is held and renews after release", async () => {
    const { router, sessions } = setup();
    const lease = await router.sessionFor(SN);
    const original = Reflect.get(router, "sessions").get(SN);
    expect(original.refreshDueMonotonicMs).toBe(270_000);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(original.refreshDueMonotonicMs).toBeUndefined();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.closed).toBe(false);
    expect(router.getSessionRefreshDiagnostics()).toMatchObject({ attempts: 0, deferred: 1 });
    lease.release();
    await tick();
    expect(sessions).toHaveLength(2);
    expect(router.getSessionRefreshDiagnostics().successes).toBe(1);
    expect(router.getSessionRefreshDiagnostics().lastAttempt).toMatchObject({
      originalSessionGeneration: 1,
      candidateSessionGeneration: 2,
      candidateInformationReceivedAtMs: 300_000,
      adoptedAtMs: 300_000,
    });
    router.close();
  });

  it("allows original-session operations during preparation and waits for their leases before adoption", async () => {
    const { router, sessions } = setup({
      configure: (s, index) => {
        if (index) s.autoOpen = false;
      },
    });
    await open(router);
    await vi.advanceTimersByTimeAsync(270_000);
    const lease = await router.sessionFor(SN);
    expect(lease.session).toBe(sessions[0]);
    sessions[1]!.open();
    await tick();
    expect(sessions[0]!.closed).toBe(false);
    expect(router.getSessionRefreshDiagnostics().successes).toBe(0);
    expect(router.getReadDiagnostics().recent.at(-1)).toMatchObject({
      sessionGeneration: 2,
      informationReceivedAtMs: 270_000,
      currentAtArrival: false,
    });
    await vi.advanceTimersByTimeAsync(100);
    lease.release();
    await tick();
    expect(sessions[0]!.closed).toBe(true);
    expect(router.getSessionRefreshDiagnostics().successes).toBe(1);
    expect(router.getSessionRefreshDiagnostics().lastAttempt).toMatchObject({
      originalSessionGeneration: 1,
      candidateSessionGeneration: 2,
      candidateInformationReceivedAtMs: 270_000,
      adoptedAtMs: 270_100,
    });
    router.close();
  });

  it("abandons a verified candidate if an original-session lease outlasts the whole deadline", async () => {
    const { router, sessions } = setup({
      configure: (s, index) => {
        if (index) s.autoOpen = false;
      },
    });
    await open(router);
    await vi.advanceTimersByTimeAsync(270_000);
    const lease = await router.sessionFor(SN);
    sessions[1]!.open();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sessions[0]!.closed).toBe(false);
    expect(sessions[1]!.closed).toBe(true);
    expect(router.getSessionRefreshDiagnostics().failures).toBe(1);
    expect(router.getSessionRefreshDiagnostics().lastFailure).toMatchObject({
      phase: "idle",
      failure: "replacement_timeout",
      informationVerified: true,
      originalLeasesAtFinish: 1,
    });
    lease.release();
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries a lease-blocked idle timeout once after release, a fresh read, and the cooldown", async () => {
    const { router, sessions } = setup({
      configure: (s, index) => {
        if (index === 1) s.autoOpen = false;
      },
    });
    await open(router);
    await vi.advanceTimersByTimeAsync(270_000);
    const lease = await router.sessionFor(SN);
    sessions[1]!.open();
    await vi.advanceTimersByTimeAsync(15_000);
    const failed = router.getSessionRefreshDiagnostics().lastFailure;
    expect(failed).toMatchObject({
      phase: "idle",
      failure: "replacement_timeout",
      candidateConnected: true,
      informationVerified: true,
      originalLeasesAtFinish: 1,
    });
    expect(sessions[0]!.closed).toBe(false);
    expect(sessions[1]!.closed).toBe(true);
    lease.release();
    await vi.advanceTimersByTimeAsync(1);
    await router.refreshInformation(SN);
    await vi.advanceTimersByTimeAsync(29_998);
    expect(sessions).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sessions).toHaveLength(3);
    expect(sessions.map((s) => s.closed)).toEqual([true, true, false]);
    expect(sessions.map((s) => s.sends)).toEqual([1, 1, 1]);
    expect(router.getSessionRefreshDiagnostics()).toMatchObject({ attempts: 2, failures: 1, successes: 1 });
    expect(router.getSessionRefreshDiagnostics().lastFailure).toEqual(failed);
    expect(router.getSessionRefreshDiagnostics().lastAttempt).toMatchObject({
      attemptOrdinal: 2,
      originalSessionGeneration: 1,
      candidateSessionGeneration: 3,
      retryProofStartedAtMs: 285_001,
      retryProofFinishedAtMs: 285_001,
      phase: "adoption",
      outcome: "success",
    });
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["missing", "before failure", "begun before failure", "ACK only"])(
    "rejects %s original-read proof after a lease-blocked timeout",
    async (proof) => {
      const { router, sessions, lease } = await prepareLeaseBlockedReplacement();
      await vi.advanceTimersByTimeAsync(14_000);
      if (proof === "before failure") await router.refreshInformation(SN);
      let read: ReturnType<RtcCommandRouter["refreshInformation"]> | undefined;
      if (proof === "begun before failure") {
        sessions[0]!.answer = false;
        read = router.refreshInformation(SN);
      }
      await vi.advanceTimersByTimeAsync(1_001);
      if (read) {
        sessions[0]!.emit(
          "commandData",
          Buffer.concat([buildPortalHeader(1103, 4, 255, sessions[0]!.lastSegment, 1), Buffer.alloc(4)]),
          1,
        );
        const body = Buffer.from('{"params":[]}');
        sessions[0]!.emit("commandData", Buffer.concat([buildPortalHeader(1103, body.length, 0, 0, 0), body]), 3);
        await read;
      }
      if (proof === "ACK only") {
        sessions[0]!.ackOnly = true;
        const incomplete = expect(router.refreshInformation(SN)).rejects.toThrow("information response timed out");
        await vi.advanceTimersByTimeAsync(8_000);
        await incomplete;
      }
      lease.release();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sessions).toHaveLength(2);
      expect(router.getSessionRefreshDiagnostics()).toMatchObject({ attempts: 1, failures: 1, successes: 0 });
      expect(sessions[0]!.closed).toBe(proof === "ACK only");
      router.close();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("waits for every original lease at the retry cooldown and adopts only after the final release", async () => {
    const { router, sessions, lease } = await prepareLeaseBlockedReplacement();
    const second = await router.sessionFor(SN);
    await vi.advanceTimersByTimeAsync(15_001);
    expect(router.getSessionRefreshDiagnostics().lastFailure?.originalLeasesAtFinish).toBe(2);
    await router.refreshInformation(SN);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(sessions).toHaveLength(2);
    lease.release();
    lease.release();
    await tick();
    expect(sessions).toHaveLength(2);
    expect(sessions[0]!.closed).toBe(false);
    second.release();
    await tick();
    expect(sessions).toHaveLength(3);
    expect(router.getSessionRefreshDiagnostics()).toMatchObject({ attempts: 2, failures: 1, successes: 1 });
    expect(router.getSessionRefreshDiagnostics().lastAttempt?.originalLeasesAtFinish).toBe(0);
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("requires another complete read when lease-blocked retry proof expires during a long hold", async () => {
    const { router, sessions, lease } = await prepareLeaseBlockedReplacement();
    await vi.advanceTimersByTimeAsync(15_001);
    await router.refreshInformation(SN);
    await vi.advanceTimersByTimeAsync(60_000);
    lease.release();
    await tick();
    expect(sessions).toHaveLength(2);
    expect(sessions[0]!.closed).toBe(false);
    await router.refreshInformation(SN);
    await tick();
    expect(sessions).toHaveLength(3);
    expect(router.getSessionRefreshDiagnostics()).toMatchObject({ attempts: 2, failures: 1, successes: 1 });
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["lease timeout", "candidate closes during lease", "candidate disconnected at adoption"])(
    "retries after a timeout followed by %s",
    async (ending) => {
      const { router, sessions } = setup({
        configure: (session, index) => {
          if (index === 1 || index === 2) session.autoOpen = false;
        },
      });
      await open(router);
      await vi.advanceTimersByTimeAsync(282_001);
      await router.refreshInformation(SN);
      await vi.advanceTimersByTimeAsync(17_999);
      expect(sessions).toHaveLength(3);
      const lease = await router.sessionFor(SN);
      sessions[2]!.open();
      await vi.advanceTimersByTimeAsync(5_000);
      if (ending === "candidate closes during lease") sessions[2]!.close();
      if (ending === "candidate disconnected at adoption") {
        sessions[2]!.isConnected = false;
        lease.release();
        await tick();
      } else await vi.advanceTimersByTimeAsync(10_000);
      expect(sessions.map((session) => session.closed)).toEqual([false, true, true]);
      expect(router.getSessionRefreshDiagnostics().lastFailure).toMatchObject({
        attemptOrdinal: 2,
        informationVerified: true,
        candidateConnected: ending === "lease timeout",
        ...(ending === "candidate disconnected at adoption"
          ? { phase: "adoption", failure: "superseded" }
          : { phase: "idle", failure: "replacement_timeout" }),
      });
      lease.release();
      await vi.advanceTimersByTimeAsync(1);
      await router.refreshInformation(SN);
      await vi.advanceTimersByTimeAsync(29_998);
      expect(sessions).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(sessions).toHaveLength(4);
      expect(router.getSessionRefreshDiagnostics()).toMatchObject({ attempts: 3, failures: 2, successes: 1 });
      expect(sessions[0]!.closed).toBe(true);
      router.close();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["unknown error", "signaling error"])(
    "does not grant an idle retry for a verified candidate that becomes %s",
    async (ending) => {
      const { router, sessions, lease } = await prepareLeaseBlockedReplacement();
      sessions[1]!.emit(
        "error",
        new Error(ending === "signaling error" ? "RTC scall 486 after 0 retries" : "synthetic failure"),
      );
      await vi.advanceTimersByTimeAsync(15_001);
      expect(router.getSessionRefreshDiagnostics().lastFailure).toMatchObject({
        phase: "idle",
        failure: "replacement_timeout",
        informationVerified: true,
        originalLeasesAtFinish: 1,
      });
      lease.release();
      await router.refreshInformation(SN);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sessions).toHaveLength(2);
      expect(sessions[0]!.closed).toBe(false);
      expect(sessions[1]!.closed).toBe(true);
      expect(router.getSessionRefreshDiagnostics()).toMatchObject({ attempts: 1, failures: 1, successes: 0 });
      router.close();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([
    ["missing", false],
    ["changed", false],
    ["changed", true],
  ])("does not adopt or retry after identity is %s (candidate closed: %s)", async (change, closed) => {
    let identity: RtcIdentity | undefined = { authToken: "synthetic", userId: "synthetic-user" };
    const { router, sessions, lease } = await prepareLeaseBlockedReplacement({ identity: () => identity });
    identity = change === "missing" ? undefined : { authToken: "synthetic", userId: "other-synthetic-user" };
    if (closed) sessions[1]!.close();
    lease.release();
    await tick();
    expect(router.getSessionRefreshDiagnostics().lastFailure).toMatchObject({
      phase: "adoption",
      failure: "superseded",
      informationVerified: true,
    });
    identity = { authToken: "synthetic", userId: "synthetic-user" };
    await vi.advanceTimersByTimeAsync(1);
    await router.refreshInformation(SN);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sessions).toHaveLength(2);
    expect(sessions.map((session) => session.closed)).toEqual([false, true]);
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["before timeout", "after timeout"])(
    "does not retry a lease-blocked owner tainted %s and retires it after release",
    async (timing) => {
      const { router, sessions, lease } = await prepareLeaseBlockedReplacement();
      if (timing === "after timeout") {
        await vi.advanceTimersByTimeAsync(15_001);
        await router.refreshInformation(SN);
      }
      sessions[0]!.answer = false;
      const read = expect(router.refreshInformation(SN)).rejects.toThrow("information response timed out");
      await vi.advanceTimersByTimeAsync(8_000);
      await read;
      await vi.advanceTimersByTimeAsync(40_000);
      expect(sessions).toHaveLength(2);
      expect(sessions.map((session) => session.closed)).toEqual([false, true]);
      expect(router.getSessionRefreshDiagnostics()).toMatchObject({ attempts: 1, failures: 1, successes: 0 });
      lease.release();
      expect(sessions[0]!.closed).toBe(true);
      router.close();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["missing", "changed"])(
    "does not grant an idle-timeout retry when identity is %s at failure even if later restored",
    async (change) => {
      const originalIdentity: RtcIdentity = { authToken: "synthetic", userId: "synthetic-user" };
      let identity: RtcIdentity | undefined = originalIdentity;
      const { router, sessions, lease } = await prepareLeaseBlockedReplacement({ identity: () => identity });
      identity = change === "missing" ? undefined : { authToken: "synthetic", userId: "other-synthetic-user" };
      await vi.advanceTimersByTimeAsync(15_001);
      expect(router.getSessionRefreshDiagnostics().lastFailure).toMatchObject({
        phase: "idle",
        failure: "replacement_timeout",
        informationVerified: true,
        originalLeasesAtFinish: 1,
      });
      identity = originalIdentity;
      lease.release();
      await router.refreshInformation(SN);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sessions).toHaveLength(2);
      expect(sessions.map((session) => session.closed)).toEqual([false, true]);
      expect(router.getSessionRefreshDiagnostics()).toMatchObject({ attempts: 1, failures: 1, successes: 0 });
      router.close();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["missing", "changed"])(
    "does not start an idle-timeout retry when identity becomes %s during cooldown",
    async (change) => {
      let identity: RtcIdentity | undefined = { authToken: "synthetic", userId: "synthetic-user" };
      const { router, sessions, lease } = await prepareLeaseBlockedReplacement({ identity: () => identity });
      await vi.advanceTimersByTimeAsync(15_001);
      lease.release();
      await router.refreshInformation(SN);
      identity = change === "missing" ? undefined : { authToken: "synthetic", userId: "other-synthetic-user" };
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sessions).toHaveLength(2);
      expect(sessions.map((session) => session.closed)).toEqual([false, true]);
      expect(router.getSessionRefreshDiagnostics()).toMatchObject({ attempts: 1, failures: 1, successes: 0 });
      router.close();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["router close", "peer close"])(
    "keeps a newer owner and its diagnostics after %s cancels an idle-timeout retry",
    async (ending) => {
      const { router, sessions, lease, onFrame } = await prepareLeaseBlockedReplacement({
        configure: (session, index) => {
          if (index === 2) session.autoOpen = false;
        },
      });
      await vi.advanceTimersByTimeAsync(15_001);
      lease.release();
      await router.refreshInformation(SN);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(sessions).toHaveLength(3);
      if (ending === "router close") router.close();
      else sessions[0]!.close();
      const current = await router.sessionFor(SN);
      await tick();
      expect(current.session).toBe(sessions[3]);
      expect(sessions.slice(0, 3).every((session) => session.closed)).toBe(true);
      const snapshot = router.getSessionRefreshDiagnostics();
      const reads = router.getReadDiagnostics();
      if (ending === "router close") expect(snapshot).toMatchObject({ attempts: 0, failures: 0, successes: 0 });
      else expect(snapshot.lastAttempt?.outcome).toBe("cancelled");
      sessions[2]!.emit("connected");
      const body = Buffer.from('{"params":[]}');
      sessions[2]!.emit("commandData", Buffer.concat([buildPortalHeader(1103, body.length, 0, 0, 0), body]), 3);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sessions).toHaveLength(4);
      expect(sessions[3]!.closed).toBe(false);
      expect(router.getSessionRefreshDiagnostics()).toEqual(snapshot);
      expect(router.getReadDiagnostics()).toEqual(reads);
      expect(onFrame).toHaveBeenCalledTimes(2);
      for (const retired of sessions.slice(0, 3)) expect(retired.eventNames()).toEqual([]);
      current.release();
      router.close();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([486, 408])("retains signaling %s events separately from the eventual connection timeout", async (status) => {
    const { router, sessions } = setup({
      configure: (s, index) => {
        if (index) s.autoOpen = false;
      },
    });
    await open(router);
    await vi.advanceTimersByTimeAsync(270_000);
    sessions[1]!.emit("error", new Error(`RTC scall ${status} after 0 retries`));
    expect(router.getSessionRefreshDiagnostics().failures).toBe(0);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(router.getSessionRefreshDiagnostics().lastFailure).toMatchObject({
      phase: "connect",
      failure: "connect_timeout",
      sessionError: `signaling_${status}`,
      elapsedMs: 12_000,
      candidateConnected: false,
      informationVerified: false,
    });
    expect(sessions[0]!.closed).toBe(false);
    expect(sessions[1]!.closed).toBe(true);
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retains a detached last failure after a later successful generation and clears it on close", async () => {
    const { router, sessions } = setup({
      configure: (s, index) => {
        if (index === 1) s.answer = false;
      },
    });
    await open(router);
    await vi.advanceTimersByTimeAsync(278_000);
    const failed = router.getSessionRefreshDiagnostics().lastFailure;
    expect(failed?.failure).toBe("information_timeout");
    sessions[0]!.close();
    await open(router);
    await vi.advanceTimersByTimeAsync(270_000);
    const snapshot = router.getSessionRefreshDiagnostics();
    expect(snapshot.lastOutcome).toBe("success");
    expect(snapshot.lastFailure).toEqual(failed);
    expect(snapshot.recent.map((entry) => entry.outcome)).toEqual(["failed", "success"]);
    snapshot.recent[0]!.elapsedMs = -1;
    snapshot.recent.length = 0;
    expect(router.getSessionRefreshDiagnostics().recent[0]!.elapsedMs).toBe(8000);
    snapshot.lastFailure!.elapsedMs = -1;
    snapshot.lastAttempt!.elapsedMs = -1;
    expect(router.getSessionRefreshDiagnostics().lastFailure!.elapsedMs).toBe(8000);
    expect(router.getSessionRefreshDiagnostics().lastAttempt!.elapsedMs).toBeGreaterThanOrEqual(0);
    router.close();
    expect(router.getSessionRefreshDiagnostics().lastFailure).toBeNull();
    expect(router.getSessionRefreshDiagnostics().lastAttempt).toBeNull();
    expect(router.getSessionRefreshDiagnostics().recent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels preparation on router close without resurrecting state or diagnostics", async () => {
    const { router, sessions } = setup({
      configure: (s, index) => {
        if (index) s.autoOpen = false;
      },
    });
    await open(router);
    await vi.advanceTimersByTimeAsync(270_000);
    router.close();
    sessions[1]!.open();
    await tick();
    expect(sessions.every((s) => s.closed)).toBe(true);
    expect(router.getSessionRefreshDiagnostics()).toMatchObject({ attempts: 0, successes: 0, failures: 0 });
    expect(router.getReadDiagnostics().exchanges).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not retry after playback recovery cancels candidate information verification", async () => {
    const { router, sessions } = setup({
      configure: (session, index) => {
        if (index === 1) session.answer = false;
      },
    });
    await open(router);
    await vi.advanceTimersByTimeAsync(270_000);
    expect(sessions[1]!.sends).toBe(1);
    Object.assign(sessions[0]!, { attachIngressGuard: vi.fn() });
    const original = Reflect.get(router, "sessions").get(SN);
    await expect(Reflect.get(router, "reconnectPlayback").call(router, SN, original)).resolves.toMatchObject({
      reconnectOutcome: "failed",
    });
    await tick();
    expect(router.getSessionRefreshDiagnostics().lastFailure).toMatchObject({
      phase: "information",
      failure: "cancelled",
    });
    await vi.advanceTimersByTimeAsync(1);
    await router.refreshInformation(SN);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sessions.map((session) => session.closed)).toEqual([false, true]);
    expect(router.getSessionRefreshDiagnostics().attempts).toBe(1);
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not resurrect a primary that closes while the replacement is being prepared", async () => {
    const { router, sessions } = setup({
      configure: (s, index) => {
        if (index === 1) s.autoOpen = false;
      },
    });
    await open(router);
    await vi.advanceTimersByTimeAsync(270_000);
    sessions[0]!.close();
    const lease = await router.sessionFor(SN);
    await tick();
    expect(sessions).toHaveLength(3);
    expect(sessions[1]!.closed).toBe(true);
    expect(lease.session).toBe(sessions[2]);
    expect(router.getSessionRefreshDiagnostics().successes).toBe(0);
    lease.release();
    router.close();
  });

  it("cancels proactive work when an unused primary reaches its idle timeout", async () => {
    const { router, sessions } = setup({ idle: 60_000 });
    await open(router);
    const original = Reflect.get(router, "sessions").get(SN);
    expect(original.refreshDueMonotonicMs).toBe(270_000);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(original.refreshDueMonotonicMs).toBeUndefined();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.closed).toBe(true);
    expect(router.getSessionRefreshDiagnostics().attempts).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    router.close();
  });

  it("retries a silent candidate at age 300 seconds after a fresh read, then verifies it before adoption", async () => {
    const { router, sessions } = setup({
      configure: (s, i) => {
        if (i === 1) s.autoOpen = false;
      },
    });
    await open(router);
    await vi.advanceTimersByTimeAsync(282_001);
    await router.refreshInformation(SN);
    await vi.advanceTimersByTimeAsync(17_998);
    expect(sessions).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sessions).toHaveLength(3);
    expect(sessions[0]!.closed).toBe(true);
    expect(sessions[1]!.closed).toBe(true);
    expect(sessions[2]!.closed).toBe(false);
    expect(sessions.map((s) => s.sends)).toEqual([1, 0, 1]);
    expect(sessions[2]!.options.maxCallRetries).toBe(0);
    expect(router.getSessionRefreshDiagnostics()).toMatchObject({ attempts: 2, failures: 1, successes: 1 });
    expect(router.getSessionRefreshDiagnostics().lastAttempt?.startedAtMs).toBe(300_000);
    expect(router.getSessionRefreshDiagnostics().lastFailure?.failure).toBe("connect_timeout");
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits at least fifteen seconds after sequential all and relay connection timeouts", async () => {
    const { router, sessions } = setup({
      icePolicy: "all",
      configure: (s, i) => {
        if (i === 1 || i === 2) s.autoOpen = false;
      },
    });
    await open(router);
    await vi.advanceTimersByTimeAsync(282_000);
    expect(sessions.map((s) => s.options.peer?.icePolicy)).toEqual(["all", "all", "relay"]);
    expect(sessions.filter((s) => !s.closed)).toEqual([sessions[0], sessions[2]]);
    await vi.advanceTimersByTimeAsync(12_001);
    await router.refreshInformation(SN);
    await vi.advanceTimersByTimeAsync(14_998);
    expect(sessions).toHaveLength(3);
    expect(sessions.filter((s) => !s.closed)).toEqual([sessions[0]]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sessions).toHaveLength(4);
    expect(sessions.filter((s) => !s.closed)).toEqual([sessions[3]]);
    expect(router.getSessionRefreshDiagnostics().lastAttempt).toMatchObject({
      startedAtMs: 309_000,
      outcome: "success",
    });
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not use a successful read from before the failed candidate as retry health", async () => {
    const { router, sessions } = setup({
      configure: (s, i) => {
        if (i) s.autoOpen = false;
      },
    });
    await open(router);
    await vi.advanceTimersByTimeAsync(275_000);
    await router.refreshInformation(SN);
    await vi.advanceTimersByTimeAsync(100_000);
    const lease = await router.sessionFor(SN);
    lease.release();
    await tick();
    expect(sessions).toHaveLength(2);
    expect(sessions[0]!.closed).toBe(false);
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not qualify a read begun before failure even if its response arrives afterward", async () => {
    const { router, sessions } = setup({
      configure: (s, i) => {
        if (i) s.autoOpen = false;
      },
    });
    await open(router);
    await vi.advanceTimersByTimeAsync(281_000);
    sessions[0]!.answer = false;
    const read = router.refreshInformation(SN);
    await vi.advanceTimersByTimeAsync(2_000);
    sessions[0]!.emit(
      "commandData",
      Buffer.concat([buildPortalHeader(1103, 4, 255, sessions[0]!.lastSegment, 1), Buffer.alloc(4)]),
      1,
    );
    const body = Buffer.from('{"params":[]}');
    sessions[0]!.emit("commandData", Buffer.concat([buildPortalHeader(1103, body.length, 0, 0, 0), body]), 3);
    await read;
    await vi.advanceTimersByTimeAsync(40_000);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]!.closed).toBe(false);
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("requires a complete retained read rather than ACK alone", async () => {
    const { router, sessions } = setup({
      configure: (s, i) => {
        if (i) s.autoOpen = false;
      },
    });
    await open(router);
    await vi.advanceTimersByTimeAsync(282_001);
    sessions[0]!.ackOnly = true;
    const read = expect(router.refreshInformation(SN)).rejects.toThrow("information response timed out");
    await vi.advanceTimersByTimeAsync(8_000);
    await read;
    await vi.advanceTimersByTimeAsync(40_000);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]!.closed).toBe(true);
    expect(router.getSessionRefreshDiagnostics().attempts).toBe(1);
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("caps proactive attempts at nine before cutoff and keeps the original readable", async () => {
    const { router, sessions } = setup({
      configure: (s, i) => {
        if (i) s.autoOpen = false;
      },
    });
    await open(router);
    await vi.advanceTimersByTimeAsync(282_001);
    for (let attempt = 1; attempt <= 9; attempt++) {
      expect(sessions).toHaveLength(attempt + 1);
      expect(sessions.filter((s) => !s.closed)).toEqual([sessions[0]]);
      await router.refreshInformation(SN);
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(Date.now()).toBe(552_001);
    expect(sessions).toHaveLength(10);
    await router.refreshInformation(SN);
    expect(sessions[0]!.closed).toBe(false);
    expect(sessions[0]!.sends).toBe(10);
    expect(router.getSessionRefreshDiagnostics()).toMatchObject({ attempts: 9, failures: 9, successes: 0 });
    expect(router.getSessionRefreshDiagnostics().lastFailure).toMatchObject({
      attemptOrdinal: 9,
      originalSessionAgeMs: 510_000,
      retryProofStartedAtMs: 492_001,
      retryProofFinishedAtMs: 492_001,
    });
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["due at cutoff", "lease held past cutoff"])("does not start a retry when %s", async (scenario) => {
    const { router, sessions } = setup({
      refreshMs: scenario === "due at cutoff" ? 530_000 : 510_000,
      configure: (s, i) => {
        if (i) s.autoOpen = false;
      },
    });
    await open(router);
    await vi.advanceTimersByTimeAsync(scenario === "due at cutoff" ? 542_001 : 522_001);
    await router.refreshInformation(SN);
    const lease = scenario === "lease held past cutoff" ? await router.sessionFor(SN) : undefined;
    await vi.advanceTimersByTimeAsync(560_000 - Date.now());
    expect(sessions).toHaveLength(2);
    if (lease) {
      expect(router.getSessionRefreshDiagnostics().deferred).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      lease.release();
    }
    await router.refreshInformation(SN);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sessions).toHaveLength(2);
    expect(sessions.filter((s) => !s.closed)).toEqual([sessions[0]]);
    expect(router.getSessionRefreshDiagnostics()).toMatchObject({ attempts: 1, failures: 1 });
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [-90_000, 520_000, true],
    [90_000, 520_000, true],
    [-90_000, 530_000, false],
    [90_000, 530_000, false],
  ])("uses elapsed time for retry and cutoff after a %s ms wall-clock step", async (wallStep, refreshMs, retries) => {
    const { router, sessions } = busySetup(["connect_timeout", "success"], { refreshMs });
    await open(router);
    await vi.advanceTimersByTimeAsync(refreshMs + 12_001);
    vi.setSystemTime(Date.now() + wallStep);
    vi.mocked(performance.now).mockImplementation(() => Date.now() - wallStep);
    expect(Date.now() - performance.now()).toBe(wallStep);
    await router.refreshInformation(SN);
    await vi.advanceTimersByTimeAsync(17_998);
    expect(sessions).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(performance.now()).toBe(refreshMs + 30_000);
    expect(sessions).toHaveLength(retries ? 3 : 2);
    expect(router.getSessionRefreshDiagnostics().successes).toBe(retries ? 1 : 0);
    expect(router.getSessionRefreshDiagnostics().lastSessionAgeMs).toBe(refreshMs + (retries ? 30_000 : 0));
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["signaling_408", "session_closed", "connect_timeout", "information_timeout"])(
    "keeps retrying after a second-attempt %s",
    async (failure) => {
      const { router, sessions } = busySetup(["connect_timeout", failure, "success"]);
      await open(router);
      await vi.advanceTimersByTimeAsync(282_001);
      await router.refreshInformation(SN);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(router.getSessionRefreshDiagnostics().lastFailure).toMatchObject({ attemptOrdinal: 2, failure });
      expect(sessions.filter((s) => !s.closed)).toEqual([sessions[0]]);
      await router.refreshInformation(SN);
      await vi.advanceTimersByTimeAsync(17_998);
      expect(sessions).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(router.getSessionRefreshDiagnostics().lastAttempt).toMatchObject({
        attemptOrdinal: 3,
        startedAtMs: 330_000,
        outcome: "success",
      });
      router.close();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("bounds completed renewal history without changing renewal scheduling", async () => {
    const { router, sessions } = setup();
    await open(router);
    await vi.advanceTimersByTimeAsync(270_000 * 35);
    const snapshot = router.getSessionRefreshDiagnostics();
    expect(snapshot.attempts).toBe(35);
    expect(snapshot.successes).toBe(35);
    expect(snapshot.recent).toHaveLength(32);
    expect(snapshot.evicted).toBe(3);
    expect(snapshot.recent[0]!.startedAtMs).toBe(270_000 * 4);
    expect(snapshot.recent.at(-1)!.startedAtMs).toBe(270_000 * 35);
    expect(sessions).toHaveLength(36);
    router.close();
    expect(router.getSessionRefreshDiagnostics().recent).toEqual([]);
    expect(router.getSessionRefreshDiagnostics().evicted).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rechecks read freshness after a long lease and waits for another complete read", async () => {
    const { router, sessions } = setup({
      configure: (s, i) => {
        if (i === 1) s.autoOpen = false;
      },
    });
    await open(router);
    await vi.advanceTimersByTimeAsync(282_001);
    await router.refreshInformation(SN);
    const lease = await router.sessionFor(SN);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sessions).toHaveLength(2);
    lease.release();
    await tick();
    expect(sessions).toHaveLength(2);
    await router.refreshInformation(SN);
    await tick();
    expect(sessions).toHaveLength(3);
    expect(router.getSessionRefreshDiagnostics().successes).toBe(1);
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels a scheduled retry when an intervening information failure taints the retained generation", async () => {
    const { router, sessions } = setup({
      configure: (s, i) => {
        if (i) s.autoOpen = false;
      },
    });
    await open(router);
    await vi.advanceTimersByTimeAsync(282_001);
    await router.refreshInformation(SN);
    sessions[0]!.answer = false;
    const read = expect(router.refreshInformation(SN)).rejects.toThrow("information response timed out");
    await vi.advanceTimersByTimeAsync(8_000);
    await read;
    await vi.advanceTimersByTimeAsync(40_000);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]!.closed).toBe(true);
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["close", "peer closure"])(
    "cancels the pending cooldown on %s without creating another session",
    async (ending) => {
      const { router, sessions } = setup({
        configure: (s, i) => {
          if (i) s.autoOpen = false;
        },
      });
      await open(router);
      await vi.advanceTimersByTimeAsync(282_001);
      await router.refreshInformation(SN);
      if (ending === "close") router.close();
      else sessions[0]!.close();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sessions).toHaveLength(2);
      expect(sessions.every((s) => s.closed)).toBe(true);
      router.close();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("does not let a late retry overwrite a newer command owner", async () => {
    const { router, sessions } = setup({
      configure: (s, i) => {
        if (i === 1 || i === 2) s.autoOpen = false;
      },
    });
    await open(router);
    await vi.advanceTimersByTimeAsync(282_001);
    await router.refreshInformation(SN);
    await vi.advanceTimersByTimeAsync(17_999);
    expect(sessions).toHaveLength(3);
    sessions[0]!.close();
    const lease = await router.sessionFor(SN);
    sessions[2]!.open();
    await tick();
    expect(lease.session).toBe(sessions[3]);
    expect(sessions[3]!.closed).toBe(false);
    expect(sessions[2]!.closed).toBe(true);
    lease.release();
    expect(router.getSessionRefreshDiagnostics().successes).toBe(0);
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries successive opaque failures and clean timeouts until verified adoption", async () => {
    const { router, sessions } = setup({
      configure: (s, i) => {
        if (i === 2) s.autoOpen = false;
        if (i === 1 || i === 3)
          s.connect = async () => {
            await new Promise<void>((resolve) => setTimeout(resolve, 10_000));
            throw new Error("synthetic unknown failure");
          };
      },
    });
    await open(router);
    await vi.advanceTimersByTimeAsync(280_001);
    expect(router.getSessionRefreshDiagnostics().lastFailure).toMatchObject({
      phase: "connect",
      failure: "other",
      candidateConnected: false,
    });
    await router.refreshInformation(SN);
    await vi.advanceTimersByTimeAsync(19_998);
    expect(sessions).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sessions).toHaveLength(3);
    expect(sessions.filter((s) => !s.closed)).toEqual([sessions[0], sessions[2]]);
    await router.refreshInformation(SN);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sessions).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    await router.refreshInformation(SN);
    await tick();
    expect(sessions).toHaveLength(4);
    expect(sessions.filter((s) => !s.closed)).toEqual([sessions[0], sessions[3]]);
    await vi.advanceTimersByTimeAsync(10_001);
    await router.refreshInformation(SN);
    await vi.advanceTimersByTimeAsync(19_998);
    expect(sessions).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(sessions).toHaveLength(5);
    expect(sessions.filter((s) => !s.closed)).toEqual([sessions[4]]);
    expect(sessions.map((s) => s.sends)).toEqual([4, 0, 0, 0, 1]);
    const diagnostics = router.getSessionRefreshDiagnostics();
    expect(diagnostics).toMatchObject({ attempts: 4, failures: 3, successes: 1 });
    expect(diagnostics.recent.map((row) => [row.attemptOrdinal, row.originalSessionAgeMs, row.failure])).toEqual([
      [1, 270_000, "other"],
      [2, 300_000, "connect_timeout"],
      [3, 330_001, "other"],
      [4, 360_001, null],
    ]);
    router.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});
