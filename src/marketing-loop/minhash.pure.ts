/**
 * Caption fingerprints for the originality guard (build plan §5.3, §7.4).
 *
 * 128 MinHash values over word 3-gram shingles. A fingerprint cannot be turned
 * back into the caption, which is why it — and never the caption — is what a
 * TrendSignal keeps.
 *
 * The seed list below is frozen: fingerprints are persisted, and a new seed
 * would make every stored one incomparable with fresh ones.
 */

export const MINHASH_SIZE = 128;
export const SHINGLE_SIZE = 3;
/** Estimated Jaccard at or above this rejects a draft as too similar. */
export const SIMILARITY_REJECT_THRESHOLD = 0.4;

const URL_PATTERN = /\bhttps?:\/\/\S+|\bwww\.\S+/giu;
/** Hashtags and mentions say nothing about whether the copy itself was lifted. */
const TAG_PATTERN = /[#@][\p{L}\p{N}_]+/gu;
const WORD_PATTERN = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;

export function fingerprintTokens(text: string): string[] {
  const cleaned = text
    .toLowerCase()
    .normalize('NFKC')
    .replace(URL_PATTERN, ' ')
    .replace(TAG_PATTERN, ' ');
  return cleaned.match(WORD_PATTERN) ?? [];
}

export function shingles(tokens: readonly string[], size = SHINGLE_SIZE): string[] {
  if (tokens.length === 0) return [];
  if (tokens.length < size) return [tokens.join(' ')];
  const out = new Set<string>();
  for (let i = 0; i + size <= tokens.length; i++) {
    out.add(tokens.slice(i, i + size).join(' '));
  }
  return [...out];
}

/** MurmurHash3 x86 32-bit over the UTF-16 code units of `input`. */
function murmur3(input: string, seed: number): number {
  let h = seed >>> 0;
  const length = input.length;
  let i = 0;
  while (i + 1 < length) {
    let k = (input.charCodeAt(i) & 0xffff) | ((input.charCodeAt(i + 1) & 0xffff) << 16);
    k = Math.imul(k, 0xcc9e2d51);
    k = (k << 15) | (k >>> 17);
    k = Math.imul(k, 0x1b873593);
    h ^= k;
    h = (h << 13) | (h >>> 19);
    h = (Math.imul(h, 5) + 0xe6546b64) | 0;
    i += 2;
  }
  if (i < length) {
    let k = input.charCodeAt(i) & 0xffff;
    k = Math.imul(k, 0xcc9e2d51);
    k = (k << 15) | (k >>> 17);
    k = Math.imul(k, 0x1b873593);
    h ^= k;
  }
  h ^= length;
  return fmix32(h);
}

/** Murmur3's finaliser: a bijection on 32-bit values with full avalanche. */
function fmix32(value: number): number {
  let h = value >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

function buildSeeds(count: number): number[] {
  // splitmix32 from a fixed start; see the note at the top of the file.
  let state = 0x9e3779b9;
  const seeds: number[] = [];
  for (let i = 0; i < count; i++) {
    state = (state + 0x9e3779b9) >>> 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
    seeds.push((z ^ (z >>> 16)) >>> 0);
  }
  return seeds;
}

const SEEDS = buildSeeds(MINHASH_SIZE);

/**
 * The fingerprint, as signed 32-bit integers so it fits a Postgres `int4[]`.
 * Empty when the text has no words — an empty fingerprint is never compared,
 * so two blank captions cannot count as identical.
 */
export function minhash(text: string): number[] {
  const parts = shingles(fingerprintTokens(text));
  if (parts.length === 0) return [];

  const signature = new Array<number>(MINHASH_SIZE).fill(0xffffffff);
  for (const part of parts) {
    const base = murmur3(part, 0);
    for (let i = 0; i < MINHASH_SIZE; i++) {
      const value = fmix32(base ^ SEEDS[i]);
      if (value < signature[i]) signature[i] = value;
    }
  }
  return signature.map((value) => value | 0);
}

/** Share of matching positions — an unbiased estimate of Jaccard similarity. */
export function estimatedJaccard(a: readonly number[], b: readonly number[]): number {
  if (a.length !== MINHASH_SIZE || b.length !== MINHASH_SIZE) return 0;
  let matches = 0;
  for (let i = 0; i < MINHASH_SIZE; i++) {
    if (a[i] === b[i]) matches++;
  }
  return matches / MINHASH_SIZE;
}

export function isUsableFingerprint(value: readonly number[] | null | undefined): value is number[] {
  return Array.isArray(value) && value.length === MINHASH_SIZE;
}
