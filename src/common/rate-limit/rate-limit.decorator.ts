import { SetMetadata } from '@nestjs/common';

export const RATE_LIMIT_KEY = 'postos:rateLimit';
export const RATE_LIMIT_SKIP_KEY = 'postos:rateLimitSkip';

export interface RateLimitOptions {
  limit: number;
  windowSeconds: number;
}

/**
 * Per-route rate limit, overriding the global default. Applied to endpoints that
 * are expensive (generation) or security-sensitive (login).
 */
export const RateLimit = (options: RateLimitOptions) =>
  SetMetadata(RATE_LIMIT_KEY, options);

export const SkipRateLimit = () => SetMetadata(RATE_LIMIT_SKIP_KEY, true);
