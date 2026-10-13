/**
 * Suggested competitors (Scout v2 §4 Step 7), the decidable part: which
 * @handles a competitor caption mentions, how many distinct competitors
 * mention each one, and which queued handles are promoted first. Same
 * audience is the definition of niche, so an account several competitors keep
 * tagging is a candidate competitor. Only handles leave this module.
 */

/** Mentions count from competitor posts this recent, and a handle must be seen this recently to be promoted. */
export const SUGGESTION_WINDOW_MS = 30 * 86_400_000;
/** Distinct competitors that must mention a handle before it is suggested. */
export const SUGGESTION_MIN_COMPETITORS = 2;
/** At most this many handles are SUGGESTED (waiting for the user) at once. */
export const MAX_PENDING_SUGGESTIONS = 5;
/** A personal or unknown account is not validated again before this. */
export const INVALID_RECHECK_MS = 30 * 86_400_000;

/**
 * `@handle` at a word start: an email address (`hi@brand.com`) is not a
 * mention. Instagram usernames are letters, digits, periods and underscores,
 * at most 30, never starting or ending with a period.
 */
const MENTION_PATTERN = /(?:^|[^\p{L}\p{N}_.@])@([\p{L}\p{N}._]{1,30})/gu;

export function extractMentions(caption: string): string[] {
  const handles = new Set<string>();
  for (const match of caption.matchAll(MENTION_PATTERN)) {
    const handle = match[1].toLowerCase().replace(/^\.+|\.+$/g, '');
    if (/^[a-z0-9._]{1,30}$/.test(handle)) handles.add(handle);
  }
  return [...handles];
}

export interface MentionTally {
  /** Posts that mention it, in this run's window. */
  mentions: number;
  /** The competitor handle ids whose posts mention it. */
  competitors: Set<string>;
}

/**
 * Mentions in the competitors' posts of the last 30 days, minus the brand's
 * own handles and the accounts it already tracks (the mentioning competitors
 * included).
 */
export function tallyMentions(
  reads: ReadonlyArray<{ competitorHandleId: string; media: ReadonlyArray<{ caption: string; timestamp: Date }> }>,
  options: { now: Date; exclude: ReadonlySet<string> },
): Map<string, MentionTally> {
  const since = options.now.getTime() - SUGGESTION_WINDOW_MS;
  const tally = new Map<string, MentionTally>();
  for (const read of reads) {
    for (const media of read.media) {
      if (media.timestamp.getTime() < since) continue;
      for (const handle of extractMentions(media.caption)) {
        if (options.exclude.has(handle)) continue;
        const entry = tally.get(handle) ?? { mentions: 0, competitors: new Set<string>() };
        entry.mentions++;
        entry.competitors.add(read.competitorHandleId);
        tally.set(handle, entry);
      }
    }
  }
  return tally;
}

export interface SuggestionCandidate {
  username: string;
  status: 'QUEUED' | 'SUGGESTED' | 'APPROVED' | 'DISMISSED' | 'INVALID';
  mentionCount: number;
  distinctCompetitors: number;
  lastSeenAt: Date;
  recheckAfter: Date | null;
}

/**
 * The queued handles to validate, in order: mentioned by at least 2 distinct
 * competitors within 30 days, highest count first; an INVALID one only once
 * its `recheckAfter` has passed.
 */
export function promotionOrder(candidates: readonly SuggestionCandidate[], now: Date): SuggestionCandidate[] {
  const since = now.getTime() - SUGGESTION_WINDOW_MS;
  return candidates
    .filter(
      (candidate) =>
        (candidate.status === 'QUEUED' ||
          (candidate.status === 'INVALID' && (!candidate.recheckAfter || candidate.recheckAfter <= now))) &&
        candidate.distinctCompetitors >= SUGGESTION_MIN_COMPETITORS &&
        candidate.lastSeenAt.getTime() >= since,
    )
    .sort(
      (a, b) =>
        b.mentionCount - a.mentionCount ||
        b.distinctCompetitors - a.distinctCompetitors ||
        a.username.localeCompare(b.username),
    );
}

/** "3 accounts your competitors keep tagging: @a, @b, @c. Add them?" */
export function suggestionMessage(usernames: readonly string[]): string {
  const handles = usernames.map((username) => `@${username}`).join(', ');
  return usernames.length === 1
    ? `1 account your competitors keep tagging: ${handles}. Add it?`
    : `${usernames.length} accounts your competitors keep tagging: ${handles}. Add them?`;
}
