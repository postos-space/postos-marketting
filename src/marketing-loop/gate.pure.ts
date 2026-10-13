import { SIMILARITY_REJECT_THRESHOLD, estimatedJaccard, isUsableFingerprint } from './minhash.pure.js';

/**
 * The gate's decisions (build plan §7.4), separated from the calls that feed
 * them: post-agent's dry-run validation, the brand check (AI_TAGGING_MODEL),
 * and the originality guard. REJECT beats REVISE beats PASS, and a brief gets
 * one revision in total, shared with a later handoff 422.
 */

export type BrandCheckVerdict =
  | { verdict: 'PASS' }
  | { verdict: 'REVISE'; reason: string }
  | { verdict: 'REJECT'; reason: string };

export interface BrandCheckAnswer {
  platform: string;
  verdict: 'PASS' | 'REVISE' | 'REJECT';
  reason: string;
}

/**
 * One verdict for the draft from the model's per-variant answers: the worst
 * one, every reason named by platform. Null when a variant went unanswered:
 * the check did not happen, so the caller marks it skipped, never passed.
 */
export function combineBrandCheck(
  answers: readonly BrandCheckAnswer[],
  platforms: readonly string[],
): BrandCheckVerdict | null {
  const byPlatform = new Map<string, BrandCheckAnswer>();
  for (const answer of answers) {
    const key = answer.platform.trim().toUpperCase();
    if (!byPlatform.has(key)) byPlatform.set(key, answer);
  }
  const verdicts = platforms.map((platform) => ({ platform, answer: byPlatform.get(platform.toUpperCase()) }));
  if (verdicts.some((entry) => !entry.answer)) return null;

  const reasonOf = (entry: { platform: string; answer?: BrandCheckAnswer }) =>
    `${entry.platform}: ${entry.answer!.reason.trim() || (entry.answer!.verdict === 'REJECT' ? 'rejected' : 'needs a revision')}`;
  const rejected = verdicts.filter((entry) => entry.answer!.verdict === 'REJECT');
  if (rejected.length) return { verdict: 'REJECT', reason: rejected.map(reasonOf).join(' | ') };
  const revise = verdicts.filter((entry) => entry.answer!.verdict === 'REVISE');
  if (revise.length) return { verdict: 'REVISE', reason: revise.map(reasonOf).join(' | ') };
  return { verdict: 'PASS' };
}

/** Exact, case-insensitive whole-phrase matches. Decidable, so no model involved. */
export function findBannedWords(text: string, bannedWords: readonly string[]): string[] {
  const haystack = ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
  return bannedWords.filter((word) => {
    const needle = word.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    return needle.length > 0 && haystack.includes(` ${needle} `);
  });
}

export interface OriginalityInput {
  /** One fingerprint per variant of the draft. */
  variantFingerprints: number[][];
  /** Fingerprints of the TrendSignals the brief cites that still exist. */
  briefSignalFingerprints: number[][];
  /** Every remaining fingerprint for the brand — the fallback set. */
  brandSignalFingerprints: number[][];
  /** The brand's own drafts from the last 30 days, this brief excluded. */
  ownDraftFingerprints: number[][];
}

export interface OriginalityResult {
  status: 'checked' | 'unchecked';
  maxSimilarity: number;
  tooSimilar: boolean;
  comparedAgainst: 'brief_signals' | 'brand_signals' | 'none';
}

/**
 * Compares against the brief's own signals, or — when they were deleted or
 * never cited — every fingerprint the brand still has. With no competitor
 * fingerprint at all the result is `unchecked`, never `checked`: own-draft
 * similarity alone says nothing about copying a competitor.
 */
export function originalityDecision(input: OriginalityInput): OriginalityResult {
  const briefSet = input.briefSignalFingerprints.filter(isUsableFingerprint);
  const brandSet = input.brandSignalFingerprints.filter(isUsableFingerprint);
  const competitorSet = briefSet.length ? briefSet : brandSet;
  const comparedAgainst = briefSet.length ? 'brief_signals' : brandSet.length ? 'brand_signals' : 'none';
  const ownSet = input.ownDraftFingerprints.filter(isUsableFingerprint);

  let maxSimilarity = 0;
  for (const variant of input.variantFingerprints.filter(isUsableFingerprint)) {
    for (const other of [...competitorSet, ...ownSet]) {
      maxSimilarity = Math.max(maxSimilarity, estimatedJaccard(variant, other));
    }
  }

  return {
    status: competitorSet.length ? 'checked' : 'unchecked',
    maxSimilarity,
    tooSimilar: maxSimilarity >= SIMILARITY_REJECT_THRESHOLD,
    comparedAgainst,
  };
}

export interface GateInput {
  validation: { valid: boolean; summary: string };
  /** `skipped` when the brand-check model is unavailable: the gate continues, and says so. */
  brandCheck: BrandCheckVerdict | 'skipped';
  bannedWordsFound: string[];
  originality: OriginalityResult;
  revisionsUsed: number;
}

export type GateDecision =
  | {
      action: 'PASS';
      brandCheck: 'passed' | 'skipped';
      originality: 'checked' | 'unchecked';
    }
  | { action: 'REVISE'; reason: string }
  | { action: 'DROP'; reason: string };

export function decideGate(input: GateInput): GateDecision {
  if (input.originality.tooSimilar) {
    return {
      action: 'DROP',
      reason: `too_similar (estimated Jaccard ${input.originality.maxSimilarity.toFixed(2)} ≥ ${SIMILARITY_REJECT_THRESHOLD})`,
    };
  }
  if (input.brandCheck !== 'skipped' && input.brandCheck.verdict === 'REJECT') {
    return { action: 'DROP', reason: `Brand check rejected: ${input.brandCheck.reason}` };
  }

  const revise: string[] = [];
  if (!input.validation.valid) revise.push(`post-agent validation: ${input.validation.summary}`);
  if (input.bannedWordsFound.length) {
    revise.push(`uses banned word(s): ${input.bannedWordsFound.join(', ')}`);
  }
  if (input.brandCheck !== 'skipped' && input.brandCheck.verdict === 'REVISE') {
    revise.push(`brand check: ${input.brandCheck.reason}`);
  }

  if (revise.length) {
    const reason = revise.join('; ');
    return input.revisionsUsed >= 1
      ? { action: 'DROP', reason: `still failing after its one revision: ${reason}` }
      : { action: 'REVISE', reason };
  }

  return {
    action: 'PASS',
    brandCheck: input.brandCheck === 'skipped' ? 'skipped' : 'passed',
    originality: input.originality.status,
  };
}
