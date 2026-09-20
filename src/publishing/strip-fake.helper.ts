/**
 * Strips the development-only `_fake` debugging/test property from post variant content
 * so real social platform publishers never receive test harness artifacts.
 */
export function stripFake(content: Record<string, unknown>): Record<string, unknown> {
  if (!content || typeof content !== 'object') {
    return content;
  }
  const { _fake: _, ...clean } = content;
  return clean;
}
