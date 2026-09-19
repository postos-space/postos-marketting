import { jest } from '@jest/globals';
import { ContentType, MemoryKind, MemoryLayer, Platform } from '@prisma/client';
import { MemoryService } from '../../src/memory/memory.service.js';
import { CreativeMemoryService } from '../../src/memory/creative-memory.service.js';
import { HashingEmbeddingProvider } from '../../src/ai/providers/hashing-embedding.provider.js';

/**
 * Memory retrieval (§18) and the statistical layer (§19).
 *
 * The property that matters most: guardrail memories are always retrieved, even
 * when the topic is unrelated. A purely similarity-based memory would silently
 * drop a brand rule the moment the subject drifted.
 */

function buildMemoryService(options: {
  similar?: Array<Record<string, unknown>>;
  mandatory?: Array<Record<string, unknown>>;
  vectorFails?: boolean;
  embedFails?: boolean;
}) {
  const prisma = {
    memory: {
      create: jest.fn(async () => ({ id: 'mem-1' })),
      findMany: jest.fn(async () => options.mandatory ?? []),
      updateMany: jest.fn(async () => ({ count: 0 })),
      deleteMany: jest.fn(async () => ({ count: 0 })),
    },
    brand: { findUnique: jest.fn(async () => null) },
    $executeRaw: jest.fn(async () => 1),
    $queryRaw: jest.fn(async () => {
      if (options.vectorFails) throw new Error('pgvector unavailable');
      return options.similar ?? [];
    }),
  };

  const ai = {
    embeddingDimensions: 8,
    embed: jest.fn(async (_text: string) => {
      if (options.embedFails) throw new Error('embedding provider down');
      return new Array(8).fill(0.1);
    }),
  };

  return {
    service: new MemoryService(prisma as never, ai as never),
    prisma,
    ai,
  };
}

const GUARDRAIL = {
  id: 'guard-1',
  layer: MemoryLayer.SEMANTIC,
  kind: MemoryKind.AVOID_WORD,
  content: 'Never use the word "game-changer".',
  metadata: {},
  importance: 1,
  createdAt: new Date('2026-01-01'),
};

const SIMILAR = {
  id: 'sim-1',
  layer: MemoryLayer.EPISODIC,
  kind: MemoryKind.PAST_POST,
  content: 'Previous post about battery life',
  metadata: {},
  importance: 0.5,
  createdAt: new Date('2026-02-01'),
  distance: 0.21,
};

describe('MemoryService recall', () => {
  it('returns vector matches alongside always-on guardrails', async () => {
    const { service } = buildMemoryService({
      similar: [SIMILAR],
      mandatory: [GUARDRAIL],
    });

    const results = await service.recall({
      brandId: 'b1',
      query: 'battery life',
      platform: Platform.INSTAGRAM,
    });

    const ids = results.map((memory) => memory.id);
    expect(ids).toContain('sim-1');
    expect(ids).toContain('guard-1');
  });

  it('ranks guardrails ahead of similarity matches', async () => {
    const { service } = buildMemoryService({
      similar: [{ ...SIMILAR, distance: 0.01 }],
      mandatory: [GUARDRAIL],
    });

    const results = await service.recall({ brandId: 'b1', query: 'battery life' });

    // Even a near-perfect similarity match must not outrank a brand rule.
    expect(results[0].kind).toBe(MemoryKind.AVOID_WORD);
  });

  it('still returns guardrails when the topic is entirely unrelated', async () => {
    const { service } = buildMemoryService({ similar: [], mandatory: [GUARDRAIL] });

    const results = await service.recall({
      brandId: 'b1',
      query: 'something completely different',
    });

    expect(results.map((memory) => memory.id)).toContain('guard-1');
  });

  it('de-duplicates a memory that arrives from both paths', async () => {
    const { service } = buildMemoryService({
      similar: [{ ...GUARDRAIL, distance: 0.3 }],
      mandatory: [GUARDRAIL],
    });

    const results = await service.recall({ brandId: 'b1', query: 'anything' });

    expect(results.filter((memory) => memory.id === 'guard-1')).toHaveLength(1);
  });

  it('falls back to recency when the vector query fails', async () => {
    const { service, prisma } = buildMemoryService({
      vectorFails: true,
      mandatory: [GUARDRAIL],
    });

    const results = await service.recall({ brandId: 'b1', query: 'battery' });

    // Degrades instead of throwing: a generation should not fail because the
    // vector index is unavailable.
    expect(prisma.memory.findMany).toHaveBeenCalled();
    expect(results.length).toBeGreaterThan(0);
  });

  it('falls back to recency when embedding is unavailable', async () => {
    const { service, prisma } = buildMemoryService({
      embedFails: true,
      mandatory: [],
    });

    await service.recall({ brandId: 'b1', query: 'battery' });

    expect(prisma.memory.findMany).toHaveBeenCalled();
  });

  it('skips vector search entirely for an empty query', async () => {
    const { service, prisma } = buildMemoryService({ mandatory: [GUARDRAIL] });

    await service.recall({ brandId: 'b1', query: '   ' });

    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('writes the embedding through raw SQL after creating the row', async () => {
    const { service, prisma } = buildMemoryService({});

    await service.remember({
      brandId: 'b1',
      layer: MemoryLayer.SEMANTIC,
      kind: MemoryKind.BRAND_VOICE,
      content: 'plain-spoken and specific',
    });

    expect(prisma.memory.create).toHaveBeenCalled();
    // Prisma cannot bind `Unsupported("vector")`, hence the raw update.
    expect(prisma.$executeRaw).toHaveBeenCalled();
  });

  it('keeps the memory when the embedding write fails', async () => {
    const { service, prisma } = buildMemoryService({ embedFails: true });

    const id = await service.remember({
      brandId: 'b1',
      layer: MemoryLayer.SEMANTIC,
      kind: MemoryKind.BRAND_VOICE,
      content: 'plain-spoken',
    });

    expect(id).toBe('mem-1');
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });
});

describe('HashingEmbeddingProvider', () => {
  const provider = new HashingEmbeddingProvider(256);

  it('produces a normalised vector of the configured width', async () => {
    const vector = await provider.embed('wireless earbuds with replaceable battery');

    expect(vector).toHaveLength(256);
    const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
    expect(norm).toBeCloseTo(1, 5);
  });

  it('is deterministic, so retrieval is stable across restarts', async () => {
    const [a, b] = await Promise.all([
      provider.embed('battery life'),
      provider.embed('battery life'),
    ]);

    expect(a).toEqual(b);
  });

  it('scores related text closer than unrelated text', async () => {
    const [query, related, unrelated] = await provider.embedMany([
      'replaceable battery earbuds',
      'earbuds with a battery you can replace',
      'quarterly financial reporting compliance',
    ]);

    const cosine = (x: number[], y: number[]) =>
      x.reduce((sum, value, index) => sum + value * y[index], 0);

    expect(cosine(query, related)).toBeGreaterThan(cosine(query, unrelated));
  });

  it('handles empty input without producing NaN', async () => {
    const vector = await provider.embed('');
    expect(vector.every((value) => Number.isFinite(value))).toBe(true);
  });
});

describe('CreativeMemoryService', () => {
  const service = new CreativeMemoryService({} as never, {} as never);

  describe('feature extraction', () => {
    it('classifies a question hook', () => {
      const features = service.extractFeatures({
        platform: Platform.INSTAGRAM,
        contentType: ContentType.CAROUSEL,
        hook: 'Which part of your earbuds fails first?',
      });

      expect(features.hookType).toBe('question');
      expect(features.platform).toBe('instagram');
      expect(features.format).toBe('carousel');
    });

    it.each([
      ['5 reasons your earbuds died', 'listicle'],
      ['Stop replacing your earbuds every year', 'warning'],
      ['How the battery module works', 'curiosity'],
      ['Introducing Drift Pro', 'announcement'],
      ['We spent two years on this hinge', 'story'],
      ['Batteries fail before drivers do', 'statement'],
    ])('classifies %j as a %s hook', (hook, expected) => {
      expect(service.extractFeatures({
        platform: Platform.X,
        contentType: ContentType.TEXT,
        hook,
      }).hookType).toBe(expected);
    });

    it.each([
      ['Save this for later', 'save'],
      ['Share with a friend', 'share'],
      ['Tell us what you think', 'comment'],
      ['Follow for more', 'follow'],
      ['Shop now', 'purchase'],
      ['See the details', 'click'],
      ['Sign up for the waitlist', 'signup'],
    ])('classifies CTA %j as %s', (cta, expected) => {
      expect(service.extractFeatures({
        platform: Platform.INSTAGRAM,
        contentType: ContentType.IMAGE_POST,
        cta,
      }).ctaType).toBe(expected);
    });

    it('normalises a compound tone to its leading descriptor', () => {
      const features = service.extractFeatures({
        platform: Platform.LINKEDIN,
        contentType: ContentType.TEXT,
        tone: 'Confident, dry, warm',
      });

      expect(features.tone).toBe('confident');
    });

    it('leaves optional features undefined rather than guessing', () => {
      const features = service.extractFeatures({
        platform: Platform.THREADS,
        contentType: ContentType.TEXT,
      });

      expect(features.hookType).toBeUndefined();
      expect(features.ctaType).toBeUndefined();
      expect(features.postingTime).toBeUndefined();
    });
  });

  describe('brand priors', () => {
    function serviceWithPerformance(rows: Array<Record<string, unknown>>) {
      const prisma = {
        creativePerformance: { findMany: jest.fn(async () => rows) },
      };
      return new CreativeMemoryService(prisma as never, {} as never);
    }

    it('reports nothing when there is not enough data', async () => {
      const priors = await serviceWithPerformance([
        { features: { hookType: 'question' }, score: 0.8, engagementRate: 0.05 },
      ]).getBrandPriors('b1');

      // One data point is not a finding.
      expect(priors.strongest).toEqual([]);
      expect(priors.totalMeasured).toBe(1);
    });

    it('ranks features once the sample size is meaningful', async () => {
      const rows = [
        ...Array.from({ length: 4 }, () => ({
          features: { hookType: 'question', ctaType: 'save' },
          score: 0.9,
          engagementRate: 0.08,
        })),
        ...Array.from({ length: 4 }, () => ({
          features: { hookType: 'announcement', ctaType: 'click' },
          score: 0.2,
          engagementRate: 0.01,
        })),
      ];

      const priors = await serviceWithPerformance(rows).getBrandPriors('b1');

      const best = priors.strongest.find((entry) => entry.feature === 'hookType');
      expect(best?.value).toBe('question');
      expect(best?.samples).toBe(4);
      expect(best?.avgScore).toBeCloseTo(0.9, 5);
    });

    it('formats priors as evidence with sample sizes, not as commands', () => {
      const lines = service.formatPriorsForPrompt({
        totalMeasured: 10,
        strongest: [
          { feature: 'hookType', value: 'question', samples: 5, avgScore: 0.82, avgEngagementRate: 0.07 },
        ],
        weakest: [],
      });

      expect(lines[0]).toContain('hookType');
      expect(lines[0]).toContain('5 measured post');
      // Evidence, not instruction: no imperative phrasing.
      expect(lines[0]).not.toMatch(/\b(always|must|use)\b/i);
    });

    it('returns no prompt lines when there are no priors', () => {
      expect(
        service.formatPriorsForPrompt({ totalMeasured: 0, strongest: [], weakest: [] }),
      ).toEqual([]);
    });
  });
});
