import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AgentRunStatus,
  MessageRole,
  type Platform,
  type PostStatus,
  type Prisma,
  type VariantStatus,
} from '@prisma/client';
import { generateText, isStepCount, type ModelMessage } from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { PrismaService } from '../../prisma/prisma.service.js';
import { AppConfig, CONFIG_KEY } from '../../config/configuration.js';
import { SocialAccountsService } from '../../social/social-accounts.service.js';
import { PlatformSpecService } from '../../social/platform-spec/platform-spec.service.js';
import { DraftsService } from '../tools/drafts.service.js';
import { PublishingService } from '../../publishing/publishing.service.js';
import { PUBLISHER_SYSTEM_PROMPT } from './publisher.prompt.js';
import { createPostAgentTool } from '../tools/post-agent.tool.js';
import type { FakePublishOutcome } from '../../publishing/publishing.types.js';

export interface RunPublisherAgentInput {
  brandId: string;
  conversationId: string;
  userId: string;
  message: string;
  fakeOutcome?: FakePublishOutcome;
}

export interface RunPublisherAgentOutput {
  conversationId: string;
  reply: string;
  post: {
    id: string;
    status: PostStatus;
    variants: Array<{
      id: string;
      platform: Platform;
      status: VariantStatus;
      accountName: string;
      externalPostId?: string | null;
      externalPostUrl?: string | null;
    }>;
  } | null;
  agentRunId: string;
}

@Injectable()
export class PublisherAgent {
  private readonly logger = new Logger(PublisherAgent.name);
  private readonly config: AppConfig;

  constructor(
    private readonly prisma: PrismaService,
    private readonly socialAccountsService: SocialAccountsService,
    private readonly platformSpecService: PlatformSpecService,
    private readonly draftsService: DraftsService,
    private readonly publishingService: PublishingService,
    configService: ConfigService,
  ) {
    this.config = configService.getOrThrow<AppConfig>(CONFIG_KEY);
  }

  private resolveModel() {
    const provider = this.config.ai.provider;
    if (provider === 'google') {
      const google = createGoogleGenerativeAI({
        apiKey: this.config.ai.googleApiKey || process.env.GOOGLE_GENERATIVE_AI_API_KEY,
      });
      return google(this.config.ai.model || 'gemini-2.5-flash');
    }
    const anthropic = createAnthropic({
      apiKey: this.config.ai.apiKey || process.env.AI_API_KEY,
    });
    return anthropic(this.config.ai.model || 'claude-3-5-sonnet-20241022');
  }

  async run(input: RunPublisherAgentInput): Promise<RunPublisherAgentOutput> {
    const { brandId, conversationId, userId, message: userMessageText } = input;

    // 1. Persist user message
    await this.prisma.message.create({
      data: {
        conversationId,
        role: MessageRole.USER,
        content: { text: userMessageText },
      },
    });

    // 2. Create AgentRun record
    const agentRun = await this.prisma.agentRun.create({
      data: {
        conversationId,
        brandId,
        agentType: 'publisher',
        status: AgentRunStatus.RUNNING,
        model: this.config.ai.model,
        input: { message: userMessageText },
        toolCalls: [],
      },
    });

    // 3. Load history
    const dbMessages = await this.prisma.message.findMany({
      where: { conversationId },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    dbMessages.reverse();

    const historyMessages: ModelMessage[] = dbMessages.map((m) => {
      if (m.role === MessageRole.USER) {
        return {
          role: 'user' as const,
          content:
            typeof m.content === 'object' && m.content && 'text' in m.content
              ? String((m.content as any).text)
              : JSON.stringify(m.content),
        };
      }
      return {
        role: 'assistant' as const,
        content:
          typeof m.content === 'object' && m.content && 'text' in m.content
            ? String((m.content as any).text)
            : JSON.stringify(m.content),
      };
    });

    // 4. Instantiate post agent tool
    const postAgentTool = createPostAgentTool(
      {
        socialAccountsService: this.socialAccountsService,
        platformSpecService: this.platformSpecService,
        draftsService: this.draftsService,
        publishingService: this.publishingService,
        prisma: this.prisma,
      },
      {
        brandId,
        userId,
        conversationId,
        requireConfirmation: this.config.agent.requireConfirmation,
      },
    );

    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), 60_000);

    try {
      const model = this.resolveModel();
      const response = await generateText({
        model,
        system: PUBLISHER_SYSTEM_PROMPT,
        messages: historyMessages,
        tools: { post_agent: postAgentTool },
        stopWhen: isStepCount(this.config.agent.maxSteps),
        abortSignal: controller.signal,
      });

      clearTimeout(timeoutHandle);

      const replyText = response.text || 'Done.';

      await this.prisma.message.create({
        data: {
          conversationId,
          role: MessageRole.ASSISTANT,
          content: { text: replyText },
        },
      });

      await this.prisma.agentRun.update({
        where: { id: agentRun.id },
        data: {
          status: AgentRunStatus.SUCCEEDED,
          output: { reply: replyText },
          toolCalls: response.steps.flatMap((s) => s.toolCalls || []) as any,
          completedAt: new Date(),
        },
      });

      const latestPost = await this.prisma.post.findFirst({
        where: { conversationId },
        orderBy: { createdAt: 'desc' },
        include: {
          variants: {
            include: {
              socialAccount: true,
            },
          },
        },
      });

      const formattedPost = latestPost
        ? {
            id: latestPost.id,
            status: latestPost.status,
            variants: latestPost.variants.map((v) => ({
              id: v.id,
              platform: v.platform,
              status: v.status,
              accountName: v.socialAccount.accountName || v.socialAccount.handle,
              externalPostId: v.externalPostId,
              externalPostUrl: v.externalPostUrl,
            })),
          }
        : null;

      return {
        conversationId,
        reply: replyText,
        post: formattedPost,
        agentRunId: agentRun.id,
      };
    } catch (error: any) {
      clearTimeout(timeoutHandle);
      const rawError = error instanceof Error ? error.message : String(error);
      const userReply = 'I encountered an issue processing your request. Please try again.';

      await this.prisma.agentRun.update({
        where: { id: agentRun.id },
        data: {
          status: AgentRunStatus.FAILED,
          error: rawError,
          completedAt: new Date(),
        },
      });

      await this.prisma.message.create({
        data: {
          conversationId,
          role: MessageRole.ASSISTANT,
          content: { text: userReply },
        },
      });

      return {
        conversationId,
        reply: userReply,
        post: null,
        agentRunId: agentRun.id,
      };
    }
  }
}
