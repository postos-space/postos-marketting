export type PublishErrorKind = 'RETRYABLE' | 'PERMANENT' | 'AUTH';

const SENSITIVE_KEY_PATTERN = /token|secret|auth|password|key|bearer|credential/i;

/**
 * Recursively sanitizes any details object to ensure credentials, tokens, or auth headers
 * are never leaked in error logs or persistence.
 */
export function sanitizeDetails(val: unknown, depth = 0): unknown {
  if (depth > 5 || val === null || val === undefined) {
    return val;
  }

  if (typeof val === 'string') {
    // Redact bearer tokens or values that look like secrets
    if (/bearer\s+[a-z0-9._-]+/i.test(val)) {
      return '[REDACTED]';
    }
    return val;
  }

  if (Array.isArray(val)) {
    return val.map((item) => sanitizeDetails(item, depth + 1));
  }

  if (typeof val === 'object') {
    const sanitized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(val as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        sanitized[key] = '[REDACTED]';
      } else {
        sanitized[key] = sanitizeDetails(value, depth + 1);
      }
    }
    return sanitized;
  }

  return val;
}

export interface PublishErrorOptions {
  kind: PublishErrorKind;
  code: string;
  retryAfterMs?: number;
  details?: Record<string, unknown>;
  cause?: unknown;
}

export class PublishError extends Error {
  readonly kind: PublishErrorKind;
  readonly code: string;
  readonly retryAfterMs?: number;
  readonly details?: Record<string, unknown>;

  constructor(message: string, options: PublishErrorOptions) {
    super(message, { cause: options.cause });
    this.name = 'PublishError';
    this.kind = options.kind;
    this.code = options.code;
    this.retryAfterMs = options.retryAfterMs;
    this.details = options.details
      ? (sanitizeDetails(options.details) as Record<string, unknown>)
      : undefined;
  }
}

export interface HttpClassificationInput {
  status?: number;
  isNetworkErrorBeforeSend?: boolean;
  message?: string;
  responseBody?: unknown;
  headers?: Record<string, string | string[] | undefined>;
}

export interface ClassifiedHttpResult {
  kind: PublishErrorKind;
  code: string;
  retryAfterMs?: number;
  message: string;
  details: Record<string, unknown>;
}

/**
 * Parses standard Retry-After header (seconds integer or HTTP date) to milliseconds.
 */
function parseRetryAfter(headers?: Record<string, string | string[] | undefined>): number | undefined {
  if (!headers) return undefined;

  const retryAfterHeader =
    headers['retry-after'] ||
    headers['Retry-After'];

  if (!retryAfterHeader) return undefined;

  const headerValue = Array.isArray(retryAfterHeader) ? retryAfterHeader[0] : retryAfterHeader;
  if (!headerValue) return undefined;

  const seconds = Number.parseInt(headerValue, 10);
  if (!Number.isNaN(seconds) && seconds >= 0) {
    return seconds * 1000;
  }

  const dateMs = Date.parse(headerValue);
  if (!Number.isNaN(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? delta : 0;
  }

  return undefined;
}

/**
 * Determines whether a 403 Forbidden response is caused by token/permission issues.
 */
function isForbiddenTokenOrPermissionError(message?: string, body?: unknown): boolean {
  const textToScan = [
    message,
    typeof body === 'string' ? body : JSON.stringify(body || {}),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  const tokenPermissionKeywords = [
    'token',
    'permission',
    'scope',
    'unauthorized',
    'unauthenticated',
    'access_denied',
    'revoked',
    'expired',
    'not authorized',
    'invalid_token',
    'insufficient_scope',
  ];

  return tokenPermissionKeywords.some((keyword) => textToScan.includes(keyword));
}

/**
 * Maps HTTP/network outcomes to PublishErrorKind and error metadata.
 */
export function classifyHttpError(input: HttpClassificationInput): ClassifiedHttpResult {
  const retryAfterMs = parseRetryAfter(input.headers);
  const rawDetails: Record<string, unknown> = {
    status: input.status,
    responseBody: input.responseBody,
  };

  if (input.isNetworkErrorBeforeSend || input.status === undefined || input.status === 0) {
    return {
      kind: 'RETRYABLE',
      code: 'NETWORK_ERROR_BEFORE_SEND',
      retryAfterMs,
      message: input.message || 'Network error occurred before the request could be sent',
      details: sanitizeDetails(rawDetails) as Record<string, unknown>,
    };
  }

  if (input.status === 429) {
    return {
      kind: 'RETRYABLE',
      code: 'RATE_LIMITED',
      retryAfterMs: retryAfterMs ?? 60_000,
      message: input.message || 'Platform rate limit exceeded',
      details: sanitizeDetails(rawDetails) as Record<string, unknown>,
    };
  }

  if (input.status >= 500 && input.status <= 599) {
    return {
      kind: 'RETRYABLE',
      code: `HTTP_${input.status}`,
      retryAfterMs,
      message: input.message || `Platform returned server error HTTP ${input.status}`,
      details: sanitizeDetails(rawDetails) as Record<string, unknown>,
    };
  }

  if (input.status === 401) {
    return {
      kind: 'AUTH',
      code: 'UNAUTHORIZED',
      message: input.message || 'Platform authentication failed (HTTP 401)',
      details: sanitizeDetails(rawDetails) as Record<string, unknown>,
    };
  }

  if (input.status === 403) {
    if (isForbiddenTokenOrPermissionError(input.message, input.responseBody)) {
      return {
        kind: 'AUTH',
        code: 'TOKEN_OR_PERMISSION_REVOKED',
        message: input.message || 'Platform token or permissions insufficient (HTTP 403)',
        details: sanitizeDetails(rawDetails) as Record<string, unknown>,
      };
    }

    return {
      kind: 'PERMANENT',
      code: 'FORBIDDEN',
      message: input.message || 'Platform request forbidden (HTTP 403)',
      details: sanitizeDetails(rawDetails) as Record<string, unknown>,
    };
  }

  if (input.status >= 400 && input.status < 500) {
    return {
      kind: 'PERMANENT',
      code: `HTTP_${input.status}`,
      message: input.message || `Platform client error (HTTP ${input.status})`,
      details: sanitizeDetails(rawDetails) as Record<string, unknown>,
    };
  }

  return {
    kind: 'PERMANENT',
    code: input.status ? `HTTP_${input.status}` : 'UNKNOWN_PUBLISH_ERROR',
    message: input.message || 'An unexpected publishing error occurred',
    details: sanitizeDetails(rawDetails) as Record<string, unknown>,
  };
}

export function createPublishErrorFromHttp(input: HttpClassificationInput): PublishError {
  const classified = classifyHttpError(input);
  return new PublishError(classified.message, {
    kind: classified.kind,
    code: classified.code,
    retryAfterMs: classified.retryAfterMs,
    details: classified.details,
  });
}
