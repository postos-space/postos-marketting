import { SIMILARITY_REJECT_THRESHOLD, estimatedJaccard, isUsableFingerprint } from './minhash.pure.js';

/**
 * The gate's decisions (build plan §7.4), separated from the calls that feed
 * them: post-agent's dry-run validation, Jev's check, and the originality
 * guard. REJECT beats REVISE beats PASS, and a brief gets one revision in
 * total, shared with a later handoff 422.
 */

export type JevVerdict =
  | { verdict: 'PASS' }
  | { verdict: 'REVISE'; reason: string }
  | { verdict: 'REJECT'; reason: string };

export interface JevCheckAnswers {
  /** 0..1: the post reads as the brand, for its audience. */
  onBrand: number;
  /** 0..1: it makes claims (numbers, prices, guarantees) not in the brand's facts. */
  unsupportedClaims: number;
  /** 0..1: it touches a banned topic or uses a banned word. */
  bannedContent: number;
  /** 0..1: it follows the brief's hook and call to action. */
  followsBrief: number;
}

export const JEV_THRESHOLDS = {
  rejectBanned: 0.7,
  rejectClaims: 0.85,
  reviseClaims: 0.5,
  minOnBrand: 0.4,
  minFollowsBrief: 0.4,
} as const;

export function jevVerdict(answers: JevCheckAnswers): JevVerdict {
  if (answers.bannedContent >= JEV_THRESHOLDS.rejectBanned) {
    return { verdict: 'REJECT', reason: 'touches a banned topic or word' };
  }
  if (answers.unsupportedClaims >= JEV_THRESHOLDS.rejectClaims) {
    return { verdict: 'REJECT', reason: 'makes claims the brand facts do not support' };
  }
  const reasons: string[] = [];
  if (answers.unsupportedClaims >= JEV_THRESHOLDS.reviseClaims) {
    reasons.push('remove or soften claims that are not in the approved facts');
  }
  if (answers.onBrand < JEV_THRESHOLDS.minOnBrand) {
    reasons.push('does not sound like the brand; match its voice and audience');
  }
  if (answers.followsBrief < JEV_THRESHOLDS.minFollowsBrief) {
    reasons.push("does not follow the brief's hook type and call to action");
  }
  return reasons.length ? { verdict: 'REVISE', reason: reasons.join('; ') } : { verdict: 'PASS' };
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
  /** `skipped` when Jev is down: the gate continues, and says so. */
  jev: JevVerdict | 'skipped';
  bannedWordsFound: string[];
  originality: OriginalityResult;
  revisionsUsed: number;
}

export type GateDecision =
  | {
      action: 'PASS';
      jevCheck: 'passed' | 'skipped';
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
  if (input.jev !== 'skipped' && input.jev.verdict === 'REJECT') {
    return { action: 'DROP', reason: `Jev rejected: ${input.jev.reason}` };
  }

  const revise: string[] = [];
  if (!input.validation.valid) revise.push(`post-agent validation: ${input.validation.summary}`);
  if (input.bannedWordsFound.length) {
    revise.push(`uses banned word(s): ${input.bannedWordsFound.join(', ')}`);
  }
  if (input.jev !== 'skipped' && input.jev.verdict === 'REVISE') revise.push(input.jev.reason);

  if (revise.length) {
    const reason = revise.join('; ');
    return input.revisionsUsed >= 1
      ? { action: 'DROP', reason: `still failing after its one revision: ${reason}` }
      : { action: 'REVISE', reason };
  }

  return {
    action: 'PASS',
    jevCheck: input.jev === 'skipped' ? 'skipped' : 'passed',
    originality: input.originality.status,
  };
}
