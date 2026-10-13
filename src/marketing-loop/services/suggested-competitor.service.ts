import { ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { SuggestedCompetitorStatus } from '@prisma/client';
import { CLOCK, type Clock } from '../../common/clock/clock.js';
import { safeErrorMessage } from '../../common/observability/redact.js';
import { MetaCallThrottle } from '../../clients/meta/meta-budget.service.js';
import {
  META_GRAPH_CLIENT,
  MetaAccountNotFoundError,
  MetaRateLimitError,
  normalizeUsername,
  type MetaGraphApi,
} from '../../clients/meta/meta-graph.client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { MAX_TRACKED_COMPETITORS } from '../marketing.constants.js';
import {
  INVALID_RECHECK_MS,
  MAX_PENDING_SUGGESTIONS,
  SUGGESTION_WINDOW_MS,
  promotionOrder,
  suggestionMessage,
  tallyMentions,
} from '../suggestions.pure.js';
import type { MarketingBrand } from './marketing-brand.service.js';
import { MarketingChatService } from './marketing-chat.service.js';

/**
 * Suggested competitors (Scout v2 §4 Step 7): accounts the brand's
 * competitors keep @mentioning. During each Scout run the handles are parsed
 * from competitor captions in memory and queued; a handle 2 distinct
 * competitors mentioned within 30 days is validated (one Business Discovery
 * call, through the Meta budget) and suggested in chat, at most 5 at a time.
 * The user approves (it becomes a tracked competitor) or dismisses (never
 * suggested again). Only handles are stored, never the captions.
 */

export interface ObservedRead {
  competitorHandleId: string;
  media: ReadonlyArray<{ caption: string; timestamp: Date }>;
}

export type ApproveResult = { status: 'approved' | 'already_tracked'; username: string };

@Injectable()
export class SuggestedCompetitorService {
  private readonly logger = new Logger(SuggestedCompetitorService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(META_GRAPH_CLIENT) private readonly meta: MetaGraphApi,
    private readonly throttle: MetaCallThrottle,
    private readonly chat: MarketingChatService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * One Scout run's competitor captions → queued handles → promotions → the
   * chat message when something new was suggested. Best-effort: a failure here
   * is logged and never fails the Scout.
   */
  async observe(brand: MarketingBrand, reads: readonly ObservedRead[]): Promise<{ promoted: string[] }> {
    try {
      await this.queue(brand, reads);
      const promoted = await this.promote(brand);
      if (promoted.length) await this.announce(brand.id);
      return { promoted };
    } catch (error) {
      this.logger.warn(`Suggested competitors skipped for brand ${brand.id}: ${safeErrorMessage(error)}`);
      return { promoted: [] };
    }
  }

  private async queue(brand: MarketingBrand, reads: readonly ObservedRead[]): Promise<void> {
    const now = this.clock.now();
    const tally = tallyMentions(reads, { now, exclude: await this.excluded(brand) });
    if (!tally.size) return;

    const existing = await this.prisma.suggestedCompetitor.findMany({
      where: { brandId: brand.id, username: { in: [...tally.keys()] } },
    });
    const byUsername = new Map(existing.map((row) => [row.username, row]));
    const since = now.getTime() - SUGGESTION_WINDOW_MS;

    const fresh = [...tally.entries()].filter(([username]) => !byUsername.has(username));
    if (fresh.length) {
      await this.prisma.suggestedCompetitor.createMany({
        data: fresh.map(([username, entry]) => ({
          brandId: brand.id,
          username,
          mentionCount: entry.mentions,
          distinctCompetitors: entry.competitors.size,
          status: SuggestedCompetitorStatus.QUEUED,
          firstSeenAt: now,
          lastSeenAt: now,
        })),
        skipDuplicates: true,
      });
    }

    for (const row of existing) {
      // Dismissed is never suggested again; approved is a tracked competitor now.
      if (row.status === SuggestedCompetitorStatus.DISMISSED || row.status === SuggestedCompetitorStatus.APPROVED) {
        continue;
      }
      const entry = tally.get(row.username)!;
      // Distinct competitors over the 30-day window: a competitor not read this
      // run (a failed call) does not erase what an earlier run saw.
      const distinct =
        row.lastSeenAt.getTime() >= since
          ? Math.max(row.distinctCompetitors, entry.competitors.size)
          : entry.competitors.size;
      await this.prisma.suggestedCompetitor.update({
        where: { id: row.id },
        data: { mentionCount: { increment: entry.mentions }, distinctCompetitors: distinct, lastSeenAt: now },
      });
    }
  }

  /**
   * Promotes queued handles, highest count first, while fewer than 5 are
   * SUGGESTED. Each one is validated with one Business Discovery call through
   * the house account's hourly budget; personal or unknown → INVALID for 30 days.
   */
  private async promote(brand: MarketingBrand): Promise<string[]> {
    const now = this.clock.now();
    let slots =
      MAX_PENDING_SUGGESTIONS -
      (await this.prisma.suggestedCompetitor.count({
        where: { brandId: brand.id, status: SuggestedCompetitorStatus.SUGGESTED },
      }));
    if (slots <= 0) return [];

    const rows = await this.prisma.suggestedCompetitor.findMany({
      where: {
        brandId: brand.id,
        status: { in: [SuggestedCompetitorStatus.QUEUED, SuggestedCompetitorStatus.INVALID] },
      },
    });
    const tracked = new Set(brand.competitorHandles.map((handle) => handle.username));
    const promoted: string[] = [];

    for (const candidate of promotionOrder(rows, now)) {
      if (slots <= 0) break;
      const row = rows.find((entry) => entry.username === candidate.username)!;
      if (tracked.has(row.username)) {
        // Added by hand since it was queued.
        await this.setStatus(row.id, SuggestedCompetitorStatus.APPROVED);
        continue;
      }

      const slot = await this.throttle.reserve(1, `suggestion:${brand.id}`);
      if (!slot.ok) break;
      try {
        await this.meta.businessDiscovery(row.username, 1);
      } catch (error) {
        if (error instanceof MetaAccountNotFoundError) {
          await this.prisma.suggestedCompetitor.update({
            where: { id: row.id },
            data: {
              status: SuggestedCompetitorStatus.INVALID,
              recheckAfter: new Date(now.getTime() + INVALID_RECHECK_MS),
            },
          });
          continue;
        }
        if (error instanceof MetaRateLimitError) break;
        this.logger.warn(`Could not validate suggested @${row.username}; it stays queued: ${safeErrorMessage(error)}`);
        continue;
      }
      await this.prisma.suggestedCompetitor.update({
        where: { id: row.id },
        data: { status: SuggestedCompetitorStatus.SUGGESTED, recheckAfter: null },
      });
      promoted.push(row.username);
      slots--;
    }
    return promoted;
  }

  /** Every handle waiting for the user, in chat: "3 accounts your competitors keep tagging: … Add them?" */
  private async announce(brandId: string): Promise<void> {
    const suggested = await this.pending(brandId);
    if (!suggested.length) return;
    await this.chat.post({
      brandId,
      kind: 'competitor_suggestions',
      text: suggestionMessage(suggested),
      data: { usernames: suggested },
    });
  }

  /** The SUGGESTED handles, highest count first. */
  async pending(brandId: string): Promise<string[]> {
    const rows = await this.prisma.suggestedCompetitor.findMany({
      where: { brandId, status: SuggestedCompetitorStatus.SUGGESTED },
      orderBy: [{ mentionCount: 'desc' }, { username: 'asc' }],
      select: { username: true },
    });
    return rows.map((row) => row.username);
  }

  /**
   * The user says yes: the handle becomes a tracked competitor (source
   * SUGGESTED) that the next Scout run reads. Refused, and left SUGGESTED, when
   * the brand already tracks 30 accounts.
   */
  async approve(brandId: string, rawUsername: string): Promise<ApproveResult> {
    const username = normalizeUsername(rawUsername);
    const row = await this.suggestion(brandId, username);
    if (row.status !== SuggestedCompetitorStatus.SUGGESTED) {
      throw new ConflictException(`@${username} is not waiting for approval`);
    }

    const handles = await this.prisma.competitorHandle.findMany({ where: { brandId }, select: { username: true } });
    if (handles.some((handle) => handle.username === username)) {
      await this.setStatus(row.id, SuggestedCompetitorStatus.APPROVED);
      return { status: 'already_tracked', username };
    }
    if (handles.length >= MAX_TRACKED_COMPETITORS) {
      throw new ConflictException(
        `You're tracking ${MAX_TRACKED_COMPETITORS} accounts; remove one to add @${username}`,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.competitorHandle.create({
        data: { brandId, username, followersCount: null, validatedAt: this.clock.now(), source: 'SUGGESTED' },
      });
      await tx.suggestedCompetitor.update({
        where: { id: row.id },
        data: { status: SuggestedCompetitorStatus.APPROVED },
      });
    });
    return { status: 'approved', username };
  }

  /** The user says no: never suggested again. */
  async dismiss(brandId: string, rawUsername: string): Promise<{ username: string }> {
    const username = normalizeUsername(rawUsername);
    const row = await this.suggestion(brandId, username);
    if (row.status === SuggestedCompetitorStatus.APPROVED) {
      throw new ConflictException(`@${username} is already a tracked competitor; remove it from the competitors instead`);
    }
    await this.setStatus(row.id, SuggestedCompetitorStatus.DISMISSED);
    return { username };
  }

  private async suggestion(brandId: string, username: string) {
    const row = await this.prisma.suggestedCompetitor.findUnique({
      where: { brandId_username: { brandId, username } },
    });
    if (!row) throw new NotFoundException(`@${username} is not a suggested account`);
    return row;
  }

  private async setStatus(id: string, status: SuggestedCompetitorStatus): Promise<void> {
    await this.prisma.suggestedCompetitor.update({ where: { id }, data: { status } });
  }

  /** The brand's own handles and every account it already tracks. */
  private async excluded(brand: MarketingBrand): Promise<Set<string>> {
    const own = await this.prisma.socialAccount.findMany({ where: { brandId: brand.id }, select: { handle: true } });
    return new Set([
      ...own.map((account) => normalizeUsername(account.handle)),
      ...brand.competitorHandles.map((handle) => handle.username),
    ]);
  }
}
