import { Logger } from '@nestjs/common';
import { z } from 'zod';

/**
 * Decision-model client (build plan §5.1): Jev now, self-hosted Laya later.
 *
 * Tagging, brand-fit scoring and draft checks go here instead of to an LLM.
 * Several questions about one piece of text travel in one call, so callers
 * batch by state rather than by question.
 *
 * Wire format: TypeSafe's `POST /v1/systemone` (state + typed questions →
 * answers). Laya's `laya-serve` claims the same contract; confirm that against
 * a real call before switching DECISION_BASE_URL to it.
 */

export const DECISION_CLIENT = Symbol('DECISION_CLIENT');

export interface ChoiceQuestion {
  type: 'choice';
  instructions: string;
  /** Option name → what it means (Jev allows up to 255). */
  criteria: Record<string, string | null>;
}

export interface ScoreQuestion {
  type: 'score';
  instructions: string;
  /** Ordered levels, lowest first (2–10). */
  criteria: string[];
}

export interface NoulQuestion {
  type: 'noul';
  instructions: string;
  criteria?: { true?: string; false?: string };
}

export type DecisionQuestion = ChoiceQuestion | ScoreQuestion | NoulQuestion;
export type DecisionState = string | Record<string, unknown> | unknown[];

export interface ChoiceAnswer {
  type: 'choice';
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
}

export interface ScoreAnswer {
  type: 'score';
  /** Probability-weighted level index: 0 … levels − 1, can land between levels. */
  score: number;
  probabilities: Record<string, number>;
  confidence: number;
}

export interface NoulAnswer {
  type: 'noul';
  /** 0 (no) … 1 (yes). */
  noul: number;
}

export type DecisionAnswer = ChoiceAnswer | ScoreAnswer | NoulAnswer;

type AnswerFor<Q extends DecisionQuestion> = Q extends ChoiceQuestion
  ? ChoiceAnswer
  : Q extends ScoreQuestion
    ? ScoreAnswer
    : NoulAnswer;

export interface DecisionResult<Q extends Record<string, DecisionQuestion>> {
  answers: { [K in keyof Q]: AnswerFor<Q[K]> };
  model: string;
  usage?: { inputTokens: number; outputTokens: number };
}

export interface ClassifyResult {
  label: string;
  probability: number;
}

export interface DecisionClient {
  readonly name: string;
  /** Every question is answered against the same state in one call. */
  decide<Q extends Record<string, DecisionQuestion>>(
    state: DecisionState,
    questions: Q,
  ): Promise<DecisionResult<Q>>;
  classify(
    text: string,
    labels: readonly string[] | Record<string, string | null>,
    instructions?: string,
  ): Promise<ClassifyResult>;
  /** 0..1 — the rubric's level index normalised by the number of levels. */
  score(text: string, question: string, levels?: string[]): Promise<number>;
}

/** Base class: callers that only need to degrade catch this one. */
export class DecisionClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DecisionClientError';
  }
}

/** Timeout, network failure, 429, 529 or 5xx after the retry; or not configured. */
export class DecisionUnavailableError extends DecisionClientError {
  constructor(message: string) {
    super(message);
    this.name = 'DecisionUnavailableError';
  }
}

export class DecisionAuthError extends DecisionClientError {
  constructor(status: number) {
    super(`Decision model rejected the configured API key (HTTP ${status})`);
    this.name = 'DecisionAuthError';
  }
}

/** 4xx other than auth — a malformed question; retrying will not help. */
export class DecisionRequestError extends DecisionClientError {
  constructor(status: number, detail: string) {
    super(`Decision model refused the request (HTTP ${status}): ${detail}`);
    this.name = 'DecisionRequestError';
  }
}

export const DEFAULT_SCORE_LEVELS = [
  'Not at all',
  'Slightly',
  'Moderately',
  'Mostly',
  'Completely',
];

/** Plan §5.1: 10s per call. */
export const DECISION_TIMEOUT_MS = 10_000;
/** Plan §5.1: one retry. */
export const DECISION_MAX_ATTEMPTS = 2;

const probabilities = z.record(z.string(), z.number());
const answerSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('choice'),
    choice: z.string(),
    probabilities: probabilities.default({}),
    confidence: z.number().default(0),
  }),
  z.object({
    type: z.literal('score'),
    score: z.number(),
    probabilities: probabilities.default({}),
    confidence: z.number().default(0),
  }),
  z.object({ type: z.literal('noul'), noul: z.number() }),
]);
const responseSchema = z.object({
  model: z.string().default('unknown'),
  answers: z.record(z.string(), answerSchema),
  usage: z
    .object({ input_tokens: z.number(), output_tokens: z.number() })
    .partial()
    .optional(),
});

export interface JevDecisionClientOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  maxAttempts?: number;
  /** Pause before the retry; injectable so tests do not wait. */
  retryDelayMs?: number;
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export class JevDecisionClient implements DecisionClient {
  readonly name = 'jev';
  private readonly logger = new Logger(JevDecisionClient.name);

  constructor(
    private readonly options: JevDecisionClientOptions,
    private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init),
  ) {}

  async decide<Q extends Record<string, DecisionQuestion>>(
    state: DecisionState,
    questions: Q,
  ): Promise<DecisionResult<Q>> {
    if (!this.options.baseUrl || !this.options.apiKey) {
      throw new DecisionUnavailableError(
        'Decision model is not configured (DECISION_BASE_URL / DECISION_API_KEY)',
      );
    }

    const attempts = this.options.maxAttempts ?? DECISION_MAX_ATTEMPTS;
    let lastError: DecisionClientError | undefined;

    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        return await this.once(state, questions);
      } catch (error) {
        if (!(error instanceof DecisionUnavailableError)) throw error;
        lastError = error;
        if (attempt < attempts) {
          this.logger.warn(`Decision call failed (${error.message}); retrying once`);
          await sleep(this.options.retryDelayMs ?? 250);
        }
      }
    }
    throw lastError ?? new DecisionUnavailableError('Decision model call failed');
  }

  async classify(
    text: string,
    labels: readonly string[] | Record<string, string | null>,
    instructions = 'Which label best describes this text?',
  ): Promise<ClassifyResult> {
    const criteria: Record<string, string | null> = {};
    if (isLabelList(labels)) {
      for (const label of labels) criteria[label] = null;
    } else {
      Object.assign(criteria, labels);
    }
    const { answers } = await this.decide(text, {
      label: { type: 'choice', instructions, criteria },
    });
    const answer = answers.label;
    return {
      label: answer.choice,
      probability: answer.probabilities[answer.choice] ?? answer.confidence,
    };
  }

  async score(
    text: string,
    question: string,
    levels: string[] = DEFAULT_SCORE_LEVELS,
  ): Promise<number> {
    const { answers } = await this.decide(text, {
      score: { type: 'score', instructions: question, criteria: levels },
    });
    return normalizeScore(answers.score.score, levels.length);
  }

  private async once<Q extends Record<string, DecisionQuestion>>(
    state: DecisionState,
    questions: Q,
  ): Promise<DecisionResult<Q>> {
    const url = `${this.options.baseUrl.replace(/\/+$/, '')}/v1/systemone`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.options.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ state, model: this.options.model, questions }),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? DECISION_TIMEOUT_MS),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new DecisionUnavailableError(
        timedOut ? 'Decision model timed out' : `Decision model unreachable: ${describe(error)}`,
      );
    }

    if (response.status === 401 || response.status === 403) {
      throw new DecisionAuthError(response.status);
    }
    if (response.status === 429 || response.status === 529 || response.status >= 500) {
      throw new DecisionUnavailableError(`Decision model returned HTTP ${response.status}`);
    }
    if (!response.ok) {
      throw new DecisionRequestError(response.status, (await safeText(response)).slice(0, 300));
    }

    const parsed = responseSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) {
      throw new DecisionUnavailableError('Decision model returned an unreadable body');
    }

    for (const key of Object.keys(questions)) {
      const answer = parsed.data.answers[key];
      if (!answer || answer.type !== questions[key].type) {
        throw new DecisionUnavailableError(`Decision model did not answer "${key}"`);
      }
    }

    return {
      answers: parsed.data.answers as DecisionResult<Q>['answers'],
      model: parsed.data.model,
      usage: parsed.data.usage
        ? {
            inputTokens: parsed.data.usage.input_tokens ?? 0,
            outputTokens: parsed.data.usage.output_tokens ?? 0,
          }
        : undefined,
    };
  }
}

function isLabelList(
  labels: readonly string[] | Record<string, string | null>,
): labels is readonly string[] {
  return Array.isArray(labels);
}

export function normalizeScore(score: number, levels: number): number {
  if (levels < 2 || !Number.isFinite(score)) return 0;
  return Math.min(1, Math.max(0, score / (levels - 1)));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}
