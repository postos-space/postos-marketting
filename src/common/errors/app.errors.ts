import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Domain errors mapped onto the HTTP codes §31 requires. Throwing these keeps
 * services free of transport concerns while still producing correct statuses.
 */

export class UpstreamTimeoutError extends HttpException {
  constructor(provider: string, cause?: string) {
    super(
      {
        statusCode: HttpStatus.REQUEST_TIMEOUT,
        error: 'Upstream Timeout',
        message: `${provider} did not respond in time`,
        cause,
      },
      HttpStatus.REQUEST_TIMEOUT,
    );
  }
}

export class UpstreamUnavailableError extends HttpException {
  constructor(provider: string, cause?: string) {
    super(
      {
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
        error: 'Upstream Unavailable',
        message: `${provider} is currently unavailable`,
        cause,
      },
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }
}

export class UpstreamRateLimitError extends HttpException {
  constructor(provider: string, retryAfterSeconds?: number) {
    super(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        error: 'Upstream Rate Limited',
        message: `${provider} rate limit reached`,
        retryAfterSeconds,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

/**
 * A provider rejected our credentials. Terminal by design: the queue must not
 * redeliver this, because no number of attempts will fix a bad key.
 */
export class ProviderAuthError extends HttpException {
  readonly permanent = true;

  constructor(provider: string) {
    super(
      {
        statusCode: HttpStatus.BAD_GATEWAY,
        error: 'Provider Authentication Failed',
        message: `${provider} rejected the configured credentials`,
      },
      HttpStatus.BAD_GATEWAY,
    );
  }
}

export class ProviderResponseError extends HttpException {
  constructor(provider: string, message: string) {
    super(
      {
        statusCode: HttpStatus.BAD_GATEWAY,
        error: 'Provider Response Invalid',
        message: `${provider}: ${message}`,
      },
      HttpStatus.BAD_GATEWAY,
    );
  }
}

/** QA rejected every attempt within the configured retry budget. */
export class GenerationQualityError extends Error {
  constructor(
    readonly issues: string[],
    readonly attempts: number,
  ) {
    super(
      `Generation failed quality review after ${attempts} attempt(s): ${issues.join('; ')}`,
    );
    this.name = 'GenerationQualityError';
  }
}

export function isPermanentError(error: unknown): boolean {
  if (error instanceof ProviderAuthError) return true;
  if (error instanceof HttpException) {
    const status = error.getStatus();
    // 4xx other than the transient ones are caller/config problems.
    return status >= 400 && status < 500 && status !== 408 && status !== 429;
  }
  return false;
}
