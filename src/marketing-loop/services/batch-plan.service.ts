import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  BatchPlanStatus,
  ImageSource,
  PostBriefKind,
  PostBriefStatus,
  Prisma,
  type BatchPlan,
} from '@prisma/client';
import { CLOCK, type Clock } from '../../common/clock/clock.js';
import type { PostosPlatform } from '../../clients/postos/postos-api.types.js';
import { getPlatformProfile } from '../../config/platform.config.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { isPlanExpired, nextPlanStatus, planExpiresAt } from '../batch-plan.pure.js';
import { isTerminalBrief } from '../brief-transitions.pure.js';
import { buildAttribution, needsImage, validatePlanDoc, variantTakesImage } from '../briefs.pure.js';
import type { UnscoredAccount } from '../ranking.pure.js';
import {
  BatchPlanDocSchema,
  IMAGE_PLATFORMS,
  IMAGE_REQUIRED_PLATFORMS,
  type BatchPlanDoc,
  type BriefSpec,
  type PlanBrief,
} from '../marketing.schemas.js';
import { briefSpecOf } from './brief.service.js';
import { MarketingChatService } from './marketing-chat.service.js';
import { pillarsOf } from './marketing-brand.service.js';
import { MarketingQueue } from './marketing-queue.js';

/**
 * BatchPlans (build plan §7.2): N posts planned on request, reviewed in chat,
 * then written. One plan per brand is open at a time; approval is the only
 * way briefs from a plan get written, and post-agent's approval still applies
 * to every draft after that.
 */

/** What a plan was built from; reused by a re-plan within 24 hours. */
export interface PlanStage1 {
  signalIds: string[];
  driverIds: string[];
  /** Serialised drivers, so a re-plan does not need the Analyst again. */
  drivers: unknown[];
  degraded: string[];
  platforms: PostosPlatform[];
  accounts: Partial<Record<PostosPlatform, string>>;
  /** Competitors the Scout could not score, for the plan's "Accounts:" note. */
  unscored?: UnscoredAccount[];
}

export type EditResult =
  | { ok: true; plan: BatchPlan }
  | { ok: false; errors: string[] };

// ── Image choice ────────────────────────────────────────────────────────────
// Only a brief with a variant that carries the image (needsImage: today, an
// Instagram one) is rendered or takes an upload; any other brief goes out as
// text. The plan message, set_image_source and the upload endpoints say so.

/** "Facebook", "Facebook and LinkedIn", "Facebook, LinkedIn and X". */
function listOf(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

/** The platforms' display names (platform.config.ts labels), de-duplicated and listed. */
export function platformNames(platforms: readonly PostosPlatform[]): string {
  return listOf([...new Set(platforms)].map((platform) => getPlatformProfile(platform).label));
}

/** The platforms whose variants can carry a brief's image ("Instagram"). */
export const IMAGE_PLATFORM_NAMES = platformNames([...IMAGE_REQUIRED_PLATFORMS, ...IMAGE_PLATFORMS]);

/** What the user may send for an image of their own. */
export const USER_IMAGE_RULES = 'a JPEG under 8 MB, from 4:5 portrait to 1.91:1 landscape';

type ImageBrief = Pick<BriefSpec, 'format' | 'platforms'>;

/**
 * Why a brief takes no image choice, naming the post and its platforms; null
 * when one of its variants carries the image.
 */
export function noImageReason(brief: ImageBrief & { id: string; angle: string }): string | null {
  if (needsImage(brief)) return null;
  return (
    `Post ${brief.id} ("${brief.angle}") goes out as text on ${platformNames(brief.platforms)}, so it carries no image: ` +
    `there is nothing to generate or upload for it. Only ${IMAGE_PLATFORM_NAMES} posts carry an image.`
  );
}

/** 409 for a brief that carries no image (see noImageReason). */
export function assertTakesImage(brief: ImageBrief & { id: string; angle: string }): void {
  const reason = noImageReason(brief);
  if (reason) throw new ConflictException(reason);
}

/**
 * The plan message's line on images, by the plan's 1-based post numbers. Only
 * the posts that carry an image are offered a generated one or the user's own;
 * the others are named as text posts, and an image post that also goes to a
 * platform without images says which of its versions carry it.
 */
export function planImageNote(briefs: readonly ImageBrief[]): string {
  const numbersOf = (keep: (brief: ImageBrief) => boolean) =>
    briefs.flatMap((brief, index) => (keep(brief) ? [index + 1] : []));
  const posts = (numbers: readonly number[]) =>
    `${numbers.length === 1 ? 'Post' : 'Posts'} ${listOf(numbers.map(String))}`;
  const withImage = numbersOf((brief) => needsImage(brief));
  const asText = numbersOf((brief) => !needsImage(brief));
  const why = `only ${IMAGE_PLATFORM_NAMES} posts carry an image`;

  if (!withImage.length) {
    return `${briefs.length === 1 ? 'This post goes' : 'These posts go'} out as text: ${why}, so there is no image to generate or upload.`;
  }

  const one = withImage.length === 1;
  const sentences = [
    asText.length
      ? `${posts(withImage)} ${one ? 'gets' : 'get'} a generated image unless you tell me you will upload your own for ${one ? 'it' : 'them'} (${USER_IMAGE_RULES}). ` +
        `${posts(asText)} ${asText.length === 1 ? 'goes' : 'go'} out as text: ${why}.`
      : `${briefs.length === 1 ? 'This post gets' : 'Every post gets'} a generated image unless you tell me you will upload your own for it (${USER_IMAGE_RULES}).`,
  ];

  // An image post also planned for, say, Facebook carries the image on Instagram only.
  const mixed = briefs.filter(
    (brief) => needsImage(brief) && brief.platforms.some((platform) => !variantTakesImage(brief, platform)),
  );
  if (mixed.length) {
    const versions = (takesImage: boolean) =>
      mixed.flatMap((brief) => brief.platforms.filter((platform) => variantTakesImage(brief, platform) === takesImage));
    const textVersions = [...new Set(versions(false))];
    sentences.push(
      `${posts(numbersOf((brief) => mixed.includes(brief)))}: the image goes on the ${platformNames(versions(true))} version only; ` +
        `the ${platformNames(textVersions)} ${textVersions.length === 1 ? 'version goes' : 'versions go'} out as text.`,
    );
  }
  return sentences.join(' ');
}

@Injectable()
export class BatchPlanService {
  private readonly logger = new Logger(BatchPlanService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: MarketingQueue,
    private readonly chat: MarketingChatService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** The brand's open plan. An expired one is closed on the way. */
  async open(brandId: string): Promise<BatchPlan | null> {
    const plan = await this.prisma.batchPlan.findFirst({
      where: { brandId, status: BatchPlanStatus.AWAITING_APPROVAL },
      orderBy: { createdAt: 'desc' },
    });
    if (plan && isPlanExpired(plan, this.clock.now())) {
      await this.setStatus(plan, 'EXPIRE');
      return null;
    }
    return plan;
  }

  async byRequestKey(requestKey: string): Promise<BatchPlan | null> {
    return this.prisma.batchPlan.findUnique({ where: { requestKey } });
  }

  async get(brandId: string, planId: string): Promise<BatchPlan | null> {
    return this.prisma.batchPlan.findFirst({ where: { id: planId, brandId } });
  }

  /** Creates the plan and supersedes any open one, under a per-brand lock. */
  async create(input: {
    brandId: string;
    requestKey: string;
    conversationId: string | null;
    requestedById: string | null;
    requestedCount: number;
    pillarSetVersion: number;
    plan: BatchPlanDoc;
    stage1: PlanStage1;
    stage1At: Date;
    degraded: string[];
    rejectCount: number;
    feedback: string | null;
    previousPlanId: string | null;
  }): Promise<{ plan: BatchPlan; created: boolean }> {
    const now = this.clock.now();
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.brandId}))`;
      const existing = await tx.batchPlan.findUnique({ where: { requestKey: input.requestKey } });
      if (existing) return { plan: existing, created: false };

      await tx.batchPlan.updateMany({
        where: { brandId: input.brandId, status: BatchPlanStatus.AWAITING_APPROVAL },
        data: { status: BatchPlanStatus.SUPERSEDED },
      });
      const plan = await tx.batchPlan.create({
        data: {
          brandId: input.brandId,
          requestKey: input.requestKey,
          conversationId: input.conversationId,
          requestedById: input.requestedById,
          requestedCount: input.requestedCount,
          pillarSetVersion: input.pillarSetVersion,
          plan: input.plan,
          stage1: input.stage1 as unknown as Prisma.InputJsonValue,
          stage1At: input.stage1At,
          degraded: input.degraded,
          rejectCount: input.rejectCount,
          feedback: input.feedback,
          previousPlanId: input.previousPlanId,
          expiresAt: planExpiresAt(now),
          createdAt: now,
        },
      });
      return { plan, created: true };
    });
  }

  /** Approve → briefs (PLANNED) → MARKETING_WRITE. */
  async approve(brandId: string, planId?: string): Promise<{ plan: BatchPlan; briefIds: string[] }> {
    const plan = await this.requireOpen(brandId, planId);
    const doc = BatchPlanDocSchema.parse(plan.plan);
    const stage1 = plan.stage1 as unknown as Partial<PlanStage1>;
    const brand = await this.prisma.brand.findUniqueOrThrow({
      where: { id: brandId },
      select: { currentPillarSet: true, pillarSetVersion: true },
    });
    const errors = validatePlanDoc(doc, {
      pillars: pillarsOf(brand),
      allowedPlatforms: stage1.platforms ?? [],
    });
    if (errors.length) {
      throw new BadRequestException(`The plan no longer fits the brand: ${errors.join('; ')}`);
    }

    const now = this.clock.now();
    const briefIds = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.batchPlan.updateMany({
        where: { id: plan.id, status: BatchPlanStatus.AWAITING_APPROVAL },
        data: {
          status: nextPlanStatus('AWAITING_APPROVAL', 'APPROVE'),
          approvedAt: now,
        },
      });
      if (count !== 1) throw new ConflictException('The plan was already approved, rejected or replaced');

      await tx.postBrief.createMany({
        data: doc.briefs.map((brief) => this.briefRow(plan, brief, brand.pillarSetVersion)),
        skipDuplicates: true,
      });
      return doc.briefs.map((brief) => brief.id);
    });

    await this.queue.enqueue({ type: 'MARKETING_WRITE', brandId, briefIds, batchPlanId: plan.id });
    return { plan: { ...plan, status: BatchPlanStatus.APPROVED }, briefIds };
  }

  /** Replaces the plan document; the edit must pass the schema and the brand rules. */
  async edit(brandId: string, planId: string | undefined, candidate: unknown): Promise<EditResult> {
    const plan = await this.requireOpen(brandId, planId);
    const parsed = BatchPlanDocSchema.safeParse(candidate);
    if (!parsed.success) {
      return {
        ok: false,
        errors: parsed.error.issues.map((issue) => `${issue.path.join('.') || '(plan)'}: ${issue.message}`),
      };
    }
    const brand = await this.prisma.brand.findUniqueOrThrow({
      where: { id: brandId },
      select: { currentPillarSet: true },
    });
    const stage1 = plan.stage1 as unknown as Partial<PlanStage1>;
    const errors = validatePlanDoc(parsed.data, {
      pillars: pillarsOf(brand),
      allowedPlatforms: stage1.platforms ?? [],
    });
    if (errors.length) return { ok: false, errors };

    const updated = await this.prisma.batchPlan.update({
      where: { id: plan.id },
      data: { plan: parsed.data },
    });
    return { ok: true, plan: updated };
  }

  /**
   * Rejects with feedback and re-plans, reusing Stage 1 while it is fresh. The
   * third rejection closes the chain instead.
   */
  async reject(
    brandId: string,
    planId: string | undefined,
    feedback: string,
  ): Promise<{ status: 'REJECTED' | 'CLOSED'; requestKey?: string }> {
    const plan = await this.requireOpen(brandId, planId);
    const status = nextPlanStatus('AWAITING_APPROVAL', 'REJECT', plan.rejectCount) as
      | 'REJECTED'
      | 'CLOSED';
    const { count } = await this.prisma.batchPlan.updateMany({
      where: { id: plan.id, status: BatchPlanStatus.AWAITING_APPROVAL },
      data: { status, feedback: feedback.slice(0, 2000) },
    });
    if (count !== 1) throw new ConflictException('The plan was already approved, rejected or replaced');

    if (status === 'CLOSED') {
      await this.chat.post({
        brandId,
        conversationId: plan.conversationId,
        kind: 'batch_plan_closed',
        text:
          "That's three plans that missed, so I've closed this one rather than guess again. Tell me more about what you want from these posts — goals, topics, tone — and ask me for a new batch when you're ready.",
        data: { planId: plan.id },
      });
      return { status };
    }

    const requestKey = randomUUID();
    await this.queue.enqueue({
      type: 'MARKETING_BATCH_PLAN',
      brandId,
      requestKey,
      count: plan.requestedCount,
      conversationId: plan.conversationId ?? undefined,
      requestedById: plan.requestedById ?? undefined,
      feedback,
      previousPlanId: plan.id,
      rejectCount: plan.rejectCount + 1,
    });
    return { status, requestKey };
  }

  /**
   * Per-brief image choice. Before approval it lives in the plan document;
   * after, on the brief — and only while the brief has not been written. A
   * brief that goes out as text has no image to choose: 409 (assertTakesImage).
   */
  async setImageSource(
    brandId: string,
    briefId: string,
    source: 'GENERATE' | 'USER_UPLOAD',
  ): Promise<{ where: 'plan' | 'brief'; briefId: string }> {
    const brief = await this.prisma.postBrief.findFirst({ where: { id: briefId, brandId } });
    if (brief) {
      if (brief.status !== PostBriefStatus.PLANNED && brief.status !== PostBriefStatus.AWAITING_IMAGE) {
        throw new ConflictException(`That post is already ${brief.status.toLowerCase().replace('_', ' ')}`);
      }
      assertTakesImage({ id: brief.id, ...briefSpecOf(brief) });
      await this.prisma.postBrief.update({
        where: { id: briefId },
        data: { imageSource: source },
      });
      if (brief.status === PostBriefStatus.AWAITING_IMAGE && source === 'GENERATE') {
        await this.queue.enqueue({ type: 'MARKETING_WRITE', brandId, briefIds: [briefId], batchPlanId: brief.batchPlanId ?? undefined });
      }
      return { where: 'brief', briefId };
    }

    await this.updatePlanBrief(brandId, briefId, (entry) => {
      assertTakesImage(entry);
      return { ...entry, imageSource: source };
    });
    return { where: 'plan', briefId };
  }

  /**
   * Attaches a checked upload to the brief (or plan entry) and resumes a
   * waiting brief. Like setImageSource, refuses a brief that goes out as text.
   */
  async attachUserImage(brandId: string, briefId: string, key: string): Promise<'brief' | 'plan'> {
    const brief = await this.prisma.postBrief.findFirst({ where: { id: briefId, brandId } });
    if (brief) {
      if (brief.status !== PostBriefStatus.PLANNED && brief.status !== PostBriefStatus.AWAITING_IMAGE) {
        throw new ConflictException(`That post is already ${brief.status.toLowerCase().replace('_', ' ')}`);
      }
      assertTakesImage({ id: brief.id, ...briefSpecOf(brief) });
      await this.prisma.postBrief.update({
        where: { id: briefId },
        data: { imageSource: ImageSource.USER_UPLOAD, userImageKey: key },
      });
      if (brief.status === PostBriefStatus.AWAITING_IMAGE) {
        await this.queue.enqueue({ type: 'MARKETING_WRITE', brandId, briefIds: [briefId], batchPlanId: brief.batchPlanId ?? undefined });
      }
      return 'brief';
    }
    await this.updatePlanBrief(brandId, briefId, (entry) => {
      assertTakesImage(entry);
      return { ...entry, imageSource: 'USER_UPLOAD', userImageKey: key };
    });
    return 'plan';
  }

  /**
   * "Delivered N of M", posted once, when every brief of the plan has reached
   * a final state. Called after the write job and after each handoff.
   */
  async maybeReport(planId: string): Promise<boolean> {
    const plan = await this.prisma.batchPlan.findUnique({
      where: { id: planId },
      include: { briefs: { select: { id: true, status: true, dropReason: true, brief: true } } },
    });
    if (!plan || plan.deliveryReportedAt || !plan.briefs.length) return false;
    if (!plan.briefs.every((brief) => isTerminalBrief(brief.status))) return false;

    const { count } = await this.prisma.batchPlan.updateMany({
      where: { id: planId, deliveryReportedAt: null },
      data: { deliveryReportedAt: this.clock.now() },
    });
    if (count !== 1) return false;

    const delivered = plan.briefs.filter((brief) => brief.status === PostBriefStatus.HANDED_OFF);
    const missed = plan.briefs.filter((brief) => brief.status !== PostBriefStatus.HANDED_OFF);
    const lines = [
      `Delivered ${delivered.length} of ${plan.briefs.length} posts to PostOS for your approval.`,
      ...missed.map((brief) => {
        const angle = (brief.brief as { angle?: string } | null)?.angle ?? 'a post';
        return `- Not delivered: "${angle}" — ${brief.dropReason ?? brief.status.toLowerCase()}`;
      }),
      delivered.length ? 'Nothing is published until you approve it in PostOS.' : '',
    ].filter(Boolean);

    await this.chat.post({
      brandId: plan.brandId,
      conversationId: plan.conversationId,
      kind: 'delivery_report',
      text: lines.join('\n'),
      data: { planId, delivered: delivered.length, total: plan.briefs.length },
    });
    return true;
  }

  async expireStale(): Promise<number> {
    const { count } = await this.prisma.batchPlan.updateMany({
      where: { status: BatchPlanStatus.AWAITING_APPROVAL, expiresAt: { lte: this.clock.now() } },
      data: { status: BatchPlanStatus.EXPIRED },
    });
    return count;
  }

  private async requireOpen(brandId: string, planId?: string): Promise<BatchPlan> {
    const plan = planId ? await this.get(brandId, planId) : await this.open(brandId);
    if (!plan) throw new NotFoundException('There is no plan waiting for approval');
    if (plan.status !== BatchPlanStatus.AWAITING_APPROVAL) {
      throw new ConflictException(`That plan is ${plan.status.toLowerCase().replace('_', ' ')}`);
    }
    if (isPlanExpired(plan, this.clock.now())) {
      await this.setStatus(plan, 'EXPIRE');
      throw new ConflictException('That plan expired after 7 days; ask me for a new one');
    }
    return plan;
  }

  private async setStatus(plan: BatchPlan, event: 'EXPIRE' | 'SUPERSEDE'): Promise<void> {
    await this.prisma.batchPlan.updateMany({
      where: { id: plan.id, status: BatchPlanStatus.AWAITING_APPROVAL },
      data: { status: nextPlanStatus(plan.status, event) },
    });
  }

  /** `change` may throw to refuse the change; nothing is written then. */
  private async updatePlanBrief(
    brandId: string,
    briefId: string,
    change: (entry: PlanBrief) => PlanBrief,
  ): Promise<void> {
    const plan = await this.open(brandId);
    const doc = plan ? BatchPlanDocSchema.safeParse(plan.plan) : null;
    const index = doc?.success ? doc.data.briefs.findIndex((entry) => entry.id === briefId) : -1;
    if (!plan || !doc?.success || index < 0) throw new NotFoundException('Post not found');

    const briefs = [...doc.data.briefs];
    briefs[index] = change(briefs[index]);
    await this.prisma.batchPlan.update({
      where: { id: plan.id },
      data: { plan: { ...doc.data, briefs } },
    });
  }

  private briefRow(
    plan: BatchPlan,
    brief: PlanBrief,
    pillarSetVersion: number,
  ): Prisma.PostBriefCreateManyInput {
    const spec = {
      pillar: brief.pillar,
      format: brief.format,
      hook_type: brief.hook_type,
      cta_type: brief.cta_type,
      angle: brief.angle,
      platforms: brief.platforms,
      suggestedLocalTime: brief.suggestedLocalTime ?? null,
    };
    return {
      id: brief.id,
      brandId: plan.brandId,
      batchPlanId: plan.id,
      kind: PostBriefKind.BATCH,
      brief: spec,
      platforms: brief.platforms,
      imageSource: brief.imageSource,
      userImageKey: brief.userImageKey ?? null,
      status: PostBriefStatus.PLANNED,
      signalIds: brief.signalIds,
      driverIds: brief.driverIds,
      attribution: buildAttribution(
        brief.signalIds,
        brief.driverIds,
        ((plan.stage1 as unknown as Partial<PlanStage1>).drivers ?? []) as Parameters<
          typeof buildAttribution
        >[2],
      ) as unknown as Prisma.InputJsonValue,
      pillarSetVersion,
      conversationId: plan.conversationId,
    };
  }
}
