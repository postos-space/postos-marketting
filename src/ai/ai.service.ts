import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  AI_PROVIDER,
  AIProvider,
  EMBEDDING_PROVIDER,
  EmbeddingProvider,
  GenerateObjectInput,
  GenerateObjectResult,
  GenerateTextInput,
  GenerateTextResult,
} from './interfaces/ai-provider.interface.js';

/**
 * Thin façade over the configured providers. Agents depend on this rather than
 * on a concrete provider, which is what makes the LLM swappable (§36.16).
 */
@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);

  constructor(
    @Inject(AI_PROVIDER) private readonly provider: AIProvider,
    @Inject(EMBEDDING_PROVIDER) private readonly embeddings: EmbeddingProvider,
  ) {
    this.logger.log(
      `LLM provider: ${provider.name} (${provider.model}); embeddings: ${embeddings.name} (${embeddings.dimensions}d)`,
    );
  }

  get providerName(): string {
    return this.provider.name;
  }

  get model(): string {
    return this.provider.model;
  }

  get embeddingDimensions(): number {
    return this.embeddings.dimensions;
  }

  generateText(input: GenerateTextInput): Promise<GenerateTextResult> {
    return this.provider.generateText(input);
  }

  generateObject<T>(input: GenerateObjectInput<T>): Promise<GenerateObjectResult<T>> {
    return this.provider.generateObject(input);
  }

  embed(text: string): Promise<number[]> {
    return this.embeddings.embed(text);
  }

  embedMany(texts: string[]): Promise<number[][]> {
    return this.embeddings.embedMany(texts);
  }
}
