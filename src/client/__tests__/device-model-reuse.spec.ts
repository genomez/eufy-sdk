import { describe, expect, it, vi } from "vitest";
import type { CommandContext } from "../../model/types.js";
import type { DeviceRegistry } from "../device-registry.js";
import { EufyMega } from "../eufy-mega.js";

const target = "fixture";
const reuse = { reuseModel: true };

function fixture() {
  const eufy = new EufyMega({ email: "fixture", password: "fixture", autoRealtime: false });
  const runtime = eufy as unknown as {
    registry: Pick<DeviceRegistry, "record">;
    commandContext: () => Promise<CommandContext>;
    realtimeEpoch: number;
  };
  const account = { userId: "first", authToken: "fixture" };
  vi.spyOn(eufy.api, "auth", "get").mockReturnValue(account);
  const record = {
    model: "T8114",
    params: { 1101: "88" },
    dpParams: { 1101: "89" },
    paramUpdatedAt: { 1101: 10 },
  };
  const context = { codec: "camera", channel: 0, paramIds: new Set([1101]) } satisfies CommandContext;
  const readRecord = vi.spyOn(runtime.registry, "record").mockImplementation(async () => structuredClone(record));
  const readContext = vi.spyOn(runtime, "commandContext").mockImplementation(async () => structuredClone(context));
  return { eufy, account, record, context, runtime, readRecord, readContext };
}

describe("getDevice model reuse", () => {
  it("reuses a matching live model after fresh reads and renews its property timestamps", async () => {
    const { eufy, readRecord, readContext } = fixture();
    const original = await eufy.getDevice(target, reuse);
    const refreshed = vi.spyOn(original, "markPropertiesRefreshed");

    expect(await eufy.getDevice(target, reuse)).toBe(original);
    expect(readRecord).toHaveBeenCalledTimes(2);
    expect(readContext).toHaveBeenCalledTimes(2);
    expect(refreshed).toHaveBeenCalledOnce();
  });

  it.each([
    ["cloud params", (state) => (state.record.params[1101] = "90")],
    ["realtime params", (state) => (state.record.dpParams[1101] = "90")],
    ["cloud parameter timestamps", (state) => state.record.paramUpdatedAt[1101]++],
    ["command context", (state) => state.context.channel++],
    ["runtime epoch", (state) => state.runtime.realtimeEpoch++],
    ["account", (state) => (state.account.userId = "second")],
  ] satisfies [string, (state: ReturnType<typeof fixture>) => unknown][])(
    "rebuilds when %s changes",
    async (_label, change) => {
      const state = fixture();
      const original = await state.eufy.getDevice(target, reuse);
      change(state);

      const replacement = await state.eufy.getDevice(target, reuse);
      expect(replacement).not.toBe(original);
      expect(await state.eufy.getDevice(target, reuse)).toBe(replacement);
    },
  );

  it("rebuilds when the live model's revision advances independently of the record", async () => {
    const { eufy } = fixture();
    const original = await eufy.getDevice(target, reuse);
    original.applyParams({ 1101: "91" });
    expect(original.getProperty("battery")?.value).toBe(91);

    const replacement = await eufy.getDevice(target, reuse);
    expect(replacement).not.toBe(original);
    expect(replacement.getProperty("battery")?.value).toBe(89);
  });

  it("builds fresh by default and refuses reuse once a newer non-reuse model owns live state", async () => {
    const { eufy } = fixture();
    const original = await eufy.getDevice(target, reuse);
    const fresh = await eufy.getDevice(target);
    expect(fresh).not.toBe(original);

    const replacement = await eufy.getDevice(target, reuse);
    expect(replacement).not.toBe(original);
    expect(replacement).not.toBe(fresh);
    expect(await eufy.getDevice(target, reuse)).toBe(replacement);
  });
});
