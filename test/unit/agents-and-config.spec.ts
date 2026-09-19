import { jest } from '@jest/globals';
import { ContentStatus, ContentType, Objective, Platform } from '@prisma/client';
import { HashtagAgent } from '../../src/agents/hashtag/hashtag.agent.js';
import { VisualAgent, hardenImagePrompt } from '../../src/agents/visual/visual.agent.js';
import { PromptContextBuilder } from '../../src/agents/prompt-context.builder.js';
import {
  getPlatformProfile,
  platformSupports,
} from '../../src/config/platform.config.js';
import {
  getAspectRatioSpec,
  resolveAspectRatio,
} from '../../src/config/image-dimensions.config.js';
import {
  isTransientError,
  withRetry,
} from '../../src/common/utils/retry.util.js';
import { redact, safeErrorMessage } from '../../src/common/observability/redact.js';
import { CreativePerformanceService } from '../../src/analytics/creative-performance.service.js';
import { PublishingService } from '../../src/publishing/publishing.service.js';
import { validateEnv } from '../../src/config/env.validation.js';
import { StorageService } from '../../src/storage/storage.service.js';
import type { GenerationContext } from '../../src/agents/agent.types.js';

const PROMPTS = new PromptContextBuilder();

function contextFor(platform: Platform, overrides: Partial<GenerationContext> = {}): GenerationContext {
  return {
    requestId: 'req',
    brand: {
      id: 'b1',
      name: 'Northwind Audio',
      bannedWords: [],
      bannedTopics: [],
      valueProps: [],
      keywords: [],
      guidelines: [],
      logoAssetKey: null,
      primaryColor: '#000000',
      secondaryColor: '#FFFFFF',
      accentColor: '#FF0000',
      fontFamily: 'Inter',
    } as never,
    product: null,
    campaign: null,
    platform,
    platformProfile: getPlatformProfile(platform),
    contentType: ContentType.IMAGE_POST,
    objective: Objective.PRODUCT_LAUNCH,
    topic: 'earbuds',
    aspectRatio: '4:5',
    memories: [],
    priors: { totalMeasured: 0, strongest: [], weakest: [] },
    priorLines: [],
    attempt: 1,
    ...overrides,
  };
}

const STRATEGY = {
  angle: 'a',
  hook: 'h',
  keyMessage: 'k',
  tone: 't',
  audience: 'aud',
  cta: 'See the details',
  visualDirection: 'v',
};
const COPY = {
  hook: 'h',
  headline: 'HEAD',
  body: 'b',
  caption: 'c',
  cta: 'See the details',
};

describe('HashtagAgent', () => {
  function agentReturning(hashtags: string[]) {
    const ai = {
      generateObject: jest.fn(async () => ({
        object: { hashtags },
        provider: 'stub',
        model: 'stub',
        latencyMs: 1,
      })),
    };
    return { agent: new HashtagAgent(ai as never, PROMPTS), ai };
  }

  it('clamps output to the platform maximum', async () => {
    const { agent } = agentReturning(
      Array.from({ length: 30 }, (_, i) => `#tag${i}`),
    );

    const result = await agent.run(contextFor(Platform.LINKEDIN), STRATEGY, COPY);

    const [, max] = getPlatformProfile(Platform.LINKEDIN).hashtagRange;
    expect(result.output.length).toBeLessThanOrEqual(max);
  });

  it('respects the tight caps on platforms where hashtags read as spam', async () => {
    const { agent } = agentReturning(['#a', '#b', '#c', '#d', '#e']);

    const threads = await agent.run(contextFor(Platform.THREADS), STRATEGY, COPY);
    const x = await agent.run(contextFor(Platform.X), STRATEGY, COPY);

    expect(threads.output.length).toBeLessThanOrEqual(1);
    expect(x.output.length).toBeLessThanOrEqual(2);
  });

  it('normalises tags: strips punctuation, adds the hash, de-duplicates', async () => {
    const { agent } = agentReturning([
      'audio',
      '##audio',
      '#ear buds!',
      '#Repairable',
      '#repairable',
    ]);

    const result = await agent.run(contextFor(Platform.INSTAGRAM), STRATEGY, COPY);

    expect(result.output).toContain('#audio');
    expect(result.output).toContain('#earbuds');
    // Case-insensitive de-duplication.
    expect(
      result.output.filter((tag) => tag.toLowerCase() === '#repairable'),
    ).toHaveLength(1);
    expect(result.output.every((tag) => /^#[\p{L}\p{N}_]+$/u.test(tag))).toBe(true);
  });

  it('puts campaign hashtags first, since they are a deliberate decision', async () => {
    const { agent } = agentReturning(['#generated1', '#generated2']);
    const context = contextFor(Platform.INSTAGRAM, {
      campaign: { hashtags: ['#DriftPro'], name: 'c', objective: 'PRODUCT_LAUNCH' } as never,
    });

    const result = await agent.run(context, STRATEGY, COPY);

    expect(result.output[0]).toBe('#DriftPro');
  });
});

describe('VisualAgent', () => {
  function agentReturning(spec: Record<string, unknown>) {
    const ai = {
      generateObject: jest.fn(async () => ({
        object: spec,
        provider: 'stub',
        model: 'stub',
        latencyMs: 1,
      })),
    };
    return new VisualAgent(ai as never, PROMPTS);
  }

  const BASE_SPEC = {
    concept: 'c',
    style: 's',
    composition: 'comp',
    subject: 'subj',
    background: 'bg',
    lighting: 'light',
    camera: 'cam',
    colorPalette: ['#000000'],
    aspectRatio: '1:1',
    imagePrompt: 'a product on a table',
    textElements: [
      { type: 'headline', text: 'MODEL INVENTED THIS HEADLINE', placement: 'top' },
      { type: 'cta', text: 'Model invented CTA', placement: 'bottom' },
    ],
  };

  it('overwrites on-image text with the approved copy verbatim', async () => {
    const agent = agentReturning(BASE_SPEC);

    const result = await agent.run(contextFor(Platform.INSTAGRAM), STRATEGY, {
      ...COPY,
      headline: 'BUILT TO KEEP',
      cta: 'See the details',
    });

    const headline = result.output.textElements.find((el) => el.type === 'headline');
    const cta = result.output.textElements.find((el) => el.type === 'cta');

    // The renderer must draw the copywriter's words, not the art director's.
    expect(headline?.text).toBe('BUILT TO KEEP');
    expect(cta?.text).toBe('See the details');
  });

  it('forces the aspect ratio to the platform-resolved value', async () => {
    const agent = agentReturning(BASE_SPEC);

    const result = await agent.run(
      contextFor(Platform.INSTAGRAM, { aspectRatio: '4:5' }),
      STRATEGY,
      COPY,
    );

    expect(result.output.aspectRatio).toBe('4:5');
  });

  it('hardens the image prompt against generated text', async () => {
    const agent = agentReturning(BASE_SPEC);

    const result = await agent.run(contextFor(Platform.INSTAGRAM), STRATEGY, COPY);

    expect(result.output.imagePrompt).toMatch(/no text/i);
  });

  it('drops a specs element that has no items', async () => {
    const agent = agentReturning({
      ...BASE_SPEC,
      textElements: [
        ...BASE_SPEC.textElements,
        { type: 'specs', text: 'specs', placement: 'center', items: [] },
      ],
    });

    const result = await agent.run(contextFor(Platform.INSTAGRAM), STRATEGY, COPY);

    expect(result.output.textElements.some((el) => el.type === 'specs')).toBe(false);
  });

  it('omits the subtitle when the copy has none', async () => {
    const agent = agentReturning(BASE_SPEC);

    const result = await agent.run(contextFor(Platform.INSTAGRAM), STRATEGY, {
      ...COPY,
      subtitle: '   ',
    });

    expect(result.output.textElements.some((el) => el.type === 'subtitle')).toBe(false);
  });
});

describe('hardenImagePrompt', () => {
  it('appends negative text guidance', () => {
    expect(hardenImagePrompt('a product photo')).toMatch(/no text, no words/);
  });

  it('does not duplicate guidance that is already present', () => {
    const prompt = hardenImagePrompt('a product photo, no text visible');
    expect(prompt.match(/no text/g)).toHaveLength(1);
  });
});

describe('platform configuration', () => {
  it('covers every platform in the schema', () => {
    for (const platform of Object.values(Platform)) {
      expect(() => getPlatformProfile(platform)).not.toThrow();
    }
  });

  it('gives each platform a distinct hashtag policy', () => {
    expect(getPlatformProfile(Platform.LINKEDIN).hashtagRange[1]).toBeLessThan(
      getPlatformProfile(Platform.INSTAGRAM).hashtagRange[1],
    );
    expect(getPlatformProfile(Platform.THREADS).hashtagRange[1]).toBeLessThanOrEqual(1);
  });

  it('knows which content types each platform supports', () => {
    expect(platformSupports(Platform.INSTAGRAM, ContentType.CAROUSEL)).toBe(true);
    expect(platformSupports(Platform.YOUTUBE, ContentType.CAROUSEL)).toBe(false);
  });

  it("enforces X's 280-character ceiling", () => {
    expect(getPlatformProfile(Platform.X).captionHardLimit).toBe(280);
  });
});

describe('aspect ratio configuration', () => {
  it('maps each ratio to a canvas and a provider-supported size', () => {
    for (const ratio of ['1:1', '4:5', '9:16', '16:9'] as const) {
      const spec = getAspectRatioSpec(ratio);
      expect(spec.canvas.width).toBeGreaterThan(0);
      expect(['1024x1024', '1024x1536', '1536x1024']).toContain(spec.providerSize);
    }
  });

  it('falls back to the platform default for an unsupported request', () => {
    const profile = getPlatformProfile(Platform.LINKEDIN);
    const resolved = resolveAspectRatio(
      Platform.LINKEDIN,
      profile.supportedAspectRatios,
      '9:16',
      profile.defaultAspectRatio,
    );

    expect(resolved).toBe(profile.defaultAspectRatio);
  });

  it('honours a supported requested ratio', () => {
    const profile = getPlatformProfile(Platform.INSTAGRAM);
    expect(
      resolveAspectRatio(
        Platform.INSTAGRAM,
        profile.supportedAspectRatios,
        '1:1',
        profile.defaultAspectRatio,
      ),
    ).toBe('1:1');
  });
});

describe('retry policy', () => {
  it('classifies transient HTTP statuses and network codes', () => {
    expect(isTransientError({ status: 503 })).toBe(true);
    expect(isTransientError({ status: 429 })).toBe(true);
    expect(isTransientError({ code: 'ECONNRESET' })).toBe(true);
    expect(isTransientError({ status: 401 })).toBe(false);
    expect(isTransientError({ status: 400 })).toBe(false);
  });

  it('retries a transient failure and then succeeds', async () => {
    let attempts = 0;
    const result = await withRetry(
      async () => {
        attempts++;
        if (attempts < 3) throw { status: 503 };
        return 'ok';
      },
      { attempts: 3, baseDelayMs: 1 },
    );

    expect(result).toBe('ok');
    expect(attempts).toBe(3);
  });

  it('does not retry a non-transient failure', async () => {
    let attempts = 0;
    await expect(
      withRetry(
        async () => {
          attempts++;
          throw { status: 401 };
        },
        { attempts: 5, baseDelayMs: 1 },
      ),
    ).rejects.toEqual({ status: 401 });

    // An auth failure must cost exactly one attempt.
    expect(attempts).toBe(1);
  });

  it('gives up after the configured attempts', async () => {
    let attempts = 0;
    await expect(
      withRetry(
        async () => {
          attempts++;
          throw { status: 500 };
        },
        { attempts: 3, baseDelayMs: 1 },
      ),
    ).rejects.toBeDefined();

    expect(attempts).toBe(3);
  });
});

describe('secret redaction', () => {
  it('redacts sensitive keys regardless of casing', () => {
    const output = redact({
      Authorization: 'Bearer abc123def456',
      apiKey: 'sk-secret-value',
      nested: { PASSWORD: 'hunter2', safe: 'visible' },
    }) as Record<string, unknown>;

    expect(output.Authorization).toBe('[REDACTED]');
    expect(output.apiKey).toBe('[REDACTED]');
    expect((output.nested as Record<string, unknown>).PASSWORD).toBe('[REDACTED]');
    expect((output.nested as Record<string, unknown>).safe).toBe('visible');
  });

  it('redacts secrets embedded in free text', () => {
    const message = safeErrorMessage(
      new Error('failed with Authorization: Bearer sk-abc123def456ghi'),
    );

    expect(message).not.toContain('sk-abc123def456ghi');
    expect(message).toContain('[REDACTED]');
  });

  it('redacts connection strings', () => {
    expect(
      safeErrorMessage(new Error('connect postgresql://user:pw@host:5432/db failed')),
    ).not.toContain('pw@host');
  });

  it('summarises buffers instead of dumping bytes', () => {
    const output = redact({ image: Buffer.alloc(2048) }) as Record<string, unknown>;
    expect(output.image).toBe('[Buffer 2048 bytes]');
  });
});

describe('CreativePerformanceService scoring', () => {
  const service = new CreativePerformanceService({} as never);
  // Scoring is private; exercise it through the documented shape.
  const score = (metrics: Record<string, number>) =>
    (service as unknown as {
      score(m: Record<string, number>, rate: number | null): number;
    }).score(
      {
        impressions: 0,
        reach: 0,
        likes: 0,
        comments: 0,
        shares: 0,
        saves: 0,
        clicks: 0,
        conversions: 0,
        watchTime: 0,
        ...metrics,
      },
      null,
    );

  it('always returns a value in 0..1', () => {
    expect(score({ impressions: 10_000, likes: 500 })).toBeGreaterThanOrEqual(0);
    expect(score({ impressions: 10, likes: 100_000 })).toBeLessThanOrEqual(1);
  });

  it('rewards saves and shares above likes', () => {
    const likesOnly = score({ impressions: 10_000, likes: 300 });
    const withShares = score({ impressions: 10_000, likes: 100, shares: 200 });

    expect(withShares).toBeGreaterThan(likesOnly);
  });

  it('is impression-relative, so a small account is not penalised', () => {
    const small = score({ impressions: 1_000, likes: 100, saves: 50 });
    const large = score({ impressions: 100_000, likes: 1_000, saves: 100 });

    expect(small).toBeGreaterThan(large);
  });

  it('does not let one viral outlier saturate to exactly 1', () => {
    expect(score({ impressions: 100, likes: 10_000, conversions: 500 })).toBeLessThan(1);
  });

  it('falls back to absolute volume when impressions are unknown', () => {
    expect(score({ likes: 500, shares: 100 })).toBeGreaterThan(0);
  });
});

describe('environment validation', () => {
  const base = {
    DATABASE_URL: 'postgresql://postos:postos@localhost:5432/postos',
    R2_ENDPOINT: 'http://localhost:9000',
    R2_ACCESS_KEY: 'key',
    R2_SECRET_KEY: 'secret',
    R2_BUCKET: 'postos-assets',
    CLOUDFLARE_IMAGE_API_KEY: 'cf-key',
    JWT_SECRET: 'a'.repeat(48),
  };

  it('accepts a short-but-legal secret in development', () => {
    expect(() =>
      validateEnv({ ...base, NODE_ENV: 'development', JWT_SECRET: 'sixteencharacter' }),
    ).not.toThrow();
  });

  it('rejects a secret under 32 characters in production', () => {
    expect(() =>
      validateEnv({ ...base, NODE_ENV: 'production', JWT_SECRET: 'sixteencharacter' }),
    ).toThrow(/JWT_SECRET/);
  });

  it('rejects the placeholder secrets this repo ships, despite their length', () => {
    // Both are long enough to clear the length floor, which is exactly why the
    // floor alone is not enough: they are public values.
    for (const placeholder of [
      'change-me-to-a-long-random-string',
      'local-development-secret-change-me',
    ]) {
      expect(placeholder.length).toBeGreaterThanOrEqual(32);
      expect(() =>
        validateEnv({ ...base, NODE_ENV: 'production', JWT_SECRET: placeholder }),
      ).toThrow(/placeholder/);
    }
  });

  it('accepts a real secret in production', () => {
    expect(() => validateEnv({ ...base, NODE_ENV: 'production' })).not.toThrow();
  });
});

describe('storage key ownership', () => {
  const BRAND = '11111111-1111-4111-8111-111111111111';
  const OTHER = '22222222-2222-4222-8222-222222222222';

  it('accepts a key under the brand’s own prefix', () => {
    expect(
      StorageService.isKeyOwnedByBrand(`brands/${BRAND}/renders/2026/09/x.jpg`, BRAND),
    ).toBe(true);
  });

  it('rejects another brand’s key', () => {
    expect(
      StorageService.isKeyOwnedByBrand(`brands/${OTHER}/renders/2026/09/x.jpg`, BRAND),
    ).toBe(false);
  });

  it('rejects traversal and prefix-confusion attempts', () => {
    expect(
      StorageService.isKeyOwnedByBrand(`brands/${BRAND}/../${OTHER}/x.jpg`, BRAND),
    ).toBe(false);
    // A brand id that merely starts with ours must not match.
    expect(StorageService.isKeyOwnedByBrand(`brands/${BRAND}extra/x.jpg`, BRAND)).toBe(
      false,
    );
    expect(StorageService.isKeyOwnedByBrand('', BRAND)).toBe(false);
  });
});

describe('CreativePerformanceService tenancy', () => {
  const CONTENT_ID = 'content-1';
  const OTHER_CREATIVE = 'creative-belonging-to-another-tenant';

  function serviceWith(overrides: {
    creativeFindFirst?: unknown;
    publicationFindFirst?: unknown;
  }) {
    const prisma = {
      content: {
        findUnique: jest.fn(async () => ({
          id: CONTENT_ID,
          brandId: 'brand-1',
          platform: Platform.INSTAGRAM,
        })),
      },
      creative: {
        findFirst: jest.fn(async () => overrides.creativeFindFirst ?? null),
      },
      publication: {
        findFirst: jest.fn(async () => overrides.publicationFindFirst ?? null),
      },
      creativePerformance: { create: jest.fn(async (args: unknown) => args) },
    };
    return { service: new CreativePerformanceService(prisma as never), prisma };
  }

  it('refuses a creativeId that belongs to a different content', async () => {
    // Authorization upstream is derived from contentId alone, so an unscoped
    // lookup here would copy another tenant's feature vector into this brand.
    const { service, prisma } = serviceWith({ creativeFindFirst: null });

    await expect(
      service.record({
        contentId: CONTENT_ID,
        creativeId: OTHER_CREATIVE,
        metrics: { impressions: 100, likes: 10 },
      }),
    ).rejects.toThrow(/does not belong to content/);

    expect(prisma.creativePerformance.create).not.toHaveBeenCalled();
  });

  it('scopes the creative lookup to the content, not just the id', async () => {
    const { service, prisma } = serviceWith({
      creativeFindFirst: { id: 'creative-1', features: { hookType: 'question' } },
    });

    await service.record({
      contentId: CONTENT_ID,
      creativeId: 'creative-1',
      metrics: { impressions: 100, likes: 10 },
    });

    expect(prisma.creative.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'creative-1', contentId: CONTENT_ID },
      }),
    );
  });

  it('refuses a publicationId that belongs to a different content', async () => {
    const { service } = serviceWith({ publicationFindFirst: null });

    await expect(
      service.record({
        contentId: CONTENT_ID,
        publicationId: 'pub-elsewhere',
        metrics: { impressions: 100 },
      }),
    ).rejects.toThrow(/does not belong to content/);
  });

  it('still falls back to the content’s own creative when none is named', async () => {
    const { service, prisma } = serviceWith({
      creativeFindFirst: { id: 'creative-1', features: {} },
    });

    await service.record({ contentId: CONTENT_ID, metrics: { impressions: 100 } });

    expect(prisma.creative.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { contentId: CONTENT_ID } }),
    );
    expect(prisma.creativePerformance.create).toHaveBeenCalled();
  });
});

describe('PublishingService.schedule', () => {
  function serviceWith(options: {
    status?: ContentStatus;
    account?: { id: string; platform: Platform } | null;
  }) {
    const prisma = {
      content: {
        findUnique: jest.fn(async () => ({
          id: 'content-1',
          brandId: 'brand-1',
          platform: Platform.INSTAGRAM,
          status: options.status ?? ContentStatus.COMPLETED,
        })),
      },
      socialAccount: { findFirst: jest.fn(async () => options.account ?? null) },
      publication: { create: jest.fn(async (args: unknown) => args) },
    };
    return { service: new PublishingService(prisma as never), prisma };
  }

  it('rejects an explicit socialAccountId that does not resolve', async () => {
    // Accepting this would create a Publication bound to no account, and the
    // problem would only surface later in the worker as "no connected account".
    const { service, prisma } = serviceWith({ account: null });

    await expect(
      service.schedule({ contentId: 'content-1', socialAccountId: 'acct-nope' }),
    ).rejects.toThrow(/No active social account/);

    expect(prisma.publication.create).not.toHaveBeenCalled();
  });

  it('still falls back to the brand account when none is named', async () => {
    const { service, prisma } = serviceWith({ account: null });

    await service.schedule({ contentId: 'content-1' });

    expect(prisma.publication.create).toHaveBeenCalled();
  });

  it('uses the named account when it resolves', async () => {
    const { service, prisma } = serviceWith({
      account: { id: 'acct-1', platform: Platform.INSTAGRAM },
    });

    await service.schedule({ contentId: 'content-1', socialAccountId: 'acct-1' });

    expect(prisma.publication.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ socialAccountId: 'acct-1' }),
      }),
    );
  });

  it('refuses to schedule content that has not completed generation', async () => {
    const { service } = serviceWith({ status: ContentStatus.GENERATING });

    await expect(service.schedule({ contentId: 'content-1' })).rejects.toThrow(
      /must be completed or approved/,
    );
  });
});
