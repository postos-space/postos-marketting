import { Injectable, Logger } from '@nestjs/common';
import { OrchestratorAgent } from '../../agents/orchestrator/orchestrator.agent.js';
import {
  GenerationQualityError,
  isPermanentError,
} from '../../common/errors/app.errors.js';
import { safeErrorMessage } from '../../common/observability/redact.js';
import { GenerationJobService } from '../generation-job.service.js';
import { type ContentGenerationJobData } from '../job-payloads.js';
import { PermanentJobError, QUEUE_CONTENT_GENERATION } from '../queue.constants.js';

/**
 * Runs the orchestrator off the request path (§22).
 *
 * Retry policy is the interesting part: transient upstream failures are rethrown
 * so the consumer leaves the message on the queue for redelivery, while
 * permanent ones — a rejected API key, a QA verdict that will not change on a
 * re-run, an unsupported platform/content-type pair — are wrapped in
 * `PermanentJobError` so the message is deleted immediately instead of burning
 * the whole attempt budget on a certainty (§31).
 */
@Injectable()
export class ContentGenerationProcessor {
  private readonly logger = new Logger(ContentGenerationProcessor.name);

  constructor(
    private readonly orchestrator: OrchestratorAgent,
    private readonly jobs: GenerationJobService,
  ) {}

  async handle(
    data: ContentGenerationJobData,
    attempt: number,
    maxAttempts: number,
  ): Promise<unknown> {
    const { jobRecordId, contentId, requestId, aspectRatio } = data;

    this.logger.log(
      JSON.stringify({
        event: 'job.start',
        queue: QUEUE_CONTENT_GENERATION,
        jobRecordId,
        contentId,
        requestId,
        attempt,
      }),
    );

    await this.jobs.markRunning(jobRecordId, attempt);

    try {
      const result = await this.orchestrator.execute({
        contentId,
        requestId,
        jobId: jobRecordId,
        aspectRatio,
      });

      await this.jobs.markCompleted(
        jobRecordId,
        {
          contentId: result.contentId,
          status: result.status,
          attempts: result.attempts,
          qaWarnings: result.qa.warnings.length,
        },
        result.contentId,
      );

      return { contentId: result.contentId, status: result.status };
    } catch (error) {
      const permanent =
        isPermanentError(error) || error instanceof GenerationQualityError;
      const attemptsRemaining = attempt < maxAttempts;
      const willRetry = !permanent && attemptsRemaining;

      await this.jobs.markFailed(jobRecordId, error, willRetry);

      this.logger.error(
        JSON.stringify({
          event: 'job.failed',
          queue: QUEUE_CONTENT_GENERATION,
          jobRecordId,
          contentId,
          requestId,
          attempt,
          permanent,
          willRetry,
          error: safeErrorMessage(error),
        }),
      );

      if (permanent) {
        // Tells the consumer not to redeliver: nothing about a re-run would differ.
        throw new PermanentJobError(safeErrorMessage(error));
      }
      throw error;
    }
  }
}
