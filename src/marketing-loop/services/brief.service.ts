import { Inject, Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import {
  ContentStatus,
  ContentType,
  BrandCheckStatus,
  Objective,
  OriginalityStatus,
  Prisma,
  type PostBrief,
} from '@prisma/client';
import { CLOCK, type Clock } from '../../common/clock/clock.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { nextBriefStatus, type BriefEvent } from '../brief-transitions.pure.js';
import { needsImage } from '../briefs.pure.js';
import { RECENT_BRIEF_WINDOW_MS } from '../marketing.constants.js';
import {
  BriefDraftSchema,
  BriefSpecSchema,
  type BriefDraft,
  type BriefSpec,
} from '../marketing.schemas.js';
import { minhash } from '../minhash.pure.js';
import type { RecentBriefLine } from '../prompts/strategist.prompt.js';
import { MarketingQueue } from './marketing-queue.js';

/**
 * PostBrief persistence. Status changes are conditional updates guarded by the
 * pure state machine: a write only lands if the brief is still in the state
 * the caller read, so two workers racing on one brief cannot both act.
 */

type BriefWriter = Pick<Prisma.TransactionClient, 'postBrief'>;

export function briefSpecOf(brief: Pick<PostBrief, 'brief'>): BriefSpec {
  return BriefSpecSchema.parse(brief.brief);
}

export function draftOf(brief: Pick<PostBrief, 'draft'>): BriefDraft | null {
  const parsed = BriefDraftSchema.safeParse(brief.draft);
  return parsed.success ? parsed.data : null;
}

const briefSourceSchema = z.object({
  source: z
    .object({
      postId: z.string(),
      excerpt: z.string().default(''),
      /** platform → post-agent account the analysed post went out on. */
      accounts: z.record(z.string(), z.string()).default({}),
      /** Competitors the Scout could not score, for the chat's "Accounts:" note. */
      unscored: z
        .array(z.object({ handle: z.string(), family: z.enum(['REEL', 'IMAGE']) }))
        .catch([])
        .default([]),
    })
    .optional(),
});
export type BriefSource = NonNullable<z.infer<typeof briefSourceSchema>['source']>;

/** NEXT_POST briefs remember the published post they follow up. */
export function sourceOf(brief: Pick<PostBrief, 'brief'>): BriefSource | null {
  const parsed = briefSourceSchema.safeParse(brief.brief);
  return parsed.success ? (parsed.data.source ?? null) : null;
}

export function firstLine(text: string): string {
  const line = text.trim().split(/\r?\n/)[0] ?? '';
  return line.length > 120 ? `${line.slice(0, 117).trimEnd()}…` : line;
}

@Injectable()
export class BriefService {
  private readonly logger = new Logger(BriefService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: MarketingQueue,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  get(briefId: string): Promise<PostBrief | null> {
    return this.prisma.postBrief.findUnique({ where: { id: briefId } });
  }

  load(brandId: string, ids: readonly string[]): Promise<PostBrief[]> {
    return this.prisma.postBrief.findMany({
      where: { brandId, id: { in: [...ids] } },
      orderBy: { createdAt: 'asc' },
    });
  }

  /** One legal edge, only if nobody moved the brief first. False means someone did. */
  async move(
    brief: Pick<PostBrief, 'id' | 'status'>,
    event: BriefEvent,
    data: Prisma.PostBriefUpdateManyMutationInput = {},
    writer: BriefWriter = this.prisma,
  ): Promise<boolean> {
    const status = nextBriefStatus(brief.status, event);
    const { count } = await writer.postBrief.updateMany({
      where: { id: brief.id, status: brief.status },
      data: { ...data, status },
    });
    return count === 1;
  }

  /** post-agent media id for the image at `key`; a changed image needs a new upload. */
  async recordUpload(briefId: string, mediaId: string, key: string): Promise<void> {
    await this.prisma.postBrief.update({
      where: { id: briefId },
      data: { postosMediaId: mediaId, postosMediaKey: key },
    });
  }

  drop(brief: Pick<PostBrief, 'id' | 'status'>, reason: string): Promise<boolean> {
    this.logger.warn(`Dropping brief ${brief.id}: ${reason}`);
    return this.move(brief, 'DROP', { dropReason: reason.slice(0, 2000) });
  }

  /** WRITTEN → GATED and the handoff outbox row commit together, or not at all. */
  async gatePassed(
    brief: Pick<PostBrief, 'id' | 'status'>,
    checks: { brandCheck: 'passed' | 'skipped'; originality: 'checked' | 'unchecked' },
  ): Promise<boolean> {
    const now = this.clock.now();
    return this.prisma.$transaction(async (tx) => {
      const moved = await this.move(
        brief,
        'GATE_PASSED',
        {
          brandCheck: checks.brandCheck === 'passed' ? BrandCheckStatus.PASSED : BrandCheckStatus.SKIPPED,
          originality:
            checks.originality === 'checked' ? OriginalityStatus.CHECKED : OriginalityStatus.UNCHECKED,
          revisionReason: null,
        },
        tx,
      );
      if (!moved) return false;
      await tx.handoffOutbox.upsert({
        where: { briefId: brief.id },
        create: { briefId: brief.id, enqueuedAt: now },
        // A re-gate after a 422 rewrite arms the same row again.
        update: { enqueuedAt: now, sentAt: null },
      });
      return true;
    });
  }

  /** For a GATED brief whose outbox row is missing — only reachable by hand-edited data. */
  async ensureOutbox(briefId: string): Promise<void> {
    await this.prisma.handoffOutbox.upsert({
      where: { briefId },
      create: { briefId, enqueuedAt: this.clock.now() },
      update: {},
    });
  }

  /**
   * Publishes the brief's MARKETING_HANDOFF and stamps the outbox row. A crash
   * between the two re-sends the message later; the handoff itself is
   * idempotent (post-agent keys on the brief id), so that is safe.
   */
  async relay(brandId: string, briefId: string): Promise<void> {
    await this.queue.enqueue({ type: 'MARKETING_HANDOFF', brandId, briefId });
    await this.prisma.handoffOutbox.updateMany({
      where: { briefId, sentAt: null },
      data: { sentAt: this.clock.now() },
    });
  }

  /** Outbox rows that were armed but never relayed (the writer died in between). */
  async unsentOutbox(olderThanMs: number): Promise<Array<{ briefId: string; brandId: string }>> {
    const cutoff = new Date(this.clock.now().getTime() - olderThanMs);
    const rows = await this.prisma.handoffOutbox.findMany({
      where: { sentAt: null, enqueuedAt: { lt: cutoff } },
      select: { briefId: true, brief: { select: { brandId: true, status: true } } },
      take: 200,
    });
    return rows
      .filter((row) => row.brief.status === 'GATED')
      .map((row) => ({ briefId: row.briefId, brandId: row.brief.brandId }));
  }

  /** The last 30 days of briefs, for the Strategist's "do not repeat" context. */
  async recent(brandId: string): Promise<RecentBriefLine[]> {
    const since = new Date(this.clock.now().getTime() - RECENT_BRIEF_WINDOW_MS);
    const rows = await this.prisma.postBrief.findMany({
      where: { brandId, createdAt: { gt: since } },
      orderBy: { createdAt: 'desc' },
      take: 60,
      select: { brief: true, draft: true, status: true },
    });
    return rows.flatMap((row) => {
      const spec = BriefSpecSchema.safeParse(row.brief);
      if (!spec.success) return [];
      const draft = draftOf(row);
      return [
        {
          pillar: spec.data.pillar,
          format: spec.data.format,
          hook_type: spec.data.hook_type,
          cta_type: spec.data.cta_type,
          angle: spec.data.angle,
          status: row.status,
          firstLine: draft?.variants[0] ? firstLine(draft.variants[0].text) : undefined,
        },
      ];
    });
  }

  /** Fingerprints of the brand's own drafts from the last 30 days, this brief excluded. */
  async ownDraftFingerprints(brandId: string, excludeBriefId: string): Promise<number[][]> {
    const since = new Date(this.clock.now().getTime() - RECENT_BRIEF_WINDOW_MS);
    const rows = await this.prisma.postBrief.findMany({
      where: { brandId, id: { not: excludeBriefId }, createdAt: { gt: since }, draft: { not: Prisma.DbNull } },
      select: { draft: true },
      take: 200,
    });
    return rows.flatMap((row) => draftOf(row)?.variants.map((variant) => minhash(variant.text)) ?? []);
  }

  /** Openings of recent drafts, so the Writer does not repeat itself. */
  async recentOpenings(brandId: string, excludeBriefId: string): Promise<string[]> {
    const since = new Date(this.clock.now().getTime() - RECENT_BRIEF_WINDOW_MS);
    const rows = await this.prisma.postBrief.findMany({
      where: { brandId, id: { not: excludeBriefId }, createdAt: { gt: since }, draft: { not: Prisma.DbNull } },
      orderBy: { createdAt: 'desc' },
      select: { draft: true },
      take: 20,
    });
    return rows.flatMap((row) => {
      const variant = draftOf(row)?.variants[0];
      return variant ? [firstLine(variant.text)] : [];
    });
  }

  /**
   * The Content row that represents the brief's draft: it is what
   * CreativePerformance and the rendered image's GeneratedAsset hang off.
   */
  async upsertContent(brief: PostBrief, spec: BriefSpec, draft: BriefDraft): Promise<string> {
    const primary = draft.variants[0];
    const opening = firstLine(primary.text);
    const data = {
      platform: primary.platform,
      contentType: needsImage(spec) ? ContentType.IMAGE_POST : ContentType.TEXT,
      objective: Objective.ENGAGEMENT,
      status: ContentStatus.COMPLETED,
      topic: spec.angle.slice(0, 300),
      copy: {
        hook: opening,
        headline: draft.renderSpec?.headline ?? opening,
        subtitle: draft.renderSpec?.subtext ?? undefined,
        body: primary.text,
        caption: primary.text,
        cta: spec.cta_type,
        marketingBriefId: brief.id,
        variants: draft.variants,
      } as Prisma.InputJsonValue,
      hashtags: [...new Set(draft.variants.flatMap((variant) => variant.hashtags))],
      visual: draft.renderSpec
        ? (draft.renderSpec as unknown as Prisma.InputJsonValue)
        : Prisma.DbNull,
    };

    if (brief.contentId) {
      await this.prisma.content.update({ where: { id: brief.contentId }, data });
      return brief.contentId;
    }
    const content = await this.prisma.content.create({
      data: { ...data, brandId: brief.brandId },
      select: { id: true },
    });
    await this.prisma.postBrief.update({
      where: { id: brief.id },
      data: { contentId: content.id },
    });
    return content.id;
  }
}
