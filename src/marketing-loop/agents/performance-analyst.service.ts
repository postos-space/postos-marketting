import { Inject, Injectable, Logger } from '@nestjs/common';
import { MemoryKind, MemoryLayer, Platform, Prisma } from '@prisma/client';
import { CLOCK, type Clock } from '../../common/clock/clock.js';
import { safeErrorMessage } from '../../common/observability/redact.js';
import { CreativePerformanceService } from '../../analytics/creative-performance.service.js';
import type { PostosAnalyticsAccount } from '../../clients/postos/postos-api.types.js';
import { MemoryService } from '../../memory/memory.service.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { formatFromMediaType, type Format, type LabelFeature, type PostLabels } from '../labels.js';
import { computeLift, driverId, engagementRateOf, type LiftTable } from '../lift.pure.js';
import { ANALYST_LOOKBACK_MS, LIFT_TABLE_MAX_AGE_MS } from '../marketing.constants.js';
import { compareAt24h, type Own24h } from '../own24h.pure.js';
import { median } from '../ranking.pure.js';
import type { AnalystOutcome } from '../stage1.pure.js';
import type { RunHandle } from '../services/agent-run.recorder.js';
import type { MarketingBrand } from '../services/marketing-brand.service.js';
import {
  PostosAnalyticsReader,
  isPostosPlatform,
  type PublishedRow,
} from '../services/postos-analytics.reader.js';
import { PostTaggerService } from './post-tagger.service.js';

/**
 * Performance Analyst (build plan §7.2, §5.3): what drove the brand's own
 * posts. Re-tags what actually went out (users edit drafts before approving),
 * computes per-feature lift, and stores the result as PERFORMANCE_INSIGHT
 * memories. For a next-post run it also reads how the triggering post did
 * against the account's normal performance.
 */

export interface DriverView {
  id: string;
  source: 'own' | 'competitor';
  feature: LabelFeature;
  value: string;
  n: number;
  /** Own drivers: median engagement rate of the bucket ÷ the brand median. */
  lift?: number | null;
  /** Competitor drivers: mean outlier multiple among the top signals. */
  avgOutlier?: number;
}

export interface FocusAnalysis {
  postId: string;
  platforms: string[];
  /** platform → the post-agent account the post went out on there. */
  accountsByPlatform: Record<string, string>;
  variantIds: string[];
  /** First line of the published text, for "how '<post>' did". */
  excerpt: string;
  engagementRate: number | null;
  accountMedian: number | null;
  /**
   * '24h' (Scout v2): the post's 24-hour value ÷ the median of the account's
   * earlier posts at 24 hours, same media family. 'early_data': fewer than 5
   * of those, so engagementRate ÷ accountMedian (lifetime), as before.
   */
  basis: '24h' | 'early_data';
  /** The 24-hour comparison when `basis` is '24h'. */
  at24h: Own24h | null;
  multiple: number | null;
  labels: Partial<PostLabels> | null;
}

export type AnalystResult = AnalystOutcome<DriverView> & {
  focus?: FocusAnalysis | null;
  accounts?: PostosAnalyticsAccount[];
  liftTable?: LiftTable;
};

const LIFT_TABLE_TAG = 'lift-table';
const LOOP_TAG = 'marketing-loop';

@Injectable()
export class PerformanceAnalystService {
  private readonly logger = new Logger(PerformanceAnalystService.name);

  constructor(
    private readonly reader: PostosAnalyticsReader,
    private readonly tagger: PostTaggerService,
    private readonly memory: MemoryService,
    private readonly performance: CreativePerformanceService,
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async run(
    brand: MarketingBrand,
    options: { focusPostId?: string; signal?: AbortSignal; run?: RunHandle } = {},
  ): Promise<AnalystResult> {
    try {
      const accounts = await this.reader.accounts(brand);
      const rows = await this.reader.published(brand, this.since(), accounts);
      const stored = await this.storedLiftTable(brand);
      const tags = new Map<string, Partial<PostLabels>>();

      let table = stored;
      if (!table) {
        await this.tagRows(brand, rows, tags, options);
        table = this.lift(brand, rows, tags);
        await this.storeInsights(brand, table);
      }

      const focus = options.focusPostId
        ? await this.analyzeFocus(brand, rows, tags, options.focusPostId, options)
        : null;

      return {
        status: 'ok',
        drivers: ownDrivers(table),
        coldStart: table.coldStart,
        liftTable: table,
        focus,
        accounts,
      };
    } catch (error) {
      return { status: 'failed', error: safeErrorMessage(error) };
    }
  }

  /**
   * The weekly Feedback step: re-tag everything published, record performance
   * for the posts this loop created (found by `externalRef`), recompute lift.
   * Throws on failure so the caller keeps last week's tables.
   */
  async refresh(
    brand: MarketingBrand,
    options: { run?: RunHandle } = {},
  ): Promise<{ measured: number; liftTable: LiftTable }> {
    const accounts = await this.reader.accounts(brand);
    const rows = await this.reader.published(brand, this.since(), accounts);
    const tags = new Map<string, Partial<PostLabels>>();
    await this.tagRows(brand, rows, tags, options);

    let measured = 0;
    const ours = rows.filter((row) => row.externalRef && row.stats);
    const briefs = ours.length
      ? await this.prisma.postBrief.findMany({
          where: { brandId: brand.id, id: { in: ours.map((row) => row.externalRef!) } },
          select: { id: true, contentId: true, driverIds: true },
        })
      : [];
    const byId = new Map(briefs.map((brief) => [brief.id, brief]));

    for (const row of ours) {
      const brief = byId.get(row.externalRef!);
      if (!brief?.contentId || !isPostosPlatform(row.platform)) continue;
      const labels = tags.get(row.variantId) ?? {};
      await this.performance.record({
        contentId: brief.contentId,
        platform: row.platform,
        metrics: {
          impressions: row.stats?.impressions ?? undefined,
          reach: row.stats?.reach ?? undefined,
          likes: row.stats?.likes ?? undefined,
          comments: row.stats?.comments ?? undefined,
          shares: row.stats?.shares ?? undefined,
          saves: row.stats?.saves ?? undefined,
        },
        measuredAt: row.stats?.capturedAt ? new Date(row.stats.capturedAt) : this.clock.now(),
        publishedAt: row.publishedAtDate,
        features: {
          ...labels,
          platform: row.platform.toLowerCase(),
          pillarSetVersion: brand.pillarSetVersion,
          driverBuilt: brief.driverIds.some((id) => id.startsWith('own:')),
        },
        raw: { postosPostId: row.postId, postosVariantId: row.variantId, source: row.source ?? null },
      });
      await this.rememberFeatures(brand, brief.contentId, row, labels);
      measured++;
    }

    const table = this.lift(brand, rows, tags);
    await this.storeInsights(brand, table);
    return { measured, liftTable: table };
  }

  private since(): Date {
    return new Date(this.clock.now().getTime() - ANALYST_LOOKBACK_MS);
  }

  /** The brand's own published text, labelled in batches; cached per post-agent variant. */
  private async tagRows(
    brand: MarketingBrand,
    rows: PublishedRow[],
    tags: Map<string, Partial<PostLabels>>,
    options: { signal?: AbortSignal; run?: RunHandle } = {},
  ): Promise<void> {
    const withText = rows.filter((row) => row.text?.trim());
    const results = await this.tagger.tagMany(
      brand,
      withText.map((row) => ({ mediaId: ownCacheKey(row), text: row.text!, format: ownFormat(row) })),
      options,
    );
    withText.forEach((row, index) => {
      const result = results[index];
      tags.set(row.variantId, {
        format: ownFormat(row),
        hook_type: result.hook_type,
        cta_type: result.cta_type,
        topic_pillar: result.topic_pillar,
      });
    });
  }

  private lift(
    brand: MarketingBrand,
    rows: PublishedRow[],
    tags: Map<string, Partial<PostLabels>>,
  ): LiftTable {
    return computeLift(
      rows.map((row) => ({
        id: row.variantId,
        engagementRate: engagementRateOf(row.stats),
        labels: tags.get(row.variantId) ?? { format: ownFormat(row) },
        pillarSetVersion: brand.pillarSetVersion,
      })),
      { pillarSetVersion: brand.pillarSetVersion },
    );
  }

  private async storedLiftTable(brand: MarketingBrand): Promise<LiftTable | null> {
    const since = new Date(this.clock.now().getTime() - LIFT_TABLE_MAX_AGE_MS);
    const row = await this.prisma.memory.findFirst({
      where: {
        brandId: brand.id,
        kind: MemoryKind.PERFORMANCE_INSIGHT,
        tags: { has: LIFT_TABLE_TAG },
        createdAt: { gt: since },
      },
      orderBy: { createdAt: 'desc' },
      select: { metadata: true },
    });
    const table = (row?.metadata as { table?: LiftTable } | undefined)?.table;
    // A table from another pillar set compares labels that no longer exist.
    return table && table.pillarSetVersion === brand.pillarSetVersion ? table : null;
  }

  /** Replaces the loop's previous insights, so recall never mixes two weeks' tables. */
  private async storeInsights(brand: MarketingBrand, table: LiftTable): Promise<void> {
    await this.prisma.memory.deleteMany({
      where: { brandId: brand.id, kind: MemoryKind.PERFORMANCE_INSIGHT, tags: { has: LOOP_TAG } },
    });

    const summary = table.coldStart
      ? `Cold start: ${table.postCount} of the brand's own posts have analytics (20 needed before own data steers planning).`
      : `Own performance (pillar set v${table.pillarSetVersion}, ${table.postCount} posts, median engagement rate ${(table.overallMedianEngagementRate * 100).toFixed(2)}%).`;

    await this.memory.rememberMany([
      {
        brandId: brand.id,
        layer: MemoryLayer.STATISTICAL,
        kind: MemoryKind.PERFORMANCE_INSIGHT,
        content: summary,
        importance: 0.6,
        tags: [LOOP_TAG, LIFT_TABLE_TAG, `pillarset-v${table.pillarSetVersion}`],
        metadata: {
          table,
          computedAt: this.clock.now().toISOString(),
        } as unknown as Prisma.InputJsonValue,
      },
      ...table.drivers.map((driver) => ({
        brandId: brand.id,
        layer: MemoryLayer.STATISTICAL,
        kind: MemoryKind.PERFORMANCE_INSIGHT,
        content: `Own data: ${describeDriver(driver.feature, driver.value)} gets ${(driver.lift ?? 0).toFixed(2)}× the median engagement rate (n=${driver.n}).`,
        importance: 0.7,
        tags: [LOOP_TAG, 'driver', `pillarset-v${table.pillarSetVersion}`],
        metadata: { ...driver },
      })),
    ]);
  }

  private async analyzeFocus(
    brand: MarketingBrand,
    rows: PublishedRow[],
    tags: Map<string, Partial<PostLabels>>,
    postId: string,
    options: { signal?: AbortSignal; run?: RunHandle } = {},
  ): Promise<FocusAnalysis | null> {
    const variants = rows.filter((row) => row.postId === postId);
    if (!variants.length) return null;

    const primary =
      variants.find((row) => engagementRateOf(row.stats) !== null) ?? variants[0];
    const accountRates = rows
      .filter((row) => row.accountId === primary.accountId && row.postId !== postId)
      .map((row) => engagementRateOf(row.stats))
      .filter((rate): rate is number => rate !== null);
    const engagementRate = engagementRateOf(primary.stats);
    const accountMedian = accountRates.length ? median(accountRates) : null;
    const at24h = await this.compareAt24h(brand, rows, primary);

    let labels = tags.get(primary.variantId) ?? null;
    if (!labels && primary.text?.trim()) {
      const [result] = await this.tagger.tagMany(
        brand,
        [{ mediaId: ownCacheKey(primary), text: primary.text, format: ownFormat(primary) }],
        options,
      );
      labels = {
        format: ownFormat(primary),
        hook_type: result.hook_type,
        cta_type: result.cta_type,
        topic_pillar: result.topic_pillar,
      };
    }

    return {
      postId,
      platforms: [...new Set(variants.map((row) => row.platform))],
      accountsByPlatform: Object.fromEntries(variants.map((row) => [row.platform, row.accountId])),
      variantIds: variants.map((row) => row.variantId),
      excerpt: excerptOf(primary.text ?? ''),
      engagementRate,
      accountMedian,
      basis: at24h ? '24h' : 'early_data',
      at24h,
      multiple: at24h
        ? at24h.multiple
        : engagementRate !== null && accountMedian && accountMedian > 0
          ? engagementRate / accountMedian
          : null,
      labels,
    };
  }

  /**
   * The post's OwnPostSnapshot against the earlier ones of the same account
   * (the watch job wrote them at 24 hours). Null — the "early data" path —
   * without a snapshot for this post or with fewer than 5 earlier ones.
   */
  private async compareAt24h(
    brand: MarketingBrand,
    rows: PublishedRow[],
    primary: PublishedRow,
  ): Promise<Own24h | null> {
    const sameAccount = rows.filter((row) => row.accountId === primary.accountId).map((row) => row.variantId);
    const snapshots = await this.prisma.ownPostSnapshot.findMany({
      where: { brandId: brand.id, postosVariantId: { in: sameAccount } },
      orderBy: { capturedAt: 'asc' },
    });
    const own = snapshots.find((snapshot) => snapshot.postosVariantId === primary.variantId);
    if (!own) return null;
    const earlier = snapshots.filter(
      (snapshot) => snapshot.postosVariantId !== own.postosVariantId && snapshot.capturedAt < own.capturedAt,
    );
    return compareAt24h(own, earlier);
  }

  private async rememberFeatures(
    brand: MarketingBrand,
    contentId: string,
    row: PublishedRow,
    labels: Partial<PostLabels>,
  ): Promise<void> {
    const existing = await this.prisma.memory.count({
      where: { brandId: brand.id, contentId, kind: MemoryKind.CREATIVE_FEATURES },
    });
    if (existing) return;
    await this.memory.remember({
      brandId: brand.id,
      contentId,
      layer: MemoryLayer.STATISTICAL,
      kind: MemoryKind.CREATIVE_FEATURES,
      content: Object.entries({ platform: row.platform.toLowerCase(), ...labels })
        .map(([key, value]) => `${key}=${String(value)}`)
        .join(', '),
      platform: row.platform as Platform,
      importance: 0.4,
      tags: [LOOP_TAG],
      metadata: { ...labels, postosVariantId: row.variantId },
    });
  }
}

/** TagCache key of one of the brand's own published variants (never a Meta media id). */
function ownCacheKey(row: Pick<PublishedRow, 'variantId'>): string {
  return `postos:${row.variantId}`;
}

/** post-agent can only publish single images to Instagram; text elsewhere unless media went with it. */
export function ownFormat(row: Pick<PublishedRow, 'mediaType' | 'mediaCount' | 'platform'>): Format {
  if (row.mediaType) return formatFromMediaType(row.mediaType);
  if ((row.mediaCount ?? 0) > 1) return 'carousel';
  if ((row.mediaCount ?? 0) === 1 || row.platform === 'INSTAGRAM') return 'single_image';
  return 'text';
}

export function ownDrivers(table: LiftTable): DriverView[] {
  return table.drivers.map((bucket) => ({
    id: driverId('own', bucket.feature, bucket.value),
    source: 'own',
    feature: bucket.feature,
    value: bucket.value,
    n: bucket.n,
    lift: bucket.lift,
  }));
}

/** What the top signals have in common, as competitor-sourced drivers. */
export function competitorDrivers(
  signals: ReadonlyArray<{ labels: Partial<PostLabels>; outlierScore: number }>,
): DriverView[] {
  const buckets = new Map<string, { feature: LabelFeature; value: string; scores: number[] }>();
  for (const signal of signals) {
    for (const feature of ['format', 'hook_type', 'cta_type', 'topic_pillar'] as const) {
      const value = signal.labels[feature];
      if (!value) continue;
      const key = `${feature}=${value}`;
      const bucket = buckets.get(key) ?? { feature, value, scores: [] };
      bucket.scores.push(signal.outlierScore);
      buckets.set(key, bucket);
    }
  }
  return [...buckets.values()]
    .filter((bucket) => bucket.scores.length >= 2)
    .map((bucket) => ({
      id: driverId('competitor', bucket.feature, bucket.value),
      source: 'competitor' as const,
      feature: bucket.feature,
      value: bucket.value,
      n: bucket.scores.length,
      avgOutlier: bucket.scores.reduce((sum, score) => sum + score, 0) / bucket.scores.length,
    }))
    .sort((a, b) => b.n - a.n || (b.avgOutlier ?? 0) - (a.avgOutlier ?? 0));
}

export function describeDriver(feature: string, value: string): string {
  switch (feature) {
    case 'hook_type':
      return `${value.replace('_', '-')} hooks`;
    case 'cta_type':
      return value === 'none' ? 'posts without a call to action' : `"${value}" calls to action`;
    case 'topic_pillar':
      return `the "${value}" pillar`;
    default:
      return `${value.replace('_', ' ')} posts`;
  }
}

function excerptOf(text: string): string {
  const first = text.trim().split(/\r?\n/)[0] ?? '';
  return first.length > 60 ? `${first.slice(0, 57).trimEnd()}…` : first;
}
