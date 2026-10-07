import { NEXT_POST_MIN_AGE_MS } from './marketing.constants.js';

/**
 * Which published post the next-post loop answers (build plan §7.2,
 * MARKETING_WATCH). A post-agent Post can go out on several platforms; each
 * variant is a row here, but the loop runs once per post.
 */

export interface PublishedVariant {
  postId: string;
  variantId: string;
  accountId: string;
  platform: string;
  publishedAt: Date;
  text: string | null;
}

export interface NextPostTarget {
  postId: string;
  variants: PublishedVariant[];
  /** The latest variant's publish time; the 24-hour clock runs from it. */
  publishedAt: Date;
}

/**
 * The most recent post whose every variant is at least 24 hours old and none
 * of which has been analysed. Newest first: the next post should answer the
 * freshest evidence. Older eligible posts stay eligible for later runs, until
 * they fall out of the 7-day window.
 */
export function selectNextPostTarget(
  rows: readonly PublishedVariant[],
  analyzedVariantIds: ReadonlySet<string>,
  now: Date,
  minAgeMs = NEXT_POST_MIN_AGE_MS,
): NextPostTarget | null {
  const byPost = new Map<string, PublishedVariant[]>();
  for (const row of rows) {
    const group = byPost.get(row.postId) ?? [];
    group.push(row);
    byPost.set(row.postId, group);
  }

  const eligible: NextPostTarget[] = [];
  for (const [postId, variants] of byPost) {
    if (variants.some((variant) => analyzedVariantIds.has(variant.variantId))) continue;
    const latest = Math.max(...variants.map((variant) => variant.publishedAt.getTime()));
    if (now.getTime() - latest < minAgeMs) continue;
    eligible.push({ postId, variants, publishedAt: new Date(latest) });
  }

  eligible.sort(
    (a, b) => b.publishedAt.getTime() - a.publishedAt.getTime() || a.postId.localeCompare(b.postId),
  );
  return eligible[0] ?? null;
}

/** The status post-agent reports for a draft still waiting on a human. */
export function isAwaitingApproval(status: string | null | undefined): boolean {
  return status === 'AWAITING_APPROVAL' || status === 'DRAFT';
}
