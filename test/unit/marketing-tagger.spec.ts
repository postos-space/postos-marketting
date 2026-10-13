import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { AnthropicProvider, acceptsEffort } from '../../src/ai/providers/anthropic.provider.js';
import { mockTaggerFixture } from '../../src/ai/providers/mock-marketing.fixtures.js';
import { UpstreamUnavailableError } from '../../src/common/errors/app.errors.js';
import { validateEnv } from '../../src/config/env.validation.js';
import { TaggingFailedError } from '../../src/marketing-loop/agents/post-tagger.service.js';
import {
  STRATEGIST_SCHEMA_NAME,
  TAGGER_SCHEMA_NAME,
  TaggerOutputSchema,
  WRITER_SCHEMA_NAME,
} from '../../src/marketing-loop/marketing.schemas.js';
import { TAGGER_SYSTEM_PROMPT, clipCaption } from '../../src/marketing-loop/prompts/tagger.prompt.js';
import { captionWordCount, isShortCaption } from '../../src/marketing-loop/tagging.pure.js';
import { createMarketingHarness, TAGGING_MODEL, type MarketingHarness } from '../support/marketing-harness.js';
import { fakeMedia } from '../support/marketing-fakes.js';

/** Scout v2 §4 Step 4: the tagger on AI_TAGGING_MODEL. */

Logger.overrideLogger(false);

const caption = (index: number) =>
  `Post ${index}: three brewing tips for a calmer morning routine, and the grinder setting we use. Tell us yours below.`;

function setup(seed: Parameters<MarketingHarness['seedBrand']>[0] = {}) {
  const h = createMarketingHarness();
  const { brand } = h.seedBrand({ competitors: [], hashtags: [], ...seed });
  const load = () => h.services.brands.load(brand.id);
  const taggerCalls = () => h.ai.callsFor(TAGGER_SCHEMA_NAME);
  return { h, brand, load, taggerCalls };
}

/** The P-ids a tagger prompt sent, in order. */
const sentIds = (prompt: string) => [...prompt.matchAll(/<post id="(P\d+)"/g)].map((match) => match[1]);

describe('PostTaggerService', () => {
  it('makes one structured call per batch of up to 25 captions, on AI_TAGGING_MODEL', async () => {
    const { h, load, taggerCalls } = setup();
    const items = Array.from({ length: 30 }, (_, i) => ({ mediaId: `m${i}`, text: caption(i) }));

    const tags = await h.services.tagger.tagMany(await load(), items);

    expect(tags).toHaveLength(30);
    expect(taggerCalls().map((call) => sentIds(call.prompt).length)).toEqual([25, 5]);
    for (const call of taggerCalls()) {
      expect(call.model).toBe(TAGGING_MODEL);
      expect(call.system).toBe(TAGGER_SYSTEM_PROMPT);
      // The brand's pillars, plus "other".
      expect(call.prompt).toContain('- brewing tips\n- behind the scenes\n- origin stories\n- other (none of the above)');
    }
    expect(tags[0]).toEqual({
      format: 'single_image',
      // The offline fixture reads the number in "Post 0: three…" as a stat hook.
      hook_type: 'stat',
      cta_type: 'comment',
      topic_pillar: 'brewing tips',
      relevance: 0.9,
      relevanceUnknown: false,
    });
  });

  it('a known format wins over the model’s, and reaches the prompt', async () => {
    const { h, load, taggerCalls } = setup();
    h.ai.handlers[TAGGER_SCHEMA_NAME] = ({ prompt }) => ({
      items: (mockTaggerFixture(prompt) as { items: object[] }).items.map((item) => ({ ...item, format: 'text' })),
    });

    const [tags] = await h.services.tagger.tagMany(await load(), [{ text: caption(1), format: 'reel' }]);

    expect(taggerCalls()[0].prompt).toContain('<post id="P1" known_format="reel">');
    expect(tags.format).toBe('reel');
  });

  it('retries only the invalid items once as a mini-batch', async () => {
    const { h, load, taggerCalls } = setup();
    let call = 0;
    h.ai.handlers[TAGGER_SCHEMA_NAME] = ({ prompt }) => {
      call++;
      const items = (mockTaggerFixture(prompt) as { items: Array<Record<string, unknown>> }).items;
      if (call > 1) return { items };
      // P2 names a pillar the brand does not have, P3 is out of range, P4 is missing.
      return {
        items: items
          .filter((item) => item.id !== 'P4')
          .map((item) =>
            item.id === 'P2' ? { ...item, topic_pillar: 'memes' } : item.id === 'P3' ? { ...item, relevance: 1.4 } : item,
          ),
      };
    };

    const tags = await h.services.tagger.tagMany(
      await load(),
      Array.from({ length: 5 }, (_, i) => ({ mediaId: `m${i}`, text: caption(i) })),
    );

    expect(taggerCalls().map((entry) => sentIds(entry.prompt))).toEqual([
      ['P1', 'P2', 'P3', 'P4', 'P5'],
      ['P1', 'P2', 'P3'],
    ]);
    // The mini-batch carried the three invalid posts, in order.
    expect(taggerCalls()[1].prompt).toContain(caption(1));
    expect(taggerCalls()[1].prompt).toContain(caption(3));
    expect(tags.every((tag) => tag.topic_pillar === 'brewing tips' && tag.relevance === 0.9)).toBe(true);
  });

  it('an item still invalid after its retry becomes other / relevance 0.5, and is not cached', async () => {
    const { h, load } = setup();
    h.ai.handlers[TAGGER_SCHEMA_NAME] = ({ prompt }) => ({
      items: (mockTaggerFixture(prompt) as { items: Array<Record<string, unknown>> }).items.map((item) =>
        item.id === 'P1' ? { ...item, topic_pillar: 'memes' } : item,
      ),
    });

    const [first, second] = await h.services.tagger.tagMany(await load(), [
      { mediaId: 'bad', text: caption(1) },
      { mediaId: 'good', text: caption(2) },
    ]);

    expect(first).toEqual({
      format: 'single_image',
      hook_type: 'story',
      cta_type: 'none',
      topic_pillar: 'other',
      relevance: 0.5,
      relevanceUnknown: false,
    });
    expect(second.topic_pillar).toBe('brewing tips');
    expect(h.db.table('tagCache').map((row) => row.mediaId)).toEqual(['good']);
  });

  it('retries a failed call once, then fails with TaggingFailedError', async () => {
    const { h, load, taggerCalls } = setup();
    let failures = 1;
    h.ai.handlers[TAGGER_SCHEMA_NAME] = ({ prompt }) =>
      failures-- > 0 ? new UpstreamUnavailableError('anthropic') : mockTaggerFixture(prompt);
    await expect(h.services.tagger.tagMany(await load(), [{ text: caption(1) }])).resolves.toHaveLength(1);
    expect(taggerCalls()).toHaveLength(2);

    h.ai.handlers[TAGGER_SCHEMA_NAME] = () => new UpstreamUnavailableError('anthropic');
    await expect(h.services.tagger.tagMany(await load(), [{ text: caption(2) }])).rejects.toBeInstanceOf(
      TaggingFailedError,
    );
    expect(taggerCalls()).toHaveLength(4);
  });

  it('never sends a caption under 5 words (emoji, @handles and #tags removed): relevance 0.5, unknown', async () => {
    const { h, load, taggerCalls } = setup();
    expect(captionWordCount('🔥🔥 so good @rival.roasters #coffee #latteart')).toBe(2);
    expect(isShortCaption('🔥🔥 so good @rival.roasters #coffee #latteart')).toBe(true);
    expect(isShortCaption('')).toBe(true);
    expect(isShortCaption('Five words make it through')).toBe(false);

    const tags = await h.services.tagger.tagMany(await load(), [
      { mediaId: 'short', text: '🔥🔥 so good @rival.roasters #coffee', format: 'reel' },
      { mediaId: 'empty', text: '' },
      { mediaId: 'long', text: 'Five words make it through' },
    ]);

    expect(tags[0]).toEqual({
      format: 'reel',
      hook_type: 'story',
      cta_type: 'none',
      topic_pillar: 'other',
      relevance: 0.5,
      relevanceUnknown: true,
    });
    expect(tags[1]).toMatchObject({ relevance: 0.5, relevanceUnknown: true });
    expect(taggerCalls()).toHaveLength(1);
    expect(sentIds(taggerCalls()[0].prompt)).toEqual(['P1']);
    expect(taggerCalls()[0].prompt).toContain('Five words make it through');
    expect(taggerCalls()[0].prompt).not.toContain('so good');
  });

  it('reads the tag cache before tagging and writes it after: a second run only tags new media', async () => {
    const { h, load, taggerCalls } = setup();
    const brand = await load();
    await h.services.tagger.tagMany(brand, [
      { mediaId: 'm1', text: caption(1) },
      { mediaId: 'm2', text: caption(2) },
    ]);
    expect(taggerCalls()).toHaveLength(1);

    const again = await h.services.tagger.tagMany(brand, [
      { mediaId: 'm1', text: caption(1) },
      { mediaId: 'm2', text: caption(2) },
      { mediaId: 'm3', text: caption(3) },
    ]);

    expect(taggerCalls()).toHaveLength(2);
    expect(sentIds(taggerCalls()[1].prompt)).toEqual(['P1']);
    expect(taggerCalls()[1].prompt).toContain(caption(3));
    expect(again.map((tag) => tag.topic_pillar)).toEqual(['brewing tips', 'brewing tips', 'brewing tips']);
    // Derived labels only, never the caption.
    expect(h.db.table('tagCache')).toHaveLength(3);
    expect(JSON.stringify(h.db.table('tagCache'))).not.toContain('grinder');
    expect(Object.keys(h.db.table('tagCache')[0].labels).sort()).toEqual(['cta_type', 'format', 'hook_type', 'topic_pillar']);
  });

  it('a pillar change invalidates the cache: the new pillar set is tagged afresh', async () => {
    const { h, brand, load, taggerCalls } = setup();
    await h.services.tagger.tagMany(await load(), [{ mediaId: 'm1', text: caption(1) }]);
    await h.services.brands.update(brand.id, { pillars: ['espresso', 'brewing tips'] });

    const [tags] = await h.services.tagger.tagMany(await load(), [{ mediaId: 'm1', text: caption(1) }]);

    expect(taggerCalls()).toHaveLength(2);
    expect(taggerCalls()[1].prompt).toContain('- espresso\n- brewing tips\n- other');
    expect(tags.topic_pillar).toBe('brewing tips');
    expect(h.db.table('tagCache').map((row) => row.pillarSetVersion).sort()).toEqual([1, 2]);
  });
});

describe('the Scout with the tagger', () => {
  it('drops an off-pillar outlier under 0.3 relevance and keeps the rest', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand({ competitors: ['rival.roasters'], hashtags: [] });
    // fakeMedia's viral posts are 1, 4 and 9.
    const verdicts: Record<string, { topic_pillar: string; relevance: number }> = {
      'story 1:': { topic_pillar: 'other', relevance: 0.2 },
      'story 4:': { topic_pillar: 'other', relevance: 0.35 },
      'story 9:': { topic_pillar: 'brewing tips', relevance: 0.1 },
    };
    h.ai.handlers[TAGGER_SCHEMA_NAME] = ({ prompt }) => ({
      items: (mockTaggerFixture(prompt) as { items: Array<Record<string, unknown>> }).items.map((item) => {
        const post = prompt.split(`<post id="${String(item.id)}"`)[1] ?? '';
        const key = Object.keys(verdicts).find((needle) => post.slice(0, 200).includes(needle));
        return key ? { ...item, ...verdicts[key] } : item;
      }),
    });

    await h.services.scout.run(await h.services.brands.load(brand.id), { reuseWithinMs: 0 });

    expect(h.db.table('trendSignal').map((row) => row.mediaId).sort()).toEqual(['rival.roasters-4', 'rival.roasters-9']);
    // Only the three outliers were sent to the tagger, in one batch.
    expect(h.ai.callsFor(TAGGER_SCHEMA_NAME)).toHaveLength(1);
    expect(sentIds(h.ai.callsFor(TAGGER_SCHEMA_NAME)[0].prompt)).toEqual(['P1', 'P2', 'P3']);
  });

  it('a whole-call failure twice fails the Scout stage, for the failure table to handle', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand({ competitors: ['rival.roasters'], hashtags: [] });
    h.ai.handlers[TAGGER_SCHEMA_NAME] = () => new UpstreamUnavailableError('anthropic');

    const result = await h.services.scout.run(await h.services.brands.load(brand.id), { reuseWithinMs: 0 });

    expect(result).toEqual({ status: 'failed', error: expect.stringMatching(/Tagging failed twice/) });
    expect(h.db.table('trendSignal')).toHaveLength(0);
  });
});

describe('model selection', () => {
  it('AI_TAGGING_MODEL defaults to Claude Haiku 4.5 and is read from the env', () => {
    const base = { DATABASE_URL: 'postgres://x', R2_ENDPOINT: 'http://s3', R2_BUCKET: 'b', JWT_SECRET: 'x'.repeat(32) };
    expect(validateEnv(base).AI_TAGGING_MODEL).toBe('claude-haiku-4-5-20251001');
    expect(validateEnv({ ...base, AI_TAGGING_MODEL: 'claude-sonnet-5-5' }).AI_TAGGING_MODEL).toBe('claude-sonnet-5-5');
  });

  it('only tagging uses AI_TAGGING_MODEL; the Strategist and Writer keep AI_MODEL, and AgentRun.model records which ran', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand({ competitors: ['rival.roasters'], hashtags: [] });
    h.postAgent.publishUserPost({ text: 'Three brewing tips we wish we knew sooner. Which one do you use?', publishedAt: h.clock.now() });
    h.clock.advanceHours(25);
    await h.run({ type: 'MARKETING_WATCH', brandId: brand.id });
    expect((await h.drain()).errors).toEqual([]);

    expect(h.ai.callsFor(TAGGER_SCHEMA_NAME).length).toBeGreaterThan(0);
    expect(h.ai.callsFor(TAGGER_SCHEMA_NAME).every((call) => call.model === TAGGING_MODEL)).toBe(true);
    for (const schema of [STRATEGIST_SCHEMA_NAME, WRITER_SCHEMA_NAME]) {
      expect(h.ai.callsFor(schema).length).toBeGreaterThan(0);
      expect(h.ai.callsFor(schema).every((call) => call.model === undefined)).toBe(true);
    }
    const modelOf = (type: string) => h.db.table('agentRun').find((run) => run.agentType === type)?.model;
    expect(modelOf('marketing.scout')).toBe(TAGGING_MODEL);
    expect(modelOf('marketing.analyst')).toBe(TAGGING_MODEL);
    expect(modelOf('marketing.strategist')).toBe('fake-model');
    expect(modelOf('marketing.writer')).toBe('fake-model');
  });

  it('the Anthropic provider sends the call’s own model, and no effort to a model that rejects it', async () => {
    const parse = jest.fn(async (_body: Record<string, any>) => ({
      parsed_output: { items: [] },
      model: 'claude-haiku-4-5-20251001',
      stop_reason: 'end_turn',
      stop_details: null,
      usage: { input_tokens: 10, output_tokens: 2 },
    }));
    const provider = new AnthropicProvider(
      { apiKey: 'k', model: 'claude-opus-5', maxTokens: 16_000, effort: 'high', timeoutMs: 1000, maxRetries: 0 },
      { messages: { parse } } as never,
    );

    await provider.generateObject({ model: TAGGING_MODEL, prompt: 'p', schema: TaggerOutputSchema, schemaName: 'x', effort: 'low' });
    await provider.generateObject({ prompt: 'p', schema: TaggerOutputSchema, schemaName: 'x' });

    const [tagging, strategist] = parse.mock.calls.map(([body]) => body);
    expect(tagging.model).toBe('claude-haiku-4-5-20251001');
    expect(tagging.output_config).not.toHaveProperty('effort');
    expect(tagging.output_config).toHaveProperty('format');
    expect(strategist.model).toBe('claude-opus-5');
    expect(strategist.output_config.effort).toBe('high');
  });

  it('knows which models take the effort parameter', () => {
    for (const model of ['claude-haiku-4-5-20251001', 'claude-haiku-4-5', 'claude-sonnet-4-5-20250929', 'claude-opus-4-1-20250805', 'claude-3-5-haiku-20241022']) {
      expect(acceptsEffort(model)).toBe(false);
    }
    for (const model of ['claude-opus-5', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-opus-4-5-20251101', 'claude-sonnet-4-6']) {
      expect(acceptsEffort(model)).toBe(true);
    }
  });
});

describe('tagger prompt', () => {
  it('cuts a long caption to its opening and its close', () => {
    const long = `${'a'.repeat(900)} MIDDLE ${'z'.repeat(400)}`;
    const clipped = clipCaption(long, 1000);
    expect(clipped.length).toBeLessThanOrEqual(1003);
    expect(clipped.startsWith('a'.repeat(750))).toBe(true);
    expect(clipped.endsWith('z'.repeat(250))).toBe(true);
    expect(clipped).not.toContain('MIDDLE');
  });

  it('carries no competitor handle or link beyond the caption text itself', async () => {
    const { h, load, taggerCalls } = setup();
    const media = fakeMedia(2, { prefix: 'secret.rival', now: h.clock.now() });
    await h.services.tagger.tagMany(await load(), media.map((item) => ({ mediaId: item.id, text: item.caption })));
    expect(taggerCalls()[0].prompt).not.toContain('instagram.com/p/');
    expect(taggerCalls()[0].prompt).not.toContain('secret.rival-0');
  });
});
