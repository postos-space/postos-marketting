import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK, type Clock } from '../../common/clock/clock.js';
import type { PostosPlatform } from '../../clients/postos/postos-api.types.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import type { DriverView } from '../agents/performance-analyst.service.js';
import { StrategistAgent, StrategistOutputError } from '../agents/strategist.agent.js';
import { canReuseStage1 } from '../batch-plan.pure.js';
import type { BatchPlanDoc, MarketingJobOf } from '../marketing.schemas.js';
import { AgentRunRecorder } from '../services/agent-run.recorder.js';
import { BatchPlanService, planImageNote, type PlanStage1 } from '../services/batch-plan.service.js';
import { BriefService } from '../services/brief.service.js';
import { MarketingBrandService } from '../services/marketing-brand.service.js';
import { MarketingChatService } from '../services/marketing-chat.service.js';
import { PlanningContextService } from '../services/planning-context.service.js';
import { PostosAnalyticsReader } from '../services/postos-analytics.reader.js';
import { SignalStore, type SignalView } from '../services/signal-store.service.js';
import { Stage1Runner } from '../stage1.runner.js';
import { DeferJobError, PlanningAbortedError } from './job-errors.js';
import { accountsFooter, etaText } from './job-text.js';

/**
 * MARKETING_BATCH_PLAN (build plan §7.2): only when the user asks. Analyst ∥
 * Scout (or the rejected plan's Stage 1 while under 24 hours old) → Strategist
 * (N briefs) → a BatchPlan AWAITING_APPROVAL shown in chat. Nothing is written
 * until the user approves it.
 */

@Injectable()
export class BatchPlanJob {
  private readonly logger = new Logger(BatchPlanJob.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly brands: MarketingBrandService,
    private readonly stage1: Stage1Runner,
    private readonly strategist: StrategistAgent,
    private readonly context: PlanningContextService,
    private readonly reader: PostosAnalyticsReader,
    private readonly signals: SignalStore,
    private readonly briefs: BriefService,
    private readonly plans: BatchPlanService,
    private readonly recorder: AgentRunRecorder,
    private readonly chat: MarketingChatService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async handle(
    job: MarketingJobOf<'MARKETING_BATCH_PLAN'>,
    attempt: number,
    maxAttempts: number,
  ): Promise<unknown> {
    const existing = await this.plans.byRequestKey(job.requestKey);
    if (existing) {
      await this.announce(existing.id);
      return { planId: existing.id, resumed: true };
    }

    const brand = await this.brands.load(job.brandId);
    const conversationId = await this.chat.resolveConversation(brand.id, job.conversationId);

    try {
      const inputs = await this.stage1Inputs(job, brand, conversationId);
      const plan = await this.recorder.track(
        {
          brandId: brand.id,
          agentType: 'marketing.strategist',
          conversationId,
          input: { kind: 'BATCH', count: job.count, platforms: inputs.stage1.platforms },
        },
        async (run) =>
          this.strategist.plan(
            {
              brand,
              kind: 'BATCH',
              count: job.count,
              platforms: inputs.stage1.platforms,
              signals: inputs.signals,
              drivers: inputs.drivers,
              memories: await this.context.memories(brand, { includeInsights: inputs.useStoredInsights }),
              recentBriefs: await this.briefs.recent(brand.id),
              feedback: job.feedback ?? null,
              degraded: inputs.stage1.degraded,
            },
            run,
          ),
        (result) => ({ briefs: result.briefs.length }),
      );

      const doc: BatchPlanDoc = {
        rationale: plan.output.rationale,
        pillarMix: plan.output.pillarMix,
        formatMix: plan.output.formatMix,
        briefs: plan.briefs.map((brief) => ({
          id: randomUUID(),
          pillar: brief.pillar,
          format: brief.format,
          hook_type: brief.hook_type,
          cta_type: brief.cta_type,
          angle: brief.angle,
          platforms: brief.platforms,
          suggestedLocalTime: brief.suggestedLocalTime ?? null,
          imageSource: 'GENERATE',
          userImageKey: null,
          signalIds: brief.signalIds,
          driverIds: brief.driverIds,
        })),
      };

      const { plan: row, created } = await this.plans.create({
        brandId: brand.id,
        requestKey: job.requestKey,
        conversationId,
        requestedById: job.requestedById ?? null,
        requestedCount: job.count,
        pillarSetVersion: brand.pillarSetVersion,
        plan: doc,
        stage1: inputs.stage1,
        stage1At: inputs.stage1At,
        degraded: inputs.stage1.degraded,
        rejectCount: job.rejectCount,
        feedback: job.feedback ?? null,
        previousPlanId: job.previousPlanId ?? null,
      });
      if (created) await this.announce(row.id);
      return { planId: row.id };
    } catch (error) {
      if (error instanceof DeferJobError) throw error;
      if (attempt >= maxAttempts) {
        const reason =
          error instanceof PlanningAbortedError || error instanceof StrategistOutputError
            ? error.message
            : 'something went wrong while planning';
        await this.chat.post({
          brandId: brand.id,
          conversationId,
          kind: 'planning_failed',
          text: `I couldn't put together a plan for ${job.count} posts: ${reason}. Ask me again in a bit.`,
        });
      }
      throw error;
    }
  }

  private async stage1Inputs(
    job: MarketingJobOf<'MARKETING_BATCH_PLAN'>,
    brand: Awaited<ReturnType<MarketingBrandService['load']>>,
    conversationId: string,
  ): Promise<{
    signals: SignalView[];
    drivers: DriverView[];
    stage1: PlanStage1;
    stage1At: Date;
    useStoredInsights: boolean;
  }> {
    const previous = job.previousPlanId ? await this.plans.get(brand.id, job.previousPlanId) : null;
    if (previous && canReuseStage1(previous.stage1At, this.clock.now())) {
      const stage1 = previous.stage1 as unknown as PlanStage1;
      return {
        signals: await this.signals.byIds(brand.id, stage1.signalIds ?? []),
        drivers: (stage1.drivers ?? []) as DriverView[],
        stage1,
        stage1At: previous.stage1At,
        useStoredInsights: stage1.degraded?.includes('analyst') ?? false,
      };
    }

    const { decision, analyst, unscored } = await this.stage1.run(brand, { conversationId });
    if (decision.action === 'defer') {
      if (!job.notBefore) {
        await this.chat.post({
          brandId: brand.id,
          conversationId,
          kind: 'deferred',
          text: `Instagram's hourly limit for market research is used up, so your plan for ${job.count} posts will be ready ${etaText(decision.notBefore)}.`,
          data: { notBefore: decision.notBefore.toISOString() },
        });
      }
      throw new DeferJobError(decision.notBefore, 'Meta hourly budget exhausted, no fresh signals');
    }
    if (decision.action === 'abort') throw new PlanningAbortedError(decision.reason);

    const accounts =
      (analyst.status === 'ok' ? analyst.accounts : undefined) ?? (await this.reader.accounts(brand));
    const platforms: PostosPlatform[] = PlanningContextService.publishablePlatforms(accounts);
    if (!platforms.length) {
      throw new PlanningAbortedError('the brand has no connected platform post-agent can publish to');
    }

    return {
      signals: decision.signals,
      drivers: decision.drivers,
      stage1: {
        signalIds: decision.signals.map((signal) => signal.id),
        driverIds: decision.drivers.map((driver) => driver.id),
        drivers: decision.drivers,
        degraded: decision.degraded,
        platforms,
        accounts: PostosAnalyticsReader.accountMap(accounts),
        unscored,
      },
      stage1At: this.clock.now(),
      useStoredInsights: decision.useStoredInsights,
    };
  }

  /** The plan, in chat, once — a redelivery that finds it already posted says nothing. */
  private async announce(planId: string): Promise<void> {
    const already = await this.prisma.message.count({
      where: { content: { path: ['marketing', 'planId'], equals: planId } },
    });
    if (already) return;

    const plan = await this.prisma.batchPlan.findUniqueOrThrow({ where: { id: planId } });
    const doc = plan.plan as unknown as BatchPlanDoc;
    const mix = doc.pillarMix
      .map((entry) => `${entry.pillar} ${Math.round(entry.share * 100)}%`)
      .join(', ');
    const lines = [
      `Here's a plan for ${doc.briefs.length} post${doc.briefs.length === 1 ? '' : 's'}${mix ? ` (${mix})` : ''}:`,
      ...doc.briefs.map(
        (brief, index) =>
          `${index + 1}. [${brief.platforms.join(', ')}] ${brief.pillar} · ${brief.format.replace('_', ' ')} · ${brief.hook_type.replace('_', '-')} hook · CTA ${brief.cta_type} — ${brief.angle} (post id ${brief.id})`,
      ),
      doc.rationale ? `Why: ${doc.rationale}` : '',
      plan.degraded.length ? `Note: built with partial data (${plan.degraded.join(', ')}).` : '',
      'Approve it, tell me what to change, or reject it with feedback.',
      // Images only for the posts that carry one; the others go out as text.
      planImageNote(doc.briefs),
      accountsFooter((plan.stage1 as unknown as PlanStage1).unscored),
    ].filter(Boolean);

    await this.chat.post({
      brandId: plan.brandId,
      conversationId: plan.conversationId,
      kind: 'batch_plan',
      text: lines.join('\n'),
      data: { planId, briefIds: doc.briefs.map((brief) => brief.id) },
    });
  }
}
