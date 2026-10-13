import type { MediaFamily } from './ranking.pure.js';
import { median } from './ranking.pure.js';
import { NEXT_POST_MIN_AGE_MS } from './marketing.constants.js';

/**
 * The brand's own post at 24 hours (Scout v2 §4 Step 9). post-agent keeps one
 * analytics row per post per day, so the watch job records the 24-hour value
 * itself (OwnPostSnapshot), and the Analyst compares a new post's 24-hour
 * value with the median of the account's earlier posts at 24 hours.
 */

/** Fewer earlier snapshots than this and the Analyst falls back to lifetime lift ("early data"). */
export const OWN_24H_MIN_HISTORY = 5;

export interface OwnSnapshotLike {
  mediaFamily: MediaFamily;
  views: number | null;
  engagement: number;
}

export interface Own24h {
  metric: 'views' | 'engagement';
  value: number;
  median: number;
  /** Earlier snapshots in the comparison. */
  n: number;
  multiple: number;
}

/**
 * The post against the earlier ones of its media family: Reels on views when
 * it and at least 5 earlier Reels have them, everything else on engagement.
 * Null when there are fewer than 5 earlier comparable snapshots.
 */
export function compareAt24h(post: OwnSnapshotLike, earlier: readonly OwnSnapshotLike[]): Own24h | null {
  const pool = earlier.filter((snapshot) => snapshot.mediaFamily === post.mediaFamily);
  if (post.mediaFamily === 'REEL' && post.views !== null) {
    const views = pool.map((snapshot) => snapshot.views).filter((value): value is number => value !== null);
    if (views.length >= OWN_24H_MIN_HISTORY) {
      const baseline = median(views);
      return { metric: 'views', value: post.views, median: baseline, n: views.length, multiple: post.views / Math.max(1, baseline) };
    }
  }
  if (pool.length < OWN_24H_MIN_HISTORY) return null;
  const baseline = median(pool.map((snapshot) => snapshot.engagement));
  return {
    metric: 'engagement',
    value: post.engagement,
    median: baseline,
    n: pool.length,
    multiple: post.engagement / Math.max(1, baseline),
  };
}

/** Variants at least 24 hours old with analytics and no snapshot yet: the watch job writes these. */
export function ownSnapshotsDue<T extends { variantId: string; publishedAtDate: Date; stats: unknown }>(
  rows: readonly T[],
  snapshotted: ReadonlySet<string>,
  now: Date,
): T[] {
  return rows.filter(
    (row) =>
      now.getTime() - row.publishedAtDate.getTime() >= NEXT_POST_MIN_AGE_MS &&
      row.stats !== null &&
      !snapshotted.has(row.variantId),
  );
}

/** likes + comments, as for a competitor's media. */
export function ownEngagement(stats: { likes?: number; comments?: number } | null | undefined): number {
  return Math.max(0, stats?.likes ?? 0) + Math.max(0, stats?.comments ?? 0);
}
