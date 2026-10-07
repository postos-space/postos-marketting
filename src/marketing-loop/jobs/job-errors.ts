/**
 * Job outcomes the marketing processor handles specially. Anything else is a
 * retryable failure (SQS redelivers it, then the DLQ takes it).
 */

/** Not now: re-queue the same job to run at `notBefore` (in ≤15-minute hops). */
export class DeferJobError extends Error {
  constructor(
    readonly notBefore: Date,
    reason: string,
  ) {
    super(`Deferred until ${notBefore.toISOString()}: ${reason}`);
    this.name = 'DeferJobError';
  }
}

/** Stage 1 had nothing to plan from. Retryable: a later attempt may fare better. */
export class PlanningAbortedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'PlanningAbortedError';
  }
}
