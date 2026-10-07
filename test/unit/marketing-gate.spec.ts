import {
  decideGate,
  findBannedWords,
  jevVerdict,
  originalityDecision,
  type OriginalityResult,
} from '../../src/marketing-loop/gate.pure.js';
import { minhash } from '../../src/marketing-loop/minhash.pure.js';

const CHECKED: OriginalityResult = { status: 'checked', maxSimilarity: 0.05, tooSimilar: false, comparedAgainst: 'brief_signals' };
const VALID = { valid: true, summary: '' };

const COPY = 'We roast on Tuesdays so your beans arrive within three days of roasting, never weeks later.';

describe('jevVerdict', () => {
  const clean = { onBrand: 0.9, unsupportedClaims: 0.05, bannedContent: 0.01, followsBrief: 0.9 };

  it('passes a clean draft', () => {
    expect(jevVerdict(clean)).toEqual({ verdict: 'PASS' });
  });

  it('rejects banned content and confidently unsupported claims outright', () => {
    expect(jevVerdict({ ...clean, bannedContent: 0.8 }).verdict).toBe('REJECT');
    expect(jevVerdict({ ...clean, unsupportedClaims: 0.9 }).verdict).toBe('REJECT');
  });

  it('asks for a revision when off-brand, off-brief or making soft claims, with every reason', () => {
    const verdict = jevVerdict({ ...clean, onBrand: 0.2, followsBrief: 0.1, unsupportedClaims: 0.6 });
    expect(verdict.verdict).toBe('REVISE');
    expect(verdict.verdict === 'REVISE' && verdict.reason).toMatch(/claims.*voice.*hook/s);
  });
});

describe('findBannedWords', () => {
  it('matches whole words and phrases, case-insensitively', () => {
    expect(findBannedWords('The CHEAPEST beans, cheap as chips', ['cheap', 'as chips', 'beans!'])).toEqual([
      'cheap',
      'as chips',
      'beans!',
    ]);
    expect(findBannedWords('cheapest', ['cheap'])).toEqual([]);
  });
});

describe('originalityDecision', () => {
  it('rejects at estimated Jaccard ≥ 0.4 against the signals behind the brief', () => {
    const result = originalityDecision({
      variantFingerprints: [minhash(COPY)],
      briefSignalFingerprints: [minhash(COPY)],
      brandSignalFingerprints: [],
      ownDraftFingerprints: [],
    });
    expect(result).toMatchObject({ status: 'checked', tooSimilar: true, comparedAgainst: 'brief_signals' });
  });

  it('falls back to every remaining brand fingerprint when the brief\'s signals are gone', () => {
    const result = originalityDecision({
      variantFingerprints: [minhash(COPY)],
      briefSignalFingerprints: [],
      brandSignalFingerprints: [minhash('Something unrelated about hiking boots and trail maps for the weekend')],
      ownDraftFingerprints: [],
    });
    expect(result).toMatchObject({ status: 'checked', tooSimilar: false, comparedAgainst: 'brand_signals' });
  });

  it('is unchecked — never checked — with no competitor fingerprints, even if own drafts were compared', () => {
    const result = originalityDecision({
      variantFingerprints: [minhash(COPY)],
      briefSignalFingerprints: [],
      brandSignalFingerprints: [],
      ownDraftFingerprints: [minhash('A different draft about decaf options and late evening brewing')],
    });
    expect(result).toMatchObject({ status: 'unchecked', comparedAgainst: 'none' });
  });

  it('also rejects a near-copy of the brand\'s own recent draft', () => {
    const result = originalityDecision({
      variantFingerprints: [minhash(COPY)],
      briefSignalFingerprints: [minhash('Unrelated competitor caption about latte art competitions in Milan this year')],
      brandSignalFingerprints: [],
      ownDraftFingerprints: [minhash(`${COPY} Order today.`)],
    });
    expect(result.tooSimilar).toBe(true);
  });
});

describe('decideGate', () => {
  it('passes with the flags the approver will see', () => {
    expect(
      decideGate({ validation: VALID, jev: { verdict: 'PASS' }, bannedWordsFound: [], originality: CHECKED, revisionsUsed: 0 }),
    ).toEqual({ action: 'PASS', jevCheck: 'passed', originality: 'checked' });
    expect(
      decideGate({ validation: VALID, jev: 'skipped', bannedWordsFound: [], originality: { ...CHECKED, status: 'unchecked' }, revisionsUsed: 0 }),
    ).toEqual({ action: 'PASS', jevCheck: 'skipped', originality: 'unchecked' });
  });

  it('REVISE once, then DROP once the revision is spent', () => {
    const input = {
      validation: { valid: false, summary: 'INSTAGRAM: TEXT_TOO_LONG' },
      jev: { verdict: 'PASS' } as const,
      bannedWordsFound: [],
      originality: CHECKED,
    };
    expect(decideGate({ ...input, revisionsUsed: 0 })).toMatchObject({ action: 'REVISE' });
    expect(decideGate({ ...input, revisionsUsed: 1 })).toMatchObject({ action: 'DROP' });
  });

  it('REJECT beats REVISE: a too-similar draft is dropped even if a rewrite was also asked for', () => {
    expect(
      decideGate({
        validation: { valid: false, summary: 'x' },
        jev: { verdict: 'REVISE', reason: 'off-brand' },
        bannedWordsFound: ['cheap'],
        originality: { ...CHECKED, tooSimilar: true, maxSimilarity: 0.7 },
        revisionsUsed: 0,
      }),
    ).toMatchObject({ action: 'DROP', reason: expect.stringMatching(/too_similar/) });
    expect(
      decideGate({ validation: VALID, jev: { verdict: 'REJECT', reason: 'banned topic' }, bannedWordsFound: [], originality: CHECKED, revisionsUsed: 0 }),
    ).toMatchObject({ action: 'DROP', reason: expect.stringMatching(/Jev rejected/) });
  });
});
