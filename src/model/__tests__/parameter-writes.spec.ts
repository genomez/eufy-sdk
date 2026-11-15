import { afterEach, expect, it, vi } from "vitest";
import type { Command, CommandSink } from "../../core/contracts.js";
import { ParameterWrites, dispatchParameterCommand } from "../parameter-writes.js";
import { configObject } from "../capabilities/config-value.js";

function fixture() {
  const writes = new ParameterWrites();
  let report: Record<string, unknown> = {
    brightness: 50,
    time: 30,
    enable: 1,
    mode: 1,
    schedule: [],
    mode_0: { quality: 3, other: true },
  };
  const sent: Command[] = [];
  let release!: () => void;
  const sink: CommandSink = {
    dispatch: vi.fn(async (command) => {
      sent.push(command);
    }),
  };
  const send = (patch: Record<string, unknown>, param = 1422, acknowledged = () => true) => {
    const command = writes.command(
      param,
      () => report,
      (raw) => ({ kind: "set-payload", cmd: param, channel: 2, payload: { ...configObject(raw), ...patch } }),
      Object.keys(patch),
    );
    return dispatchParameterCommand(command, sink, acknowledged);
  };
  const block = () => {
    vi.mocked(sink.dispatch).mockImplementationOnce(async (command) => {
      sent.push(command);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
  };
  return {
    writes,
    sent,
    send,
    block,
    release: () => release(),
    observe: (patch: Record<string, unknown>) => {
      report = { ...report, ...patch };
      writes.observe(1422, report);
    },
  };
}
afterEach(() => vi.useRealTimers());

it("coalesces a slider burst behind one in-flight write to the latest field value", async () => {
  const f = fixture();
  f.block();
  const first = f.send({ brightness: 60 });
  const outcomes = Array.from({ length: 100 }, (_, i) => f.send({ brightness: i + 1 }).catch((e: unknown) => e));
  const duration = f.send({ time: 45 });
  expect(f.sent).toHaveLength(1);
  f.release();
  await first;
  const results = await Promise.all(outcomes);
  await duration;
  expect(results.filter((value) => value instanceof Error)).toHaveLength(99);
  expect(f.sent).toHaveLength(3);
  expect(f.sent[1]).toMatchObject({ payload: { brightness: 100 } });
  expect(f.sent[2]).toMatchObject({ payload: { brightness: 100, time: 45 } });
});

it("removes only overlapping fields from an unsent multi-field intent", async () => {
  const f = fixture();
  f.block();
  const first = f.send({ brightness: 60 });
  const older = f.send({ brightness: 70, time: 45 });
  const latest = f.send({ brightness: 80 });
  f.release();
  await Promise.all([first, older, latest]);
  expect(f.sent[1]).toMatchObject({ payload: { brightness: 60, time: 45 } });
  expect(f.sent[2]).toMatchObject({ payload: { brightness: 80, time: 45 } });
});

it("bounds unsent depth and expires queued work without sending it", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.block();
  const first = f.send({ brightness: 60 });
  const queued = Array.from({ length: 32 }, (_, i) => f.send({ [`field${i}`]: i }).catch((e: unknown) => e));
  await expect(f.send({ overflow: true })).rejects.toThrow(/queue is full/);
  await vi.advanceTimersByTimeAsync(60000);
  for (const result of await Promise.all(queued))
    expect(result).toMatchObject({ message: "Composite write expired before send" });
  f.release();
  await first;
  expect(f.sent).toHaveLength(1);
});

it("a blocked parameter leaves other parameters usable and reset rejects its queued work", async () => {
  const f = fixture();
  f.block();
  const first = f.send({ brightness: 60 });
  const queued = f.send({ time: 45 }).catch((e: unknown) => e);
  await f.send({ schedule: [{ start: "20:00" }] }, 1421);
  f.writes.reset();
  expect(await queued).toMatchObject({ message: "Composite write owner changed" });
  f.release();
  await first;
  await f.send({ time: 50 });
  expect(f.sent.at(-1)).toMatchObject({ payload: { brightness: 50, time: 50 } });
});

it("retires confirmed fields permanently while preserving other pending fields", async () => {
  const f = fixture();
  await f.send({ brightness: 70 });
  await f.send({ time: 45 });
  f.observe({ brightness: 70 });
  f.observe({ brightness: 50 });
  await f.send({ mode: 2 });
  expect(f.sent.at(-1)).toMatchObject({ payload: { brightness: 50, time: 45, mode: 2 } });
});

it("failed acknowledgements do not advance overlays", async () => {
  const f = fixture();
  await f.send({ brightness: 70 }, 1422, () => false);
  await f.send({ time: 45 });
  expect(f.sent.at(-1)).toMatchObject({ payload: { brightness: 50, time: 45 } });
});

it("nested quality and schedule arrays use independent atomic baselines", async () => {
  const writes = new ParameterWrites();
  let report = { mode_0: { quality: 3, other: true }, schedule: [{ start: "18:00" }] };
  const sent: Command[] = [];
  const sink = {
    dispatch: async (command: Command) => {
      sent.push(command);
    },
  };
  const send = (quality: number) =>
    dispatchParameterCommand(
      writes.command(
        2731,
        () => report,
        (raw) => {
          const cfg = configObject(raw)!;
          return {
            kind: "raw-text",
            cmd: 2731,
            channel: 2,
            text: Buffer.from(JSON.stringify({ ...cfg, mode_0: { ...(cfg.mode_0 as object), quality } })).toString(
              "base64",
            ),
          };
        },
        ["mode_0.quality"],
      ),
      sink,
    );
  await send(2);
  report = { mode_0: { quality: 3, other: false }, schedule: [{ start: "20:00" }] };
  await send(1);
  expect(
    configObject(
      sent.at(-1)!.kind === "raw-text" ? (sent.at(-1) as Extract<Command, { kind: "raw-text" }>).text : undefined,
    ),
  ).toEqual({ mode_0: { quality: 1, other: false }, schedule: [{ start: "20:00" }] });
});
