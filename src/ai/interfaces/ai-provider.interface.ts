import { z } from 'zod';

/**
 * The application talks to LLMs only through this interface (§1, §36.16).
 * Nothing outside `src/ai/providers` may import a vendor SDK.
 */
export interface GenerateTextInput {
  /** Stable, cacheable instructions. */
  system?: string;
  prompt: string;
  maxTokens?: number;
  /** Depth/spend hint; providers map it to their own knob. */
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /** Label used only for tracing. */
  purpose?: string;
}

export interface GenerateTextResult {
  text: string;
  model: string;
  provider: string;
  latencyMs: number;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadInputTokens?: number;
  };
}

/**
 * Agents need parsed, schema-valid objects rather than prose. Providers that
 * support native structured outputs use them; the rest fall back to parsing.
 */
export interface GenerateObjectInput<T> extends GenerateTextInput {
  schema: z.ZodType<T>;
  /** Schema name sent to providers that require one. */
  schemaName: string;
}

export interface GenerateObjectResult<T> extends Omit<GenerateTextResult, 'text'> {
  object: T;
  /** Raw text, kept for debugging when parsing succeeded on a fallback path. */
  raw?: string;
}

export interface AIProvider {
  readonly name: string;
  readonly model: string;

  generateText(input: GenerateTextInput): Promise<GenerateTextResult>;

  generateObject<T>(input: GenerateObjectInput<T>): Promise<GenerateObjectResult<T>>;
}

export const AI_PROVIDER = Symbol('AI_PROVIDER');

/**
 * Embeddings back the semantic memory layer. Separate from `AIProvider`
 * because text generation and embedding are independently swappable.
 */
export interface EmbeddingProvider {
  readonly name: string;
  readonly dimensions: number;
  embed(text: string): Promise<number[]>;
  embedMany(texts: string[]): Promise<number[][]>;
}

export const EMBEDDING_PROVIDER = Symbol('EMBEDDING_PROVIDER');
