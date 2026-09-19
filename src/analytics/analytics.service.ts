import { Injectable, Logger } from '@nestjs/common';
import { Platform, Prisma } from '@prisma/client';
import { GenerationTrace } from '../common/observability/generation-trace.js';
import { redact } from '../common/observability/redact.js';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * Append-only analytics event log (§19, §30).
 *
 * Writes here are best-effort: losing an observability record must never fail a
 * generation that otherwise succeeded, so every method swallows its own errors
 * after logging them.
 */

export interface RecordEventInput {
  type: string;
  brandId?: string | null;
  contentId?: string | null;
  requestId?: string | null;
  jobId?: string | null;
  agent?: string | null;
  tool?: string | null;
  provider?: string | null;
  model?: string | null;
  latencyMs?: number | null;
  status?: string | null;
  error?: string | null;
  payload?: Prisma.InputJsonValue;
}

export interface BrandAnalyticsSummary {
  brandId: string;
  totals: {
    content: number;
    published: number;
    failed: number;
    creatives: number;
  };
  generation: {
    runs: number;
    successRate: number;
    avgDurationMs: number | null;
    avgRetries: number | null;
    failures: number;
  };
  performanceByPlatform: Array<{
    platform: Platform;
    posts: number;
    impressions: number;
    engagements: number;
    avgEngagementRate: number;
    avgScore: number;
  }>;
  topCreatives: Array<{
    contentId: string;
    creativeId: string | null;
    platform: Platform;
    headline: string | null;
    score: number | null;
    engagementRate: number | null;
  }>;
}

@Injectable()
export class AnalyticsService {
  private readonly logger = new Logger(AnalyticsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async record(input: RecordEventInput): Promise<void> {
    try {
      await this.prisma.analyticsEvent.create({
        data: {
          type: input.type,
          brandId: input.brandId ?? null,
          contentId: input.contentId ?? null,
          requestId: input.requestId ?? null,
          jobId: input.jobId ?? null,
          agent: input.agent ?? null,
          tool: input.tool ?? null,
          provider: input.provider ?? null,
          model: input.model ?? null,
          latencyMs: input.latencyMs ?? null,
          status: input.status ?? null,
          error: input.error ?? null,
          payload: redact(input.payload ?? {}),
        },
      });
    } catch (error) {
      this.logger.warn(
        `Failed to record analytics event "${input.type}": ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** Fans a generation trace out into one event per step, plus a summary. */
  async recordTrace(params: {
    brandId: string;
    contentId?: string;
    requestId: string;
    jobId?: string;
    trace: GenerationTrace;
    status: 'ok' | 'error';
  }): Promise<void> {
    const { trace } = params;

    try {
      const steps = trace.allSteps();
      await this.prisma.analyticsEvent.createMany({
        data: [
          ...steps.map((step) => ({
            type: `generation.${step.step}`,
            brandId: params.brandId,
            contentId: params.contentId ?? null,
            requestId: params.requestId,
            jobId: params.jobId ?? null,
            agent: step.agent ?? null,
            tool: step.tool ?? null,
            provider: step.provider ?? null,
            model: step.model ?? null,
            latencyMs: step.latencyMs,
            status: step.status,
            error: step.error ?? null,
            payload: (step.meta ?? {}) as Prisma.InputJsonValue,
          })),
          {
            type: 'generation.completed',
            brandId: params.brandId,
            contentId: params.contentId ?? null,
            requestId: params.requestId,
            jobId: params.jobId ?? null,
            latencyMs: trace.durationMs,
            status: params.status,
            payload: {
              stepCount: steps.length,
              retryCount: steps.filter((step) => (step.attempt ?? 1) > 1).length,
            } as Prisma.InputJsonValue,
          },
        ],
      });
    } catch (error) {
      this.logger.warn(
        `Failed to persist trace for request ${params.requestId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Brand dashboard data (§23 `GET /analytics/:brandId`).
   *
   * Aggregates in SQL rather than in Node: these tables grow without bound and
   * pulling every row back to compute an average would not survive real usage.
   */
  async getBrandSummary(brandId: string): Promise<BrandAnalyticsSummary> {
    const [contentCounts, creativeCount, generationStats, byPlatform, topCreatives] =
      await Promise.all([
        this.prisma.content.groupBy({
          by: ['status'],
          where: { brandId },
          _count: { _all: true },
        }),
        this.prisma.creative.count({ where: { content: { brandId } } }),
        this.prisma.$queryRaw<
          Array<{
            runs: bigint;
            failures: bigint;
            avg_duration: number | null;
            avg_retries: number | null;
          }>
        >(Prisma.sql`
          SELECT
            COUNT(*)::bigint AS runs,
            COUNT(*) FILTER (WHERE "status" = 'error')::bigint AS failures,
            AVG("latencyMs")::float AS avg_duration,
            AVG(("payload" ->> 'retryCount')::float) AS avg_retries
          FROM "analytics_events"
          WHERE "brandId" = ${brandId}::uuid
            AND "type" = 'generation.completed'
        `),
        this.prisma.$queryRaw<
          Array<{
            platform: Platform;
            posts: bigint;
            impressions: bigint;
            engagements: bigint;
            avg_engagement_rate: number | null;
            avg_score: number | null;
          }>
        >(Prisma.sql`
          SELECT
            "platform",
            COUNT(DISTINCT "contentId")::bigint AS posts,
            COALESCE(SUM("impressions"), 0)::bigint AS impressions,
            COALESCE(SUM("likes" + "comments" + "shares" + "saves"), 0)::bigint AS engagements,
            AVG("engagementRate")::float AS avg_engagement_rate,
            AVG("score")::float AS avg_score
          FROM "creative_performances"
          WHERE "brandId" = ${brandId}::uuid
          GROUP BY "platform"
          ORDER BY posts DESC
        `),
        this.prisma.$queryRaw<
          Array<{
            contentId: string;
            creativeId: string | null;
            platform: Platform;
            headline: string | null;
            score: number | null;
            engagementRate: number | null;
          }>
        >(Prisma.sql`
          -- The latest snapshot per content, then ranked. The ranking has to
          -- happen in an outer query: DISTINCT ON forces ORDER BY to lead with
          -- "contentId", so a LIMIT applied here would return the ten lowest
          -- content UUIDs rather than the ten best-performing posts.
          SELECT *
          FROM (
            SELECT DISTINCT ON (p."contentId")
              p."contentId", p."creativeId", p."platform",
              c."headline", p."score", p."engagementRate"
            FROM "creative_performances" p
            LEFT JOIN "creatives" c ON c."id" = p."creativeId"
            WHERE p."brandId" = ${brandId}::uuid
            ORDER BY p."contentId", p."measuredAt" DESC
          ) latest
          ORDER BY latest."score" DESC NULLS LAST
          LIMIT 10
        `),
      ]);

    const countFor = (status: string) =>
      contentCounts.find((row) => row.status === status)?._count._all ?? 0;

    const stats = generationStats[0];

    return {
      brandId,
      totals: {
        content: contentCounts.reduce((sum, row) => sum + row._count._all, 0),
        published: countFor('PUBLISHED'),
        failed: countFor('FAILED'),
        creatives: creativeCount,
      },
      generation: {
        runs: Number(stats?.runs ?? 0),
        failures: Number(stats?.failures ?? 0),
        successRate:
          Number(stats?.runs ?? 0) > 0
            ? 1 - Number(stats?.failures ?? 0) / Number(stats?.runs ?? 1)
            : 0,
        avgDurationMs: stats?.avg_duration ?? null,
        avgRetries: stats?.avg_retries ?? null,
      },
      performanceByPlatform: byPlatform.map((row) => ({
        platform: row.platform,
        posts: Number(row.posts),
        impressions: Number(row.impressions),
        engagements: Number(row.engagements),
        avgEngagementRate: row.avg_engagement_rate ?? 0,
        avgScore: row.avg_score ?? 0,
      })),
      // Already ordered by score in SQL.
      topCreatives: topCreatives.map((row) => ({ ...row })),
    };
  }
}
