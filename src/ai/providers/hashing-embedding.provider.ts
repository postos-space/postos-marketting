import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { EmbeddingProvider } from '../interfaces/ai-provider.interface.js';

/**
 * Local, dependency-free embedding provider.
 *
 * This is a hashed bag-of-n-grams projection, not a learned semantic model: it
 * captures lexical overlap only. It exists so the pgvector retrieval path is
 * real and testable from day one, and so swapping in a hosted embedding model
 * later is a one-provider change with no call-site edits.
 *
 * It is deterministic, which also keeps memory retrieval stable across restarts.
 */
@Injectable()
export class HashingEmbeddingProvider implements EmbeddingProvider {
  readonly name = 'hashing-local';

  constructor(readonly dimensions: number) {}

  async embed(text: string): Promise<number[]> {
    return this.project(text);
  }

  async embedMany(texts: string[]): Promise<number[][]> {
    return texts.map((text) => this.project(text));
  }

  private project(text: string): number[] {
    const vector = new Array<number>(this.dimensions).fill(0);
    const tokens = tokenize(text);

    // Unigrams plus bigrams — bigrams give a little word-order sensitivity.
    const features: string[] = [...tokens];
    for (let i = 0; i < tokens.length - 1; i++) {
      features.push(`${tokens[i]}_${tokens[i + 1]}`);
    }

    for (const feature of features) {
      const { index, sign } = this.bucket(feature);
      // Sub-linear term weighting keeps repeated words from dominating.
      vector[index] += sign;
    }

    return l2Normalize(vector.map((value) => Math.sign(value) * Math.log1p(Math.abs(value))));
  }

  /** Signed hashing: halves systematic collision bias versus unsigned. */
  private bucket(feature: string): { index: number; sign: 1 | -1 } {
    const digest = createHash('sha1').update(feature).digest();
    const index = digest.readUInt32BE(0) % this.dimensions;
    const sign = (digest[4] & 1) === 0 ? 1 : -1;
    return { index, sign };
  }
}

function tokenize(text: string): string[] {
  return String(text ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9#@\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length > 1 && !STOPWORDS.has(token));
}

function l2Normalize(vector: number[]): number[] {
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (norm === 0) return vector;
  return vector.map((value) => value / norm);
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'you', 'your', 'are', 'was',
  'from', 'have', 'has', 'but', 'not', 'all', 'can', 'our', 'its', 'their',
  'they', 'them', 'were', 'been', 'will', 'would', 'about', 'into', 'more',
  'than', 'then', 'when', 'what', 'who', 'how', 'why', 'out', 'get', 'got',
]);
