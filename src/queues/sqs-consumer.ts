import { Logger } from '@nestjs/common';
import type { SQSBatchItemFailure, SQSBatchResponse, SQSRecord } from 'aws-lambda';
import { JobDispatcher } from './job-dispatcher.js';
import {
  DEFAULT_MAX_ATTEMPTS,
  PermanentJobError,
  type JobEnvelope,
} from './queue.constants.js';

/**
 * The retry decision, kept apart from the Lambda entrypoint.
 *
 * This is the part that decides whether work is lost or repeated, so it lives
 * where it can be tested directly: importing the handler would pull in
 * `AppModule`, and validating the environment is not a reasonable price for
 * asserting how one bad message is classified.
 */

const logger = new Logger('SqsConsumer');

export async function processRecords(
  dispatcher: JobDispatcher,
  records: readonly SQSRecord[],
): Promise<SQSBatchResponse> {
  const batchItemFailures: SQSBatchItemFailure[] = [];

  // Sequential on purpose. Generation is memory-hungry — sharp holds
  // uncompressed pixel buffers — and a Lambda container has one CPU share to
  // divide, so overlapping two jobs makes both slower and risks an OOM kill.
  for (const record of records) {
    try {
      await handleRecord(dispatcher, record);
    } catch (error) {
      if (error instanceof PermanentJobError) {
        // Deliberately not reported as a failure: the handler has already marked
        // the job row FAILED, and redelivery would reach the same conclusion.
        logger.error(
          `Permanent failure on ${record.messageId}, deleting: ${error.message}`,
        );
        continue;
      }

      logger.warn(
        `Retryable failure on ${record.messageId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  // Requires `ReportBatchItemFailures` on the event source mapping. Without it
  // AWS ignores this response and redelivers the whole batch on any throw,
  // re-running jobs that already succeeded.
  return { batchItemFailures };
}

async function handleRecord(
  dispatcher: JobDispatcher,
  record: SQSRecord,
): Promise<void> {
  let envelope: JobEnvelope;

  try {
    envelope = JSON.parse(record.body) as JobEnvelope;
  } catch {
    throw new PermanentJobError(
      `Message ${record.messageId} body is not valid JSON`,
    );
  }

  if (!envelope?.queue) {
    throw new PermanentJobError(
      `Message ${record.messageId} has no queue name in its envelope`,
    );
  }

  // SQS counts deliveries for us, so the attempt number needs no bookkeeping of
  // our own. It starts at 1 on first receipt.
  const attempt = Number(record.attributes.ApproximateReceiveCount ?? '1');

  await dispatcher.dispatch(
    envelope.queue,
    envelope.payload,
    attempt,
    DEFAULT_MAX_ATTEMPTS,
  );
}
