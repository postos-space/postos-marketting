import { Injectable } from '@nestjs/common';
import { safeErrorMessage } from '../common/observability/redact.js';
import { withTimeout } from '../common/utils/concurrency.util.js';
import {
  PerformanceAnalystService,
  competitorDrivers,
  type AnalystResult,
  type DriverView,
} from './agents/performance-analyst.service.js';
import { TrendScoutService, type ScoutResult } from './agents/trend-scout.service.js';
import { STAGE_TIMEOUT_MS, STORED_SIGNAL_MAX_AGE_MS } from './marketing.constants.js';
import { AgentRunRecorder } from './services/agent-run.recorder.js';
import type { MarketingBrand } from './services/marketing-brand.service.js';
import { SignalStore, type SignalView } from './services/signal-store.service.js';
import { decideStage1, type Stage1Decision } from './stage1.pure.js';

/**
 * Stage 1: Analyst ∥ Scout under `Promise.allSettled`, 60 seconds each, then
 * the failure table decides what the Strategist may plan from.
 */

export interface Stage1Run {
  decision: Stage1Decision<SignalView, DriverView>;
  scout: ScoutResult;
  analyst: AnalystResult;
}

class StageFailed extends Error {}

@Injectable()
export class Stage1Runner {
  constructor(
    private readonly scout: TrendScoutService,
    private readonly analyst: PerformanceAnalystService,
    private readonly signals: SignalStore,
    private readonly recorder: AgentRunRecorder,
  ) {}

  async run(
    brand: MarketingBrand,
    options: { focusPostId?: string; conversationId?: string | null } = {},
  ): Promise<Stage1Run> {
    const [scoutSettled, analystSettled] = await Promise.allSettled([
      this.recorder.track(
        {
          brandId: brand.id,
          agentType: 'marketing.scout',
          conversationId: options.conversationId,
          model: 'jev',
          input: {
            competitors: brand.competitorHandles.length,
            seedHashtags: brand.seedHashtags.length,
          },
        },
        async () => {
          const result = await withTimeout(
            (signal) => this.scout.run(brand, { signal }),
            STAGE_TIMEOUT_MS,
            'Trend Scout',
          );
          // A failed outcome is recorded as a failed run, then handed back as data.
          if (result.status === 'failed') throw new StageFailed(result.error);
          return result;
        },
        (result) => ({
          status: result.status,
          ...(result.status === 'ok'
            ? { signals: result.signals.length, reused: result.reused, hashtagsSkipped: result.hashtagsSkipped }
            : {}),
        }),
      ),
      this.recorder.track(
        {
          brandId: brand.id,
          agentType: 'marketing.analyst',
          conversationId: options.conversationId,
          model: 'jev',
          input: { focusPostId: options.focusPostId ?? null },
        },
        async () => {
          const result = await withTimeout(
            (signal) => this.analyst.run(brand, { focusPostId: options.focusPostId, signal }),
            STAGE_TIMEOUT_MS,
            'Performance Analyst',
          );
          if (result.status === 'failed') throw new StageFailed(result.error);
          return result;
        },
        (result) =>
          result.status === 'ok'
            ? { drivers: result.drivers.length, coldStart: result.coldStart }
            : {},
      ),
    ]);

    const scout: ScoutResult =
      scoutSettled.status === 'fulfilled'
        ? scoutSettled.value
        : { status: 'failed', error: safeErrorMessage(scoutSettled.reason) };
    const analyst: AnalystResult =
      analystSettled.status === 'fulfilled'
        ? analystSettled.value
        : { status: 'failed', error: safeErrorMessage(analystSettled.reason) };

    const stored =
      scout.status === 'ok'
        ? []
        : await this.signals.latestSelected(brand.id, STORED_SIGNAL_MAX_AGE_MS);

    const decision = decideStage1(scout, analyst, stored);
    if (decision.action !== 'proceed') return { decision, scout, analyst };

    // Own data wins on conflicts: a competitor driver for a value the brand
    // already has its own evidence on is left out.
    const ownKeys = new Set(decision.drivers.map((driver) => `${driver.feature}=${driver.value}`));
    const fromSignals = competitorDrivers(decision.signals).filter(
      (driver) => !ownKeys.has(`${driver.feature}=${driver.value}`),
    );
    return {
      decision: { ...decision, drivers: [...decision.drivers, ...fromSignals] },
      scout,
      analyst,
    };
  }
}
