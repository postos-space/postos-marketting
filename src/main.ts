import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createApp } from './bootstrap.js';
import { AppConfig, CONFIG_KEY } from './config/configuration.js';

async function bootstrap(): Promise<void> {
  const logger = new Logger('Bootstrap');

  const app = await createApp();
  const config = app.get(ConfigService).getOrThrow<AppConfig>(CONFIG_KEY);

  app.enableShutdownHooks();

  await app.listen({ port: config.port, host: '0.0.0.0' });

  logger.log(`Postos API listening on port ${config.port} (${config.nodeEnv})`);
  logger.log(
    `LLM provider: ${config.ai.provider}; storage: ${config.storage.driver}; ` +
      `queue: ${config.queue.driver}; rate limit: ${config.rateLimit.driver}`,
  );
}

void bootstrap();
