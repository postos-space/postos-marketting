import type { UnscoredAccount } from '../ranking.pure.js';

/** "around 14:00 UTC" — the brand's timezone is not known on this side. */
export function etaText(at: Date): string {
  const hours = String(at.getUTCHours()).padStart(2, '0');
  const minutes = String(at.getUTCMinutes()).padStart(2, '0');
  return `around ${hours}:${minutes} UTC`;
}

/**
 * The "Accounts:" footer of a plan or next-post message: the competitors the
 * Scout could not score, per media family. Empty when every account scored.
 */
export function accountsFooter(unscored: readonly UnscoredAccount[] | null | undefined): string {
  if (!unscored?.length) return '';
  const byHandle = new Map<string, Set<string>>();
  for (const entry of unscored) {
    const families = byHandle.get(entry.handle) ?? new Set<string>();
    families.add(entry.family === 'REEL' ? 'reels' : 'images');
    byHandle.set(entry.handle, families);
  }
  const lines = [...byHandle.entries()].map(
    ([handle, families]) => `@${handle}: ${[...families].sort().join(' and ')} not scored, too little history`,
  );
  return `Accounts: ${lines.join('; ')}.`;
}
