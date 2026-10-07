import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { MasterAgent } from '../agents/master/master.agent.js';
import { CreateConversationDto, SendMessageDto } from './dto/conversations.dto.js';
import { MessageRole } from '@prisma/client';

@Injectable()
export class ConversationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly masterAgent: MasterAgent,
  ) {}

  /**
   * Creates a new conversation for a brand.
   */
  async createConversation(
    brandId: string,
    userId: string,
    dto: CreateConversationDto,
  ) {
    return this.prisma.conversation.create({
      data: {
        brandId,
        userId,
        title: dto.title || 'New Conversation',
      },
      select: {
        id: true,
        brandId: true,
        userId: true,
        title: true,
        createdAt: true,
        updatedAt: true,
      },
    });
  }

  /**
   * Lists active conversations for a brand.
   */
  async listConversations(brandId: string) {
    const conversations = await this.prisma.conversation.findMany({
      where: {
        brandId,
        deletedAt: null,
      },
      orderBy: { updatedAt: 'desc' },
      include: {
        messages: {
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
    });

    return conversations.map((c) => {
      const lastMsg = c.messages[0];
      let lastMsgText = '';
      if (lastMsg) {
        const content = lastMsg.content as string | { text?: string } | null;
        lastMsgText = typeof content === 'string' ? content : content?.text || '';
      }

      return {
        id: c.id,
        title: c.title,
        lastMessagePreview: lastMsgText.slice(0, 80),
        createdAt: c.createdAt.toISOString(),
        updatedAt: c.updatedAt.toISOString(),
      };
    });
  }

  /**
   * Retrieves conversation details with messages and linked posts.
   */
  async getConversation(brandId: string, conversationId: string) {
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      include: {
        messages: {
          where: { role: { in: [MessageRole.USER, MessageRole.ASSISTANT] } },
          orderBy: { createdAt: 'asc' },
        },
        posts: {
          include: {
            variants: {
              include: {
                socialAccount: {
                  select: { accountName: true, handle: true },
                },
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        },
        contents: {
          include: { assets: true },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!conversation || conversation.brandId !== brandId || conversation.deletedAt !== null) {
      throw new NotFoundException('Conversation not found');
    }

    return {
      id: conversation.id,
      brandId: conversation.brandId,
      title: conversation.title,
      messages: conversation.messages.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        createdAt: m.createdAt.toISOString(),
      })),
      posts: conversation.posts.map((p) => ({
        id: p.id,
        status: p.status,
        scheduledAt: p.scheduledAt?.toISOString() ?? null,
        publishedAt: p.publishedAt?.toISOString() ?? null,
        variants: p.variants.map((v) => ({
          id: v.id,
          platform: v.platform,
          status: v.status,
          accountName: v.socialAccount.accountName || v.socialAccount.handle,
          externalPostId: v.externalPostId,
          externalPostUrl: v.externalPostUrl,
        })),
      })),
      contents: conversation.contents.map((c) => ({
        id: c.id,
        platform: c.platform,
        status: c.status,
        copy: c.copy,
        assets: c.assets.map((a) => ({
          id: a.id,
          kind: a.kind,
          url: a.publicUrl || a.storageKey,
        })),
      })),
      createdAt: conversation.createdAt.toISOString(),
      updatedAt: conversation.updatedAt.toISOString(),
    };
  }

  /**
   * Sends a message to the Master Agent in this conversation.
   * Master Agent coordinates the marketing_agent, post_agent (read and draft
   * only) and marketing-loop tools; none of them publishes.
   */
  async sendMessage(
    brandId: string,
    userId: string,
    conversationId: string,
    dto: SendMessageDto,
  ) {
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
    });

    if (!conversation || conversation.brandId !== brandId || conversation.deletedAt !== null) {
      throw new NotFoundException('Conversation not found');
    }

    return this.masterAgent.run({
      brandId,
      userId,
      conversationId,
      message: dto.message,
    });
  }
}
