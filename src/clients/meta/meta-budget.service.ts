import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CLOCK, type Clock } from '../../common/clock/clock.js';
import { AppConfig, CONFIG_KEY } from '../../config/configuration.js';
import {
  HASHTAG_UNIQUE_LIMIT,
  HASHTAG_WINDOW_MS,
  META_CALL_WINDOW_MS,
  hashtagBudgetDecision,
  metaThrottleDecision,
  normalizeHashtag,
  type ThrottleDecision,
} from '../../marketing-loop/budget.pure.js';
import { PrismaService } from '../../prisma/prisma.service.js';

/**
 * DB-backed budgets for the house account (build plan §5.2). Several Lambda
 * containers run Scouts at once, so each decision is taken under a Postgres
 * advisory lock — otherwise two Scouts could both claim the 30th hashtag.
 */

const HASHTAG_BUDGET_LOCK = 72_010_001;
const META_CALLS_LOCK = 72_010_002;

export class HashtagBudgetExhaustedError extends Error {
  constructor(readonly nextFreeAt: Date | null) {
    super(
      `The house account has used its ${HASHTAG_UNIQUE_LIMIT} unique hashtags for the rolling 7 days`,
    );
    this.name = 'HashtagBudgetExhaustedError';
  }
}

export interface HashtagSlot {
  tag: string;
  decision: 'reuse' | 'consume';
  /** Meta's id from an earlier search, so the caller can skip ig_hashtag_search. */
  hashtagId: string | null;
}

@Injectable()
export class HashtagBudgetService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Claims (or reuses) a slot; refuses the 31st unique hashtag in 7 days. */
  async acquire(tag: string): Promise<HashtagSlot> {
    const key = normalizeHashtag(tag);
    const now = this.clock.now();
    const windowStart = new Date(now.getTime() - HASHTAG_WINDOW_MS);

    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${HASHTAG_BUDGET_LOCK}::bigint)`;
      const uses = await tx.hashtagBudgetUse.findMany({
        where: { firstUsedAt: { gt: windowStart } },
        select: { tag: true, firstUsedAt: true, hashtagId: true },
      });

      const decision = hashtagBudgetDecision(uses, key, now);
      if (decision === 'refuse') {
        const oldest = uses.reduce<Date | null>(
          (min, use) => (!min || use.firstUsedAt < min ? use.firstUsedAt : min),
          null,
        );
        throw new HashtagBudgetExhaustedError(
          oldest ? new Date(oldest.getTime() + HASHTAG_WINDOW_MS) : null,
        );
      }
      if (decision === 'reuse') {
        return {
          tag: key,
          decision,
          hashtagId: uses.find((use) => use.tag === key)?.hashtagId ?? null,
        };
      }

      const row = await tx.hashtagBudgetUse.upsert({
        where: { tag: key },
        create: { tag: key, firstUsedAt: now },
        // A hashtag whose window lapsed counts again from now; its id is stable.
        update: { firstUsedAt: now },
        select: { hashtagId: true },
      });
      return { tag: key, decision, hashtagId: row.hashtagId };
    });
  }

  async recordHashtagId(tag: string, hashtagId: string): Promise<void> {
    await this.prisma.hashtagBudgetUse.updateMany({
      where: { tag: normalizeHashtag(tag) },
      data: { hashtagId },
    });
  }
}

@Injectable()
export class MetaCallThrottle {
  private readonly budget: number;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
    configService: ConfigService,
  ) {
    this.budget =
      configService.getOrThrow<AppConfig>(CONFIG_KEY).marketing.meta.hourlyCallBudget;
  }

  /**
   * Reserves `calls` against the rolling hour. When they do not fit, nothing is
   * reserved and `notBefore` says when they will.
   */
  async reserve(calls: number, purpose: string): Promise<ThrottleDecision> {
    const now = this.clock.now();
    const windowStart = new Date(now.getTime() - META_CALL_WINDOW_MS);

    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${META_CALLS_LOCK}::bigint)`;
      const reservations = await tx.metaCallReservation.findMany({
        where: { reservedAt: { gt: windowStart } },
        select: { calls: true, reservedAt: true },
      });

      const decision = metaThrottleDecision(reservations, calls, now, this.budget);
      if (decision.ok) {
        await tx.metaCallReservation.create({
          data: { calls, purpose: purpose.slice(0, 200), reservedAt: now },
        });
      }
      return decision;
    });
  }
}
