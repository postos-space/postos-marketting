import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { loadSsmSecrets } from './config/ssm-secrets.js';

/**
 * The worker entrypoint: an SQS-triggered Lambda replacing the BullMQ worker.
 *
 * There is no loop and nothing to keep alive — the event source mapping does the
 * polling. All this file owns is the Nest context; the per-message retry
 * decision lives in `sqs-consumer.ts` so it can be tested on its own.
 */

/**
 * Cached across invocations. A warm container reuses the DI graph and, more
 * importantly, the Prisma connection — rebuilding it per message would open a
 * new Postgres connection every time and exhaust the pool under any concurrency.
 */
let workerPromise: ReturnType<typeof buildWorker> | undefined;

async function buildWorker() {
  // Secrets first, then the app: AppModule's ConfigModule validates the
  // environment on import, so it must not be imported statically.
  await loadSsmSecrets();
  const [{ AppModule }, { JobDispatcher }, { processRecords }] = await Promise.all([
    import('./app.module.js'),
    import('./queues/job-dispatcher.js'),
    import('./queues/sqs-consumer.js'),
  ]);
  // No HTTP adapter: this needs the providers, not a server.
  const app = await NestFactory.createApplicationContext(AppModule, {
    bufferLogs: false,
  });
  return { app, handle: processRecords, dispatcher: JobDispatcher };
}

export const handler = async (event: SQSEvent): Promise<SQSBatchResponse> => {
  workerPromise ??= buildWorker();
  const { app, handle, dispatcher } = await workerPromise;
  return handle(app.get(dispatcher), event.Records);
};
