import { Injectable, Logger } from '@nestjs/common';
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import {
  ProviderAuthError,
  ProviderResponseError,
  UpstreamRateLimitError,
  UpstreamTimeoutError,
  UpstreamUnavailableError,
} from '../../common/errors/app.errors.js';
import {
  AIProvider,
  GenerateObjectInput,
  GenerateObjectResult,
  GenerateTextInput,
  GenerateTextResult,
} from '../interfaces/ai-provider.interface.js';

export interface AnthropicProviderOptions {
  apiKey: string;
  model: string;
  maxTokens: number;
  effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  timeoutMs: number;
  maxRetries: number;
}

/**
 * Anthropic-backed text generation. Vendor specifics stop here.
 *
 * Structured output uses `messages.parse()` with a Zod schema, which is the
 * supported way to get schema-valid JSON — no prompt-level "reply with JSON"
 * pleading and no prefill (rejected on current models).
 */
@Injectable()
export class AnthropicProvider implements AIProvider {
  readonly name = 'anthropic';
  private readonly logger = new Logger(AnthropicProvider.name);
  private readonly client: Anthropic;

  constructor(private readonly options: AnthropicProviderOptions) {
    this.client = new Anthropic({
      apiKey: options.apiKey,
      timeout: options.timeoutMs,
      maxRetries: options.maxRetries,
    });
  }

  get model(): string {
    return this.options.model;
  }

  async generateText(input: GenerateTextInput): Promise<GenerateTextResult> {
    const startedAt = Date.now();
    try {
      const response = await this.client.messages.create({
        model: this.options.model,
        max_tokens: input.maxTokens ?? this.options.maxTokens,
        output_config: { effort: input.effort ?? this.options.effort },
        ...(input.system ? { system: input.system } : {}),
        messages: [{ role: 'user', content: input.prompt }],
      });

      this.assertUsableStop(response.stop_reason, response.stop_details);

      const text = response.content
        .filter((block): block is Anthropic.TextBlock => block.type === 'text')
        .map((block) => block.text)
        .join('\n')
        .trim();

      if (!text) {
        throw new ProviderResponseError(this.name, 'response contained no text');
      }

      return {
        text,
        model: response.model,
        provider: this.name,
        latencyMs: Date.now() - startedAt,
        usage: this.mapUsage(response.usage),
      };
    } catch (error) {
      throw this.mapError(error);
    }
  }

  async generateObject<T>(
    input: GenerateObjectInput<T>,
  ): Promise<GenerateObjectResult<T>> {
    const startedAt = Date.now();
    try {
      const response = await this.client.messages.parse({
        model: this.options.model,
        max_tokens: input.maxTokens ?? this.options.maxTokens,
        output_config: {
          effort: input.effort ?? this.options.effort,
          format: zodOutputFormat(input.schema as never),
        },
        ...(input.system ? { system: input.system } : {}),
        messages: [{ role: 'user', content: input.prompt }],
      });

      this.assertUsableStop(response.stop_reason, response.stop_details);

      // parsed_output is null when the model could not satisfy the schema.
      if (response.parsed_output === null || response.parsed_output === undefined) {
        throw new ProviderResponseError(
          this.name,
          `structured output did not match schema "${input.schemaName}"`,
        );
      }

      return {
        object: response.parsed_output,
        model: response.model,
        provider: this.name,
        latencyMs: Date.now() - startedAt,
        usage: this.mapUsage(response.usage),
      };
    } catch (error) {
      throw this.mapError(error);
    }
  }

  private assertUsableStop(
    stopReason: string | null,
    stopDetails: { category?: string | null } | null | undefined,
  ): void {
    if (stopReason === 'refusal') {
      throw new ProviderResponseError(
        this.name,
        `request declined (category: ${stopDetails?.category ?? 'unknown'})`,
      );
    }
    if (stopReason === 'max_tokens') {
      throw new ProviderResponseError(
        this.name,
        'response hit max_tokens and was truncated',
      );
    }
  }

  private mapUsage(usage: Anthropic.Usage | undefined): GenerateTextResult['usage'] {
    if (!usage) return undefined;
    return {
      inputTokens: usage.input_tokens ?? undefined,
      outputTokens: usage.output_tokens ?? undefined,
      cacheReadInputTokens: usage.cache_read_input_tokens ?? undefined,
    };
  }

  /**
   * Typed SDK errors → domain errors, most specific first. Auth failures become
   * permanent so the queue stops redelivering them.
   */
  private mapError(error: unknown): unknown {
    if (error instanceof Anthropic.AuthenticationError) {
      return new ProviderAuthError(this.name);
    }
    if (error instanceof Anthropic.PermissionDeniedError) {
      return new ProviderAuthError(this.name);
    }
    if (error instanceof Anthropic.RateLimitError) {
      return new UpstreamRateLimitError(this.name);
    }
    if (error instanceof Anthropic.APIConnectionTimeoutError) {
      return new UpstreamTimeoutError(this.name, error.message);
    }
    if (error instanceof Anthropic.InternalServerError) {
      return new UpstreamUnavailableError(this.name, error.message);
    }
    if (error instanceof Anthropic.BadRequestError) {
      this.logger.error(`Anthropic rejected the request: ${error.message}`);
      return new ProviderResponseError(this.name, error.message);
    }
    if (error instanceof Anthropic.APIConnectionError) {
      return new UpstreamUnavailableError(this.name, error.message);
    }
    return error;
  }
}
