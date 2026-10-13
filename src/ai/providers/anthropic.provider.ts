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
 * Models that answer `output_config.effort` with a 400: Haiku (3.x and 4.5),
 * Sonnet 4 / 4.5, and Opus 4 / 4.1. Effort arrived with Opus 4.5.
 */
const NO_EFFORT_MODEL = /^claude-(3-|haiku-|sonnet-4-(5|2025)|opus-4-(1|2025))/;

export function acceptsEffort(model: string): boolean {
  return !NO_EFFORT_MODEL.test(model);
}

/** The prompt, after any images it refers to. */
function userContent(input: GenerateTextInput): string | Anthropic.ContentBlockParam[] {
  if (!input.images?.length) return input.prompt;
  return [
    ...input.images.map(
      (image): Anthropic.ImageBlockParam => ({
        type: 'image',
        source: { type: 'base64', media_type: image.mediaType, data: image.data.toString('base64') },
      }),
    ),
    { type: 'text', text: input.prompt },
  ];
}

/** The slice of the SDK client this provider calls; injectable so tests stay offline. */
export type AnthropicMessagesClient = Pick<Anthropic, 'messages'>;

/**
 * Anthropic-backed text generation. Vendor specifics stop here.
 *
 * Structured output uses `messages.parse()` with a Zod schema, which is the
 * supported way to get schema-valid JSON — no prompt-level "reply with JSON"
 * pleading and no prefill (rejected on current models).
 *
 * A call may name its own model (`input.model`, e.g. AI_TAGGING_MODEL); the
 * effort knob is only sent to models that accept it.
 */
@Injectable()
export class AnthropicProvider implements AIProvider {
  readonly name = 'anthropic';
  private readonly logger = new Logger(AnthropicProvider.name);
  private readonly client: AnthropicMessagesClient;

  constructor(
    private readonly options: AnthropicProviderOptions,
    client?: AnthropicMessagesClient,
  ) {
    this.client =
      client ??
      new Anthropic({
        apiKey: options.apiKey,
        timeout: options.timeoutMs,
        maxRetries: options.maxRetries,
      });
  }

  get model(): string {
    return this.options.model;
  }

  private effortFor(model: string, input: GenerateTextInput): { effort?: GenerateTextInput['effort'] } {
    return acceptsEffort(model) ? { effort: input.effort ?? this.options.effort } : {};
  }

  async generateText(input: GenerateTextInput): Promise<GenerateTextResult> {
    const startedAt = Date.now();
    try {
      const model = input.model ?? this.options.model;
      const response = await this.client.messages.create({
        model,
        max_tokens: input.maxTokens ?? this.options.maxTokens,
        output_config: this.effortFor(model, input),
        ...(input.system ? { system: input.system } : {}),
        messages: [{ role: 'user', content: userContent(input) }],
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
      const model = input.model ?? this.options.model;
      const response = await this.client.messages.parse({
        model,
        max_tokens: input.maxTokens ?? this.options.maxTokens,
        output_config: {
          ...this.effortFor(model, input),
          format: zodOutputFormat(input.schema as never),
        },
        ...(input.system ? { system: input.system } : {}),
        messages: [{ role: 'user', content: userContent(input) }],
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
