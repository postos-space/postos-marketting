import { Logger } from '@nestjs/common';
import { redact, safeErrorMessage } from './redact.js';

/**
 * One trace per generation. Every agent and tool step records provider, model,
 * latency, and status (§30); the collected steps are persisted on
 * `Content.trace` and emitted as AnalyticsEvents.
 *
 * The trace never holds prompts or credentials — only metadata.
 */
export interface TraceStep {
  step: string;
  agent?: string;
  tool?: string;
  provider?: string;
  model?: string;
  latencyMs: number;
  status: 'ok' | 'error';
  attempt?: number;
  error?: string;
  /** Small, non-sensitive facts: token counts, byte sizes, issue counts. */
  meta?: Record<string, unknown>;
}

export interface TraceContext {
  requestId: string;
  jobId?: string;
  brandId?: string;
  contentId?: string;
}

export class GenerationTrace {
  private readonly steps: TraceStep[] = [];
  private readonly startedAt = Date.now();

  constructor(
    private readonly context: TraceContext,
    private readonly logger = new Logger(GenerationTrace.name),
  ) {}

  get requestId(): string {
    return this.context.requestId;
  }

  setContentId(contentId: string): void {
    this.context.contentId = contentId;
  }

  /**
   * Times `fn`, records the outcome, and rethrows on failure so control flow is
   * unchanged by tracing.
   */
  async track<T>(
    descriptor: Omit<TraceStep, 'latencyMs' | 'status' | 'error'>,
    fn: () => Promise<T>,
  ): Promise<T> {
    const startedAt = Date.now();
    try {
      const result = await fn();
      this.record({
        ...descriptor,
        latencyMs: Date.now() - startedAt,
        status: 'ok',
      });
      return result;
    } catch (error) {
      this.record({
        ...descriptor,
        latencyMs: Date.now() - startedAt,
        status: 'error',
        error: safeErrorMessage(error),
      });
      throw error;
    }
  }

  record(step: TraceStep): void {
    const safeStep = redact(step);
    this.steps.push(safeStep);
    const line = {
      ...this.context,
      ...safeStep,
    };
    if (step.status === 'error') {
      this.logger.warn(JSON.stringify(line));
    } else {
      this.logger.log(JSON.stringify(line));
    }
  }

  get durationMs(): number {
    return Date.now() - this.startedAt;
  }

  /** Serialisable summary for the `Content.trace` column. */
  toJSON(): Record<string, unknown> {
    const failures = this.steps.filter((s) => s.status === 'error');
    return {
      requestId: this.context.requestId,
      jobId: this.context.jobId ?? null,
      durationMs: this.durationMs,
      stepCount: this.steps.length,
      failureCount: failures.length,
      retryCount: this.steps.filter((s) => (s.attempt ?? 1) > 1).length,
      steps: this.steps,
    };
  }

  allSteps(): readonly TraceStep[] {
    return this.steps;
  }
}
