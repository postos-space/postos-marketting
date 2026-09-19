import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import helmet from '@fastify/helmet';
import { AppModule } from './app.module.js';

/**
 * Builds the configured application without starting it.
 *
 * Shared by both entrypoints: `main.ts` listens on a port, `lambda.ts` hands the
 * Fastify instance to the Lambda adapter. Keeping this in one place is the point
 * — a helmet registration or a `ValidationPipe` flag that exists in only one
 * entrypoint is a security difference between environments, not a detail.
 */
export async function createApp(): Promise<NestFastifyApplication> {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({
      // Generated images are large; the body limit only guards JSON payloads.
      bodyLimit: 5 * 1024 * 1024,
      trustProxy: true,
    }),
    { bufferLogs: true },
  );

  await app.register(helmet, {
    // No browser-served HTML here; CSP would only add noise to an API.
    contentSecurityPolicy: false,
  });

  app.enableCors({
    origin: true,
    credentials: true,
    exposedHeaders: ['x-request-id'],
  });

  app.useGlobalPipes(
    new ValidationPipe({
      // Strip unknown keys and reject requests that send them, so a typo'd field
      // fails loudly instead of being silently ignored.
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: false },
    }),
  );

  return app;
}
