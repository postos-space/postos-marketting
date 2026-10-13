import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { AnalyzedPostStatus, PostBriefKind, PostBriefStatus } from '@prisma/client';
import { CLOCK, type Clock } from '../../common/clock/clock.js';
import { POSTOS_API, type PostosApi } from '../../clients/postos/postos-api.client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { mediaFamilyOf } from '../../clients/meta/meta-graph.client.js';
import {
  NEXT_POST_MIN_AGE_MS,
  OUTBOX_RELAY_AFTER_MS,
  RECENT_BRIEF_WINDOW_MS,
  STALE_QUEUED_ANALYSIS_MS,
  WATCH_LOOKBACK_MS,
} from '../marketing.constants.js';
import { ownEngagement, ownSnapshotsDue } from '../own24h.pure.js';
import type { MarketingJobOf } from '../marketing.schemas.js';
import { isLinkBroken, type PostosRead } from '../postos-refusal.js';
import { AlertService } from '../services/alert.service.js';
import { BriefService } from '../services/brief.service.js';
import {
  MarketingBrandService,
  isLinked,
  pillarsOf,
  type MarketingBrand,
} from '../services/marketing-brand.service.js';
import { MarketingQueue } from '../services/marketing-queue.js';
import {
  PostosAnalyticsReader,
  isPostosPlatform,
  type PublishedRow,
} from '../services/postos-analytics.reader.js';
import { isAwaitingApproval, selectNextPostTarget } from '../watch.pure.js';

/**
 * MARKETING_WATCH (build plan §7.2), hourly. For each linked brand: a post
 * published through post-agent at least 24 hours ago, not yet analysed, while
 * no agent next-post is still waiting on the user → one MARKETING_NEXT_POST.
 * Every published variant seen at 24 hours or older first gets its 24-hour
 * OwnPostSnapshot (Scout v2), whether or not a next post follows.
 *
 * Idempotent by the unique `AnalyzedPost.postosVariantId`: a second run, or a
 * redelivered message, finds the row and does nothing.
 *
 * A link post-agent no longer resolves (404 WORKSPACE_NOT_FOUND or
 * CLIENT_NOT_FOUND) raises one postos_link_broken alert per watch and changes
 * nothing else: a failed status read still counts the next post as pending,
 * and a failed published-posts read still fails the job for SQS to retry.
 * (The client's getPost answers null for every 404, so today a broken link
 * shows on the published-posts read.)
 */

export type WatchResult =
  | { fannedOut: number; relayed: number }
  | { skipped: 'not_linked' | 'pending_next_post' | 'nothing_eligible' | 'already_analyzed' }
  | { enqueued: string; postId: string };

/** Raises postos_link_broken for `error` if it is one, at most once per watch. */
type LinkCheck = (error: unknown, step: PostosRead) => Promise<void>;

@Injectable()
export class WatchJob {
  private readonly logger = new Logger(WatchJob.name);

  constructor(
    private readonly brands: MarketingBrandService,
    private readonly reader: PostosAnalyticsReader,
    private readonly briefs: BriefService,
    private readonly queue: MarketingQueue,
    private readonly prisma: PrismaService,
    @Inject(POSTOS_API) private readonly postos: PostosApi,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly alerts: AlertService,
  ) {}

  async handle(job: MarketingJobOf<'MARKETING_WATCH'>): Promise<WatchResult> {
    if (!job.brandId) return this.fanOut();

    const brand = await this.brands.load(job.brandId);
    if (!isLinked(brand) || !pillarsOf(brand).length) return { skipped: 'not_linked' };

    const linkCheck = this.linkCheck(brand);
    const pending = await this.hasPendingNextPost(brand, linkCheck);

    const now = this.clock.now();
    let rows: PublishedRow[];
    try {
      rows = await this.reader.published(brand, new Date(now.getTime() - WATCH_LOOKBACK_MS));
    } catch (error) {
      await linkCheck(error, 'published');
      // Pending, the watch had nothing to do but the snapshots; the next hour tries again.
      if (pending) return { skipped: 'pending_next_post' };
      throw error;
    }
    // Before any NEXT_POST, and even when the pile-up guard skips it.
    await this.snapshotOwnPosts(brand, rows, now);
    if (pending) return { skipped: 'pending_next_post' };
    const analyzed = await this.prisma.analyzedPost.findMany({
      where: { postosVariantId: { in: rows.map((row) => row.variantId) } },
      select: { postosVariantId: true },
    });
    const target = selectNextPostTarget(
      rows.map((row) => PostosAnalyticsReader.toPublishedVariant(row)),
      new Set(analyzed.map((row) => row.postosVariantId)),
      now,
    );
    if (!target) return { skipped: 'nothing_eligible' };

    const [primary, ...siblings] = target.variants;
    const analyzedPostId = randomUUID();
    const platformOf = (value: string) => (isPostosPlatform(value) ? (value) : null);

    const { count } = await this.prisma.analyzedPost.createMany({
      data: [
        {
          id: analyzedPostId,
          brandId: brand.id,
          postosVariantId: primary.variantId,
          postosPostId: target.postId,
          platform: platformOf(primary.platform),
          status: AnalyzedPostStatus.QUEUED,
          analyzedAt: now,
        },
      ],
      skipDuplicates: true,
    });
    if (count === 0) return { skipped: 'already_analyzed' };

    // One next post per published post, however many platforms it went to.
    if (siblings.length) {
      await this.prisma.analyzedPost.createMany({
        data: siblings.map((variant) => ({
          brandId: brand.id,
          postosVariantId: variant.variantId,
          postosPostId: target.postId,
          platform: platformOf(variant.platform),
          status: AnalyzedPostStatus.SKIPPED,
          analyzedAt: now,
        })),
        skipDuplicates: true,
      });
    }

    await this.queue.enqueue({ type: 'MARKETING_NEXT_POST', brandId: brand.id, analyzedPostId });
    return { enqueued: analyzedPostId, postId: target.postId };
  }

  /**
   * Scout v2 §4 Step 9: the first time a published variant is seen at 24 hours
   * or older (with analytics), its current views and engagement are recorded.
   * post-agent keeps one analytics row per post per day, so this is the
   * 24-hour value the Analyst compares. The unique variant id keeps a later
   * watch from writing a second row.
   */
  private async snapshotOwnPosts(brand: MarketingBrand, rows: PublishedRow[], now: Date): Promise<void> {
    const old = rows.filter((row) => now.getTime() - row.publishedAtDate.getTime() >= NEXT_POST_MIN_AGE_MS);
    if (!old.length) return;
    const existing = await this.prisma.ownPostSnapshot.findMany({
      where: { postosVariantId: { in: old.map((row) => row.variantId) } },
      select: { postosVariantId: true },
    });
    const due = ownSnapshotsDue(old, new Set(existing.map((row) => row.postosVariantId)), now);
    if (!due.length) return;
    await this.prisma.ownPostSnapshot.createMany({
      data: due.map((row) => ({
        brandId: brand.id,
        postosVariantId: row.variantId,
        // post-agent reports no media type: everything it publishes today is IMAGE family.
        mediaFamily: mediaFamilyOf({ mediaType: row.mediaType }),
        views: row.stats?.views ?? null,
        engagement: ownEngagement(row.stats),
        ageHours: (now.getTime() - row.publishedAtDate.getTime()) / 3_600_000,
        capturedAt: now,
      })),
      skipDuplicates: true,
    });
  }

  /**
   * True while an agent next-post is still in flight or AWAITING_APPROVAL in
   * post-agent. When post-agent cannot answer, assume it is pending: a delayed
   * next post is better than a pile of them.
   */
  async hasPendingNextPost(
    brand: MarketingBrand,
    linkCheck: LinkCheck = this.linkCheck(brand),
  ): Promise<boolean> {
    const now = this.clock.now().getTime();
    const queued = await this.prisma.analyzedPost.count({
      where: {
        brandId: brand.id,
        status: AnalyzedPostStatus.QUEUED,
        analyzedAt: { gt: new Date(now - STALE_QUEUED_ANALYSIS_MS) },
      },
    });
    if (queued) return true;

    const inFlight = await this.prisma.postBrief.count({
      where: {
        brandId: brand.id,
        kind: PostBriefKind.NEXT_POST,
        status: {
          in: [
            PostBriefStatus.PLANNED,
            PostBriefStatus.AWAITING_IMAGE,
            PostBriefStatus.WRITTEN,
            PostBriefStatus.GATED,
          ],
        },
      },
    });
    if (inFlight) return true;

    const handedOff = await this.prisma.postBrief.findMany({
      where: {
        brandId: brand.id,
        kind: PostBriefKind.NEXT_POST,
        status: PostBriefStatus.HANDED_OFF,
        postosPostId: { not: null },
        handedOffAt: { gt: new Date(now - RECENT_BRIEF_WINDOW_MS) },
      },
      orderBy: { handedOffAt: 'desc' },
      take: 5,
      select: { postosPostId: true },
    });
    const api = this.postos.forBrand(brand);
    for (const brief of handedOff) {
      try {
        const post = await api.getPost(brief.postosPostId!);
        if (post && isAwaitingApproval(post.status)) return true;
      } catch (error) {
        this.logger.warn(
          `Could not read post ${brief.postosPostId} status; treating it as pending: ${String(error)}`,
        );
        await linkCheck(error, 'status');
        return true;
      }
    }
    return false;
  }

  /** One postos_link_broken alert per watch, from whichever post-agent read meets the broken link first. */
  private linkCheck(brand: MarketingBrand): LinkCheck {
    let raised = false;
    return async (error, step) => {
      if (raised || !isLinkBroken(error)) return;
      raised = true;
      await this.alerts.linkBroken(error, { brand, job: 'watch', step });
    };
  }

  /** The scheduled message: one watch per linked brand, plus stranded outbox rows. */
  private async fanOut(): Promise<WatchResult> {
    const brandIds = await this.brands.linkedBrandIds();
    for (const brandId of brandIds) {
      await this.queue.enqueue({ type: 'MARKETING_WATCH', brandId });
    }
    const stranded = await this.briefs.unsentOutbox(OUTBOX_RELAY_AFTER_MS);
    for (const row of stranded) {
      await this.briefs.relay(row.brandId, row.briefId);
    }
    return { fannedOut: brandIds.length, relayed: stranded.length };
  }
}
