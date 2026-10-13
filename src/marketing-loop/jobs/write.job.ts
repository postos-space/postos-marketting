import { Inject, Injectable, Logger } from '@nestjs/common';
import { ImageSource, PostBriefKind, PostBriefStatus, Prisma, type PostBrief } from '@prisma/client';
import { CLOCK, type Clock } from '../../common/clock/clock.js';
import { safeErrorMessage } from '../../common/observability/redact.js';
import { mapWithConcurrency } from '../../common/utils/concurrency.util.js';
import type { PostosApiError } from '../../clients/postos/postos-api.client.js';
import type { PostosAnalyticsAccount } from '../../clients/postos/postos-api.types.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { GateService, type GateOutcome } from '../agents/gate.service.js';
import type { DriverView } from '../agents/performance-analyst.service.js';
import { WriterAgent, WriterFailedError } from '../agents/writer.agent.js';
import { driversFromAttribution, needsImage } from '../briefs.pure.js';
import { ImagePreparationError, MarketingImageService } from '../image/marketing-image.service.js';
import { WRITER_CONCURRENCY } from '../marketing.constants.js';
import type { BriefDraft, BriefSpec, MarketingJobOf } from '../marketing.schemas.js';
import {
  describeRefusal,
  isKeyRefusal,
  isLinkBroken,
  isRetryable,
  refusalTag,
  type PostosStep,
} from '../postos-refusal.js';
import { AgentRunRecorder } from '../services/agent-run.recorder.js';
import { AlertService } from '../services/alert.service.js';
import { BatchPlanService, USER_IMAGE_RULES } from '../services/batch-plan.service.js';
import { BriefService, briefSpecOf, draftOf, sourceOf } from '../services/brief.service.js';
import { MarketingBrandService, type MarketingBrand } from '../services/marketing-brand.service.js';
import { MarketingChatService } from '../services/marketing-chat.service.js';
import { PlanningContextService } from '../services/planning-context.service.js';
import { PostosAnalyticsReader } from '../services/postos-analytics.reader.js';
import { PostosMediaService } from '../services/postos-media.service.js';
import { SignalStore } from '../services/signal-store.service.js';

/**
 * MARKETING_WRITE (build plan §7.2). Each brief resumes from its status, so a
 * redelivered message never writes a brief twice:
 *
 *   PLANNED / AWAITING_IMAGE → Writer (+ image) → WRITTEN
 *   WRITTEN                  → (owed rewrite) → gate → GATED + outbox | DROPPED
 *   GATED                    → relay the outbox row if it was never sent
 *   HANDED_OFF / terminal    → skip
 *
 * Writers run at concurrency 6.
 */

interface Shared {
  brand: MarketingBrand;
  /** The client's accounts, read once per job. */
  accounts: () => Promise<PostosAnalyticsAccount[]>;
  memories: () => Promise<string[]>;
  /** Raises postos_auth_failed the first time a brief of this job meets a refused key. */
  keyRefused: (error: unknown) => Promise<void>;
  /** Raises postos_link_broken the first time a brief of this job meets a link post-agent no longer resolves. */
  linkBroken: (refusal: { error: PostosApiError; step: PostosStep; briefId: string }) => Promise<void>;
}

type Step = PostBrief | 'stop';

@Injectable()
export class WriteJob {
  private readonly logger = new Logger(WriteJob.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly brands: MarketingBrandService,
    private readonly briefs: BriefService,
    private readonly plans: BatchPlanService,
    private readonly writer: WriterAgent,
    private readonly gate: GateService,
    private readonly images: MarketingImageService,
    private readonly media: PostosMediaService,
    private readonly signals: SignalStore,
    private readonly context: PlanningContextService,
    private readonly reader: PostosAnalyticsReader,
    private readonly recorder: AgentRunRecorder,
    private readonly chat: MarketingChatService,
    private readonly alerts: AlertService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async handle(
    job: MarketingJobOf<'MARKETING_WRITE'>,
    attempt: number,
    maxAttempts: number,
  ): Promise<unknown> {
    const brand = await this.brands.load(job.brandId);
    const rows = await this.briefs.load(brand.id, job.briefIds);
    const shared: Shared = {
      brand,
      accounts: memo(() => this.reader.accounts(brand)),
      memories: memo(() => this.context.memories(brand)),
      keyRefused: once((error) =>
        this.alerts.raise('postos_auth_failed', safeErrorMessage(error), { brandId: brand.id }),
      ),
      linkBroken: once(({ error, step, briefId }) =>
        this.alerts.linkBroken(error, { brand, job: 'gate', step, briefId }),
      ),
    };

    const transient: unknown[] = [];
    const outcomes = await mapWithConcurrency(rows, WRITER_CONCURRENCY, async (brief) => {
      try {
        return await this.process(shared, brief);
      } catch (error) {
        if (attempt < maxAttempts) {
          transient.push(error);
          return `retry: ${safeErrorMessage(error)}`;
        }
        // Out of attempts: drop rather than leave the brief stranded, so the
        // delivery report can still close.
        const latest = await this.briefs.get(brief.id);
        if (latest && (latest.status === PostBriefStatus.PLANNED || latest.status === PostBriefStatus.WRITTEN)) {
          await this.briefs.drop(latest, `gave up after ${maxAttempts} attempts: ${safeErrorMessage(error)}`);
          await this.tellNextPostDropped(latest, safeErrorMessage(error));
        }
        return 'dropped';
      }
    });

    if (job.batchPlanId) await this.plans.maybeReport(job.batchPlanId);
    if (transient.length) throw transient[0];
    return { outcomes };
  }

  private async process(shared: Shared, initial: PostBrief): Promise<string> {
    let brief: PostBrief = initial;
    // Bounded: write → gate → (revise → gate) → relay is the longest path.
    for (let step = 0; step < 8; step++) {
      let next: Step;
      switch (brief.status) {
        case PostBriefStatus.PLANNED:
        case PostBriefStatus.AWAITING_IMAGE:
          next = await this.write(shared, brief);
          break;
        case PostBriefStatus.WRITTEN:
          next = await this.gateStep(shared, brief);
          break;
        case PostBriefStatus.GATED:
          await this.relay(brief);
          return 'gated';
        default:
          return brief.status.toLowerCase();
      }
      if (next === 'stop') return brief.status.toLowerCase();
      brief = next;
    }
    return brief.status.toLowerCase();
  }

  private async write(shared: Shared, brief: PostBrief): Promise<Step> {
    const { brand } = shared;
    const spec = briefSpecOf(brief);
    const imageNeeded = needsImage(spec);
    const userUpload = imageNeeded && brief.imageSource === ImageSource.USER_UPLOAD;

    let userImage: Awaited<ReturnType<MarketingImageService['userImage']>> = null;
    if (userUpload) {
      try {
        userImage = await this.images.userImage(brand.id, brief.userImageKey);
      } catch (error) {
        return this.dropAndReload(brief, `the uploaded image was refused: ${safeErrorMessage(error)}`);
      }
      if (!userImage) {
        // Wait for the user's file. Generation must not run for this brief.
        if (brief.status === PostBriefStatus.PLANNED && (await this.briefs.move(brief, 'IMAGE_MISSING'))) {
          await this.chat.post({
            brandId: brand.id,
            conversationId: brief.conversationId,
            kind: 'awaiting_image',
            text: `"${spec.angle}" is waiting for your image. Upload ${USER_IMAGE_RULES}, for post ${brief.id} and I'll write it.`,
            data: { briefId: brief.id },
          });
        }
        return 'stop';
      }
    }

    let draft: BriefDraft;
    try {
      draft = await this.runWriter(shared, brief, spec, imageNeeded && !userUpload, null);
    } catch (error) {
      if (error instanceof WriterFailedError) return this.dropAndReload(brief, error.message);
      throw error;
    }

    const contentId = await this.briefs.upsertContent(brief, spec, draft);
    let imageKey: string | null = null;
    if (imageNeeded) {
      try {
        imageKey =
          userImage?.key ??
          (
            await this.images.render({
              brand,
              contentId,
              renderSpec: draft.renderSpec!,
              platforms: spec.platforms,
            })
          ).key;
      } catch (error) {
        if (error instanceof ImagePreparationError) {
          return this.dropAndReload(brief, `image render failed: ${error.message}`);
        }
        throw error;
      }
    }

    await this.briefs.move(brief, 'WRITTEN', {
      draft: { ...draft, writtenAt: this.clock.now().toISOString() } as Prisma.InputJsonValue,
      imageKey,
      revisionReason: null,
    });
    return this.reload(brief);
  }

  private async gateStep(shared: Shared, brief: PostBrief): Promise<Step> {
    const { brand } = shared;
    const spec = briefSpecOf(brief);
    const imageNeeded = needsImage(spec);
    let draft = draftOf(brief);
    if (!draft) return this.dropAndReload(brief, 'written without a draft');

    // A rewrite is owed: the gate asked for one, or post-agent 422'd the handoff.
    if (brief.revisionReason) {
      const generate = imageNeeded && brief.imageSource !== ImageSource.USER_UPLOAD;
      let revised: BriefDraft;
      try {
        revised = await this.runWriter(shared, brief, spec, generate, {
          reason: brief.revisionReason,
          previous: draft,
        });
      } catch (error) {
        if (error instanceof WriterFailedError) return this.dropAndReload(brief, error.message);
        throw error;
      }

      const contentId = await this.briefs.upsertContent(brief, spec, revised);
      let imageKey = brief.imageKey;
      if (generate && JSON.stringify(revised.renderSpec) !== JSON.stringify(draft.renderSpec)) {
        try {
          imageKey = (
            await this.images.render({ brand, contentId, renderSpec: revised.renderSpec!, platforms: spec.platforms })
          ).key;
        } catch (error) {
          if (error instanceof ImagePreparationError) {
            return this.dropAndReload(brief, `image render failed: ${error.message}`);
          }
          throw error;
        }
      }
      await this.prisma.postBrief.updateMany({
        where: { id: brief.id, status: PostBriefStatus.WRITTEN },
        data: {
          draft: { ...revised, writtenAt: this.clock.now().toISOString() },
          imageKey,
          revisionReason: null,
        },
      });
      brief = await this.reload(brief);
      draft = revised;
    }

    // post-agent's part of the gate: upload the image, look up the accounts, dry-run the draft.
    let step: PostosStep = 'image';
    let outcome: GateOutcome;
    try {
      let mediaId: string | null = null;
      if (imageNeeded) {
        mediaId = await this.media.ensureUploaded(brand, brief);
        brief = await this.reload(brief);
      }
      step = 'accounts';
      // Resolved exactly as the handoff resolves them, so the dry run checks what it will send.
      const accounts = PostosAnalyticsReader.draftAccounts(await shared.accounts(), sourceOf(brief)?.accounts);
      step = 'validate';
      const gated = brief;
      outcome = await this.recorder.track(
        {
          brandId: brand.id,
          agentType: 'marketing.gate',
          conversationId: gated.conversationId,
          input: { briefId: gated.id, revisionsUsed: gated.revisionsUsed },
        },
        (run) => this.gate.check({ brand, brief: gated, spec, draft, mediaId, accounts, run }),
        (result) => ({
          action: result.decision.action,
          brandCheck: result.brandCheck === 'skipped' ? 'skipped' : result.brandCheck.verdict,
          originality: result.originality.status,
          maxSimilarity: Number(result.originality.maxSimilarity.toFixed(3)),
          valid: result.validation.valid,
        }),
      );
    } catch (error) {
      if (isKeyRefusal(error)) {
        await shared.keyRefused(error);
        return this.dropAndReload(brief, safeErrorMessage(error));
      }
      // An outage (or a failure that is not post-agent's answer): the job retries.
      if (isRetryable(error)) throw error;
      // Anything else post-agent refused is refused again on a retry. A broken
      // link also alerts, once for the job; the brief is dropped all the same.
      if (isLinkBroken(error)) await shared.linkBroken({ error, step, briefId: brief.id });
      return this.dropAndReload(brief, gateRefusal(error, step));
    }

    switch (outcome.decision.action) {
      case 'PASS':
        await this.briefs.gatePassed(brief, {
          brandCheck: outcome.decision.brandCheck,
          originality: outcome.decision.originality,
        });
        return this.reload(brief);
      case 'REVISE':
        // Recorded before the rewrite, so a crash cannot grant a second revision.
        await this.prisma.postBrief.updateMany({
          where: { id: brief.id, status: PostBriefStatus.WRITTEN, revisionsUsed: 0 },
          data: { revisionsUsed: 1, revisionReason: outcome.decision.reason.slice(0, 2000) },
        });
        return this.reload(brief);
      case 'DROP':
        return this.dropAndReload(brief, outcome.decision.reason);
    }
  }

  private async relay(brief: PostBrief): Promise<void> {
    const outbox = await this.prisma.handoffOutbox.findUnique({ where: { briefId: brief.id } });
    if (!outbox) await this.briefs.ensureOutbox(brief.id);
    if (!outbox?.sentAt) await this.briefs.relay(brief.brandId, brief.id);
  }

  private async runWriter(
    shared: Shared,
    brief: PostBrief,
    spec: BriefSpec,
    requireRenderSpec: boolean,
    revision: { reason: string; previous: BriefDraft | null } | null,
  ): Promise<BriefDraft> {
    const { brand } = shared;
    return this.recorder.track(
      {
        brandId: brand.id,
        agentType: 'marketing.writer',
        conversationId: brief.conversationId,
        input: { briefId: brief.id, revision: Boolean(revision), platforms: spec.platforms },
      },
      async (run) =>
        this.writer.write(
          {
            brand,
            brief: spec,
            signals: await this.signals.byIds(brand.id, brief.signalIds),
            drivers: driversFromAttribution(brief.attribution) as DriverView[],
            memories: await shared.memories(),
            recentOpenings: await this.briefs.recentOpenings(brand.id, brief.id),
            requireRenderSpec,
            revision,
          },
          run,
        ),
      (draft) => ({ variants: draft.variants.length, renderSpec: Boolean(draft.renderSpec) }),
    );
  }

  private async dropAndReload(brief: PostBrief, reason: string): Promise<Step> {
    await this.briefs.drop(brief, reason);
    await this.tellNextPostDropped(brief, reason);
    return this.reload(brief);
  }

  private async tellNextPostDropped(brief: PostBrief, reason: string): Promise<void> {
    if (brief.kind !== PostBriefKind.NEXT_POST) return;
    await this.chat.post({
      brandId: brief.brandId,
      conversationId: brief.conversationId,
      kind: 'next_post_failed',
      text: `I couldn't finish your next post: ${reason}. I'll try again after your next post goes out, or ask me for one.`,
      data: { briefId: brief.id },
    });
  }

  private async reload(brief: Pick<PostBrief, 'id'>): Promise<PostBrief> {
    return this.prisma.postBrief.findUniqueOrThrow({ where: { id: brief.id } });
  }
}

function memo<T>(fn: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | undefined;
  return () => (value ??= fn());
}

/** Runs `fn` on the first call only; later calls wait for that one. */
function once<A>(fn: (arg: A) => Promise<void>): (arg: A) => Promise<void> {
  let ran: Promise<void> | undefined;
  return (arg) => (ran ??= fn(arg));
}

/**
 * The drop reason for a refusal at the gate. A refused image keeps the gate's
 * "image upload failed" wording; the account lookup and the dry run name what
 * post-agent refused, as the handoff does.
 */
function gateRefusal(error: unknown, step: PostosStep): string {
  if (step !== 'image') return describeRefusal(error, step).dropReason;
  const tag = refusalTag(error);
  return `image upload failed${tag ? ` (${tag})` : ''}: ${safeErrorMessage(error)}`.slice(0, 2000);
}
