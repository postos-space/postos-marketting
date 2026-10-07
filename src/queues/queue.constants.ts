/** Queue names (§22). */
export const QUEUE_CONTENT_GENERATION = 'content-generation';
export const QUEUE_IMAGE_GENERATION = 'image-generation';
export const QUEUE_IMAGE_RENDERING = 'image-rendering';
export const QUEUE_ANALYTICS = 'analytics';
/** Every marketing-loop job; the payload's `type` picks the handler. */
export const QUEUE_MARKETING = 'marketing';

export const ALL_QUEUES = [
  QUEUE_CONTENT_GENERATION,
  QUEUE_IMAGE_GENERATION,
  QUEUE_IMAGE_RENDERING,
  QUEUE_ANALYTICS,
  QUEUE_MARKETING,
] as const;

export type QueueName = (typeof ALL_QUEUES)[number];

export const JOB_GENERATE_CONTENT = 'generate-content';
export const JOB_SYNC_PERFORMANCE = 'sync-performance';

/**
 * Attempt budget for a job.
 *
 * SQS — not the application — decides when to redeliver, so this number is only
 * a mirror: it MUST equal the `maxReceiveCount` in the queue's redrive policy.
 * If they disagree, handlers will either mark a job FAILED while SQS keeps
 * retrying it, or keep reporting "will retry" on a message already bound for
 * the dead-letter queue.
 */
export const DEFAULT_MAX_ATTEMPTS = 3;

/**
 * The envelope every message carries.
 *
 * `queue` is inside the body rather than derived from the event source ARN so a
 * handler does not have to reverse-engineer a logical queue name from whatever
 * the physical SQS queue happens to be called.
 */
export interface JobEnvelope<T = unknown> {
  queue: QueueName;
  jobName: string;
  payload: T;
}

/**
 * Marks a failure that no retry can fix — a rejected API key, an unsupported
 * platform/content-type pair, a QA verdict that will not change on a re-run.
 *
 * This is the replacement for BullMQ's `UnrecoverableError`. The SQS consumer
 * treats it as "delete this message" by keeping it out of `batchItemFailures`,
 * so the attempt budget is not burned on a certainty (§31).
 */
export class PermanentJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentJobError';
  }
}
