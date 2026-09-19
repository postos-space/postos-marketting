/**
 * SVG text safety.
 *
 * Every string that reaches the renderer is brand- or AI-authored, so it is
 * untrusted input as far as the SVG document is concerned. All of it goes
 * through `escapeSvgText` (element content) or `escapeSvgAttribute` (attribute
 * values) before interpolation — arbitrary SVG injection would otherwise let a
 * caller smuggle in `<script>`, `<foreignObject>`, or external references.
 */

const TEXT_ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
};

/**
 * Control characters are invalid in XML 1.0 and make librsvg reject the whole
 * document, so they are dropped rather than escaped.
 */
// eslint-disable-next-line no-control-regex
const INVALID_XML_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export function escapeSvgText(input: unknown): string {
  if (input === null || input === undefined) return '';
  // Coercion is the point: this is the last line of defence before text reaches
  // the SVG document, so it accepts anything. An object rendering as
  // "[object Object]" is a caller bug, and preferable to throwing mid-render.
  // eslint-disable-next-line @typescript-eslint/no-base-to-string
  return String(input)
    .replace(INVALID_XML_CHARS, '')
    .replace(/[&<>"']/g, (char) => TEXT_ENTITIES[char]);
}

export function escapeSvgAttribute(input: unknown): string {
  return escapeSvgText(input);
}

/**
 * Colours are interpolated into `fill`/`stroke` attributes and into gradient
 * definitions, so they must never carry `url(...)` or arbitrary text. Anything
 * that is not a recognised literal falls back to the supplied default.
 */
const COLOR_PATTERN =
  /^(#[0-9a-fA-F]{3,8}|rgba?\(\s*[\d.\s,%]+\)|hsla?\(\s*[\d.\s,%deg]+\)|[a-zA-Z]{3,20})$/;

export function sanitizeColor(input: unknown, fallback = '#000000'): string {
  if (typeof input !== 'string') return fallback;
  const value = input.trim();
  if (!value || value.length > 32) return fallback;
  if (/url\(/i.test(value)) return fallback;
  return COLOR_PATTERN.test(value) ? value : fallback;
}

/** Font families land inside a quoted attribute; keep them to safe characters. */
export function sanitizeFontFamily(input: unknown, fallback = 'Inter'): string {
  if (typeof input !== 'string') return fallback;
  const value = input.trim().replace(/["'<>&;]/g, '');
  if (!value || value.length > 120) return fallback;
  return value;
}

export function clampNumber(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

/**
 * Greedy word wrap. SVG has no automatic text flow, so the renderer must decide
 * line breaks itself and emit one `<tspan>` per line.
 *
 * `charsPerLine` is derived from the font metrics by the caller; long unbroken
 * tokens (URLs, hashtags) are hard-split so they cannot overflow the canvas.
 */
export function wrapText(
  text: string,
  charsPerLine: number,
  maxLines = Number.MAX_SAFE_INTEGER,
): string[] {
  const normalized = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .trim();
  if (!normalized) return [];

  const limit = Math.max(1, Math.floor(charsPerLine));
  const lines: string[] = [];

  for (const paragraph of normalized.split('\n')) {
    if (!paragraph.trim()) {
      lines.push('');
      continue;
    }
    let current = '';
    for (const word of paragraph.trim().split(/\s+/)) {
      let token = word;
      // Hard-split tokens that can never fit on one line.
      while (token.length > limit) {
        if (current) {
          lines.push(current);
          current = '';
        }
        lines.push(token.slice(0, limit));
        token = token.slice(limit);
      }
      if (!current) {
        current = token;
      } else if (current.length + 1 + token.length <= limit) {
        current += ` ${token}`;
      } else {
        lines.push(current);
        current = token;
      }
    }
    if (current) lines.push(current);
  }

  if (lines.length <= maxLines) return lines;

  const truncated = lines.slice(0, maxLines);
  const last = truncated[maxLines - 1];
  truncated[maxLines - 1] =
    last.length > limit - 1 ? `${last.slice(0, Math.max(0, limit - 1))}…` : `${last}…`;
  return truncated;
}
