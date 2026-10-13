import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK, type Clock } from '../../common/clock/clock.js';
import { safeErrorMessage } from '../../common/observability/redact.js';
import { mapWithConcurrency } from '../../common/utils/concurrency.util.js';
import {
  HashtagBudgetExhaustedError,
  HashtagBudgetService,
  MetaCallThrottle,
} from '../../clients/meta/meta-budget.service.js';
import {
  META_GRAPH_CLIENT,
  MetaAccountNotFoundError,
  MetaHashtagLimitError,
  MetaRateLimitError,
  mediaFamilyOf,
  type MetaGraphApi,
  type MetaMedia,
} from '../../clients/meta/meta-graph.client.js';
import { formatFromMediaType } from '../labels.js';
import {
  COMPETITOR_MEDIA_LIMIT,
  HASHTAG_MEDIA_LIMIT,
  MIN_COMPETITOR_SIGNALS,
  SIGNAL_REUSE_MS,
  TOP_SIGNALS,
} from '../marketing.constants.js';
import { minhash } from '../minhash.pure.js';
import {
  SHIPPED_MIN_MULTIPLE,
  ageFairOutlier,
  competitorOutlier,
  hashtagVelocityScore,
  mergeTopSignals,
  percentileRanks,
  rankShippedSignals,
  unscoredFamilies,
  type AgeFairPost,
  type UnscoredAccount,
} from '../ranking.pure.js';
import type { ScoutOutcome } from '../stage1.pure.js';
import type { RunHandle } from '../services/agent-run.recorder.js';
import type { MarketingBrand } from '../services/marketing-brand.service.js';
import {
  SignalStore,
  type NewSignal,
  type NewSnapshot,
  type SignalView,
} from '../services/signal-store.service.js';
import { SuggestedCompetitorService } from '../services/suggested-competitor.service.js';
import {
  META_TOKEN_STATE,
  SystemStateService,
  scoutUnscoredKey,
  type MetaTokenState,
} from '../services/system-state.service.js';
import { PostTaggerService } from './post-tagger.service.js';

/**
 * Trend Scout (build plan §5.2–5.3, §7.2; Scout v2): what is working in the
 * brand's market right now.
 *
 * By default it reads competitors only (Business Discovery) and runs the
 * shipped pipeline: each post's age-fair multiple against its own account's
 * mature posts → keep ≥ 2× → tag → relevance filter → rank by multiple ×
 * relevance → top 15. A brand with Hashtag Search on runs the v1 path
 * unchanged: competitor outlier + seed-hashtag velocity, merged by percentile.
 *
 * Captions exist only in memory here, long enough to tag and fingerprint
 * them. What is stored is counts, labels, scores and the fingerprint.
 */

export type ScoutResult = ScoutOutcome<SignalView>;

interface CompetitorRead {
  handle: { id: string; username: string };
  followersCount: number | null;
  media: MetaMedia[];
}

interface Candidate {
  key: string;
  source: 'COMPETITOR' | 'HASHTAG';
  competitorHandleId: string | null;
  handle: string | null;
  hashtag: string | null;
  followersCount: number | null;
  media: MetaMedia;
  score: number;
}

@Injectable()
export class TrendScoutService {
  private readonly logger = new Logger(TrendScoutService.name);

  constructor(
    @Inject(META_GRAPH_CLIENT) private readonly meta: MetaGraphApi,
    private readonly hashtagBudget: HashtagBudgetService,
    private readonly throttle: MetaCallThrottle,
    private readonly tagger: PostTaggerService,
    private readonly signals: SignalStore,
    private readonly state: SystemStateService,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly suggestions: SuggestedCompetitorService,
  ) {}

  /**
   * `reuseWithinMs: 0` forces a fresh run (the weekly refresh); otherwise the
   * latest run's signals are reused while they are under 7 days old.
   */
  async run(
    brand: MarketingBrand,
    options: { reuseWithinMs?: number; signal?: AbortSignal; run?: RunHandle } = {},
  ): Promise<ScoutResult> {
    const reuseWithin = options.reuseWithinMs ?? SIGNAL_REUSE_MS;
    if (reuseWithin > 0) {
      const fresh = await this.signals.latestSelected(brand.id, reuseWithin);
      if (fresh.length) {
        return {
          status: 'ok',
          signals: fresh,
          reused: true,
          hashtagsSkipped: false,
          unscored: (await this.state.get<UnscoredAccount[]>(scoutUnscoredKey(brand.id))) ?? [],
        };
      }
    }

    const token = await this.state.get<MetaTokenState>(META_TOKEN_STATE);
    if (token && !token.valid) {
      return { status: 'failed', error: 'the house Instagram token is invalid (daily token check)' };
    }

    const competitors = brand.competitorHandles;
    // Hashtag Search is off unless the brand turned it on: no call, no budget.
    const hashtags = brand.hashtagSearchEnabled ? brand.seedHashtags : [];
    if (!competitors.length && !hashtags.length) {
      return { status: 'ok', signals: [], reused: false, hashtagsSkipped: false, unscored: [] };
    }

    // One call per competitor, at most two per hashtag (search + top media).
    const estimate = competitors.length + hashtags.length * 2;
    const slot = await this.throttle.reserve(estimate, `scout:${brand.id}`);
    if (!slot.ok) return { status: 'budget', notBefore: slot.notBefore };

    try {
      const now = this.clock.now();
      const fromCompetitors = await this.readCompetitors(brand);
      const fromHashtags = hashtags.length
        ? await this.readHashtags(hashtags, now)
        : { candidates: [], skipped: false, succeeded: 0 };
      // Nothing read at all is a failed Scout, not an empty market: the
      // failure table then falls back to stored signals.
      if (fromCompetitors.succeeded + fromHashtags.succeeded === 0) {
        return { status: 'failed', error: 'no Business Discovery or Hashtag Search call succeeded' };
      }

      // Counts only, for the same-age baselines of a later version; nothing reads them yet.
      await this.signals.saveSnapshots(brand.id, snapshotsOf(fromCompetitors.reads, now));
      // Accounts competitors keep @mentioning (handles only; never fails the run).
      await this.suggestions.observe(
        brand,
        fromCompetitors.reads.map((read) => ({ competitorHandleId: read.handle.id, media: read.media })),
      );

      let top: SignalView[];
      let unscored: UnscoredAccount[] = [];
      if (brand.hashtagSearchEnabled) {
        const candidates = dedupeByMedia([
          ...fromCompetitors.reads.flatMap(competitorCandidates),
          ...fromHashtags.candidates,
        ]);
        top = await this.rankAndStore(brand, candidates, options);
      } else {
        ({ top, unscored } = await this.rankShipped(brand, fromCompetitors.reads, now, options));
      }
      await this.state.set(scoutUnscoredKey(brand.id), unscored);
      return {
        status: 'ok',
        signals: top,
        reused: false,
        hashtagsSkipped: fromHashtags.skipped,
        unscored,
      };
    } catch (error) {
      if (error instanceof MetaRateLimitError) {
        return {
          status: 'budget',
          notBefore: error.notBefore ?? new Date(this.clock.now().getTime() + 3_600_000),
        };
      }
      return { status: 'failed', error: safeErrorMessage(error) };
    }
  }

  private async readCompetitors(
    brand: MarketingBrand,
  ): Promise<{ reads: CompetitorRead[]; succeeded: number }> {
    const perHandle = await mapWithConcurrency(brand.competitorHandles, 4, async (handle) => {
      try {
        const discovery = await this.meta.businessDiscovery(handle.username, COMPETITOR_MEDIA_LIMIT);
        return [{ handle, followersCount: discovery.followersCount, media: discovery.media }];
      } catch (error) {
        if (error instanceof MetaRateLimitError) throw error;
        const reason = error instanceof MetaAccountNotFoundError ? 'not readable' : safeErrorMessage(error);
        this.logger.warn(`Skipping competitor @${handle.username}: ${reason}`);
        return [];
      }
    });
    const reads = perHandle.flat();
    return { reads, succeeded: reads.length };
  }

  private async readHashtags(
    seeds: MarketingBrand['seedHashtags'],
    now: Date,
  ): Promise<{ candidates: Candidate[]; skipped: boolean; succeeded: number }> {
    const candidates: Candidate[] = [];
    let succeeded = 0;
    for (const seed of seeds) {
      try {
        const slot = await this.hashtagBudget.acquire(seed.tag);
        let hashtagId = slot.hashtagId;
        if (!hashtagId) {
          hashtagId = await this.meta.searchHashtag(seed.tag);
          await this.hashtagBudget.recordHashtagId(seed.tag, hashtagId);
        }
        const media = await this.meta.hashtagTopMedia(hashtagId, HASHTAG_MEDIA_LIMIT);
        succeeded++;
        for (const scored of hashtagVelocityScore(media, now)) {
          candidates.push({
            key: `h:${scored.item.id}`,
            source: 'HASHTAG',
            competitorHandleId: null,
            handle: null,
            hashtag: seed.tag,
            followersCount: null,
            media: scored.item,
            score: scored.score,
          });
        }
      } catch (error) {
        if (error instanceof HashtagBudgetExhaustedError || error instanceof MetaHashtagLimitError) {
          // Competitors only from here on; the plan is marked `hashtags: skipped`.
          return { candidates, skipped: true, succeeded };
        }
        if (error instanceof MetaRateLimitError) throw error;
        this.logger.warn(`Skipping #${seed.tag}: ${safeErrorMessage(error)}`);
      }
    }
    return { candidates, skipped: false, succeeded };
  }

  /** The v1 path, for a brand with Hashtag Search on: unchanged but for the new columns. */
  private async rankAndStore(
    brand: MarketingBrand,
    candidates: Candidate[],
    options: { signal?: AbortSignal; run?: RunHandle },
  ): Promise<SignalView[]> {
    const { signal } = options;
    // A post with no caption has nothing to tag or fingerprint.
    const usable = candidates.filter((candidate) => candidate.media.caption.trim().length > 0);
    const allTags = await this.tagger.tagMany(brand, usable.map((candidate) => tagItemOf(candidate.media)), options);
    const tagged = usable.map((candidate, index) => ({ candidate, tags: allTags[index] }));

    const { ranked } = mergeTopSignals(
      tagged.map(({ candidate, tags }) => ({
        id: candidate.key,
        source: candidate.source,
        score: candidate.score,
        brandFit: tags.relevance,
      })),
      { limit: TOP_SIGNALS, minCompetitor: MIN_COMPETITOR_SIGNALS },
    );
    const byKey = new Map(tagged.map((entry) => [entry.candidate.key, entry]));

    const rows: NewSignal[] = ranked.map((rank) => {
      const { candidate, tags } = byKey.get(rank.id)!;
      return {
        source: candidate.source,
        competitorHandleId: candidate.competitorHandleId,
        mediaId: candidate.media.id,
        permalink: candidate.media.permalink,
        handle: candidate.handle,
        hashtag: candidate.hashtag,
        mediaType: candidate.media.mediaType,
        mediaProductType: candidate.media.mediaProductType,
        likeCount: candidate.media.likeCount,
        commentsCount: candidate.media.commentsCount,
        viewCount: candidate.media.viewCount,
        followersCount: candidate.followersCount,
        viewRate: viewRateOf(candidate.media.viewCount, candidate.followersCount),
        postedAt: candidate.media.timestamp,
        labels: {
          format: formatFromMediaType(candidate.media.mediaType, candidate.media.mediaProductType),
          hook_type: tags.hook_type,
          cta_type: tags.cta_type,
          topic_pillar: tags.topic_pillar,
        },
        pillarSetVersion: brand.pillarSetVersion,
        outlierScore: candidate.score,
        brandFit: tags.relevance,
        relevance: tags.relevance,
        relevanceUnknown: tags.relevanceUnknown,
        percentile: rank.percentile,
        finalScore: rank.finalScore,
        rank: rank.rank,
        selected: rank.selected,
        minhash: minhash(candidate.media.caption),
      };
    });

    if (signal?.aborted) throw new Error('Scout stage timed out');
    return this.signals.saveRun(brand.id, randomUUID(), rows);
  }

  /**
   * The shipped pipeline (Scout, competitor source): age-fair multiple →
   * keep ≥ 2× → tag (only these) → relevance filter → multiple × relevance →
   * top 15. The kept list is stored for the backtest; the top 15 are selected.
   */
  private async rankShipped(
    brand: MarketingBrand,
    reads: CompetitorRead[],
    now: Date,
    options: { signal?: AbortSignal; run?: RunHandle },
  ): Promise<{ top: SignalView[]; unscored: UnscoredAccount[] }> {
    const { signal } = options;
    const unscored: UnscoredAccount[] = [];
    const outliers: Array<{ read: CompetitorRead; media: MetaMedia; multiple: number; viewRate: number | null }> = [];
    for (const read of reads) {
      const posts: AgeFairPost[] = read.media.map((media) => ({
        id: media.id,
        family: mediaFamilyOf(media),
        timestamp: media.timestamp,
        viewCount: media.viewCount,
        likeCount: media.likeCount,
        commentsCount: media.commentsCount,
      }));
      const scores = posts.map((post) => ({
        family: post.family,
        score: ageFairOutlier(post, posts, now, { followersCount: read.followersCount }),
      }));
      for (const family of unscoredFamilies(scores)) unscored.push({ handle: read.handle.username, family });
      scores.forEach(({ score }, index) => {
        if ('multiple' in score && score.multiple >= SHIPPED_MIN_MULTIPLE) {
          outliers.push({ read, media: read.media[index], multiple: score.multiple, viewRate: score.viewRate });
        }
      });
    }

    // Only the outliers are tagged: the cost scales with what can make the top 15.
    const allTags = await this.tagger.tagMany(brand, outliers.map((outlier) => tagItemOf(outlier.media)), options);
    const tagged = outliers.map((outlier, index) => ({
      outlier,
      tags: allTags[index],
      relevance: allTags[index].relevance,
      relevanceUnknown: allTags[index].relevanceUnknown,
    }));

    const byId = new Map(tagged.map((entry) => [entry.outlier.media.id, entry]));
    const ranked = rankShippedSignals(
      tagged.map((entry) => ({
        id: entry.outlier.media.id,
        multiple: entry.outlier.multiple,
        relevance: entry.relevance,
        relevanceUnknown: entry.relevanceUnknown,
        topicPillar: entry.tags.topic_pillar,
      })),
      { limit: TOP_SIGNALS },
    );
    const percentiles = percentileRanks(ranked.map((entry) => entry.finalScore));

    const rows: NewSignal[] = ranked.map((rank, index) => {
      const { outlier, tags, relevance, relevanceUnknown } = byId.get(rank.id)!;
      const { media, read } = outlier;
      return {
        source: 'COMPETITOR',
        competitorHandleId: read.handle.id,
        mediaId: media.id,
        permalink: media.permalink,
        handle: read.handle.username,
        hashtag: null,
        mediaType: media.mediaType,
        mediaProductType: media.mediaProductType,
        likeCount: media.likeCount,
        commentsCount: media.commentsCount,
        viewCount: media.viewCount,
        followersCount: read.followersCount,
        viewRate: outlier.viewRate,
        postedAt: media.timestamp,
        labels: {
          format: formatFromMediaType(media.mediaType, media.mediaProductType),
          hook_type: tags.hook_type,
          cta_type: tags.cta_type,
          topic_pillar: tags.topic_pillar,
        },
        pillarSetVersion: brand.pillarSetVersion,
        outlierScore: outlier.multiple,
        brandFit: relevance,
        relevance,
        relevanceUnknown,
        percentile: percentiles[index],
        finalScore: rank.finalScore,
        rank: rank.rank,
        selected: rank.selected,
        minhash: minhash(media.caption),
      };
    });

    if (signal?.aborted) throw new Error('Scout stage timed out');
    return { top: await this.signals.saveRun(brand.id, randomUUID(), rows), unscored };
  }
}

/** v1: one competitor's posts scored against its own median (competitorOutlier). */
function competitorCandidates(read: CompetitorRead): Candidate[] {
  return competitorOutlier(read.media).map((scored) => ({
    key: `c:${scored.item.id}`,
    source: 'COMPETITOR',
    competitorHandleId: read.handle.id,
    handle: read.handle.username,
    hashtag: null,
    followersCount: read.followersCount,
    media: scored.item,
    score: scored.score,
  }));
}

/** One snapshot per fetched competitor media: counts, family and age, nothing else. */
function snapshotsOf(reads: readonly CompetitorRead[], now: Date): NewSnapshot[] {
  return reads.flatMap((read) =>
    read.media.map((media) => ({
      competitorHandleId: read.handle.id,
      mediaId: media.id,
      mediaFamily: mediaFamilyOf(media),
      ageHours: Math.max(0, (now.getTime() - media.timestamp.getTime()) / 3_600_000),
      viewCount: media.viewCount,
      engagement: Math.max(0, media.likeCount ?? 0) + Math.max(0, media.commentsCount),
    })),
  );
}

function tagItemOf(media: MetaMedia) {
  return {
    mediaId: media.id,
    text: media.caption,
    format: formatFromMediaType(media.mediaType, media.mediaProductType),
  };
}

function viewRateOf(views: number | null, followers: number | null): number | null {
  return views !== null && followers !== null && followers > 0 ? views / followers : null;
}

/** A competitor post can also surface under a seed hashtag; keep the competitor copy. */
function dedupeByMedia(candidates: Candidate[]): Candidate[] {
  const byMedia = new Map<string, Candidate>();
  for (const candidate of candidates) {
    const existing = byMedia.get(candidate.media.id);
    if (!existing || (existing.source === 'HASHTAG' && candidate.source === 'COMPETITOR')) {
      byMedia.set(candidate.media.id, candidate);
    }
  }
  return [...byMedia.values()];
}
