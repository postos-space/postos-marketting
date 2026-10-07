/**
 * Trend ranking (build plan §5.3). No I/O: every input is already fetched.
 *
 * The two Meta sources score on different scales — an outlier multiple for a
 * competitor, a velocity ratio for a hashtag — so they only meet after each is
 * converted to a percentile within its own source.
 */

export type SignalSource = 'COMPETITOR' | 'HASHTAG';

export interface EngagementCounts {
  /** Absent when the owner hides like counts. */
  likeCount?: number | null;
  commentsCount: number;
}

export interface ScoredMedia<T> {
  item: T;
  engagement: number;
  score: number;
}

const DAY_MS = 86_400_000;

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function hasLikes(media: EngagementCounts): boolean {
  return typeof media.likeCount === 'number' && Number.isFinite(media.likeCount);
}

/**
 * Outlier multiple for one competitor account: engagement ÷ the median
 * engagement of that account's posts (its last 25).
 *
 * When the account hides likes on any post, every post — and therefore the
 * median — is scored on comments alone. Mixing the two would rank a post with
 * visible likes far above an equally good one whose likes are hidden.
 */
export function competitorOutlier<T extends EngagementCounts>(
  posts: readonly T[],
): Array<ScoredMedia<T> & { likesHidden: boolean }> {
  const likesHidden = posts.some((post) => !hasLikes(post));
  const engagementOf = (post: T): number =>
    likesHidden
      ? Math.max(0, post.commentsCount)
      : Math.max(0, post.likeCount ?? 0) + Math.max(0, post.commentsCount);

  const engagements = posts.map(engagementOf);
  const baseline = Math.max(1, median(engagements));

  return posts.map((item, index) => ({
    item,
    engagement: engagements[index],
    score: engagements[index] / baseline,
    likesHidden,
  }));
}

/**
 * Hashtag velocity: engagement per day since posting (at least one day, so a
 * post from ten minutes ago is not divided by a sliver), scored against the
 * median velocity of the same hashtag's top-media set.
 */
export function hashtagVelocityScore<T extends EngagementCounts & { timestamp: Date }>(
  media: readonly T[],
  now: Date,
): Array<ScoredMedia<T> & { velocity: number }> {
  const velocities = media.map((item) => {
    const engagement =
      Math.max(0, item.likeCount ?? 0) + Math.max(0, item.commentsCount);
    const days = Math.max(1, (now.getTime() - item.timestamp.getTime()) / DAY_MS);
    return { engagement, velocity: engagement / days };
  });
  const baseline = Math.max(1, median(velocities.map((entry) => entry.velocity)));

  return media.map((item, index) => ({
    item,
    engagement: velocities[index].engagement,
    velocity: velocities[index].velocity,
    score: velocities[index].velocity / baseline,
  }));
}

/**
 * Percentile rank in (0, 1]: the share of the set scoring at or below each
 * item. The best item is 1 whatever the set size, and ties share a rank.
 */
export function percentileRanks(scores: readonly number[]): number[] {
  const n = scores.length;
  if (n === 0) return [];
  const sorted = [...scores].sort((a, b) => a - b);
  return scores.map((score) => {
    // Upper bound: count of values <= score.
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sorted[mid] <= score) lo = mid + 1;
      else hi = mid;
    }
    return lo / n;
  });
}

export interface RankCandidate {
  id: string;
  source: SignalSource;
  /** Source-local score (outlier multiple or velocity ratio). */
  score: number;
  /** 0..1 from Jev. */
  brandFit: number;
}

export interface RankedSignal extends RankCandidate {
  percentile: number;
  finalScore: number;
  /** 1-based position in the full ranked list. */
  rank: number;
  selected: boolean;
}

export interface MergeOptions {
  limit?: number;
  minCompetitor?: number;
}

export interface MergeResult {
  /** The signals handed to the Strategist, best first. */
  top: RankedSignal[];
  /** Every candidate, best first — kept for the Scout backtest. */
  ranked: RankedSignal[];
}

/**
 * One top list from two sources: percentile within the item's own source ×
 * brand fit, top `limit` overall, with at least `minCompetitor` competitor
 * signals whenever that many exist — competitors are the scrolling the Scout
 * replaces, so hashtags must not crowd them out.
 */
export function mergeTopSignals(
  candidates: readonly RankCandidate[],
  options: MergeOptions = {},
): MergeResult {
  const limit = options.limit ?? 15;
  const minCompetitor = options.minCompetitor ?? 5;

  const percentiles = new Map<string, number>();
  for (const source of ['COMPETITOR', 'HASHTAG'] as const) {
    const group = candidates.filter((candidate) => candidate.source === source);
    const ranks = percentileRanks(group.map((candidate) => candidate.score));
    group.forEach((candidate, index) => percentiles.set(candidate.id, ranks[index]));
  }

  const scored = candidates
    .map((candidate) => {
      const percentile = percentiles.get(candidate.id) ?? 0;
      const fit = Math.min(1, Math.max(0, candidate.brandFit));
      return { ...candidate, percentile, finalScore: percentile * fit };
    })
    // Deterministic order for equal scores, so reruns produce the same list.
    .sort((a, b) => b.finalScore - a.finalScore || b.score - a.score || a.id.localeCompare(b.id));

  const selectedIds = new Set(scored.slice(0, limit).map((entry) => entry.id));

  const competitorTarget = Math.min(
    minCompetitor,
    limit,
    scored.filter((entry) => entry.source === 'COMPETITOR').length,
  );
  let competitorCount = scored.filter(
    (entry) => selectedIds.has(entry.id) && entry.source === 'COMPETITOR',
  ).length;

  if (competitorCount < competitorTarget) {
    const promotions = scored.filter(
      (entry) => entry.source === 'COMPETITOR' && !selectedIds.has(entry.id),
    );
    // Bump the weakest non-competitor picks first.
    const demotions = scored
      .filter((entry) => selectedIds.has(entry.id) && entry.source !== 'COMPETITOR')
      .reverse();
    while (competitorCount < competitorTarget && promotions.length && demotions.length) {
      selectedIds.delete(demotions.shift()!.id);
      selectedIds.add(promotions.shift()!.id);
      competitorCount++;
    }
  }

  const ranked: RankedSignal[] = scored.map((entry, index) => ({
    ...entry,
    rank: index + 1,
    selected: selectedIds.has(entry.id),
  }));

  return { top: ranked.filter((entry) => entry.selected), ranked };
}
