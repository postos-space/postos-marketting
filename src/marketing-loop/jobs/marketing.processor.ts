import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK, type Clock } from '../../common/clock/clock.js';
import { safeErrorMessage } from '../../common/observability/redact.js';
import { PermanentJobError } from '../../queues/queue.constants.js';
import { HandoffService } from '../agents/handoff.service.js';
import { MAX_SQS_DELAY_SECONDS, notBeforeHop } from '../budget.pure.js';
import { MarketingJobSchema, type MarketingJob } from '../marketing.schemas.js';
import { MarketingQueue } from '../services/marketing-queue.js';
import { BatchPlanJob } from './batch-plan.job.js';
import { DeferJobError } from './job-errors.js';
import { RefreshJob, RetentionJob, TokenCheckJob } from './maintenance.jobs.js';
import { NextPostJob } from './next-post.job.js';
import { WatchJob } from './watch.job.js';
import { WriteJob } from './write.job.js';

type DeferrableJob = Extract<MarketingJob, { notBefore?: string }>;

const DEFERRABLE: ReadonlySet<MarketingJob['type']> = new Set([
  'MARKETING_WATCH',
  'MARKETING_NEXT_POST',
  'MARKETING_BATCH_PLAN',
  'MARKETING_REFRESH',
]);

/** Jobs that may wait for Meta's budget; the schema gives each an optional `notBefore`. */
function isDeferrable(job: MarketingJob): job is DeferrableJob {
  return DEFERRABLE.has(job.type);
}

/**
 * Entry point for every message on the marketing queue, reached through the
 * shared JobDispatcher. Two things happen here and nowhere else:
 *
 *  - A job with a future `notBefore` is put back on the queue in hops of at
 *    most 15 minutes (SQS's delay ceiling) until it is due.
 *  - A handler that throws DeferJobError (Meta's hourly budget is spent) is
 *    re-queued the same way rather than failed.
 */
@Injectable()
export class MarketingProcessor {
  private readonly logger = new Logger(MarketingProcessor.name);

  constructor(
    private readonly watch: WatchJob,
    private readonly nextPost: NextPostJob,
    private readonly batchPlan: BatchPlanJob,
    private readonly write: WriteJob,
    private readonly handoff: HandoffService,
    private readonly refresh: RefreshJob,
    private readonly tokenCheck: TokenCheckJob,
    private readonly retention: RetentionJob,
    private readonly queue: MarketingQueue,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async handle(payload: unknown, attempt: number, maxAttempts: number): Promise<unknown> {
    const parsed = MarketingJobSchema.safeParse(payload);
    if (!parsed.success) {
      throw new PermanentJobError(
        `Invalid marketing job: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
      );
    }
    const job = parsed.data;

    const hop = notBeforeHop(isDeferrable(job) ? job.notBefore : undefined, this.clock.now());
    if (hop.action === 'requeue') {
      await this.queue.enqueue(job, { delaySeconds: hop.delaySeconds });
      return { deferred: true, delaySeconds: hop.delaySeconds };
    }

    const startedAt = Date.now();
    this.logger.log(JSON.stringify({ event: 'marketing.job.start', type: job.type, attempt }));
    try {
      const result = await this.route(job, attempt, maxAttempts);
      this.logger.log(
        JSON.stringify({ event: 'marketing.job.done', type: job.type, durationMs: Date.now() - startedAt }),
      );
      return result;
    } catch (error) {
      if (error instanceof DeferJobError && isDeferrable(job)) {
        const delaySeconds = Math.min(
          MAX_SQS_DELAY_SECONDS,
          Math.max(1, Math.ceil((error.notBefore.getTime() - this.clock.now().getTime()) / 1000)),
        );
        await this.queue.enqueue({ ...job, notBefore: error.notBefore.toISOString() }, { delaySeconds });
        this.logger.warn(`${job.type} deferred: ${error.message}`);
        return { deferred: true, notBefore: error.notBefore.toISOString() };
      }
      this.logger.error(
        JSON.stringify({
          event: 'marketing.job.failed',
          type: job.type,
          attempt,
          maxAttempts,
          error: safeErrorMessage(error),
        }),
      );
      throw error;
    }
  }

  private route(job: MarketingJob, attempt: number, maxAttempts: number): Promise<unknown> {
    switch (job.type) {
      case 'MARKETING_WATCH':
        return this.watch.handle(job);
      case 'MARKETING_NEXT_POST':
        return this.nextPost.handle(job, attempt, maxAttempts);
      case 'MARKETING_BATCH_PLAN':
        return this.batchPlan.handle(job, attempt, maxAttempts);
      case 'MARKETING_WRITE':
        return this.write.handle(job, attempt, maxAttempts);
      case 'MARKETING_HANDOFF':
        return this.handoff.handoff(job.briefId, attempt, maxAttempts);
      case 'MARKETING_REFRESH':
        return this.refresh.handle(job, attempt, maxAttempts);
      case 'MARKETING_TOKEN_CHECK':
        return this.tokenCheck.handle(job);
      case 'MARKETING_RETENTION':
        return this.retention.handle(job);
    }
  }
}
