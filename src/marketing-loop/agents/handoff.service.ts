import { Inject, Injectable, Logger } from '@nestjs/common';
import { BrandCheckStatus, OriginalityStatus, PostBriefKind, type PostBrief } from '@prisma/client';
import { CLOCK, type Clock } from '../../common/clock/clock.js';
import { safeErrorMessage } from '../../common/observability/redact.js';
import { POSTOS_API, PostosValidationError, type PostosApi } from '../../clients/postos/postos-api.client.js';
import { buildServiceDraftRequest, needsImage } from '../briefs.pure.js';
import { accountsFooter } from '../jobs/job-text.js';
import type { BriefDraft, BriefSpec } from '../marketing.schemas.js';
import { describeRefusal, isKeyRefusal, isLinkBroken, isRetryable, type PostosStep } from '../postos-refusal.js';
import { AgentRunRecorder } from '../services/agent-run.recorder.js';
import { AlertService } from '../services/alert.service.js';
import { BatchPlanService } from '../services/batch-plan.service.js';
import { BriefService, briefSpecOf, draftOf, sourceOf } from '../services/brief.service.js';
import { MarketingBrandService, type MarketingBrand } from '../services/marketing-brand.service.js';
import { MarketingChatService } from '../services/marketing-chat.service.js';
import { MarketingQueue } from '../services/marketing-queue.js';
import { PostosAnalyticsReader } from '../services/postos-analytics.reader.js';
import { PostosMediaService } from '../services/postos-media.service.js';

/**
 * Handoff (build plan §7.2, MARKETING_HANDOFF): one SQS message per gated
 * brief. Uploads the image if that has not happened yet, then stores the draft
 * in post-agent as AWAITING_APPROVAL.
 *
 *   201/200 → HANDED_OFF
 *   422     → one rewrite if the revision is unused (back to WRITTEN, full gate
 *             again), else HANDOFF_REJECTED
 *   401/403 (or no key / no link) → HANDOFF_FAILED at once, with an alert
 *   5xx/429/timeout → SQS retries; on the last attempt HANDOFF_FAILED
 *   any other refusal (e.g. 409 CLIENT_ARCHIVED or IDEMPOTENCY_KEY_CONFLICT, a
 *             404, an image post-agent would not take) → DROPPED, naming what
 *             post-agent refused and its status and code; a 404
 *             WORKSPACE_NOT_FOUND or CLIENT_NOT_FOUND (the brand's link no
 *             longer resolves) also raises postos_link_broken
 *
 * Transient failures never re-run the Writer; only a 422 does.
 */

export type HandoffOutcome =
  | 'handed_off'
  | 'rewrite'
  | 'handoff_rejected'
  | 'handoff_failed'
  | 'dropped'
  | 'skipped';

@Injectable()
export class HandoffService {
  private readonly logger = new Logger(HandoffService.name);

  constructor(
    @Inject(POSTOS_API) private readonly postos: PostosApi,
    private readonly brands: MarketingBrandService,
    private readonly briefs: BriefService,
    private readonly plans: BatchPlanService,
    private readonly media: PostosMediaService,
    private readonly reader: PostosAnalyticsReader,
    private readonly chat: MarketingChatService,
    private readonly queue: MarketingQueue,
    private readonly alerts: AlertService,
    private readonly recorder: AgentRunRecorder,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async handoff(briefId: string, attempt: number, maxAttempts: number): Promise<HandoffOutcome> {
    const brief = await this.briefs.get(briefId);
    // Redelivered or already handled: the state machine makes this a no-op.
    if (!brief || brief.status !== 'GATED') return 'skipped';

    const brand = await this.brands.load(brief.brandId);
    const spec = briefSpecOf(brief);
    const draft = draftOf(brief);
    if (!draft) {
      await this.briefs.move(brief, 'DROP', { dropReason: 'gated without a draft' });
      return 'dropped';
    }

    let step: PostosStep = 'accounts';
    try {
      const response = await this.recorder.track(
        {
          brandId: brief.brandId,
          agentType: 'marketing.handoff',
          conversationId: brief.conversationId,
          input: { briefId: brief.id, attempt },
        },
        async () => {
          // Resolved exactly as the gate's dry run resolved them (WriteJob.gateStep).
          const accounts = PostosAnalyticsReader.draftAccounts(
            await this.reader.accounts(brand),
            sourceOf(brief)?.accounts,
          );
          step = 'image';
          const mediaId = needsImage(spec) ? await this.media.ensureUploaded(brand, brief) : null;
          step = 'draft';
          return this.postos.forBrand(brand).createDraft(
            buildServiceDraftRequest({
              briefId: brief.id,
              brief: spec,
              draft,
              mediaId,
              accounts,
              brandCheck: brief.brandCheck === BrandCheckStatus.PASSED ? 'passed' : 'skipped',
              originality: brief.originality === OriginalityStatus.CHECKED ? 'checked' : 'unchecked',
            }),
          );
        },
        (result) => ({ postId: result.postId, created: result.created }),
      );

      const won = await this.briefs.move(brief, 'HANDED_OFF', {
        postosPostId: response.postId,
        handedOffAt: this.clock.now(),
      });
      if (won) await this.afterHandoff(brief, spec, draft);
      return 'handed_off';
    } catch (error) {
      return this.onFailure(brand, brief, error, attempt, maxAttempts, step);
    }
  }

  private async onFailure(
    brand: MarketingBrand,
    brief: PostBrief,
    error: unknown,
    attempt: number,
    maxAttempts: number,
    step: PostosStep,
  ): Promise<HandoffOutcome> {
    if (error instanceof PostosValidationError) {
      if (brief.revisionsUsed === 0) {
        const moved = await this.briefs.move(brief, 'HANDOFF_REVISE', {
          revisionsUsed: 1,
          revisionReason: `post-agent rejected the draft: ${error.summary()}`.slice(0, 2000),
        });
        if (moved) {
          await this.queue.enqueue({
            type: 'MARKETING_WRITE',
            brandId: brief.brandId,
            briefIds: [brief.id],
            batchPlanId: brief.batchPlanId ?? undefined,
          });
        }
        return 'rewrite';
      }
      await this.briefs.move(brief, 'HANDOFF_REJECTED', {
        dropReason: `post-agent rejected the draft after its revision: ${error.summary()}`.slice(0, 2000),
      });
      await this.afterFailure(brief, 'post-agent rejected it after its one revision');
      return 'handoff_rejected';
    }

    if (isKeyRefusal(error)) {
      await this.alerts.raise('postos_auth_failed', safeErrorMessage(error), { brandId: brief.brandId });
      await this.briefs.move(brief, 'HANDOFF_FAILED', { dropReason: safeErrorMessage(error) });
      await this.afterFailure(brief, 'post-agent refused the marketing agent’s key');
      return 'handoff_failed';
    }

    if (isRetryable(error)) {
      if (attempt < maxAttempts) throw error;
      await this.briefs.move(brief, 'HANDOFF_FAILED', {
        dropReason: `post-agent unavailable after ${maxAttempts} attempts: ${safeErrorMessage(error)}`,
      });
      await this.afterFailure(brief, 'PostOS was unavailable, even after retrying');
      return 'handoff_failed';
    }

    // Anything else (a 4xx, an image post-agent would not take, no image to
    // upload) is not fixed by sending the same request again: the brief is
    // dropped, saying what post-agent refused or what failed. One handoff is
    // one job, so a broken link alerts once here.
    if (isLinkBroken(error)) {
      await this.alerts.linkBroken(error, { brand, job: 'handoff', step, briefId: brief.id });
    }
    const refusal = describeRefusal(error, step);
    await this.briefs.move(brief, 'DROP', { dropReason: refusal.dropReason });
    await this.afterFailure(brief, refusal.why);
    return 'dropped';
  }

  private async afterHandoff(brief: PostBrief, spec: BriefSpec, draft: BriefDraft): Promise<void> {
    if (brief.kind === PostBriefKind.NEXT_POST) {
      const source = sourceOf(brief);
      const excerpt = source?.excerpt;
      const from = excerpt ? `how '${excerpt}' did` : 'how your last post did';
      const footer = accountsFooter(source?.unscored);
      await this.chat.post({
        brandId: brief.brandId,
        conversationId: brief.conversationId,
        kind: 'next_post_ready',
        text: `I drafted your next post from ${from} and what's trending. It's waiting for your approval in PostOS. Want me to create and schedule more? How many?${footer ? `\n${footer}` : ''}`,
        data: {
          briefId: brief.id,
          platforms: spec.platforms,
          opening: draft.variants[0]?.text.split('\n')[0] ?? '',
        },
      });
      return;
    }
    if (brief.batchPlanId) await this.plans.maybeReport(brief.batchPlanId);
  }

  private async afterFailure(brief: PostBrief, why: string): Promise<void> {
    if (brief.kind === PostBriefKind.NEXT_POST) {
      await this.chat.post({
        brandId: brief.brandId,
        conversationId: brief.conversationId,
        kind: 'handoff_failed',
        text: `I wrote your next post but couldn't deliver it to PostOS: ${why}. Ask me to try again or for a new post.`,
        data: { briefId: brief.id },
      });
      return;
    }
    if (brief.batchPlanId) await this.plans.maybeReport(brief.batchPlanId);
  }
}
