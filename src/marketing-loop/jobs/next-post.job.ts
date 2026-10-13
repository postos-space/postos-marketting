import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  AnalyzedPostStatus,
  ImageSource,
  PostBriefKind,
  PostBriefStatus,
  Prisma,
} from '@prisma/client';
import { CLOCK, type Clock } from '../../common/clock/clock.js';
import type { PostosPlatform } from '../../clients/postos/postos-api.types.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { StrategistAgent, StrategistOutputError } from '../agents/strategist.agent.js';
import { buildAttribution } from '../briefs.pure.js';
import type { MarketingJobOf } from '../marketing.schemas.js';
import { AgentRunRecorder } from '../services/agent-run.recorder.js';
import { AlertService } from '../services/alert.service.js';
import { BriefService } from '../services/brief.service.js';
import { MarketingBrandService } from '../services/marketing-brand.service.js';
import { MarketingChatService } from '../services/marketing-chat.service.js';
import { MarketingQueue } from '../services/marketing-queue.js';
import { PlanningContextService } from '../services/planning-context.service.js';
import { PostosAnalyticsReader } from '../services/postos-analytics.reader.js';
import { Stage1Runner } from '../stage1.runner.js';
import { DeferJobError, PlanningAbortedError } from './job-errors.js';
import { etaText } from './job-text.js';

/**
 * MARKETING_NEXT_POST (build plan §7.2): Analyst ∥ Scout → Strategist (one
 * brief, formats post-agent can publish, the same platforms as the post it
 * follows) → MARKETING_WRITE. The "create more?" question is asked after the
 * handoff, by the handoff job.
 */

@Injectable()
export class NextPostJob {
  private readonly logger = new Logger(NextPostJob.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly brands: MarketingBrandService,
    private readonly stage1: Stage1Runner,
    private readonly strategist: StrategistAgent,
    private readonly context: PlanningContextService,
    private readonly reader: PostosAnalyticsReader,
    private readonly briefs: BriefService,
    private readonly recorder: AgentRunRecorder,
    private readonly chat: MarketingChatService,
    private readonly alerts: AlertService,
    private readonly queue: MarketingQueue,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async handle(
    job: MarketingJobOf<'MARKETING_NEXT_POST'>,
    attempt: number,
    maxAttempts: number,
  ): Promise<unknown> {
    const analyzed = await this.prisma.analyzedPost.findFirst({
      where: { id: job.analyzedPostId, brandId: job.brandId },
    });
    if (!analyzed) return { skipped: 'unknown_analysis' };

    // Redelivered after the brief was planned: make sure its write was enqueued.
    if (analyzed.status === AnalyzedPostStatus.PLANNED && analyzed.briefId) {
      await this.queue.enqueue({ type: 'MARKETING_WRITE', brandId: job.brandId, briefIds: [analyzed.briefId] });
      return { briefId: analyzed.briefId, resumed: true };
    }
    if (analyzed.status !== AnalyzedPostStatus.QUEUED) return { skipped: analyzed.status };

    const brand = await this.brands.load(job.brandId);
    const conversationId = await this.chat.resolveConversation(brand.id);

    try {
      const stage1 = await this.stage1.run(brand, {
        focusPostId: analyzed.postosPostId,
        conversationId,
      });
      const { decision, analyst, unscored } = stage1;

      if (decision.action === 'defer') {
        if (!job.notBefore) {
          await this.chat.post({
            brandId: brand.id,
            conversationId,
            kind: 'deferred',
            text: `Instagram's hourly limit for market research is used up, so your next post will be ready ${etaText(decision.notBefore)}.`,
            data: { notBefore: decision.notBefore.toISOString() },
          });
        }
        throw new DeferJobError(decision.notBefore, 'Meta hourly budget exhausted, no fresh signals');
      }
      if (decision.action === 'abort') throw new PlanningAbortedError(decision.reason);

      const accounts =
        (analyst.status === 'ok' ? analyst.accounts : undefined) ?? (await this.reader.accounts(brand));
      const connected = PlanningContextService.publishablePlatforms(accounts);
      const focus = analyst.status === 'ok' ? (analyst.focus ?? null) : null;
      const followed = (focus?.platforms ?? []).filter((platform): platform is PostosPlatform =>
        connected.includes(platform as PostosPlatform),
      );
      const platforms = followed.length ? followed : connected;
      if (!platforms.length) {
        throw new PlanningAbortedError('the brand has no connected platform post-agent can publish to');
      }

      const plan = await this.recorder.track(
        {
          brandId: brand.id,
          agentType: 'marketing.strategist',
          conversationId,
          input: { kind: 'NEXT_POST', platforms, degraded: decision.degraded },
        },
        async (run) =>
          this.strategist.plan(
            {
              brand,
              kind: 'NEXT_POST',
              count: 1,
              platforms,
              signals: decision.signals,
              drivers: decision.drivers,
              memories: await this.context.memories(brand, {
                includeInsights: decision.useStoredInsights,
              }),
              recentBriefs: await this.briefs.recent(brand.id),
              focus,
              degraded: decision.degraded,
            },
            run,
          ),
        (result) => ({ briefs: result.briefs.length }),
      );

      const spec = plan.briefs[0];
      const briefId = await this.prisma.$transaction(async (tx) => {
        const brief = await tx.postBrief.create({
          data: {
            brandId: brand.id,
            kind: PostBriefKind.NEXT_POST,
            brief: {
              pillar: spec.pillar,
              format: spec.format,
              hook_type: spec.hook_type,
              cta_type: spec.cta_type,
              angle: spec.angle,
              platforms: spec.platforms,
              suggestedLocalTime: spec.suggestedLocalTime ?? null,
              source: {
                postId: analyzed.postosPostId,
                excerpt: focus?.excerpt ?? '',
                accounts: focus?.accountsByPlatform ?? {},
                unscored: unscored.map((entry) => ({ handle: entry.handle, family: entry.family })),
              },
            },
            platforms: spec.platforms,
            imageSource: ImageSource.GENERATE,
            status: PostBriefStatus.PLANNED,
            driverIds: spec.driverIds,
            signalIds: spec.signalIds,
            attribution: buildAttribution(
              spec.signalIds,
              spec.driverIds,
              decision.drivers,
            ) as unknown as Prisma.InputJsonValue,
            pillarSetVersion: brand.pillarSetVersion,
            conversationId,
            sourceAnalyzedPostId: analyzed.id,
            createdAt: this.clock.now(),
          },
          select: { id: true },
        });
        await tx.analyzedPost.updateMany({
          where: { id: analyzed.id, status: AnalyzedPostStatus.QUEUED },
          data: { status: AnalyzedPostStatus.PLANNED, briefId: brief.id },
        });
        return brief.id;
      });

      await this.queue.enqueue({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [briefId] });
      return { briefId, degraded: decision.degraded };
    } catch (error) {
      if (error instanceof DeferJobError) throw error;
      const lastAttempt = attempt >= maxAttempts;
      if (lastAttempt && (error instanceof PlanningAbortedError || error instanceof StrategistOutputError)) {
        await this.giveUp(analyzed.id, brand.id, conversationId, error.message);
      } else if (lastAttempt) {
        await this.giveUp(analyzed.id, brand.id, conversationId, 'something went wrong while planning');
      }
      throw error;
    }
  }

  /** Last attempt: say so in chat, and stop blocking the next post. */
  private async giveUp(
    analyzedPostId: string,
    brandId: string,
    conversationId: string,
    reason: string,
  ): Promise<void> {
    await this.prisma.analyzedPost.updateMany({
      where: { id: analyzedPostId, status: AnalyzedPostStatus.QUEUED },
      data: { status: AnalyzedPostStatus.FAILED },
    });
    await this.chat.post({
      brandId,
      conversationId,
      kind: 'planning_failed',
      text: `I couldn't plan your next post this time: ${reason}. I'll try again after your next post goes out.`,
    });
    await this.alerts.raise('planning_failed', reason, { brandId, analyzedPostId });
  }
}
