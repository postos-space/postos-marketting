/**
 * Trend ranking (build plan §5.3, Scout v2). No I/O: every input is already fetched.
 *
 * By default the Scout reads competitors only and scores each post with the
 * age-fair outlier multiple (`ageFairOutlier`, `rankShippedSignals`). A brand
 * with Hashtag Search on runs the v1 path unchanged: the two Meta sources
 * score on different scales — an outlier multiple for a competitor, a
 * velocity ratio for a hashtag — so they only meet after each is converted to
 * a percentile within its own source (`mergeTopSignals`).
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

// ── Scout v2: the age-fair score (docs/SCOUT_V2_BUILD_PLAN.md §4 Step 2) ────

const HOUR_MS = 3_600_000;
/** A post this young has not had time to show anything. */
export const AGE_FAIR_MIN_AGE_MS = 6 * HOUR_MS;
/** The baseline pool: the account's posts at least this old. */
export const AGE_FAIR_MATURE_AGE_MS = 7 * DAY_MS;
/** Fewer comparable mature posts than this and there is no baseline. */
export const AGE_FAIR_MIN_POOL = 5;
/** The shipped pipeline keeps posts at or above this multiple. */
export const SHIPPED_MIN_MULTIPLE = 2.0;
/** Relevance filter: an off-pillar post (`other`) under this is dropped. */
export const RELEVANCE_DROP_BELOW = 0.3;

export type MediaFamily = 'REEL' | 'IMAGE';

export interface AgeFairPost extends EngagementCounts {
  id: string;
  family: MediaFamily;
  timestamp: Date;
  /** Business Discovery's view count; null when Meta sent none. */
  viewCount?: number | null;
}

export type AgeFairScore =
  | { multiple: number; metric: 'views' | 'engagement'; viewRate: number | null }
  | { unscored: 'too_new' | 'too_little_history' };

/**
 * How far one post beat its own account's usual, fairly for its age: a
 * young post is held to the same baseline as every other post — the median of
 * the account's posts that are at least 7 days old and of the same media
 * family — so it can only look better as it keeps growing.
 *
 * Reels are compared on views when at least 5 mature Reels have a view count;
 * otherwise, and for images, on engagement (likes + comments; comments only,
 * for the post and the median, when the account hides likes anywhere).
 */
export function ageFairOutlier(
  post: AgeFairPost,
  accountPosts: readonly AgeFairPost[],
  now: Date,
  options: { followersCount?: number | null } = {},
): AgeFairScore {
  const ageOf = (item: AgeFairPost) => now.getTime() - item.timestamp.getTime();
  if (ageOf(post) < AGE_FAIR_MIN_AGE_MS) return { unscored: 'too_new' };

  const mature = accountPosts.filter(
    (item) => item.id !== post.id && item.family === post.family && ageOf(item) >= AGE_FAIR_MATURE_AGE_MS,
  );
  const views = typeof post.viewCount === 'number' && Number.isFinite(post.viewCount) ? post.viewCount : null;
  const followers =
    typeof options.followersCount === 'number' && options.followersCount > 0 ? options.followersCount : null;
  const viewRate = views !== null && followers !== null ? views / followers : null;

  if (post.family === 'REEL' && views !== null) {
    const withViews = mature
      .map((item) => item.viewCount)
      .filter((count): count is number => typeof count === 'number' && Number.isFinite(count));
    if (withViews.length >= AGE_FAIR_MIN_POOL) {
      return { multiple: views / Math.max(1, median(withViews)), metric: 'views', viewRate };
    }
  }

  // Engagement: every image, and a Reel without enough view history (against
  // ALL its mature Reels, with or without views).
  if (mature.length < AGE_FAIR_MIN_POOL) return { unscored: 'too_little_history' };
  const likesHidden = [post, ...accountPosts].some((item) => !hasLikes(item));
  const engagementOf = (item: AgeFairPost): number =>
    likesHidden
      ? Math.max(0, item.commentsCount)
      : Math.max(0, item.likeCount ?? 0) + Math.max(0, item.commentsCount);
  const baseline = Math.max(1, median(mature.map(engagementOf)));
  return { multiple: engagementOf(post) / baseline, metric: 'engagement', viewRate };
}

/** One account's media family the Scout could not score at all ("@x: images not scored, too little history"). */
export interface UnscoredAccount {
  handle: string;
  family: MediaFamily;
}

/**
 * The families of one account where nothing could be scored for lack of
 * history: at least one post too_little_history and none scored. Posts that
 * are only too new say nothing about the account, so they are ignored.
 */
export function unscoredFamilies(
  scores: ReadonlyArray<{ family: MediaFamily; score: AgeFairScore }>,
): MediaFamily[] {
  const families: MediaFamily[] = [];
  for (const family of ['REEL', 'IMAGE'] as const) {
    const ofFamily = scores.filter((entry) => entry.family === family).map((entry) => entry.score);
    const scored = ofFamily.some((score) => 'multiple' in score);
    const lacking = ofFamily.some((score) => 'unscored' in score && score.unscored === 'too_little_history');
    if (lacking && !scored) families.push(family);
  }
  return families;
}

export interface ShippedCandidate {
  id: string;
  multiple: number;
  /** 0..1 from the tagger. */
  relevance: number;
  /** A caption too short to judge: relevance is the neutral 0.5. */
  relevanceUnknown: boolean;
  topicPillar: string;
}

export interface ShippedSignal extends ShippedCandidate {
  /** multiple × relevance. */
  finalScore: number;
  /** 1-based position among the kept candidates. */
  rank: number;
  selected: boolean;
}

/** Relevance filter: drop a post that is off every pillar and barely fits the brand. */
export function passesRelevance(candidate: Pick<ShippedCandidate, 'topicPillar' | 'relevance'>): boolean {
  return !(candidate.topicPillar === 'other' && candidate.relevance < RELEVANCE_DROP_BELOW);
}

/**
 * The shipped Scout pipeline for the competitor source: keep `multiple ≥ 2.0`
 * → relevance filter → rank by `multiple × relevance` (on a tie, a captioned
 * post above a `relevanceUnknown` one) → the top `limit` are selected.
 */
export function rankShippedSignals(
  candidates: readonly ShippedCandidate[],
  options: { limit?: number; minMultiple?: number } = {},
): ShippedSignal[] {
  const limit = options.limit ?? 15;
  const minMultiple = options.minMultiple ?? SHIPPED_MIN_MULTIPLE;
  return candidates
    .filter((candidate) => candidate.multiple >= minMultiple)
    .filter(passesRelevance)
    .map((candidate) => ({
      ...candidate,
      finalScore: candidate.multiple * Math.min(1, Math.max(0, candidate.relevance)),
    }))
    .sort(
      (a, b) =>
        b.finalScore - a.finalScore ||
        Number(a.relevanceUnknown) - Number(b.relevanceUnknown) ||
        b.multiple - a.multiple ||
        a.id.localeCompare(b.id),
    )
    .map((candidate, index) => ({ ...candidate, rank: index + 1, selected: index < limit }));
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
  /** 0..1: the tagger's relevance. */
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
