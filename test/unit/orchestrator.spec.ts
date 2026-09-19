import { jest } from '@jest/globals';
import { ContentStatus, ContentType, Objective, Platform } from '@prisma/client';
import { OrchestratorAgent } from '../../src/agents/orchestrator/orchestrator.agent.js';
import { GenerationQualityError } from '../../src/common/errors/app.errors.js';
import type { QaResult } from '../../src/agents/agent.schemas.js';

/**
 * Orchestrator behaviour: which agents run for which content type, in what
 * order, and what happens when QA rejects an attempt.
 *
 * Everything the orchestrator depends on is stubbed, so these assertions are
 * about workflow control rather than about any agent's output quality.
 */

const BRAND = {
  id: 'brand-1',
  name: 'Northwind Audio',
  voice: 'plain-spoken',
  tone: 'dry',
  targetAudience: 'commuters',
  valueProps: ['repairable'],
  keywords: ['audio'],
  bannedWords: [],
  bannedTopics: [],
  primaryColor: '#101418',
  secondaryColor: '#F4F1EC',
  accentColor: '#FF5A36',
  fontFamily: 'Inter',
  logoAssetKey: null,
  guidelines: [],
};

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
  subtitle: 's',
};

const VISUAL = {
  concept: 'concept',
  style: 'minimal',
  composition: 'centred',
  subject: 'earbuds',
  background: 'gradient',
  lighting: 'soft',
  camera: '50mm',
  colorPalette: ['#101418'],
  aspectRatio: '4:5' as const,
  imagePrompt: 'a product, no text',
  textElements: [
    { type: 'headline' as const, text: 'HEAD', placement: 'top' as const },
    { type: 'cta' as const, text: 'See the details', placement: 'bottom' as const },
  ],
};

const PASSING_QA: QaResult = { passed: true, issues: [], warnings: [] };

function buildHarness(options: {
  contentType: ContentType;
  platform?: Platform;
  qaResults?: QaResult[];
  /** Storage keys of assets a previous generation left on this content. */
  supersededKeys?: string[];
} ) {
  const calls: string[] = [];
  const track = <T>(name: string, value: T) =>
    jest.fn(async () => {
      calls.push(name);
      return { output: value, meta: { agent: name, provider: 'stub', model: 'stub', latencyMs: 1 } };
    });

  const qaQueue = [...(options.qaResults ?? [PASSING_QA])];

  const content = {
    id: 'content-1',
    brandId: BRAND.id,
    productId: null,
    campaignId: null,
    platform: options.platform ?? Platform.INSTAGRAM,
    contentType: options.contentType,
    objective: Objective.PRODUCT_LAUNCH,
    topic: 'New wireless earbuds',
    brand: BRAND,
    product: null,
    campaign: null,
  };

  const prisma = {
    content: {
      findUnique: jest.fn(async () => content),
      update: jest.fn(async () => content),
    },
    creative: {
      deleteMany: jest.fn(async () => ({ count: 0 })),
      create: jest.fn(async () => ({ id: 'creative-1' })),
    },
    generatedAsset: {
      findMany: jest.fn(async () =>
        (options.supersededKeys ?? []).map((storageKey) => ({ storageKey })),
      ),
      createMany: jest.fn(async () => ({ count: 2 })),
    },
    // `persist` writes through an interactive transaction; the stub runs the
    // callback against itself so the assertions still see the individual calls.
    $transaction: jest.fn(
      async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
    ),
  };

  const memory = {
    recall: jest.fn(async () => {
      calls.push('memory.recall');
      return [];
    }),
  };

  const creativeMemory = {
    getBrandPriors: jest.fn(async () => {
      calls.push('memory.priors');
      return { totalMeasured: 0, strongest: [], weakest: [] };
    }),
    formatPriorsForPrompt: jest.fn(() => []),
    extractFeatures: jest.fn(() => ({ platform: 'instagram', format: 'image_post' })),
    recordCreative: jest.fn(async () => {
      calls.push('memory.record');
    }),
  };

  const imageGeneration = {
    generate: jest.fn(async () => {
      calls.push('tool.imageGeneration');
      return {
        buffer: Buffer.alloc(20_000, 1),
        contentType: 'image/jpeg',
        width: 1024,
        height: 1536,
        bytes: 20_000,
        checksum: 'x',
        provider: 'stub-image',
        latencyMs: 1,
      };
    }),
  };

  const renderer = {
    render: jest.fn(async () => {
      calls.push('tool.renderer');
      return {
        buffer: Buffer.alloc(30_000, 2),
        contentType: 'image/jpeg',
        width: 1024,
        height: 1280,
      };
    }),
  };

  const layout = {
    compose: jest.fn(() => ({
      spec: {
        canvas: { width: 1024, height: 1280 },
        brand: BRAND,
        elements: [],
        output: { format: 'jpeg' as const },
      },
      boxes: [{ id: 'headline', kind: 'headline' as const, x: 0, y: 0, width: 10, height: 10 }],
    })),
  };

  const assets = {
    upload: jest.fn(async () => {
      calls.push('assets.upload');
      return { storageKey: 'brands/b/renders/new.jpg', bucket: 'bucket', kind: 'AI_IMAGE' };
    }),
    recordUploaded: jest.fn(async () => {
      calls.push('assets.record');
    }),
    deleteObjects: jest.fn(async () => {
      calls.push('assets.deleteObjects');
    }),
  };

  const analytics = { recordTrace: jest.fn(async () => undefined) };

  const qualityAgent = {
    name: 'QualityAgent',
    run: jest.fn(async () => {
      calls.push('agent.quality');
      const result = qaQueue.length > 1 ? qaQueue.shift()! : qaQueue[0];
      return {
        output: result,
        meta: { agent: 'QualityAgent', provider: 'stub', model: 'stub', latencyMs: 1 },
      };
    }),
  };

  const carouselPlan = {
    design: {
      theme: 'th',
      visualStyle: 'vs',
      colorPalette: ['#101418'],
      typography: { headlineWeight: 800, headlineCase: 'upper' as const, bodyWeight: 400 },
      layoutSystem: 'ls',
      backgroundStyle: 'bs',
    },
    slides: [
      { number: 1, purpose: 'hook', headline: 'ONE', body: 'b', visualPrompt: 'p, no text' },
      { number: 2, purpose: 'solution', headline: 'TWO', body: 'b', visualPrompt: 'p, no text' },
      { number: 3, purpose: 'cta', headline: 'THREE', body: 'b', visualPrompt: 'p, no text' },
    ],
  };

  const strategyAgent = { name: 'StrategyAgent', run: track('agent.strategy', STRATEGY) };
  const copywriterAgent = { name: 'CopywriterAgent', run: track('agent.copywriter', COPY) };
  const hashtagAgent = { name: 'HashtagAgent', run: track('agent.hashtag', ['#audio']) };
  const visualAgent = { name: 'VisualAgent', run: track('agent.visual', VISUAL) };
  const carouselAgent = { name: 'CarouselAgent', run: track('agent.carousel', carouselPlan) };
  const videoPlanAgent = {
    name: 'VideoPlanAgent',
    run: track('agent.videoPlan', {
      title: 'T',
      premise: 'p',
      durationSeconds: 30,
      hook: 'h',
      scenes: [{ number: 1, durationSeconds: 30, shot: 's', onScreenText: 'o', voiceover: 'v' }],
      soundDirection: 'sd',
      thumbnailConcept: 'tc',
      cta: 'See the details',
    }),
  };

  const configService = {
    getOrThrow: () => ({
      generation: { qaMaxAttempts: 2, carouselMaxSlides: 8, embeddingDimensions: 1536 },
    }),
  };

  const orchestrator = new OrchestratorAgent(
    prisma as never,
    memory as never,
    creativeMemory as never,
    strategyAgent as never,
    copywriterAgent as never,
    hashtagAgent as never,
    visualAgent as never,
    carouselAgent as never,
    videoPlanAgent as never,
    qualityAgent as never,
    imageGeneration as never,
    renderer as never,
    layout as never,
    assets as never,
    analytics as never,
    configService as never,
  );

  return {
    orchestrator,
    calls,
    prisma,
    imageGeneration,
    renderer,
    visualAgent,
    carouselAgent,
    videoPlanAgent,
    qualityAgent,
    assets,
    creativeMemory,
    layout,
  };
}

const INPUT = { contentId: 'content-1', requestId: 'req-1' };

describe('OrchestratorAgent', () => {
  describe('text-only flow', () => {
    it('runs strategy, copy, hashtags, and QA — and no visual work at all', async () => {
      const h = buildHarness({
        contentType: ContentType.TEXT,
        platform: Platform.LINKEDIN,
      });

      const result = await h.orchestrator.execute(INPUT);

      expect(result.status).toBe(ContentStatus.COMPLETED);
      expect(h.calls).toEqual([
        'memory.recall',
        'memory.priors',
        'agent.strategy',
        'agent.copywriter',
        'agent.hashtag',
        'agent.quality',
        'memory.record',
      ]);

      // §25: a text post must never call the visual agent or the image tools.
      expect(h.visualAgent.run).not.toHaveBeenCalled();
      expect(h.imageGeneration.generate).not.toHaveBeenCalled();
      expect(h.renderer.render).not.toHaveBeenCalled();
      expect(h.assets.upload).not.toHaveBeenCalled();
    });
  });

  describe('image post flow', () => {
    it('runs the visual agent, generates a scene, then renders text over it', async () => {
      const h = buildHarness({ contentType: ContentType.IMAGE_POST });

      await h.orchestrator.execute(INPUT);

      expect(h.calls).toEqual([
        'memory.recall',
        'memory.priors',
        'agent.strategy',
        'agent.copywriter',
        'agent.hashtag',
        'agent.visual',
        'tool.imageGeneration',
        'tool.renderer',
        'agent.quality',
        'assets.upload',
        'assets.upload',
        'assets.record',
        'memory.record',
      ]);
    });

    it('generates the scene before rendering, never the reverse', async () => {
      const h = buildHarness({ contentType: ContentType.IMAGE_POST });

      await h.orchestrator.execute(INPUT);

      expect(h.calls.indexOf('tool.imageGeneration')).toBeLessThan(
        h.calls.indexOf('tool.renderer'),
      );
    });

    it('stores both the AI scene and the final render', async () => {
      const h = buildHarness({ contentType: ContentType.IMAGE_POST });

      await h.orchestrator.execute(INPUT);

      expect(h.assets.upload).toHaveBeenCalledTimes(2);
      const kinds = (
        h.assets.upload.mock.calls as unknown as Array<[{ kind: string }]>
      ).map((call) => call[0].kind);
      expect(kinds).toContain('AI_IMAGE');
      expect(kinds).toContain('RENDERED_IMAGE');
    });

    it('uploads every object before opening the write transaction', async () => {
      const h = buildHarness({ contentType: ContentType.IMAGE_POST });

      await h.orchestrator.execute(INPUT);

      // A COMPLETED row must never become visible before its bytes exist, so
      // the uploads have to finish before the transaction that flips the status.
      const lastUpload = h.calls.lastIndexOf('assets.upload');
      expect(lastUpload).toBeGreaterThan(-1);
      expect(h.prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(h.calls.indexOf('assets.record')).toBeGreaterThan(lastUpload);
    });

    it('reclaims the objects the previous generation left behind', async () => {
      const h = buildHarness({
        contentType: ContentType.IMAGE_POST,
        supersededKeys: ['brands/b/renders/old.jpg'],
      });

      await h.orchestrator.execute(INPUT);

      // Deleting a Creative cascades its asset rows away, so the keys are read
      // before the delete and the objects removed after the commit.
      expect(h.assets.deleteObjects).toHaveBeenCalledWith([
        'brands/b/renders/old.jpg',
      ]);
      expect(h.calls.indexOf('assets.deleteObjects')).toBeGreaterThan(
        h.calls.indexOf('assets.record'),
      );
    });
  });

  describe('carousel flow', () => {
    it('plans the deck once, then generates and renders every slide', async () => {
      const h = buildHarness({ contentType: ContentType.CAROUSEL });

      await h.orchestrator.execute(INPUT);

      expect(h.carouselAgent.run).toHaveBeenCalledTimes(1);
      // Three slides, each generated and rendered.
      expect(h.imageGeneration.generate).toHaveBeenCalledTimes(3);
      expect(h.renderer.render).toHaveBeenCalledTimes(3);
      expect(h.visualAgent.run).not.toHaveBeenCalled();
      // Two assets per slide: the scene and the render.
      expect(h.assets.upload).toHaveBeenCalledTimes(6);
    });

    it('folds the shared design system into every slide prompt', async () => {
      const h = buildHarness({ contentType: ContentType.CAROUSEL });

      await h.orchestrator.execute(INPUT);

      const prompts = (
        h.imageGeneration.generate.mock.calls as unknown as Array<[{ prompt: string }]>
      ).map((call) => call[0].prompt);
      expect(prompts).toHaveLength(3);
      for (const prompt of prompts) {
        expect(prompt).toContain('vs'); // visualStyle
        expect(prompt).toContain('bs'); // backgroundStyle
      }
    });
  });

  describe('video flow', () => {
    it('returns a plan and generates no imagery', async () => {
      const h = buildHarness({
        contentType: ContentType.VIDEO,
        platform: Platform.TIKTOK,
      });

      await h.orchestrator.execute(INPUT);

      expect(h.videoPlanAgent.run).toHaveBeenCalledTimes(1);
      expect(h.imageGeneration.generate).not.toHaveBeenCalled();
      expect(h.renderer.render).not.toHaveBeenCalled();
    });
  });

  describe('QA retry behaviour', () => {
    it('retries after a rejection and succeeds on the second attempt', async () => {
      const rejection: QaResult = {
        passed: false,
        issues: [{ severity: 'critical', category: 'copy', message: 'weak hook' }],
        warnings: [],
      };
      const h = buildHarness({
        contentType: ContentType.TEXT,
        platform: Platform.LINKEDIN,
        qaResults: [rejection, PASSING_QA],
      });

      const result = await h.orchestrator.execute(INPUT);

      expect(result.attempts).toBe(2);
      expect(h.qualityAgent.run).toHaveBeenCalledTimes(2);
      expect(result.status).toBe(ContentStatus.COMPLETED);
    });

    it('stops at the configured attempt limit instead of retrying forever', async () => {
      const rejection: QaResult = {
        passed: false,
        issues: [{ severity: 'critical', category: 'claims', message: 'unsupported claim' }],
        warnings: [],
      };
      const h = buildHarness({
        contentType: ContentType.TEXT,
        platform: Platform.LINKEDIN,
        qaResults: [rejection],
      });

      await expect(h.orchestrator.execute(INPUT)).rejects.toBeInstanceOf(
        GenerationQualityError,
      );

      // qaMaxAttempts is 2 in this harness.
      expect(h.qualityAgent.run).toHaveBeenCalledTimes(2);
    });

    it('marks the content failed when the retry budget is exhausted', async () => {
      const rejection: QaResult = {
        passed: false,
        issues: [{ severity: 'critical', category: 'brand', message: 'off voice' }],
        warnings: [],
      };
      const h = buildHarness({
        contentType: ContentType.TEXT,
        platform: Platform.LINKEDIN,
        qaResults: [rejection],
      });

      await h.orchestrator.execute(INPUT).catch(() => undefined);

      const statuses = (
        h.prisma.content.update.mock.calls as unknown as Array<
          [{ data: { status?: string } }]
        >
      ).map((call) => call[0].data.status);
      expect(statuses).toContain(ContentStatus.FAILED);
    });

    it('reuses the generated imagery when only the copy was rejected', async () => {
      const copyProblem: QaResult = {
        passed: false,
        issues: [{ severity: 'critical', category: 'copy', message: 'weak hook' }],
        warnings: [],
      };
      const h = buildHarness({
        contentType: ContentType.IMAGE_POST,
        qaResults: [copyProblem, PASSING_QA],
      });

      await h.orchestrator.execute(INPUT);

      // Two QA passes, but the expensive image call happens only once.
      expect(h.qualityAgent.run).toHaveBeenCalledTimes(2);
      expect(h.imageGeneration.generate).toHaveBeenCalledTimes(1);
    });

    it('redraws the text layer even when the scene is reused', async () => {
      const copyProblem: QaResult = {
        passed: false,
        issues: [{ severity: 'critical', category: 'copy', message: 'weak hook' }],
        warnings: [],
      };
      const h = buildHarness({
        contentType: ContentType.IMAGE_POST,
        qaResults: [copyProblem, PASSING_QA],
      });

      await h.orchestrator.execute(INPUT);

      // The headline, subtitle and CTA are burned into the render, so reusing
      // attempt 1's pixels would publish the copy QA just rejected. Only the
      // scene carries over; the render is redone against the new copy.
      expect(h.imageGeneration.generate).toHaveBeenCalledTimes(1);
      expect(h.renderer.render).toHaveBeenCalledTimes(2);
      expect(h.layout.compose).toHaveBeenCalledTimes(2);
    });

    it('regenerates the imagery when the image itself was the problem', async () => {
      const imageProblem: QaResult = {
        passed: false,
        issues: [
          { severity: 'critical', category: 'image', message: 'headline overlaps CTA' },
        ],
        warnings: [],
      };
      const h = buildHarness({
        contentType: ContentType.IMAGE_POST,
        qaResults: [imageProblem, PASSING_QA],
      });

      await h.orchestrator.execute(INPUT);

      expect(h.imageGeneration.generate).toHaveBeenCalledTimes(2);
    });
  });

  describe('validation', () => {
    it('refuses a content type the platform does not support', async () => {
      const h = buildHarness({
        contentType: ContentType.CAROUSEL,
        platform: Platform.YOUTUBE,
      });

      await expect(h.orchestrator.execute(INPUT)).rejects.toThrow(
        /does not support/i,
      );
    });
  });
});
