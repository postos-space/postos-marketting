import { Injectable, Logger } from '@nestjs/common';
import {
  type ContentGenerationJobData,
  type PerformanceSyncJobData,
} from './job-payloads.js';
import { MarketingProcessor } from '../marketing-loop/jobs/marketing.processor.js';
import { AnalyticsProcessor } from './processors/analytics.processor.js';
import { ContentGenerationProcessor } from './processors/content-generation.processor.js';
import {
  DEFAULT_MAX_ATTEMPTS,
  PermanentJobError,
  QUEUE_ANALYTICS,
  QUEUE_CONTENT_GENERATION,
  QUEUE_MARKETING,
} from './queue.constants.js';

/**
 * Maps a queue name to the handler that serves it.
 *
 * Routing lives here — and only here — so both drivers share it: the SQS Lambda
 * consumer and the inline publisher used for local development and tests reach
 * the same code by the same path. `@Processor` used to do this implicitly via
 * decorator metadata, which only worked inside a long-lived BullMQ worker.
 *
 * There is no publishing queue: post-agent is the only system that publishes
 * (docs/BUILD_PLAN.md §8, §11.4), so a stray "publishing" message is refused
 * permanently like any other unknown queue.
 */
@Injectable()
export class JobDispatcher {
  private readonly logger = new Logger(JobDispatcher.name);

  constructor(
    private readonly contentGeneration: ContentGenerationProcessor,
    private readonly analytics: AnalyticsProcessor,
    private readonly marketing: MarketingProcessor,
  ) {}

  async dispatch(
    queue: string,
    payload: unknown,
    attempt: number,
    maxAttempts: number = DEFAULT_MAX_ATTEMPTS,
  ): Promise<unknown> {
    switch (queue) {
      case QUEUE_CONTENT_GENERATION:
        return this.contentGeneration.handle(
          payload as ContentGenerationJobData,
          attempt,
          maxAttempts,
        );

      case QUEUE_ANALYTICS:
        return this.analytics.handle(payload as PerformanceSyncJobData);

      case QUEUE_MARKETING:
        // The processor validates the payload itself; every job type shares the queue.
        return this.marketing.handle(payload, attempt, maxAttempts);

      default:
        // Permanent by construction: redelivering a message no handler claims
        // would loop until the redrive policy gives up.
        this.logger.error(`No handler registered for queue "${queue}"`);
        throw new PermanentJobError(`No handler registered for queue "${queue}"`);
    }
  }
}
