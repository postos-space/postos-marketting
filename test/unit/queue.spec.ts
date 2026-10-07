import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import type { SendMessageCommand } from '@aws-sdk/client-sqs';
import type { SQSRecord } from 'aws-lambda';
import { SqsQueuePublisher, InlineQueuePublisher } from '../../src/queues/queue.publisher.js';
import { JobDispatcher } from '../../src/queues/job-dispatcher.js';
import { ContentGenerationProcessor } from '../../src/queues/processors/content-generation.processor.js';
import { processRecords } from '../../src/queues/sqs-consumer.js';
import {
  PermanentJobError,
  QUEUE_ANALYTICS,
  QUEUE_CONTENT_GENERATION,
  QUEUE_MARKETING,
  type JobEnvelope,
} from '../../src/queues/queue.constants.js';
import {
  GenerationQualityError,
  ProviderAuthError,
  UpstreamUnavailableError,
} from '../../src/common/errors/app.errors.js';
import type { ContentGenerationJobData } from '../../src/queues/job-payloads.js';

/**
 * Queue plumbing tests.
 *
 * The behaviour worth pinning down is the retry decision: SQS redelivers
 * anything reported in `batchItemFailures` and deletes everything else, so a
 * misclassification either loses work silently or replays an expensive
 * generation until the DLQ catches it. These run with no queue, no database and
 * no AWS credentials.
 */

Logger.overrideLogger(false);

const JOB_RECORD_ID = 'job-1';
const CONTENT_ID = 'content-1';

function jobData(): ContentGenerationJobData {
  return {
    jobRecordId: JOB_RECORD_ID,
    contentId: CONTENT_ID,
    brandId: 'brand-1',
    requestId: 'req-1',
    aspectRatio: '1:1',
  };
}

function buildJobsStub() {
  return {
    markRunning: jest.fn(async () => undefined),
    markCompleted: jest.fn(async () => undefined),
    markFailed: jest.fn(async () => undefined),
  };
}

/** Minimal SQS record; only the fields the consumer reads are populated. */
function record(body: unknown, options?: { messageId?: string; receiveCount?: number }): SQSRecord {
  return {
    messageId: options?.messageId ?? 'msg-1',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    attributes: {
      ApproximateReceiveCount: String(options?.receiveCount ?? 1),
    },
  } as unknown as SQSRecord;
}

function envelope(queue: string, payload: unknown): JobEnvelope {
  return { queue, jobName: 'generate-content', payload } as JobEnvelope;
}

describe('ContentGenerationProcessor', () => {
  function build(executeImpl: () => Promise<unknown>) {
    const jobs = buildJobsStub();
    const orchestrator = { execute: jest.fn(executeImpl) };
    const processor = new ContentGenerationProcessor(
      orchestrator as never,
      jobs as never,
    );
    return { processor, jobs, orchestrator };
  }

  const success = async () => ({
    contentId: CONTENT_ID,
    status: 'READY',
    attempts: 1,
    qa: { warnings: [] },
  });

  it('records a completed job and returns the content id', async () => {
    const { processor, jobs } = build(success);

    const result = await processor.handle(jobData(), 1, 3);

    expect(result).toEqual({ contentId: CONTENT_ID, status: 'READY' });
    expect(jobs.markRunning).toHaveBeenCalledWith(JOB_RECORD_ID, 1);
    expect(jobs.markCompleted).toHaveBeenCalledTimes(1);
    expect(jobs.markFailed).not.toHaveBeenCalled();
  });

  it('wraps a permanent failure so the message is deleted rather than retried', async () => {
    const { processor, jobs } = build(async () => {
      throw new ProviderAuthError('anthropic');
    });

    await expect(processor.handle(jobData(), 1, 3)).rejects.toBeInstanceOf(
      PermanentJobError,
    );
    // willRetry=false even though two attempts remain: a bad key is terminal.
    expect(jobs.markFailed).toHaveBeenCalledWith(JOB_RECORD_ID, expect.anything(), false);
  });

  it('treats a QA verdict as permanent', async () => {
    const { processor, jobs } = build(async () => {
      throw new GenerationQualityError(['headline too long'], 2);
    });

    await expect(processor.handle(jobData(), 1, 3)).rejects.toBeInstanceOf(
      PermanentJobError,
    );
    expect(jobs.markFailed).toHaveBeenCalledWith(JOB_RECORD_ID, expect.anything(), false);
  });

  it('rethrows a transient failure and keeps the job QUEUED while attempts remain', async () => {
    const { processor, jobs } = build(async () => {
      throw new UpstreamUnavailableError('cloudflare');
    });

    await expect(processor.handle(jobData(), 1, 3)).rejects.toBeInstanceOf(
      UpstreamUnavailableError,
    );
    expect(jobs.markFailed).toHaveBeenCalledWith(JOB_RECORD_ID, expect.anything(), true);
  });

  it('marks a transient failure terminal once the attempt budget is spent', async () => {
    const { processor, jobs } = build(async () => {
      throw new UpstreamUnavailableError('cloudflare');
    });

    await expect(processor.handle(jobData(), 3, 3)).rejects.toBeInstanceOf(
      UpstreamUnavailableError,
    );
    expect(jobs.markFailed).toHaveBeenCalledWith(JOB_RECORD_ID, expect.anything(), false);
  });
});

describe('JobDispatcher', () => {
  function build() {
    const contentGeneration = { handle: jest.fn(async () => 'content') };
    const analytics = { handle: jest.fn(async () => 'analytics') };
    const marketing = { handle: jest.fn(async () => 'marketing') };
    const dispatcher = new JobDispatcher(
      contentGeneration as never,
      analytics as never,
      marketing as never,
    );
    return { dispatcher, contentGeneration, analytics, marketing };
  }

  it('routes each queue to its handler and passes the attempt through', async () => {
    const { dispatcher, contentGeneration } = build();
    const payload = jobData();

    await expect(dispatcher.dispatch(QUEUE_CONTENT_GENERATION, payload, 2, 3)).resolves.toBe(
      'content',
    );
    expect(contentGeneration.handle).toHaveBeenCalledWith(payload, 2, 3);

    await expect(dispatcher.dispatch(QUEUE_ANALYTICS, payload, 1)).resolves.toBe('analytics');
  });

  it('has no publishing queue: a stray publish message is refused permanently', async () => {
    // post-agent is the only system that publishes (BUILD_PLAN §8, §11.4). A
    // message left over from the retired publisher must be deleted, not retried.
    const { dispatcher, contentGeneration, analytics, marketing } = build();
    const leftover = { publicationId: 'pub-1', requestId: 'req-1' };

    await expect(dispatcher.dispatch('publishing', leftover, 1)).rejects.toBeInstanceOf(
      PermanentJobError,
    );
    expect(contentGeneration.handle).not.toHaveBeenCalled();
    expect(analytics.handle).not.toHaveBeenCalled();
    expect(marketing.handle).not.toHaveBeenCalled();
  });

  it('routes the marketing queue to the marketing processor with the attempt budget', async () => {
    const { dispatcher, marketing } = build();
    const job = { type: 'MARKETING_WATCH' };

    await expect(dispatcher.dispatch(QUEUE_MARKETING, job, 2, 3)).resolves.toBe('marketing');
    expect(marketing.handle).toHaveBeenCalledWith(job, 2, 3);
  });

  it('refuses an unknown queue permanently rather than looping until the DLQ', async () => {
    const { dispatcher } = build();

    await expect(dispatcher.dispatch('not-a-queue', {}, 1)).rejects.toBeInstanceOf(
      PermanentJobError,
    );
  });
});

describe('processRecords', () => {
  function dispatcherThat(impl: () => Promise<unknown>) {
    return { dispatch: jest.fn(impl) } as unknown as JobDispatcher;
  }

  it('reports nothing when every record succeeds', async () => {
    const response = await processRecords(
      dispatcherThat(async () => undefined),
      [record(envelope(QUEUE_CONTENT_GENERATION, jobData()))],
    );

    expect(response.batchItemFailures).toEqual([]);
  });

  it('deletes a permanently failed message by leaving it out of the failure list', async () => {
    const response = await processRecords(
      dispatcherThat(async () => {
        throw new PermanentJobError('bad key');
      }),
      [record(envelope(QUEUE_CONTENT_GENERATION, jobData()))],
    );

    expect(response.batchItemFailures).toEqual([]);
  });

  it('reports a transient failure so SQS redelivers it', async () => {
    const response = await processRecords(
      dispatcherThat(async () => {
        throw new Error('upstream hiccup');
      }),
      [record(envelope(QUEUE_CONTENT_GENERATION, jobData()), { messageId: 'msg-retry' })],
    );

    expect(response.batchItemFailures).toEqual([{ itemIdentifier: 'msg-retry' }]);
  });

  it('does not retry an unparseable body', async () => {
    const dispatcher = dispatcherThat(async () => undefined);

    const response = await processRecords(dispatcher, [record('not json at all')]);

    expect(response.batchItemFailures).toEqual([]);
    expect(dispatcher.dispatch).not.toHaveBeenCalled();
  });

  it('does not retry an envelope with no queue name', async () => {
    const dispatcher = dispatcherThat(async () => undefined);

    const response = await processRecords(dispatcher, [
      record({ jobName: 'generate-content', payload: {} }),
    ]);

    expect(response.batchItemFailures).toEqual([]);
    expect(dispatcher.dispatch).not.toHaveBeenCalled();
  });

  it('isolates failures so one bad message does not replay its whole batch', async () => {
    const dispatch = jest.fn(async (_queue: unknown, payload: unknown) => {
      if ((payload as { contentId: string }).contentId === 'boom') {
        throw new Error('upstream hiccup');
      }
      return undefined;
    });

    const response = await processRecords({ dispatch } as unknown as JobDispatcher, [
      record(envelope(QUEUE_CONTENT_GENERATION, { contentId: 'ok-1' }), { messageId: 'a' }),
      record(envelope(QUEUE_CONTENT_GENERATION, { contentId: 'boom' }), { messageId: 'b' }),
      record(envelope(QUEUE_CONTENT_GENERATION, { contentId: 'ok-2' }), { messageId: 'c' }),
    ]);

    expect(response.batchItemFailures).toEqual([{ itemIdentifier: 'b' }]);
    expect(dispatch).toHaveBeenCalledTimes(3);
  });

  it('passes the SQS receive count through as the attempt number', async () => {
    const dispatch = jest.fn(async () => undefined);

    await processRecords({ dispatch } as unknown as JobDispatcher, [
      record(envelope(QUEUE_CONTENT_GENERATION, jobData()), { receiveCount: 3 }),
    ]);

    expect(dispatch).toHaveBeenCalledWith(QUEUE_CONTENT_GENERATION, jobData(), 3, 3);
  });
});

describe('SqsQueuePublisher', () => {
  const URLS = {
    [QUEUE_CONTENT_GENERATION]: 'https://sqs.us-east-1.amazonaws.com/1/content-generation',
    [QUEUE_ANALYTICS]: '',
    'image-generation': '',
    'image-rendering': '',
  } as never;

  function build(urls: unknown = URLS) {
    // Typed with the real SQSClient.send argument, so the assertions below read
    // the command's actual input shape instead of casting an untyped call.
    const send = jest.fn<(command: SendMessageCommand) => Promise<{ MessageId: string }>>(
      async () => ({ MessageId: 'sqs-message-1' }),
    );
    const publisher = new SqsQueuePublisher({ send } as never, urls as never);
    return { publisher, send };
  }

  it('sends the queue name inside the envelope so the consumer need not parse the ARN', async () => {
    const { publisher, send } = build();

    const messageId = await publisher.publish(
      QUEUE_CONTENT_GENERATION,
      'generate-content',
      jobData(),
    );

    expect(messageId).toBe('sqs-message-1');
    const input = send.mock.calls[0][0].input;
    expect(JSON.parse(input.MessageBody as string)).toEqual({
      queue: QUEUE_CONTENT_GENERATION,
      jobName: 'generate-content',
      payload: jobData(),
    });
    // Standard queue: FIFO-only fields must be absent or SQS rejects the send.
    expect(input.MessageGroupId).toBeUndefined();
    expect(input.MessageDeduplicationId).toBeUndefined();
  });

  it('adds FIFO fields only for a .fifo queue, and never a per-message delay', async () => {
    const { publisher, send } = build({
      ...(URLS as unknown as Record<string, string>),
      [QUEUE_CONTENT_GENERATION]: 'https://sqs.us-east-1.amazonaws.com/1/content.fifo',
    });

    await publisher.publish(QUEUE_CONTENT_GENERATION, 'generate-content', jobData(), {
      dedupeId: JOB_RECORD_ID,
      delaySeconds: 30,
    });

    const input = send.mock.calls[0][0].input;
    expect(input.MessageGroupId).toBe(QUEUE_CONTENT_GENERATION);
    expect(input.MessageDeduplicationId).toBe(JOB_RECORD_ID);
    expect(input.DelaySeconds).toBeUndefined();
  });

  it('fails loudly when a queue has no configured URL', async () => {
    const { publisher, send } = build();

    await expect(
      publisher.publish(QUEUE_ANALYTICS, 'sync-performance', {}),
    ).rejects.toThrow(/No SQS queue URL configured/);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('InlineQueuePublisher', () => {
  it('returns before the job finishes, the way a real queue would', async () => {
    let released!: () => void;
    const finished = new Promise<void>((resolve) => {
      released = resolve;
    });
    const dispatch = jest.fn(async () => {
      await finished;
      return undefined;
    });

    const publisher = new InlineQueuePublisher({ dispatch } as unknown as JobDispatcher);

    const messageId = await publisher.publish(
      QUEUE_CONTENT_GENERATION,
      'generate-content',
      jobData(),
    );

    expect(typeof messageId).toBe('string');
    expect(messageId.length).toBeGreaterThan(0);
    expect(dispatch).toHaveBeenCalledWith(QUEUE_CONTENT_GENERATION, jobData(), 1);
    released();
    await finished;
  });

  it('swallows a job failure instead of raising an unhandled rejection', async () => {
    const dispatch = jest.fn(async () => {
      throw new Error('generation blew up');
    });

    const publisher = new InlineQueuePublisher({ dispatch } as unknown as JobDispatcher);

    await expect(
      publisher.publish(QUEUE_CONTENT_GENERATION, 'generate-content', jobData()),
    ).resolves.toBeDefined();

    // Let the detached rejection settle; an unhandled one would fail the suite.
    await new Promise((resolve) => setImmediate(resolve));
  });
});
