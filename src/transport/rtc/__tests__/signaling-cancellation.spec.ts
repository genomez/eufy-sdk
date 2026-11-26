import { afterEach, describe, expect, it, vi } from "vitest";
import { RtcSignalingClient, type RtcSignalingOptions, type SignalingSocketEvent } from "../signaling.js";

const identity = {
  authToken: "",
  userId: "account",
  adminUserId: "member",
  stationSn: "station",
  country: "US",
  shard: "us-pr",
} as const;

function abortable(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

afterEach(() => vi.useRealTimers());

const privateText = "synthetic-private-marker";

describe("finite sign-request results", () => {
  it.each([
    { status: 429, body: { code: 19, msg: privateText }, kind: "http_status", code: 19 },
    { status: 200, body: { code: -19, msg: privateText }, kind: "api_code", code: -19 },
    { status: 200, body: { code: 1_000_000 }, kind: "api_code", code: 1_000_000 },
    { status: 200, body: { code: 1_000_001 }, kind: "api_code", code: null },
    { status: 200, body: { code: -1_000_001 }, kind: "api_code", code: null },
    { status: 200, body: { code: 0 }, kind: "invalid_body", code: 0 },
    { status: 200, body: null, kind: "invalid_body", code: null },
    { status: 200, body: { code: privateText, data: privateText }, kind: "invalid_body", code: null },
  ])("keeps finite response values ($kind, $status, $code)", async ({ status, body, kind, code }) => {
    const client = new RtcSignalingClient({ ...identity, fetch: async () => Response.json(body, { status }) });
    await expect(client.fetchSign()).rejects.toBeInstanceOf(Error);
    const result = client.boundaryDiagnostics.snapshot(null, null).sign;
    expect(result).toMatchObject({
      errorClass: kind,
      httpStatus: status,
      apiCode: code,
      signBodyValid: false,
      causeCode: null,
    });
    expect(JSON.stringify(result)).not.toContain(privateText);
  });

  it("retains status and elapsed time for a usable sign without retaining the sign", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const client = new RtcSignalingClient({
      ...identity,
      fetch: async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 17));
        return Response.json({ code: 0, data: privateText });
      },
    });
    const pending = client.fetchSign();
    await vi.advanceTimersByTimeAsync(17);
    expect(await pending).toBe(privateText);
    expect(client.boundaryDiagnostics.snapshot(null, null).sign).toEqual({
      errorClass: null,
      httpStatus: 200,
      apiCode: 0,
      signBodyValid: true,
      causeCode: null,
      durationMs: 17,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["UND_ERR_CONNECT_TIMEOUT", "UND_ERR_CONNECT_TIMEOUT"],
    ["UND_ERR_SOCKET", "UND_ERR_SOCKET"],
    ["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT"],
    ["UND_ERR_BODY_TIMEOUT", "UND_ERR_BODY_TIMEOUT"],
    ["ECONNRESET", "ECONNRESET"],
    ["ECONNREFUSED", "ECONNREFUSED"],
    ["ETIMEDOUT", "ETIMEDOUT"],
    ["ENOTFOUND", "ENOTFOUND"],
    ["EAI_AGAIN", "EAI_AGAIN"],
    ["ENETUNREACH", "ENETUNREACH"],
    ["EHOSTUNREACH", "EHOSTUNREACH"],
    ["CERT_HAS_EXPIRED", "tls"],
    ["ERR_TLS_CERT_ALTNAME_INVALID", "tls"],
    ["SELF_SIGNED_CERT_IN_CHAIN", "tls"],
    [privateText, "other"],
  ])("classifies the nested cause code %s", async (code, causeCode) => {
    const error = new TypeError(privateText, { cause: Object.assign(new Error(privateText), { code }) });
    const client = new RtcSignalingClient({
      ...identity,
      fetch: async () => {
        throw error;
      },
    });
    await expect(client.fetchSign()).rejects.toBe(error);
    const result = client.boundaryDiagnostics.snapshot(null, null).sign;
    expect(result).toMatchObject({
      errorClass: "fetch_network",
      httpStatus: null,
      signBodyValid: null,
      causeCode,
    });
    expect(JSON.stringify(result)).not.toContain(privateText);
  });

  it("retains a body-stream cause without changing the sign rejection", async () => {
    const fetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new TypeError(privateText, { cause: { code: "UND_ERR_SOCKET" } });
      },
    })) as unknown as typeof globalThis.fetch;
    const client = new RtcSignalingClient({ ...identity, fetch });
    await expect(client.fetchSign()).rejects.toThrow(/RTC sign refused/);
    expect(client.boundaryDiagnostics.snapshot(null, null).sign).toMatchObject({
      errorClass: "fetch_network",
      httpStatus: 200,
      signBodyValid: false,
      causeCode: "UND_ERR_SOCKET",
    });
  });

  it("keeps unclassified throws unknown", async () => {
    const error = new Error(privateText);
    const client = new RtcSignalingClient({
      ...identity,
      fetch: async () => {
        throw error;
      },
    });
    await expect(client.fetchSign()).rejects.toBe(error);
    expect(client.boundaryDiagnostics.snapshot(null, null).sign).toMatchObject({ errorClass: "unknown" });
  });
});

describe("RTC signaling cancellation", () => {
  it("preserves a synchronous socket creation rejection and sanitizes its cause", async () => {
    const error = Object.assign(new Error(privateText), { code: "ECONNREFUSED" });
    const client = new RtcSignalingClient({
      ...identity,
      fetch: async () => Response.json({ code: 0, data: privateText }),
      createSocket: () => {
        throw error;
      },
    });
    await expect(client.connect()).rejects.toBe(error);
    expect(client.boundaryDiagnostics.snapshot(null, null).webSocket).toEqual({
      errorClass: "socket_create",
      causeCode: "ECONNREFUSED",
      afterConnectDeadline: false,
      closeCode: null,
      wasClean: null,
    });
  });

  it.each([false, true])("close aborts the pending request or response body (body=%s)", async (body) => {
    let received: AbortSignal | undefined;
    const reading = Promise.withResolvers<void>();
    const fetchImpl = vi.fn(async (_url, init) => {
      received = init.signal;
      if (!body) {
        reading.resolve();
        return abortable(received!);
      }
      return {
        ok: true,
        status: 200,
        json: () => {
          reading.resolve();
          return abortable(received!);
        },
      };
    }) as unknown as typeof fetch;
    const client = new RtcSignalingClient({ ...identity, fetch: fetchImpl });
    const pending = client.fetchSign();
    const rejected = expect(pending).rejects.toThrow(/closed/);
    await reading.promise;
    client.close();
    expect(received?.aborted).toBe(true);
    await rejected;
    expect(client.boundaryDiagnostics.snapshot(null, null).sign).toMatchObject({ errorClass: "local_cancel" });
  });

  it("aborts the sign request at its deadline and clears its timer", async () => {
    vi.useFakeTimers();
    let received: AbortSignal | undefined;
    const client = new RtcSignalingClient({
      ...identity,
      signTimeoutMs: 25,
      fetch: vi.fn(async (_url, init) => {
        received = init?.signal ?? undefined;
        return abortable(received!);
      }) as typeof fetch,
    } as RtcSignalingOptions);
    const pending = client.fetchSign();
    const rejected = expect(pending).rejects.toThrow(/timeout/);
    await vi.advanceTimersByTimeAsync(25);
    expect(received?.aborted).toBe(true);
    await rejected;
    expect(client.boundaryDiagnostics.snapshot(null, null).sign).toMatchObject({ errorClass: "local_timer" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["local_cancel", "local_timer"] as const)(
    "settles a pending socket on %s and ignores a late open",
    async (errorClass) => {
      vi.useFakeTimers();
      const handlers = new Map<string, (ev: SignalingSocketEvent) => void>();
      const socket = {
        readyState: 1,
        close: vi.fn(),
        send: vi.fn(),
        addEventListener: (name: string, fn: (ev: SignalingSocketEvent) => void) => {
          handlers.set(name, fn);
        },
      };
      const client = new RtcSignalingClient({
        ...identity,
        connectTimeoutMs: 25,
        fetch: vi.fn(async () => ({
          ok: true,
          status: 200,
          json: async () => ({ code: 0, data: "synthetic" }),
        })) as unknown as typeof fetch,
        createSocket: () => socket,
      });
      await client.fetchSign();
      const pending = client.connect();
      const rejected = expect(pending).rejects.toThrow(errorClass === "local_cancel" ? /closed/ : /timeout/);
      if (errorClass === "local_cancel") client.close();
      else await vi.advanceTimersByTimeAsync(25);
      await rejected;
      expect(() => handlers.get("open")?.({})).not.toThrow();
      expect(socket.send).not.toHaveBeenCalled();
      expect(client.boundaryDiagnostics.snapshot(null, null).webSocket).toMatchObject({
        errorClass,
        afterConnectDeadline: false,
      });
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
