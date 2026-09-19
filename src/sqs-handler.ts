import 'reflect-metadata';
import { type INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { AppModule } from './app.module.js';
import { JobDispatcher } from './queues/job-dispatcher.js';
import { processRecords } from './queues/sqs-consumer.js';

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
let contextPromise: Promise<INestApplicationContext> | undefined;

function appContext(): Promise<INestApplicationContext> {
  // No HTTP adapter: this needs the providers, not a server.
  contextPromise ??= NestFactory.createApplicationContext(AppModule, {
    bufferLogs: false,
  });
  return contextPromise;
}

export const handler = async (event: SQSEvent): Promise<SQSBatchResponse> => {
  const app = await appContext();
  return processRecords(app.get(JobDispatcher), event.Records);
};
