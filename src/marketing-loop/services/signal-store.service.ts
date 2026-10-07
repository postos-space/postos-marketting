import { Inject, Injectable } from '@nestjs/common';
import { Prisma, SignalSource, type TrendSignal } from '@prisma/client';
import { CLOCK, type Clock } from '../../common/clock/clock.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import type { PostLabels } from '../labels.js';

/**
 * TrendSignal persistence. A signal row never holds a caption — only counts,
 * labels, scores and the MinHash fingerprint the gate compares drafts to.
 */

export interface SignalView {
  id: string;
  source: 'COMPETITOR' | 'HASHTAG';
  labels: PostLabels;
  mediaType: string;
  outlierScore: number;
  brandFit: number;
  percentile: number;
  finalScore: number;
  postedAt: Date;
  createdAt: Date;
  minhash: number[];
  handle: string | null;
  hashtag: string | null;
}

export interface NewSignal {
  source: 'COMPETITOR' | 'HASHTAG';
  competitorHandleId: string | null;
  mediaId: string;
  permalink: string | null;
  handle: string | null;
  hashtag: string | null;
  mediaType: string;
  likeCount: number | null;
  commentsCount: number;
  followersCount: number | null;
  postedAt: Date;
  labels: PostLabels;
  pillarSetVersion: number;
  outlierScore: number;
  brandFit: number;
  percentile: number;
  finalScore: number;
  rank: number;
  selected: boolean;
  minhash: number[];
}

export function toSignalView(row: TrendSignal): SignalView {
  return {
    id: row.id,
    source: row.source,
    labels: row.labels as unknown as PostLabels,
    mediaType: row.mediaType,
    outlierScore: row.outlierScore,
    brandFit: row.brandFit,
    percentile: row.percentile,
    finalScore: row.finalScore,
    postedAt: row.postedAt,
    createdAt: row.createdAt,
    minhash: row.minhash,
    handle: row.handle,
    hashtag: row.hashtag,
  };
}

/** The most recent fingerprints a brand keeps; plenty for a 30-day comparison. */
const BRAND_FINGERPRINT_LIMIT = 3000;

@Injectable()
export class SignalStore {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** The top signals of the brand's latest Scout run younger than `maxAgeMs`. */
  async latestSelected(brandId: string, maxAgeMs: number): Promise<SignalView[]> {
    const since = new Date(this.clock.now().getTime() - maxAgeMs);
    const latest = await this.prisma.trendSignal.findFirst({
      where: { brandId, createdAt: { gt: since } },
      orderBy: { createdAt: 'desc' },
      select: { scoutRunId: true },
    });
    if (!latest) return [];
    const rows = await this.prisma.trendSignal.findMany({
      where: { brandId, scoutRunId: latest.scoutRunId, selected: true },
      orderBy: { rank: 'asc' },
    });
    return rows.map(toSignalView);
  }

  /** Stores the whole ranked list of one run (the backtest reads it); returns the selected ones. */
  async saveRun(brandId: string, scoutRunId: string, signals: NewSignal[]): Promise<SignalView[]> {
    if (!signals.length) return [];
    const now = this.clock.now();
    await this.prisma.trendSignal.createMany({
      data: signals.map((signal) => ({
        brandId,
        scoutRunId,
        competitorHandleId: signal.competitorHandleId,
        source: signal.source === 'COMPETITOR' ? SignalSource.COMPETITOR : SignalSource.HASHTAG,
        mediaId: signal.mediaId,
        permalink: signal.permalink,
        handle: signal.handle,
        hashtag: signal.hashtag,
        mediaType: signal.mediaType,
        likeCount: signal.likeCount,
        commentsCount: signal.commentsCount,
        followersCount: signal.followersCount,
        postedAt: signal.postedAt,
        labels: signal.labels as unknown as Prisma.InputJsonValue,
        pillarSetVersion: signal.pillarSetVersion,
        outlierScore: signal.outlierScore,
        brandFit: signal.brandFit,
        percentile: signal.percentile,
        finalScore: signal.finalScore,
        rank: signal.rank,
        selected: signal.selected,
        minhash: signal.minhash,
        createdAt: now,
      })),
    });
    const rows = await this.prisma.trendSignal.findMany({
      where: { brandId, scoutRunId, selected: true },
      orderBy: { rank: 'asc' },
    });
    return rows.map(toSignalView);
  }

  async byIds(brandId: string, ids: readonly string[]): Promise<SignalView[]> {
    if (!ids.length) return [];
    const rows = await this.prisma.trendSignal.findMany({
      where: { brandId, id: { in: [...ids] } },
      orderBy: { rank: 'asc' },
    });
    return rows.map(toSignalView);
  }

  async fingerprintsFor(brandId: string, ids: readonly string[]): Promise<number[][]> {
    if (!ids.length) return [];
    const rows = await this.prisma.trendSignal.findMany({
      where: { brandId, id: { in: [...ids] } },
      select: { minhash: true },
    });
    return rows.map((row) => row.minhash);
  }

  /** Every fingerprint the brand still has — the gate's fallback set. */
  async brandFingerprints(brandId: string): Promise<number[][]> {
    const rows = await this.prisma.trendSignal.findMany({
      where: { brandId },
      orderBy: { createdAt: 'desc' },
      take: BRAND_FINGERPRINT_LIMIT,
      select: { minhash: true },
    });
    return rows.map((row) => row.minhash);
  }

  async deleteCreatedBefore(cutoff: Date): Promise<number> {
    const { count } = await this.prisma.trendSignal.deleteMany({
      where: { createdAt: { lt: cutoff } },
    });
    return count;
  }
}
