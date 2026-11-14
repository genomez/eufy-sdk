import type { Command, CommandSink } from "../core/contracts.js";

/** Deferred composite builders retain their parameter owner without adding wire fields. */
const prepared = new WeakMap<Command, (sink: CommandSink, acknowledged: () => boolean) => Promise<void>>();

/** Dispatch a composite inside its parameter queue, or an ordinary command directly. */
export function dispatchParameterCommand(
  command: Command,
  sink: CommandSink,
  acknowledged: () => boolean = () => true,
): Promise<void> {
  return prepared.get(command)?.(sink, acknowledged) ?? sink.dispatch(command);
}

/** Per-device acknowledged composition state; observed properties remain untouched. */
export class ParameterWrites {
  private readonly tails = new Map<number, Promise<void>>();
  private readonly values = new Map<number, unknown>();
  private readonly revisions = new Map<number, number>();

  /** A device report supersedes any acknowledged overlay, including an in-flight write's result. */
  observe(param: number, value: unknown): void {
    if (!this.revisions.has(param)) return;
    this.values.set(param, value);
    this.revisions.set(param, (this.revisions.get(param) ?? 0) + 1);
  }

  /** Discard acknowledged state across an identity or connection lifecycle boundary. */
  reset(): void {
    for (const [param, revision] of this.revisions) this.revisions.set(param, revision + 1);
    this.values.clear();
  }

  /** Build now for admission, then rebuild only after prior writes have settled. */
  command(param: number, read: () => unknown, build: (raw: unknown) => Command): Command {
    if (!this.revisions.has(param)) this.revisions.set(param, 0);
    const current = () => (this.values.has(param) ? this.values.get(param) : read());
    const command = build(current());
    prepared.set(command, (sink, acknowledged) => {
      const work = (this.tails.get(param) ?? Promise.resolve())
        .catch(() => {})
        .then(async () => {
          const revision = this.revisions.get(param) ?? 0;
          const next = build(current());
          await sink.dispatch(next);
          if (!acknowledged() || (this.revisions.get(param) ?? 0) !== revision) return;
          if (next.kind === "set-payload") this.values.set(param, structuredClone(next.payload));
          else if (next.kind === "raw-text") this.values.set(param, next.text);
        });
      this.tails.set(param, work);
      void work
        .finally(() => {
          if (this.tails.get(param) === work) this.tails.delete(param);
        })
        .catch(() => {});
      return work;
    });
    return command;
  }
}
