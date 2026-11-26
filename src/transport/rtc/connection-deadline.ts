/** Exact errors created by the local connection deadline, without retaining a session. */
const deadlines = new WeakSet<Error>();

/** Record a local deadline without retaining or exposing the station identity. */
export function connectionDeadline(_station: string, timeoutMs: number): Error {
  const error = new Error(`rtc: session did not come up within ${timeoutMs}ms`);
  deadlines.add(error);
  return error;
}

export interface OfferWaitEvidence {
  waitMs: number;
  remoteCandidatesReceived: boolean;
}

export class OfferWaitTimeout extends Error {
  constructor(readonly evidence: OfferWaitEvidence) {
    super(`rtc: remote offer did not arrive within ${evidence.waitMs}ms`);
    deadlines.add(this);
  }
}

/** A failed read can consume its exact deadline once; matching text is insufficient. */
export function consumeConnectionDeadline(error: unknown): boolean {
  return error instanceof Error && deadlines.delete(error);
}
