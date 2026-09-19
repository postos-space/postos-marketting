import { jest } from '@jest/globals';
import { ContentType, Objective, Platform } from '@prisma/client';
import { QualityAgent } from '../../src/agents/quality/quality.agent.js';
import { PromptContextBuilder } from '../../src/agents/prompt-context.builder.js';
import { getPlatformProfile } from '../../src/config/platform.config.js';
import type { GenerationContext } from '../../src/agents/agent.types.js';
import type { QaSubject } from '../../src/agents/quality/quality.agent.js';

/**
 * The deterministic half of QA. These rules are what make "no unsupported
 * claims" and "no overlapping text" enforceable rather than aspirational, so
 * they are tested directly rather than through the model pass.
 */

const agent = new QualityAgent({} as never, new PromptContextBuilder());

function contextFor(overrides: Partial<GenerationContext> = {}): GenerationContext {
  const platform = overrides.platform ?? Platform.INSTAGRAM;
  return {
    requestId: 'req',
    brand: {
      id: 'b1',
      name: 'Northwind Audio',
      bannedWords: ['game-changer'],
      bannedTopics: ['competitor teardowns'],
      valueProps: [],
      keywords: [],
      guidelines: [],
      voice: null,
      tone: null,
      targetAudience: null,
      primaryColor: '#000000',
      secondaryColor: '#FFFFFF',
      accentColor: '#FF0000',
      fontFamily: 'Inter',
    } as never,
    product: {
      id: 'p1',
      name: 'Drift Pro',
      tagline: null,
      description: 'Wireless earbuds',
      features: ['Bluetooth 5.3'],
      benefits: [],
      specs: { battery: '9 hours per charge' },
      price: null,
      priceNote: null,
      currency: null,
      proofPoints: [],
    } as never,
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

function subjectFor(overrides: Partial<QaSubject> = {}): QaSubject {
  return {
    strategy: {
      angle: 'a',
      hook: 'h',
      keyMessage: 'k',
      tone: 't',
      audience: 'aud',
      cta: 'See the details',
      visualDirection: 'v',
    },
    copy: {
      hook: 'The part nobody mentions',
      headline: 'BUILT TO KEEP',
      body: 'A short explanation of the design choice behind the battery module.',
      caption:
        'The part nobody mentions: the battery is the part that fails first, so we made it the part you can replace. Tell us what you would fix on your current pair.',
      cta: 'See the details',
    },
    hashtags: ['#audio', '#earbuds', '#repairable', '#design', '#commute', '#tech', '#gear', '#everyday'],
    ...overrides,
  };
}

const messages = (findings: { message: string }[]) => findings.map((f) => f.message);

describe('QualityAgent rule checks', () => {
  it('passes clean, on-brand copy', () => {
    const result = agent.runRuleChecks(contextFor(), subjectFor());
    expect(result.issues).toEqual([]);
    expect(result.passed).toBe(true);
  });

  describe('brand guardrails', () => {
    it('blocks a forbidden word anywhere in the copy', () => {
      const result = agent.runRuleChecks(
        contextFor(),
        subjectFor({
          copy: { ...subjectFor().copy, body: 'This is a game-changer for commuters.' },
        }),
      );

      expect(result.passed).toBe(false);
      expect(messages(result.issues).join(' ')).toMatch(/game-changer/);
    });

    it('blocks a forbidden topic', () => {
      const result = agent.runRuleChecks(
        contextFor(),
        subjectFor({
          copy: {
            ...subjectFor().copy,
            caption: 'Unlike our competitor teardowns, this one lasts.',
          },
        }),
      );

      expect(result.passed).toBe(false);
      expect(messages(result.issues).join(' ')).toMatch(/competitor teardowns/);
    });

    it('does not false-positive on a word that merely contains a banned term', () => {
      const result = agent.runRuleChecks(
        contextFor({
          brand: { ...contextFor().brand, bannedWords: ['pro'] },
        }),
        subjectFor({
          copy: { ...subjectFor().copy, body: 'Problems with probability are profound.' },
        }),
      );

      expect(messages(result.issues).join(' ')).not.toMatch(/forbidden term/);
    });
  });

  describe('unsupported claims', () => {
    it('blocks a price that is not in the approved facts', () => {
      const result = agent.runRuleChecks(
        contextFor(),
        subjectFor({
          copy: { ...subjectFor().copy, body: 'Yours for just $99 today.' },
        }),
      );

      expect(result.passed).toBe(false);
      expect(messages(result.issues).join(' ')).toMatch(/\$99/);
    });

    it('blocks an invented percentage', () => {
      const result = agent.runRuleChecks(
        contextFor(),
        subjectFor({
          copy: { ...subjectFor().copy, body: '73% of listeners agree.' },
        }),
      );

      expect(result.passed).toBe(false);
      expect(messages(result.issues).join(' ')).toMatch(/73%/);
    });

    it('allows a quantity that appears in the product specs', () => {
      const result = agent.runRuleChecks(
        contextFor(),
        subjectFor({
          copy: { ...subjectFor().copy, body: 'Nine hours per charge, or 9 hours if you prefer digits.' },
        }),
      );

      expect(messages(result.issues).join(' ')).not.toMatch(/not supported/);
    });

    it('blocks a superlative with no matching proof point', () => {
      const result = agent.runRuleChecks(
        contextFor(),
        subjectFor({
          copy: { ...subjectFor().copy, headline: 'THE BEST EARBUDS' },
        }),
      );

      expect(result.passed).toBe(false);
      expect(messages(result.issues).join(' ')).toMatch(/unsupported claim/i);
    });

    it('allows a superlative that a verified proof point supports', () => {
      const context = contextFor();
      const result = agent.runRuleChecks(
        contextFor({
          product: {
            ...context.product,
            proofPoints: ['Award-winning design, Red Dot 2025'],
          } as never,
        }),
        subjectFor({
          copy: { ...subjectFor().copy, headline: 'AWARD-WINNING DESIGN' },
        }),
      );

      expect(messages(result.issues).join(' ')).not.toMatch(/unsupported claim/i);
    });
  });

  describe('platform rules', () => {
    it('blocks a caption over the platform hard limit', () => {
      const result = agent.runRuleChecks(
        contextFor({ platform: Platform.X, platformProfile: getPlatformProfile(Platform.X) }),
        subjectFor({ copy: { ...subjectFor().copy, caption: 'x'.repeat(300) }, hashtags: [] }),
      );

      expect(result.passed).toBe(false);
      expect(messages(result.issues).join(' ')).toMatch(/over the X limit/);
    });

    it('blocks too many hashtags for the platform', () => {
      const result = agent.runRuleChecks(
        contextFor({
          platform: Platform.LINKEDIN,
          platformProfile: getPlatformProfile(Platform.LINKEDIN),
        }),
        subjectFor({
          hashtags: Array.from({ length: 12 }, (_, i) => `#tag${i}`),
        }),
      );

      expect(result.passed).toBe(false);
      expect(messages(result.issues).join(' ')).toMatch(/exceeds/);
    });

    it('blocks malformed hashtags', () => {
      const result = agent.runRuleChecks(
        contextFor(),
        subjectFor({ hashtags: ['#good', 'missing-hash', '#has space'] }),
      );

      expect(result.passed).toBe(false);
      expect(messages(result.issues).join(' ')).toMatch(/malformed/i);
    });

    it('warns rather than blocks when the caption is merely long for the platform', () => {
      const result = agent.runRuleChecks(
        contextFor(),
        subjectFor({ copy: { ...subjectFor().copy, caption: 'word '.repeat(200) } }),
      );

      expect(result.passed).toBe(true);
      expect(messages(result.warnings).join(' ')).toMatch(/performs better/);
    });
  });

  describe('copy hygiene', () => {
    it('blocks assistant meta-commentary', () => {
      const result = agent.runRuleChecks(
        contextFor(),
        subjectFor({
          copy: { ...subjectFor().copy, body: 'As an AI language model, I cannot help.' },
        }),
      );

      expect(result.passed).toBe(false);
      expect(messages(result.issues).join(' ')).toMatch(/meta-commentary/);
    });

    it('blocks leftover placeholder text', () => {
      const result = agent.runRuleChecks(
        contextFor(),
        subjectFor({
          copy: { ...subjectFor().copy, body: '[insert benefit here]' },
        }),
      );

      expect(result.passed).toBe(false);
      expect(messages(result.issues).join(' ')).toMatch(/placeholder/);
    });
  });

  describe('image checks', () => {
    const image = {
      width: 1024,
      height: 1280,
      expectedWidth: 1024,
      expectedHeight: 1280,
      boxes: [
        { id: 'headline', kind: 'headline' as const, x: 70, y: 200, width: 880, height: 200 },
        { id: 'cta', kind: 'cta' as const, x: 70, y: 1050, width: 880, height: 90 },
      ],
      hasLogo: true,
      bytes: 250_000,
    };

    it('passes a well-formed render', () => {
      const result = agent.runRuleChecks(contextFor(), subjectFor({ image }));
      expect(result.issues).toEqual([]);
    });

    it('blocks wrong output dimensions', () => {
      const result = agent.runRuleChecks(
        contextFor(),
        subjectFor({ image: { ...image, width: 800, height: 800 } }),
      );

      expect(result.passed).toBe(false);
      expect(messages(result.issues).join(' ')).toMatch(/expected 1024x1280/);
    });

    it('blocks overlapping text blocks', () => {
      const result = agent.runRuleChecks(
        contextFor(),
        subjectFor({
          image: {
            ...image,
            boxes: [
              { id: 'headline', kind: 'headline' as const, x: 70, y: 200, width: 880, height: 400 },
              { id: 'subtitle', kind: 'subtitle' as const, x: 70, y: 500, width: 880, height: 100 },
            ],
          },
        }),
      );

      expect(result.passed).toBe(false);
      expect(messages(result.issues).join(' ')).toMatch(/overlap/);
    });

    it('blocks an element that falls off the canvas', () => {
      const result = agent.runRuleChecks(
        contextFor(),
        subjectFor({
          image: {
            ...image,
            boxes: [
              { id: 'cta', kind: 'cta' as const, x: 70, y: 1250, width: 880, height: 200 },
            ],
          },
        }),
      );

      expect(result.passed).toBe(false);
      expect(messages(result.issues).join(' ')).toMatch(/outside the canvas/);
    });

    it('blocks a suspiciously small render', () => {
      const result = agent.runRuleChecks(
        contextFor(),
        subjectFor({ image: { ...image, bytes: 500 } }),
      );

      expect(result.passed).toBe(false);
      expect(messages(result.issues).join(' ')).toMatch(/failed render/);
    });

    it('warns when the logo is missing rather than blocking', () => {
      const result = agent.runRuleChecks(
        contextFor(),
        subjectFor({ image: { ...image, hasLogo: false } }),
      );

      expect(result.passed).toBe(true);
      expect(messages(result.warnings).join(' ')).toMatch(/logo/);
    });
  });

  it('blocks a carousel with too few slides', () => {
    const result = agent.runRuleChecks(
      contextFor({ contentType: ContentType.CAROUSEL }),
      subjectFor({ slideCount: 1 }),
    );

    expect(result.passed).toBe(false);
    expect(messages(result.issues).join(' ')).toMatch(/at least 2 slides/);
  });

  it('never reports passed:true while critical issues exist', async () => {
    const failing = new QualityAgent(
      {
        generateObject: jest.fn(async () => ({
          // A model claiming success while listing a blocker must not win.
          object: {
            passed: true,
            issues: [{ severity: 'critical', category: 'brand', message: 'off voice' }],
            warnings: [],
          },
          provider: 'stub',
          model: 'stub',
          latencyMs: 1,
        })),
      } as never,
      new PromptContextBuilder(),
    );

    const result = await failing.run(contextFor(), subjectFor());

    expect(result.output.passed).toBe(false);
    expect(result.output.issues.length).toBeGreaterThan(0);
  });

  it('degrades to a warning when the review pass is unavailable', async () => {
    const broken = new QualityAgent(
      {
        generateObject: jest.fn(async () => {
          throw new Error('provider down');
        }),
      } as never,
      new PromptContextBuilder(),
    );

    const result = await broken.run(contextFor(), subjectFor());

    // Hard rules still passed, so the generation is not blocked.
    expect(result.output.passed).toBe(true);
    expect(messages(result.output.warnings).join(' ')).toMatch(/review pass was unavailable/i);
  });
});
