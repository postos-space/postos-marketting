import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { QUEUE_MARKETING } from '../../queues/queue.constants.js';
import { QUEUE_PUBLISHER, type QueuePublisher } from '../../queues/queue.publisher.js';
import { MarketingJobSchema, type MarketingJob } from '../marketing.schemas.js';

/**
 * Enqueues marketing-loop jobs.
 *
 * The publisher is resolved lazily: in inline mode it is built from the job
 * dispatcher, which routes to the marketing processor, which enqueues through
 * this class — a cycle Nest cannot construct eagerly. By the time a job is
 * enqueued the container is complete.
 */
@Injectable()
export class MarketingQueue {
  private publisher: QueuePublisher | null = null;

  constructor(private readonly moduleRef: ModuleRef) {}

  /** For tests: skip the container entirely. */
  static using(publisher: QueuePublisher): MarketingQueue {
    const queue = new MarketingQueue(null as unknown as ModuleRef);
    queue.publisher = publisher;
    return queue;
  }

  async enqueue(job: MarketingJob, options?: { delaySeconds?: number }): Promise<string> {
    // Validated on the way in as well as out, so a malformed job fails at the
    // producer with a stack trace rather than as a poison message.
    const payload = MarketingJobSchema.parse(job);
    this.publisher ??= this.moduleRef.get<QueuePublisher>(QUEUE_PUBLISHER, { strict: false });
    return this.publisher.publish(QUEUE_MARKETING, payload.type, payload, options);
  }
}
