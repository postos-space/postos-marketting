import { LABEL_FEATURES, type LabelFeature, type PostLabels } from './labels.js';
import { median } from './ranking.pure.js';

/**
 * Per-feature lift over the brand's own published posts (build plan §5.3).
 *
 * Lift is a bucket's median engagement rate over the median for all posts.
 * Fixed labels (format, hook, CTA) carry across pillar-set versions; pillar
 * lift only compares posts tagged under the current set, because a pillar from
 * an older set is a different label that happens to share a name.
 */

export const LIFT_MIN_BUCKET = 5;
export const COLD_START_MIN_POSTS = 20;

export interface LiftPost {
  id: string;
  engagementRate: number | null;
  labels: Partial<PostLabels>;
  /** Version of the pillar set `labels.topic_pillar` was assigned under. */
  pillarSetVersion: number;
}

export interface LiftBucket {
  feature: LabelFeature;
  value: string;
  n: number;
  medianEngagementRate: number;
  /** Null when the overall median is 0 and a ratio would be meaningless. */
  lift: number | null;
  status: 'ok' | 'insufficient_data';
}

export interface LiftTable {
  coldStart: boolean;
  /** Own posts with a usable engagement rate. */
  postCount: number;
  overallMedianEngagementRate: number;
  pillarSetVersion: number;
  buckets: LiftBucket[];
  /** Buckets with enough data to steer the Strategist. */
  drivers: LiftBucket[];
}

export interface LiftOptions {
  pillarSetVersion: number;
  minBucket?: number;
  coldStartMinPosts?: number;
}

export function computeLift(posts: readonly LiftPost[], options: LiftOptions): LiftTable {
  const minBucket = options.minBucket ?? LIFT_MIN_BUCKET;
  const coldStartMin = options.coldStartMinPosts ?? COLD_START_MIN_POSTS;

  const usable = posts.filter(
    (post): post is LiftPost & { engagementRate: number } =>
      typeof post.engagementRate === 'number' && Number.isFinite(post.engagementRate),
  );
  const overall = median(usable.map((post) => post.engagementRate));

  if (usable.length < coldStartMin) {
    return {
      coldStart: true,
      postCount: usable.length,
      overallMedianEngagementRate: overall,
      pillarSetVersion: options.pillarSetVersion,
      buckets: [],
      drivers: [],
    };
  }

  const buckets: LiftBucket[] = [];
  for (const feature of LABEL_FEATURES) {
    const eligible =
      feature === 'topic_pillar'
        ? usable.filter((post) => post.pillarSetVersion === options.pillarSetVersion)
        : usable;

    const groups = new Map<string, number[]>();
    for (const post of eligible) {
      const value = post.labels[feature];
      if (typeof value !== 'string' || !value) continue;
      const rates = groups.get(value) ?? [];
      rates.push(post.engagementRate);
      groups.set(value, rates);
    }

    for (const [value, rates] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const bucketMedian = median(rates);
      buckets.push({
        feature,
        value,
        n: rates.length,
        medianEngagementRate: bucketMedian,
        lift: overall > 0 ? bucketMedian / overall : null,
        status: rates.length < minBucket ? 'insufficient_data' : 'ok',
      });
    }
  }

  return {
    coldStart: false,
    postCount: usable.length,
    overallMedianEngagementRate: overall,
    pillarSetVersion: options.pillarSetVersion,
    buckets,
    drivers: buckets.filter((bucket) => bucket.status === 'ok' && bucket.lift !== null),
  };
}

export interface EngagementStats {
  engagementRate?: number | null;
  likes?: number | null;
  comments?: number | null;
  shares?: number | null;
  saves?: number | null;
  reach?: number | null;
  impressions?: number | null;
}

/**
 * post-agent's own rate when it sent one, otherwise interactions over reach
 * (or impressions). Null rather than 0 when there is no denominator, so a post
 * without reach data cannot drag a median down.
 */
export function engagementRateOf(stats: EngagementStats | null | undefined): number | null {
  if (!stats) return null;
  if (typeof stats.engagementRate === 'number' && Number.isFinite(stats.engagementRate)) {
    return stats.engagementRate;
  }
  const audience = (stats.reach ?? 0) > 0 ? stats.reach! : stats.impressions ?? 0;
  if (!audience || audience <= 0) return null;
  const interactions =
    (stats.likes ?? 0) + (stats.comments ?? 0) + (stats.shares ?? 0) + (stats.saves ?? 0);
  return interactions / audience;
}

/** `own:hook_type=question` — the source prefix is what attribution keys on. */
export function driverId(source: 'own' | 'competitor', feature: string, value: string): string {
  return `${source}:${feature}=${value}`;
}
