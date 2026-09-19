/**
 * Retry policy shared by every outbound provider call (§31).
 *
 * Only transient failures are retried. Authentication and validation failures
 * are terminal — retrying a 401 just burns quota and delays the real error.
 */
export interface RetryOptions {
  attempts: number;
  /** Base delay; grows exponentially with full jitter. */
  baseDelayMs?: number;
  maxDelayMs?: number;
  isRetryable?: (error: unknown) => boolean;
  onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void;
  signal?: AbortSignal;
}

export const TRANSIENT_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ERR_CANCELED',
]);

export function isTransientError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { status?: number; statusCode?: number; code?: string };
  const status = err.status ?? err.statusCode;
  if (typeof status === 'number') return TRANSIENT_HTTP_STATUSES.has(status);
  if (typeof err.code === 'string') return TRANSIENT_NETWORK_CODES.has(err.code);
  return false;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  const {
    attempts,
    baseDelayMs = 500,
    maxDelayMs = 15_000,
    isRetryable = isTransientError,
    onRetry,
    signal,
  } = options;

  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    signal?.throwIfAborted();
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      const hasAttemptsLeft = attempt < attempts;
      if (!hasAttemptsLeft || !isRetryable(error)) throw error;

      // Exponential backoff with full jitter, so parallel jobs do not
      // synchronise their retries into a thundering herd.
      const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const delayMs = Math.round(Math.random() * ceiling);
      onRetry?.({ attempt, delayMs, error });
      await sleep(delayMs);
    }
  }

  throw lastError;
}
