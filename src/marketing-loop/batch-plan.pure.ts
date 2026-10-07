import { BATCH_PLAN_TTL_MS, MAX_PLAN_REJECTS, STAGE1_REUSE_MS } from './marketing.constants.js';

/**
 * BatchPlan lifecycle (build plan §7.2). Only AWAITING_APPROVAL moves; every
 * other state is final.
 */

export const BATCH_PLAN_STATUSES = [
  'AWAITING_APPROVAL',
  'APPROVED',
  'REJECTED',
  'CLOSED',
  'EXPIRED',
  'SUPERSEDED',
] as const;
export type BatchPlanStatus = (typeof BATCH_PLAN_STATUSES)[number];

export type BatchPlanEvent = 'APPROVE' | 'REJECT' | 'EXPIRE' | 'SUPERSEDE';

export class IllegalPlanTransitionError extends Error {
  constructor(
    readonly from: BatchPlanStatus,
    readonly event: BatchPlanEvent,
  ) {
    super(`BatchPlan cannot ${event.toLowerCase()} from ${from}`);
    this.name = 'IllegalPlanTransitionError';
  }
}

/**
 * The third rejection closes the chain instead of re-planning: by then the
 * goals need restating in chat, not another guess.
 */
export function nextPlanStatus(
  from: BatchPlanStatus,
  event: BatchPlanEvent,
  rejectCount = 0,
): BatchPlanStatus {
  if (from !== 'AWAITING_APPROVAL') throw new IllegalPlanTransitionError(from, event);
  switch (event) {
    case 'APPROVE':
      return 'APPROVED';
    case 'REJECT':
      return rejectCount + 1 >= MAX_PLAN_REJECTS ? 'CLOSED' : 'REJECTED';
    case 'EXPIRE':
      return 'EXPIRED';
    case 'SUPERSEDE':
      return 'SUPERSEDED';
  }
}

export function planExpiresAt(createdAt: Date): Date {
  return new Date(createdAt.getTime() + BATCH_PLAN_TTL_MS);
}

export function isPlanExpired(plan: { status: string; expiresAt: Date }, now: Date): boolean {
  return plan.status === 'AWAITING_APPROVAL' && plan.expiresAt.getTime() <= now.getTime();
}

/** A re-plan after a rejection reuses Stage 1 while it is under 24 hours old. */
export function canReuseStage1(stage1At: Date | null | undefined, now: Date): boolean {
  return Boolean(stage1At) && now.getTime() - stage1At!.getTime() < STAGE1_REUSE_MS;
}
