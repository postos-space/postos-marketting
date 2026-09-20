/**
 * Reserved characters in LinkedIn's Little Text Format:
 * ( ) [ ] { } < > @ # * _ ~ | \
 *
 * LinkedIn requires these characters to be escaped with a backslash so they are
 * not misinterpreted as formatting tokens, mentions, hashtags, or tags.
 */
const LINKEDIN_RESERVED_PATTERN = /[\\()[\]{}<>@#*_~|]/g;

/**
 * Escapes reserved characters for LinkedIn commentary using LinkedIn's Little Text Format.
 * Preserves unicode, emoji, spaces, and non-reserved punctuation.
 */
export function escapeLinkedInText(text: string): string {
  if (!text) {
    return '';
  }
  return text.replace(LINKEDIN_RESERVED_PATTERN, '\\$&');
}
