import {
  MINHASH_SIZE,
  estimatedJaccard,
  fingerprintTokens,
  minhash,
  shingles,
} from '../../src/marketing-loop/minhash.pure.js';

const CAPTION =
  'Most teams plan content a week at a time. We switched to planning a month ahead and the difference in quality was obvious within two weeks.';

describe('minhash', () => {
  it('produces 128 signed 32-bit values that fit a Postgres int4[]', () => {
    const signature = minhash(CAPTION);
    expect(signature).toHaveLength(MINHASH_SIZE);
    for (const value of signature) {
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(-(2 ** 31));
      expect(value).toBeLessThan(2 ** 31);
    }
  });

  it('estimates identical text at ≈ 1', () => {
    expect(estimatedJaccard(minhash(CAPTION), minhash(CAPTION))).toBe(1);
    // Case, hashtags and links do not change what the copy says.
    expect(
      estimatedJaccard(minhash(CAPTION), minhash(`${CAPTION.toUpperCase()} #planning https://x.co/a`)),
    ).toBe(1);
  });

  it('estimates unrelated text at ≈ 0', () => {
    const unrelated =
      'Our new ceramic pour-over kettle holds heat for forty minutes and ships in recycled packaging this autumn.';
    expect(estimatedJaccard(minhash(CAPTION), minhash(unrelated))).toBeLessThan(0.05);
  });

  it('lands in between for a lightly edited copy', () => {
    const edited = CAPTION.replace('within two weeks', 'almost immediately');
    const similarity = estimatedJaccard(minhash(CAPTION), minhash(edited));
    expect(similarity).toBeGreaterThan(0.6);
    expect(similarity).toBeLessThan(1);
  });

  it('returns an empty fingerprint for text without words, which never compares as similar', () => {
    expect(minhash('🔥🔥 #viral')).toEqual([]);
    expect(estimatedJaccard([], [])).toBe(0);
  });
});

describe('shingles', () => {
  it('builds word 3-grams and falls back to the whole text for very short input', () => {
    expect(shingles(fingerprintTokens('one two three four'))).toEqual([
      'one two three',
      'two three four',
    ]);
    expect(shingles(['just', 'two'])).toEqual(['just two']);
    expect(shingles([])).toEqual([]);
  });
});
