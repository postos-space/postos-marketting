/**
 * Meta rate budgets for the single house Instagram account (build plan §5.2).
 *
 * Both limits belong to the house account, not to a brand, so every brand's
 * Scout draws from the same pool. The decisions are pure; the DB-backed
 * trackers in `src/clients/meta` apply them under a lock.
 */

export const HASHTAG_UNIQUE_LIMIT = 30;
export const HASHTAG_WINDOW_MS = 7 * 86_400_000;
export const META_CALL_WINDOW_MS = 3_600_000;
/** SQS refuses a per-message delay above 15 minutes. */
export const MAX_SQS_DELAY_SECONDS = 900;

export interface HashtagUse {
  tag: string;
  firstUsedAt: Date;
}

export type HashtagBudgetDecision = 'reuse' | 'consume' | 'refuse';

export function normalizeHashtag(tag: string): string {
  return tag.trim().replace(/^#+/, '').toLowerCase();
}

/**
 * Meta counts unique hashtags queried in a rolling 7 days. Re-querying one
 * already in the window is free; a new one needs a free slot.
 */
export function hashtagBudgetDecision(
  uses: readonly HashtagUse[],
  tag: string,
  now: Date,
  limit = HASHTAG_UNIQUE_LIMIT,
): HashtagBudgetDecision {
  const key = normalizeHashtag(tag);
  const active = uses.filter(
    (use) => now.getTime() - use.firstUsedAt.getTime() < HASHTAG_WINDOW_MS,
  );
  if (active.some((use) => normalizeHashtag(use.tag) === key)) return 'reuse';
  const distinct = new Set(active.map((use) => normalizeHashtag(use.tag)));
  return distinct.size >= limit ? 'refuse' : 'consume';
}

export interface CallReservation {
  calls: number;
  reservedAt: Date;
}

export type ThrottleDecision = { ok: true } | { ok: false; notBefore: Date };

/**
 * Whether `needed` more calls fit in the rolling hour. When they do not,
 * `notBefore` is the earliest moment enough old reservations have aged out.
 */
export function metaThrottleDecision(
  reservations: readonly CallReservation[],
  needed: number,
  now: Date,
  budget: number,
): ThrottleDecision {
  const windowStart = now.getTime() - META_CALL_WINDOW_MS;
  const active = reservations
    .filter((reservation) => reservation.reservedAt.getTime() > windowStart)
    .sort((a, b) => a.reservedAt.getTime() - b.reservedAt.getTime());
  const used = active.reduce((sum, reservation) => sum + reservation.calls, 0);

  if (used + needed <= budget) return { ok: true };

  // A run bigger than the whole budget can never fit; let it start once the
  // window is empty rather than waiting forever.
  const target = Math.min(needed, budget);
  let remaining = used;
  for (const reservation of active) {
    remaining -= reservation.calls;
    if (remaining + target <= budget) {
      return {
        ok: false,
        notBefore: new Date(reservation.reservedAt.getTime() + META_CALL_WINDOW_MS),
      };
    }
  }
  return { ok: false, notBefore: new Date(now.getTime() + META_CALL_WINDOW_MS) };
}

export type NotBeforeHop = { action: 'run' } | { action: 'requeue'; delaySeconds: number };

/**
 * A deferred job is re-queued in hops of at most 15 minutes until its
 * `notBefore` passes, because SQS cannot hold a message for an hour.
 */
export function notBeforeHop(notBefore: Date | string | null | undefined, now: Date): NotBeforeHop {
  if (!notBefore) return { action: 'run' };
  const target = typeof notBefore === 'string' ? new Date(notBefore) : notBefore;
  const waitMs = target.getTime() - now.getTime();
  if (!Number.isFinite(waitMs) || waitMs <= 0) return { action: 'run' };
  return {
    action: 'requeue',
    delaySeconds: Math.min(MAX_SQS_DELAY_SECONDS, Math.ceil(waitMs / 1000)),
  };
}
