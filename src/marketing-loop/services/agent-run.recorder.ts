import { Inject, Injectable, Logger } from '@nestjs/common';
import { AgentRunStatus, Prisma } from '@prisma/client';
import { CLOCK, type Clock } from '../../common/clock/clock.js';
import { redact, safeErrorMessage } from '../../common/observability/redact.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { MarketingChatService } from './marketing-chat.service.js';

/**
 * Every stage records an AgentRun — tokens, duration, outcome, errors — so the
 * speed and cost targets are measured, not guessed (build plan §7.6).
 *
 * Recording is best-effort: a failed insert is logged and the stage carries
 * on, because losing a metrics row must never lose a post.
 */

export interface RunHandle {
  addUsage(usage: { inputTokens?: number; outputTokens?: number } | undefined): void;
  setModel(model: string): void;
}

export interface TrackParams {
  brandId: string;
  agentType: string;
  input: Record<string, unknown>;
  conversationId?: string | null;
  model?: string;
}

@Injectable()
export class AgentRunRecorder {
  private readonly logger = new Logger(AgentRunRecorder.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly chat: MarketingChatService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async track<T>(
    params: TrackParams,
    fn: (run: RunHandle) => Promise<T>,
    summarize: (result: T) => Record<string, unknown> = () => ({}),
  ): Promise<T> {
    const startedAt = this.clock.now();
    let inputTokens = 0;
    let outputTokens = 0;
    let model = params.model ?? 'n/a';
    const handle: RunHandle = {
      addUsage: (usage) => {
        inputTokens += usage?.inputTokens ?? 0;
        outputTokens += usage?.outputTokens ?? 0;
      },
      setModel: (value) => {
        model = value;
      },
    };

    const runId = await this.start(params, startedAt);
    try {
      const result = await fn(handle);
      await this.finish(runId, {
        status: AgentRunStatus.SUCCEEDED,
        output: { outcome: 'ok', ...summarize(result) },
        startedAt,
        model,
        inputTokens,
        outputTokens,
      });
      return result;
    } catch (error) {
      await this.finish(runId, {
        status: AgentRunStatus.FAILED,
        output: { outcome: 'failed' },
        error: safeErrorMessage(error),
        startedAt,
        model,
        inputTokens,
        outputTokens,
      });
      throw error;
    }
  }

  private async start(params: TrackParams, startedAt: Date): Promise<string | null> {
    try {
      const conversationId = await this.chat.resolveConversation(
        params.brandId,
        params.conversationId,
      );
      const run = await this.prisma.agentRun.create({
        data: {
          conversationId,
          brandId: params.brandId,
          agentType: params.agentType,
          status: AgentRunStatus.RUNNING,
          model: params.model ?? 'n/a',
          input: redact(params.input) as Prisma.InputJsonValue,
          toolCalls: [],
          startedAt,
        },
        select: { id: true },
      });
      return run.id;
    } catch (error) {
      this.logger.warn(`Could not record ${params.agentType} run: ${safeErrorMessage(error)}`);
      return null;
    }
  }

  private async finish(
    runId: string | null,
    result: {
      status: AgentRunStatus;
      output: Record<string, unknown>;
      error?: string;
      startedAt: Date;
      model: string;
      inputTokens: number;
      outputTokens: number;
    },
  ): Promise<void> {
    if (!runId) return;
    const completedAt = this.clock.now();
    try {
      await this.prisma.agentRun.update({
        where: { id: runId },
        data: {
          status: result.status,
          model: result.model,
          output: redact({
            ...result.output,
            durationMs: completedAt.getTime() - result.startedAt.getTime(),
          }),
          error: result.error ?? null,
          inputTokens: result.inputTokens || null,
          outputTokens: result.outputTokens || null,
          completedAt,
        },
      });
    } catch (error) {
      this.logger.warn(`Could not complete run ${runId}: ${safeErrorMessage(error)}`);
    }
  }
}
