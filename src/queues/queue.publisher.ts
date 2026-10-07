import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { JobDispatcher } from './job-dispatcher.js';
import { type JobEnvelope, type QueueName } from './queue.constants.js';

/** Injection token — consumers depend on the interface, never on a driver. */
export const QUEUE_PUBLISHER = Symbol('QUEUE_PUBLISHER');

export interface PublishOptions {
  /** Collapses duplicate sends within the FIFO dedup window. Ignored on standard queues. */
  dedupeId?: string;
  /** Standard queues only; SQS rejects per-message delays on FIFO queues. */
  delaySeconds?: number;
}

export interface QueuePublisher {
  publish(
    queue: QueueName,
    jobName: string,
    payload: unknown,
    options?: PublishOptions,
  ): Promise<string>;
}

/**
 * The real driver: one SQS message per job.
 *
 * Note what is *not* here — no attempt counting, no backoff, no dead-letter
 * bookkeeping. SQS owns all of it through the queue's visibility timeout and
 * redrive policy, which is the whole reason this replaced BullMQ: there is no
 * process to keep alive between jobs.
 */
export class SqsQueuePublisher implements QueuePublisher {
  private readonly logger = new Logger(SqsQueuePublisher.name);

  constructor(
    private readonly client: SQSClient,
    private readonly urls: Record<QueueName, string>,
  ) {}

  async publish(
    queue: QueueName,
    jobName: string,
    payload: unknown,
    options?: PublishOptions,
  ): Promise<string> {
    const url = this.urls[queue];
    if (!url) {
      throw new Error(
        `No SQS queue URL configured for "${queue}" — set the matching SQS_* environment variable`,
      );
    }

    const envelope: JobEnvelope = { queue, jobName, payload };
    const isFifo = url.endsWith('.fifo');

    const result = await this.client.send(
      new SendMessageCommand({
        QueueUrl: url,
        MessageBody: JSON.stringify(envelope),
        ...(isFifo
          ? {
              // One group per queue: ordering across unrelated brands buys
              // nothing, and a single group would serialise every generation.
              MessageGroupId: queue,
              MessageDeduplicationId: options?.dedupeId ?? randomUUID(),
            }
          : {}),
        ...(!isFifo && options?.delaySeconds
          ? { DelaySeconds: options.delaySeconds }
          : {}),
      }),
    );

    this.logger.debug(`Published ${jobName} to ${queue} (${result.MessageId})`);

    return result.MessageId ?? '';
  }
}

/**
 * Runs the job in this process instead of sending it anywhere.
 *
 * For local development and tests, so the stack needs no queue broker at all —
 * the same role `AI_PROVIDER=mock` plays for the LLM. Dispatch is deliberately
 * *not* awaited: a real queue returns as soon as the message is durable and the
 * caller answers 202, so awaiting here would turn every generation request into
 * a synchronous one that outlives its own HTTP timeout.
 */
export class InlineQueuePublisher implements QueuePublisher {
  private readonly logger = new Logger(InlineQueuePublisher.name);

  constructor(private readonly dispatcher: JobDispatcher) {}

  async publish(
    queue: QueueName,
    jobName: string,
    payload: unknown,
    options?: PublishOptions,
  ): Promise<string> {
    const messageId = randomUUID();

    const run = () => {
      void this.dispatcher.dispatch(queue, payload, 1).catch((error: unknown) => {
        // Handlers already record failure against the job row; this only keeps an
        // unhandled rejection from taking down the process.
        this.logger.warn(
          `Inline ${jobName} on ${queue} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    };

    // Honoured so a job that re-queues itself until a `notBefore` time waits
    // between hops instead of spinning.
    const delayMs = (options?.delaySeconds ?? 0) * 1000;
    if (delayMs > 0) {
      setTimeout(run, delayMs).unref();
    } else {
      run();
    }

    return Promise.resolve(messageId);
  }
}
