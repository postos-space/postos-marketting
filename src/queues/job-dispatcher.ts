import { Injectable, Logger } from '@nestjs/common';
import {
  type ContentGenerationJobData,
  type PerformanceSyncJobData,
  type PublishJobData,
} from './job-payloads.js';
import { AnalyticsProcessor } from './processors/analytics.processor.js';
import { ContentGenerationProcessor } from './processors/content-generation.processor.js';
import { PublishingProcessor } from './processors/publishing.processor.js';
import {
  DEFAULT_MAX_ATTEMPTS,
  PermanentJobError,
  QUEUE_ANALYTICS,
  QUEUE_CONTENT_GENERATION,
  QUEUE_PUBLISHING,
} from './queue.constants.js';

/**
 * Maps a queue name to the handler that serves it.
 *
 * Routing lives here — and only here — so both drivers share it: the SQS Lambda
 * consumer and the inline publisher used for local development and tests reach
 * the same code by the same path. `@Processor` used to do this implicitly via
 * decorator metadata, which only worked inside a long-lived BullMQ worker.
 */
@Injectable()
export class JobDispatcher {
  private readonly logger = new Logger(JobDispatcher.name);

  constructor(
    private readonly contentGeneration: ContentGenerationProcessor,
    private readonly analytics: AnalyticsProcessor,
    private readonly publishing: PublishingProcessor,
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

      case QUEUE_PUBLISHING:
        return this.publishing.handle(payload as PublishJobData);

      default:
        // Permanent by construction: redelivering a message no handler claims
        // would loop until the redrive policy gives up.
        this.logger.error(`No handler registered for queue "${queue}"`);
        throw new PermanentJobError(`No handler registered for queue "${queue}"`);
    }
  }
}
