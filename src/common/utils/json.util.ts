/**
 * Tolerant JSON extraction for LLM responses.
 *
 * Structured outputs handle this for us on providers that support them, but a
 * provider may still wrap JSON in prose or a fenced code block. Never do raw
 * string matching on model output — always parse.
 */
export function extractJsonObject(text: string): unknown {
  const trimmed = (text ?? '').trim();
  if (!trimmed) throw new Error('Model returned an empty response');

  const candidates = [
    trimmed,
    stripCodeFence(trimmed),
    sliceBalanced(trimmed, '{', '}'),
    sliceBalanced(trimmed, '[', ']'),
  ].filter((value): value is string => Boolean(value));

  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // Try the next candidate shape.
    }
  }

  throw new Error(
    `Model response was not valid JSON (first 200 chars: ${trimmed.slice(0, 200)})`,
  );
}

function stripCodeFence(text: string): string | null {
  const match = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return match ? match[1].trim() : null;
}

/**
 * Extracts the first balanced bracket span, respecting string literals and
 * escapes so braces inside copy text do not truncate the object.
 */
function sliceBalanced(text: string, open: string, close: string): string | null {
  const start = text.indexOf(open);
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const char = text[i];

    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (char === open) depth++;
    else if (char === close) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** Prisma `Json` columns reject `undefined`; normalise before writing. */
export function toJsonValue<T>(value: T): T | null {
  return value === undefined ? null : value;
}
