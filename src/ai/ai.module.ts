import { Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig, CONFIG_KEY } from '../config/configuration.js';
import { AiService } from './ai.service.js';
import {
  AI_PROVIDER,
  EMBEDDING_PROVIDER,
} from './interfaces/ai-provider.interface.js';
import { AnthropicProvider } from './providers/anthropic.provider.js';
import { HashingEmbeddingProvider } from './providers/hashing-embedding.provider.js';
import { MockAIProvider } from './providers/mock.provider.js';

/**
 * Provider selection happens here and nowhere else. Adding a provider means
 * adding a class plus one case in this factory.
 */
@Module({
  providers: [
    {
      provide: AI_PROVIDER,
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => {
        const config = configService.getOrThrow<AppConfig>(CONFIG_KEY);
        const logger = new Logger('AiModule');

        switch (config.ai.provider) {
          case 'anthropic':
            return new AnthropicProvider({
              apiKey: config.ai.apiKey,
              model: config.ai.model,
              maxTokens: config.ai.maxTokens,
              effort: config.ai.effort,
              timeoutMs: config.ai.timeoutMs,
              maxRetries: config.ai.maxRetries,
            });
          case 'google':
          case 'mock':
            logger.warn(
              `Using LLM provider ${config.ai.provider} with fallback for legacy AiProvider interface.`,
            );
            return new MockAIProvider();
          default: {
            const exhaustive: never = config.ai.provider;
            throw new Error(`Unsupported AI_PROVIDER: ${String(exhaustive)}`);
          }
        }
      },
    },
    {
      provide: EMBEDDING_PROVIDER,
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => {
        const config = configService.getOrThrow<AppConfig>(CONFIG_KEY);
        return new HashingEmbeddingProvider(config.generation.embeddingDimensions);
      },
    },
    AiService,
  ],
  exports: [AiService, AI_PROVIDER, EMBEDDING_PROVIDER],
})
export class AiModule {}
