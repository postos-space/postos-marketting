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
  type MetaGraphApi,
  type MetaMedia,
} from '../../clients/meta/meta-graph.client.js';
import { formatFromMediaType } from '../labels.js';
import {
  COMPETITOR_MEDIA_LIMIT,
  HASHTAG_MEDIA_LIMIT,
  MIN_COMPETITOR_SIGNALS,
  SCOUT_DECISION_CONCURRENCY,
  SIGNAL_REUSE_MS,
  TOP_SIGNALS,
} from '../marketing.constants.js';
import { minhash } from '../minhash.pure.js';
import { competitorOutlier, hashtagVelocityScore, mergeTopSignals } from '../ranking.pure.js';
import type { ScoutOutcome } from '../stage1.pure.js';
import { pillarsOf, type MarketingBrand } from '../services/marketing-brand.service.js';
import { SignalStore, type NewSignal, type SignalView } from '../services/signal-store.service.js';
import {
  META_TOKEN_STATE,
  SystemStateService,
  type MetaTokenState,
} from '../services/system-state.service.js';
import { PostTagger, brandProfileLine } from './post-tagger.service.js';

/**
 * Trend Scout (build plan §5.2–5.3, §7.2): what is working in the brand's
 * market right now, from competitors (Business Discovery) and seed hashtags
 * (Hashtag Search top media), tagged and fit-scored by Jev, ranked into one
 * top 15.
 *
 * Captions exist only in memory here, long enough to tag and fingerprint
 * them. What is stored is counts, labels, scores and the fingerprint.
 */

export type ScoutResult = ScoutOutcome<SignalView>;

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
    private readonly tagger: PostTagger,
    private readonly signals: SignalStore,
    private readonly state: SystemStateService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * `reuseWithinMs: 0` forces a fresh run (the weekly refresh); otherwise the
   * latest run's signals are reused while they are under 7 days old.
   */
  async run(
    brand: MarketingBrand,
    options: { reuseWithinMs?: number; signal?: AbortSignal } = {},
  ): Promise<ScoutResult> {
    const reuseWithin = options.reuseWithinMs ?? SIGNAL_REUSE_MS;
    if (reuseWithin > 0) {
      const fresh = await this.signals.latestSelected(brand.id, reuseWithin);
      if (fresh.length) {
        return { status: 'ok', signals: fresh, reused: true, hashtagsSkipped: false };
      }
    }

    const token = await this.state.get<MetaTokenState>(META_TOKEN_STATE);
    if (token && !token.valid) {
      return { status: 'failed', error: 'the house Instagram token is invalid (daily token check)' };
    }

    const competitors = brand.competitorHandles;
    const hashtags = brand.seedHashtags;
    if (!competitors.length && !hashtags.length) {
      return { status: 'ok', signals: [], reused: false, hashtagsSkipped: false };
    }

    // One call per competitor, at most two per hashtag (search + top media).
    const estimate = competitors.length + hashtags.length * 2;
    const slot = await this.throttle.reserve(estimate, `scout:${brand.id}`);
    if (!slot.ok) return { status: 'budget', notBefore: slot.notBefore };

    try {
      const now = this.clock.now();
      const fromCompetitors = await this.readCompetitors(brand);
      const fromHashtags = await this.readHashtags(brand, now);
      // Nothing read at all is a failed Scout, not an empty market: the
      // failure table then falls back to stored signals.
      if (fromCompetitors.succeeded + fromHashtags.succeeded === 0) {
        return { status: 'failed', error: 'no Business Discovery or Hashtag Search call succeeded' };
      }

      const candidates = dedupeByMedia([...fromCompetitors.candidates, ...fromHashtags.candidates]);
      const top = await this.rankAndStore(brand, candidates, options.signal);
      return {
        status: 'ok',
        signals: top,
        reused: false,
        hashtagsSkipped: fromHashtags.skipped,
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
  ): Promise<{ candidates: Candidate[]; succeeded: number }> {
    let succeeded = 0;
    const perHandle = await mapWithConcurrency(brand.competitorHandles, 4, async (handle) => {
      try {
        const discovery = await this.meta.businessDiscovery(handle.username, COMPETITOR_MEDIA_LIMIT);
        succeeded++;
        return competitorOutlier(discovery.media).map(
          (scored): Candidate => ({
            key: `c:${scored.item.id}`,
            source: 'COMPETITOR',
            competitorHandleId: handle.id,
            handle: handle.username,
            hashtag: null,
            followersCount: discovery.followersCount,
            media: scored.item,
            score: scored.score,
          }),
        );
      } catch (error) {
        if (error instanceof MetaRateLimitError) throw error;
        const reason = error instanceof MetaAccountNotFoundError ? 'not readable' : safeErrorMessage(error);
        this.logger.warn(`Skipping competitor @${handle.username}: ${reason}`);
        return [];
      }
    });
    return { candidates: perHandle.flat(), succeeded };
  }

  private async readHashtags(
    brand: MarketingBrand,
    now: Date,
  ): Promise<{ candidates: Candidate[]; skipped: boolean; succeeded: number }> {
    const candidates: Candidate[] = [];
    let succeeded = 0;
    for (const seed of brand.seedHashtags) {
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

  private async rankAndStore(
    brand: MarketingBrand,
    candidates: Candidate[],
    signal?: AbortSignal,
  ): Promise<SignalView[]> {
    // A post with no caption has nothing to tag or fingerprint.
    const usable = candidates.filter((candidate) => candidate.media.caption.trim().length > 0);
    const pillars = pillarsOf(brand);
    const brandProfile = brandProfileLine(brand);

    const tagged = await mapWithConcurrency(usable, SCOUT_DECISION_CONCURRENCY, async (candidate) => {
      if (signal?.aborted) throw new Error('Scout stage timed out');
      const tags = await this.tagger.tag(candidate.media.caption, { pillars, brandProfile });
      return { candidate, tags };
    });

    const { ranked } = mergeTopSignals(
      tagged.map(({ candidate, tags }) => ({
        id: candidate.key,
        source: candidate.source,
        score: candidate.score,
        brandFit: tags.brandFit ?? 0,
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
        likeCount: candidate.media.likeCount,
        commentsCount: candidate.media.commentsCount,
        followersCount: candidate.followersCount,
        postedAt: candidate.media.timestamp,
        labels: {
          format: formatFromMediaType(candidate.media.mediaType),
          hook_type: tags.hook_type,
          cta_type: tags.cta_type,
          topic_pillar: tags.topic_pillar,
        },
        pillarSetVersion: brand.pillarSetVersion,
        outlierScore: candidate.score,
        brandFit: tags.brandFit ?? 0,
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
