import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig, CONFIG_KEY } from '../config/configuration.js';
import { isPermanentError } from '../common/errors/app.errors.js';
import { isTransientError, withRetry } from '../common/utils/retry.util.js';
import { GenerationTrace } from '../common/observability/generation-trace.js';
import {
  GenerateImageInput,
  GeneratedImage,
  IMAGE_GENERATION_PROVIDER,
  ImageGenerationProvider,
} from './interfaces/image-provider.interface.js';

/**
 * Image generation tool (§13). Independent of the agents that call it (§36.3):
 * it takes a prompt and returns validated bytes, and knows nothing about
 * brands, platforms, or campaigns.
 */
@Injectable()
export class ImageGenerationService {
  private readonly logger = new Logger(ImageGenerationService.name);
  private readonly config: AppConfig;

  constructor(
    @Inject(IMAGE_GENERATION_PROVIDER)
    private readonly provider: ImageGenerationProvider,
    configService: ConfigService,
  ) {
    this.config = configService.getOrThrow<AppConfig>(CONFIG_KEY);
  }

  get providerName(): string {
    return this.provider.name;
  }

  /**
   * Generates one image, retrying only transient failures. Authentication and
   * validation errors fail immediately rather than burning the retry budget.
   */
  async generate(
    input: GenerateImageInput,
    trace?: GenerationTrace,
  ): Promise<GeneratedImage> {
    const attempts = this.config.imageProvider.maxAttempts;

    return withRetry(
      async (attempt) => {
        const startedAt = Date.now();
        try {
          const image = await this.provider.generateImage(input);
          trace?.record({
            step: 'image.generate',
            tool: 'ImageGenerationService',
            provider: this.provider.name,
            latencyMs: image.latencyMs,
            status: 'ok',
            attempt,
            meta: {
              size: input.size,
              quality: input.quality,
              bytes: image.bytes,
              width: image.width,
              height: image.height,
            },
          });
          return image;
        } catch (error) {
          trace?.record({
            step: 'image.generate',
            tool: 'ImageGenerationService',
            provider: this.provider.name,
            latencyMs: Date.now() - startedAt,
            status: 'error',
            attempt,
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
      },
      {
        attempts,
        baseDelayMs: 1500,
        maxDelayMs: 20_000,
        isRetryable: (error) => !isPermanentError(error) && isTransientError(error),
        onRetry: ({ attempt, delayMs }) =>
          this.logger.warn(
            `Image generation attempt ${attempt}/${attempts} failed; retrying in ${delayMs}ms`,
          ),
      },
    );
  }
}
