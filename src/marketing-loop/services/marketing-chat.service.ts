import { Injectable, Logger } from '@nestjs/common';
import { MessageRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service.js';

/**
 * Posts the loop's messages into the brand's master-agent conversation
 * (build plan §7.5). They are stored as ASSISTANT messages, so the master
 * agent sees them in its history and can act on the user's reply — "yes,
 * make 3" becomes a `request_batch(3)` call.
 */

export type MarketingMessageKind =
  | 'next_post_ready'
  | 'next_post_failed'
  | 'batch_plan'
  | 'batch_plan_closed'
  | 'awaiting_image'
  | 'delivery_report'
  | 'handoff_failed'
  | 'deferred'
  | 'planning_failed'
  | 'competitor_suggestions';

@Injectable()
export class MarketingChatService {
  private readonly logger = new Logger(MarketingChatService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * The conversation to talk in: the one the request came from when it still
   * exists, else the brand's most recently active one, else a new one owned by
   * the brand owner.
   */
  async resolveConversation(brandId: string, preferredId?: string | null): Promise<string> {
    if (preferredId) {
      const preferred = await this.prisma.conversation.findFirst({
        where: { id: preferredId, brandId, deletedAt: null },
        select: { id: true },
      });
      if (preferred) return preferred.id;
    }

    const latest = await this.prisma.conversation.findFirst({
      where: { brandId, deletedAt: null },
      orderBy: { updatedAt: 'desc' },
      select: { id: true },
    });
    if (latest) return latest.id;

    const brand = await this.prisma.brand.findUniqueOrThrow({
      where: { id: brandId },
      select: { ownerId: true },
    });
    const created = await this.prisma.conversation.create({
      data: { brandId, userId: brand.ownerId, title: 'Marketing agent' },
      select: { id: true },
    });
    return created.id;
  }

  async post(params: {
    brandId: string;
    text: string;
    kind: MarketingMessageKind;
    conversationId?: string | null;
    data?: Record<string, unknown>;
  }): Promise<string> {
    const conversationId = await this.resolveConversation(params.brandId, params.conversationId);
    await this.prisma.message.create({
      data: {
        conversationId,
        role: MessageRole.ASSISTANT,
        content: {
          text: params.text,
          marketing: { kind: params.kind, ...(params.data ?? {}) },
        },
      },
    });
    await this.prisma.conversation.update({
      where: { id: conversationId },
      data: { updatedAt: new Date() },
    });
    this.logger.log(`Posted ${params.kind} to conversation ${conversationId}`);
    return conversationId;
  }
}
