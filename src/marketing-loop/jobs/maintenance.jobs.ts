import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK, type Clock } from '../../common/clock/clock.js';
import { safeErrorMessage } from '../../common/observability/redact.js';
import {
  META_GRAPH_CLIENT,
  MetaAuthError,
  MetaNotConfiguredError,
  type MetaGraphApi,
} from '../../clients/meta/meta-graph.client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { PerformanceAnalystService } from '../agents/performance-analyst.service.js';
import { TrendScoutService } from '../agents/trend-scout.service.js';
import {
  REFRESH_FAILURE_ALERT_STREAK,
  SIGNAL_RETENTION_MS,
  TOKEN_EXPIRY_ALERT_MS,
} from '../marketing.constants.js';
import type { MarketingJobOf } from '../marketing.schemas.js';
import { AgentRunRecorder } from '../services/agent-run.recorder.js';
import { AlertService } from '../services/alert.service.js';
import { BatchPlanService } from '../services/batch-plan.service.js';
import { MarketingBrandService, isLinked } from '../services/marketing-brand.service.js';
import { MarketingQueue } from '../services/marketing-queue.js';
import { SignalStore } from '../services/signal-store.service.js';
import {
  META_TOKEN_STATE,
  SystemStateService,
  refreshFailuresKey,
  type MetaTokenState,
} from '../services/system-state.service.js';
import { DeferJobError } from './job-errors.js';

/**
 * MARKETING_REFRESH (weekly): Scout refresh + Feedback — read analytics for
 * the posts this loop created, re-tag what was published, record
 * CreativePerformance, recompute lift, update memories. Creates no drafts.
 *
 * On failure the previous signals and lift tables stay as they are; SQS
 * retries, and two failed weeks in a row alert the founder.
 */
@Injectable()
export class RefreshJob {
  private readonly logger = new Logger(RefreshJob.name);

  constructor(
    private readonly brands: MarketingBrandService,
    private readonly scout: TrendScoutService,
    private readonly analyst: PerformanceAnalystService,
    private readonly recorder: AgentRunRecorder,
    private readonly state: SystemStateService,
    private readonly alerts: AlertService,
    private readonly queue: MarketingQueue,
  ) {}

  async handle(
    job: MarketingJobOf<'MARKETING_REFRESH'>,
    attempt: number,
    maxAttempts: number,
  ): Promise<unknown> {
    if (!job.brandId) {
      const brandIds = await this.brands.linkedBrandIds();
      for (const brandId of brandIds) await this.queue.enqueue({ type: 'MARKETING_REFRESH', brandId });
      return { fannedOut: brandIds.length };
    }

    const brand = await this.brands.load(job.brandId);
    if (!isLinked(brand)) return { skipped: 'not_linked' };

    try {
      const scout = await this.recorder.track(
        { brandId: brand.id, agentType: 'marketing.scout', input: { refresh: true } },
        async (run) => {
          const result = await this.scout.run(brand, { reuseWithinMs: 0, run });
          if (result.status === 'failed') throw new Error(`Scout refresh failed: ${result.error}`);
          return result;
        },
        (result) => ({ status: result.status }),
      );
      if (scout.status === 'budget') {
        throw new DeferJobError(scout.notBefore, 'Meta hourly budget exhausted');
      }

      const feedback = await this.recorder.track(
        { brandId: brand.id, agentType: 'marketing.feedback', input: {} },
        (run) => this.analyst.refresh(brand, { run }),
        (result) => ({
          measured: result.measured,
          coldStart: result.liftTable.coldStart,
          drivers: result.liftTable.drivers.length,
        }),
      );

      await this.state.set(refreshFailuresKey(brand.id), 0);
      return { signals: scout.signals.length, measured: feedback.measured };
    } catch (error) {
      if (error instanceof DeferJobError) throw error;
      if (attempt >= maxAttempts) {
        const streak = ((await this.state.get<number>(refreshFailuresKey(brand.id))) ?? 0) + 1;
        await this.state.set(refreshFailuresKey(brand.id), streak);
        if (streak >= REFRESH_FAILURE_ALERT_STREAK) {
          await this.alerts.raise(
            'refresh_failing',
            `Weekly refresh failed ${streak} weeks in a row: ${safeErrorMessage(error)}`,
            { brandId: brand.id, streak },
          );
        }
      }
      throw error;
    }
  }
}

/**
 * MARKETING_TOKEN_CHECK (daily): `debug_token` on the house token. Invalid →
 * alert, and every Scout degrades to stored signals until it is fixed.
 * Expiring within 7 days → alert. Runbook: deploy/README.md.
 */
@Injectable()
export class TokenCheckJob {
  private readonly logger = new Logger(TokenCheckJob.name);

  constructor(
    @Inject(META_GRAPH_CLIENT) private readonly meta: MetaGraphApi,
    private readonly state: SystemStateService,
    private readonly alerts: AlertService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async handle(_job: MarketingJobOf<'MARKETING_TOKEN_CHECK'>): Promise<MetaTokenState | { skipped: string }> {
    const now = this.clock.now();
    let state: MetaTokenState;
    try {
      const info = await this.meta.debugToken();
      const expiries = [info.expiresAt, info.dataAccessExpiresAt].filter(
        (value): value is Date => value instanceof Date,
      );
      const soonest = expiries.length
        ? new Date(Math.min(...expiries.map((value) => value.getTime())))
        : null;
      state = {
        valid: info.isValid,
        checkedAt: now.toISOString(),
        expiresAt: soonest?.toISOString() ?? null,
        error: info.error,
      };
      if (!info.isValid) {
        await this.alerts.raise('meta_token_invalid', `House Instagram token is invalid: ${info.error ?? 'no reason given'}`);
      } else if (soonest && soonest.getTime() - now.getTime() < TOKEN_EXPIRY_ALERT_MS) {
        await this.alerts.raise(
          'meta_token_expiring',
          `House Instagram token expires ${soonest.toISOString()}; re-mint it (deploy/README.md)`,
          { expiresAt: soonest.toISOString() },
        );
      }
    } catch (error) {
      if (error instanceof MetaNotConfiguredError) {
        this.logger.warn('Meta Graph is not configured; skipping the token check');
        return { skipped: 'not_configured' };
      }
      if (!(error instanceof MetaAuthError)) throw error;
      state = { valid: false, checkedAt: now.toISOString(), expiresAt: null, error: error.message };
      await this.alerts.raise('meta_token_invalid', `House Instagram token was refused: ${error.message}`);
    }

    await this.state.set(META_TOKEN_STATE, state);
    return state;
  }
}

/**
 * MARKETING_RETENTION (daily): TrendSignals, competitor media snapshots and
 * the tag cache go after 90 days (Meta Platform Data), stale throttle rows go,
 * and plans left waiting 7 days expire.
 */
@Injectable()
export class RetentionJob {
  constructor(
    private readonly signals: SignalStore,
    private readonly plans: BatchPlanService,
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async handle(_job: MarketingJobOf<'MARKETING_RETENTION'>): Promise<unknown> {
    const now = this.clock.now().getTime();
    const { signals, snapshots, tagCache } = await this.signals.deleteCreatedBefore(
      new Date(now - SIGNAL_RETENTION_MS),
    );
    const { count: reservations } = await this.prisma.metaCallReservation.deleteMany({
      where: { reservedAt: { lt: new Date(now - 86_400_000) } },
    });
    const plans = await this.plans.expireStale();
    return { signals, snapshots, tagCache, reservations, plans };
  }
}
