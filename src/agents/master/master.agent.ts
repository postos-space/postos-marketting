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
import { OrchestratorAgent } from '../orchestrator/orchestrator.agent.js';
import { SocialAccountsService } from '../../social/social-accounts.service.js';
import { PlatformSpecService } from '../../social/platform-spec/platform-spec.service.js';
import { DraftsService } from '../tools/drafts.service.js';
import { createMarketingAgentTool } from '../tools/marketing-agent.tool.js';
import { createPostAgentTool } from '../tools/post-agent.tool.js';
import { MarketingLoopTools } from '../../marketing-loop/tools/marketing-loop.tools.js';
import { MASTER_AGENT_SYSTEM_PROMPT } from './master.prompt.js';

export interface RunMasterAgentInput {
  brandId: string;
  userId: string;
  conversationId: string;
  message: string;
}

export interface RunMasterAgentOutput {
  conversationId: string;
  reply: string;
  content: {
    id: string;
    platform: Platform;
    status: string;
    headline?: string;
    caption?: string;
    assets: Array<{ id: string; url: string; kind: string }>;
  } | null;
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
  toolCalls: Array<{ name: string; input: unknown; result: unknown }>;
  agentRunId: string;
}

@Injectable()
export class MasterAgent {
  private readonly logger = new Logger(MasterAgent.name);
  private readonly config: AppConfig;

  constructor(
    private readonly prisma: PrismaService,
    private readonly orchestratorAgent: OrchestratorAgent,
    private readonly socialAccountsService: SocialAccountsService,
    private readonly platformSpecService: PlatformSpecService,
    private readonly draftsService: DraftsService,
    configService: ConfigService,
    private readonly marketingLoopTools: MarketingLoopTools,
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

  /**
   * Executes one conversational turn with the Master Agent.
   * Its tools create content, read accounts and platform rules, save drafts and
   * drive the marketing loop. None of them publishes or schedules: post-agent is
   * the only system that publishes (docs/BUILD_PLAN.md §8, §11.4).
   */
  async run(input: RunMasterAgentInput): Promise<RunMasterAgentOutput> {
    const { brandId, userId, conversationId, message: userMessageText } = input;

    // 1. Persist the incoming USER message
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
        agentType: 'master',
        status: AgentRunStatus.RUNNING,
        model: this.config.ai.model,
        input: { message: userMessageText },
        toolCalls: [],
      },
    });

    // 3. Load conversation history
    const dbMessages = await this.prisma.message.findMany({
      where: { conversationId },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    dbMessages.reverse();

    const historyMessages: ModelMessage[] = dbMessages.map((m) => {
      if (m.role === MessageRole.USER) {
        return { role: 'user' as const, content: messageText(m.content) };
      }
      if (m.role === MessageRole.TOOL) {
        const c = m.content as { toolName?: unknown; result?: unknown } | null;
        return {
          role: 'assistant' as const,
          content: `[Tool result: ${String(c?.toolName)}] ${JSON.stringify(c?.result)}`,
        };
      }
      return { role: 'assistant' as const, content: messageText(m.content) };
    });

    // 4. Instantiate the tools
    const marketingAgentTool = createMarketingAgentTool(
      {
        prisma: this.prisma,
        orchestratorAgent: this.orchestratorAgent,
      },
      brandId,
    );

    const postAgentTool = createPostAgentTool(
      {
        socialAccountsService: this.socialAccountsService,
        platformSpecService: this.platformSpecService,
        draftsService: this.draftsService,
      },
      { brandId, userId, conversationId },
    );

    const tools = {
      marketing_agent: marketingAgentTool,
      post_agent: postAgentTool,
      ...this.marketingLoopTools.create({ brandId, userId, conversationId }),
    };

    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), 90_000);

    try {
      const model = this.resolveModel();
      const response = await generateText({
        model,
        system: MASTER_AGENT_SYSTEM_PROMPT,
        messages: historyMessages,
        tools,
        stopWhen: isStepCount(this.config.agent.maxSteps),
        abortSignal: controller.signal,
      });

      clearTimeout(timeoutHandle);

      // Extract tool calls
      const recordedToolCalls: Array<{ name: string; input: unknown; result: unknown }> = [];
      for (const step of response.steps) {
        for (const tc of step.toolCalls || []) {
          const tr = (step.toolResults || []).find((r) => r.toolCallId === tc.toolCallId);
          recordedToolCalls.push({
            name: tc.toolName,
            input: tc.input,
            result: tr ? tr.output : undefined,
          });

          // Persist each tool call message
          await this.prisma.message.create({
            data: {
              conversationId,
              role: MessageRole.TOOL,
              content: {
                toolName: tc.toolName,
                input: tc.input as Prisma.InputJsonValue,
                result: (tr ? tr.output : null) as Prisma.InputJsonValue,
              },
            },
          });
        }
      }

      const replyText = response.text || 'Completed.';

      // Persist assistant reply
      await this.prisma.message.create({
        data: {
          conversationId,
          role: MessageRole.ASSISTANT,
          content: { text: replyText },
        },
      });

      // Update AgentRun
      await this.prisma.agentRun.update({
        where: { id: agentRun.id },
        data: {
          status: AgentRunStatus.SUCCEEDED,
          output: { reply: replyText },
          toolCalls: recordedToolCalls as unknown as Prisma.InputJsonValue,
          completedAt: new Date(),
        },
      });

      // Find latest Content created in or linked to this brand/conversation
      const latestContent = await this.prisma.content.findFirst({
        where: { brandId },
        orderBy: { createdAt: 'desc' },
        include: { assets: true },
      });

      const latestCopy = latestContent?.copy as { headline?: string; caption?: string } | null;
      const formattedContent = latestContent
        ? {
            id: latestContent.id,
            platform: latestContent.platform,
            status: latestContent.status,
            headline: latestCopy?.headline,
            caption: latestCopy?.caption,
            assets: latestContent.assets.map((a) => ({
              id: a.id,
              url: a.publicUrl || a.storageKey,
              kind: a.kind,
            })),
          }
        : null;

      // Find latest Post created in this conversation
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
        content: formattedContent,
        post: formattedPost,
        toolCalls: recordedToolCalls,
        agentRunId: agentRun.id,
      };
    } catch (error: unknown) {
      clearTimeout(timeoutHandle);
      const rawError = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `[MasterAgent] Error during execution: ${rawError}`,
        error instanceof Error ? error.stack : undefined,
      );

      const userReply = 'An error occurred while processing your request. Please try again.';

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
        content: null,
        post: null,
        toolCalls: [],
        agentRunId: agentRun.id,
      };
    }
  }
}

/** A stored message's text, or its JSON when it has no `text` field. */
function messageText(content: Prisma.JsonValue): string {
  return typeof content === 'object' && content && 'text' in content
    ? String((content as { text?: unknown }).text)
    : JSON.stringify(content);
}
