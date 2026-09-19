/**
 * Nothing that reaches a log sink or the `trace` JSON column may contain a
 * secret (§29, §30). This redacts by key name and by value shape, because
 * secrets arrive both as named fields and embedded in error messages.
 */
const SENSITIVE_KEY_PATTERN =
  /(authorization|api[-_]?key|secret|password|passwd|token|credential|cookie|jwt|bearer|private[-_]?key)/i;

const SECRET_VALUE_PATTERNS: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._\-+/=]{8,}/gi,
  /\bsk-[A-Za-z0-9._-]{8,}/g,
  /\beyJ[A-Za-z0-9._-]{16,}/g, // JWTs
  /postgres(?:ql)?:\/\/[^\s"']+/gi,
  /redis(?:s)?:\/\/[^\s"']+/gi,
];

export const REDACTED = '[REDACTED]';

export function redactString(input: string): string {
  return SECRET_VALUE_PATTERNS.reduce(
    (acc, pattern) => acc.replace(pattern, REDACTED),
    input,
  );
}

export function redact<T>(value: T, depth = 0): T {
  if (depth > 8) return REDACTED as unknown as T;

  if (typeof value === 'string') return redactString(value) as unknown as T;
  if (value === null || typeof value !== 'object') return value;
  if (Buffer.isBuffer(value)) {
    return `[Buffer ${value.length} bytes]` as unknown as T;
  }
  if (Array.isArray(value)) {
    return (value as unknown[]).map((item) =>
      redact(item, depth + 1),
    ) as unknown as T;
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
    } as unknown as T;
  }

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SENSITIVE_KEY_PATTERN.test(key) ? REDACTED : redact(val, depth + 1);
  }
  return out as unknown as T;
}

/** Error message safe to persist on a job or content row. */
export function safeErrorMessage(error: unknown): string {
  if (error instanceof Error) return redactString(error.message).slice(0, 2000);
  return redactString(String(error)).slice(0, 2000);
}
