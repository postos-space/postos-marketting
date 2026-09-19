import 'reflect-metadata';
import awsLambdaFastify, {
  type LambdaResponse,
  type PromiseHandler,
} from '@fastify/aws-lambda';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { loadSsmSecrets } from './config/ssm-secrets.js';

/**
 * The API entrypoint for Lambda.
 *
 * `app.init()` rather than `app.listen()`: there is no socket to bind, and the
 * adapter injects events straight into Fastify. Everything else — helmet, CORS,
 * validation, the global guards — comes from `createApp`, so this deployment is
 * not a second, subtly different configuration of the same app.
 */

/**
 * Built once per container, not once per request. A cold start pays for the whole
 * Nest graph and the Prisma pool; every warm invocation reuses them, which is the
 * difference between ~2s and ~20ms of overhead.
 */
let cached: Promise<PromiseHandler<APIGatewayProxyEventV2, LambdaResponse>> | undefined;

async function build(): Promise<
  PromiseHandler<APIGatewayProxyEventV2, LambdaResponse>
> {
  // Secrets first, then the app: importing bootstrap pulls in AppModule, whose
  // ConfigModule validates the environment on import.
  await loadSsmSecrets();
  const { createApp } = await import('./bootstrap.js');
  const app = await createApp();

  await app.init();
  // `bufferLogs` holds startup logs until the app is listening, which never
  // happens here — flush them explicitly or a failed cold start looks silent.
  app.flushLogs();

  const instance = app.getHttpAdapter().getInstance();
  await instance.ready();

  return awsLambdaFastify<APIGatewayProxyEventV2>(instance, {
    // Nothing downstream reads the raw event, and skipping the decoration keeps
    // one fewer object alive per request.
    decorateRequest: false,
    // Responses are JSON and signed URLs — image bytes go to object storage, so
    // no binary passthrough is needed here.
    binaryMimeTypes: [],
  });
}

export const handler: PromiseHandler<
  APIGatewayProxyEventV2,
  LambdaResponse
> = async (event, context) => {
  cached ??= build();
  return (await cached)(event, context);
};
