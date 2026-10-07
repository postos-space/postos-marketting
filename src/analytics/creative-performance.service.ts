import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { CreativePerformance, Platform, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * Creative-level performance ingestion (§19).
 *
 * Snapshots are append-only: the same creative measured at 24h and at 7d
 * produces two rows. That preserves the time dimension, which any later
 * learning needs and which an in-place update would destroy.
 */

export interface MetricsInput {
  impressions?: number;
  reach?: number;
  likes?: number;
  comments?: number;
  shares?: number;
  saves?: number;
  clicks?: number;
  conversions?: number;
  watchTime?: number;
}

export interface RecordPerformanceInput {
  contentId: string;
  creativeId?: string;
  publicationId?: string;
  platform?: Platform;
  metrics: MetricsInput;
  measuredAt?: Date;
  raw?: Prisma.InputJsonObject;
  /**
   * Labels measured against, when they come from re-tagging what was actually
   * published rather than from the creative row (marketing-loop Feedback).
   */
  features?: Prisma.InputJsonObject;
  /** Publish time from post-agent, for posts this service never published. */
  publishedAt?: Date;
}

/**
 * Weights for the composite score. Deliberately favours the actions that
 * signal genuine interest over passive impressions, and are comparable across
 * platforms. Tunable per brand later; kept global and explicit for the MVP.
 */
const SCORE_WEIGHTS = {
  likes: 1,
  comments: 4,
  shares: 6,
  saves: 5,
  clicks: 3,
  conversions: 12,
} as const;

/** Engagement rate above this is almost certainly a measurement artefact. */
const MAX_PLAUSIBLE_ENGAGEMENT_RATE = 2;

@Injectable()
export class CreativePerformanceService {
  private readonly logger = new Logger(CreativePerformanceService.name);

  constructor(private readonly prisma: PrismaService) {}

  async record(input: RecordPerformanceInput): Promise<CreativePerformance> {
    const content = await this.prisma.content.findUnique({
      where: { id: input.contentId },
      select: { id: true, brandId: true, platform: true },
    });
    if (!content) {
      throw new NotFoundException(`Content ${input.contentId} not found`);
    }

    // Snapshot the creative's feature vector so later analysis is not affected
    // by edits to the creative row.
    //
    // Both lookups are scoped to the content, not just to the id. Authorization
    // upstream is derived from `contentId` alone, so an unscoped `findUnique`
    // here would copy another tenant's `features` into a row stamped with this
    // caller's brand — and, for an honest caller, would silently attribute
    // metrics to the wrong creative.
    const creative = input.creativeId
      ? await this.requireCreative(input.creativeId, input.contentId)
      : await this.prisma.creative.findFirst({
          where: { contentId: input.contentId },
          orderBy: { slideNumber: 'asc' },
          select: { id: true, features: true },
        });

    const publication = input.publicationId
      ? await this.requirePublication(input.publicationId, input.contentId)
      : await this.prisma.publication.findFirst({
          where: { contentId: input.contentId, publishedAt: { not: null } },
          orderBy: { publishedAt: 'desc' },
          select: { id: true, publishedAt: true },
        });

    const metrics = normalizeMetrics(input.metrics);
    const measuredAt = input.measuredAt ?? new Date();
    const engagementRate = this.engagementRate(metrics);
    const publishedAt = input.publishedAt ?? publication?.publishedAt ?? null;

    return this.prisma.creativePerformance.create({
      data: {
        brandId: content.brandId,
        contentId: content.id,
        creativeId: creative?.id ?? null,
        publicationId: publication?.id ?? null,
        platform: input.platform ?? content.platform,
        measuredAt,
        hoursSincePublish: publishedAt
          ? Math.max(0, Math.round((measuredAt.getTime() - publishedAt.getTime()) / 3_600_000))
          : null,
        ...metrics,
        engagementRate,
        score: this.score(metrics, engagementRate),
        features: input.features ?? creative?.features ?? {},
        raw: input.raw ?? {},
      },
    });
  }

  /**
   * An explicitly named creative must belong to the content being measured.
   * Falling back to `null` would hide a connector passing mismatched ids, which
   * is exactly the bug that silently corrupts the learning signal.
   */
  private async requireCreative(
    creativeId: string,
    contentId: string,
  ): Promise<{ id: string; features: Prisma.JsonValue } | null> {
    const creative = await this.prisma.creative.findFirst({
      where: { id: creativeId, contentId },
      select: { id: true, features: true },
    });
    if (!creative) {
      throw new BadRequestException(
        `Creative ${creativeId} does not belong to content ${contentId}`,
      );
    }
    return creative;
  }

  private async requirePublication(
    publicationId: string,
    contentId: string,
  ): Promise<{ id: string; publishedAt: Date | null } | null> {
    const publication = await this.prisma.publication.findFirst({
      where: { id: publicationId, contentId },
      select: { id: true, publishedAt: true },
    });
    if (!publication) {
      throw new BadRequestException(
        `Publication ${publicationId} does not belong to content ${contentId}`,
      );
    }
    return publication;
  }

  async listForContent(contentId: string): Promise<CreativePerformance[]> {
    return this.prisma.creativePerformance.findMany({
      where: { contentId },
      orderBy: { measuredAt: 'desc' },
    });
  }

  /**
   * Weighted engagement over impressions. Returns null when there is no
   * impression data — reporting 0 would poison averages with false negatives.
   */
  private engagementRate(metrics: Required<MetricsInput>): number | null {
    if (metrics.impressions <= 0) return null;
    const interactions =
      metrics.likes +
      metrics.comments +
      metrics.shares +
      metrics.saves +
      metrics.clicks;
    const rate = interactions / metrics.impressions;
    if (rate > MAX_PLAUSIBLE_ENGAGEMENT_RATE) {
      this.logger.warn(
        `Implausible engagement rate ${rate.toFixed(2)} (${interactions} interactions / ${metrics.impressions} impressions); storing as-is but flagging.`,
      );
    }
    return rate;
  }

  /**
   * Normalised 0..1 composite for ranking creatives against each other.
   *
   * Impression-relative when reach is known, so a small account's strong post is
   * not buried under a large account's weak one. The saturating transform keeps
   * one viral outlier from dominating every average.
   */
  private score(
    metrics: Required<MetricsInput>,
    engagementRate: number | null,
  ): number {
    const weighted =
      metrics.likes * SCORE_WEIGHTS.likes +
      metrics.comments * SCORE_WEIGHTS.comments +
      metrics.shares * SCORE_WEIGHTS.shares +
      metrics.saves * SCORE_WEIGHTS.saves +
      metrics.clicks * SCORE_WEIGHTS.clicks +
      metrics.conversions * SCORE_WEIGHTS.conversions;

    if (metrics.impressions > 0) {
      const perImpression = weighted / metrics.impressions;
      // 0.15 weighted-actions-per-impression maps to ~0.5; strong but reachable.
      return clamp01(perImpression / (perImpression + 0.15));
    }

    if (engagementRate !== null) return clamp01(engagementRate);

    // No impressions reported: fall back to absolute volume, saturating at 500.
    return clamp01(weighted / (weighted + 500));
  }
}

function normalizeMetrics(metrics: MetricsInput): Required<MetricsInput> {
  const nonNegative = (value: number | undefined) =>
    Number.isFinite(value) && (value as number) > 0 ? Math.round(value as number) : 0;

  return {
    impressions: nonNegative(metrics.impressions),
    reach: nonNegative(metrics.reach),
    likes: nonNegative(metrics.likes),
    comments: nonNegative(metrics.comments),
    shares: nonNegative(metrics.shares),
    saves: nonNegative(metrics.saves),
    clicks: nonNegative(metrics.clicks),
    conversions: nonNegative(metrics.conversions),
    watchTime: nonNegative(metrics.watchTime),
  };
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}
