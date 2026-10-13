import { MetaUnavailableError } from '../../src/clients/meta/meta-graph.client.js';
import { StrategistOutputError } from '../../src/marketing-loop/agents/strategist.agent.js';
import { PlanningAbortedError } from '../../src/marketing-loop/jobs/job-errors.js';
import { UpstreamUnavailableError } from '../../src/common/errors/app.errors.js';
import {
  BRAND_CHECK_SCHEMA_NAME,
  STRATEGIST_SCHEMA_NAME,
  TAGGER_SCHEMA_NAME,
  WRITER_SCHEMA_NAME,
} from '../../src/marketing-loop/marketing.schemas.js';
import { mockStrategistFixture, mockTaggerFixture } from '../../src/ai/providers/mock-marketing.fixtures.js';
import { decideStage1 } from '../../src/marketing-loop/stage1.pure.js';
import { PermanentJobError } from '../../src/queues/queue.constants.js';
import { createMarketingHarness, type MarketingHarness } from '../support/marketing-harness.js';

/**
 * Build plan §7.6, row by row. Each row is driven through the real next-post
 * job (Analyst ∥ Scout → Strategist) on fakes, plus the pure decision table.
 */

const DAY = 86_400_000;

async function analyzedPost(h: MarketingHarness, brandId: string) {
  h.postAgent.publishUserPost({ text: 'Our brewing tips post — what do you use?', publishedAt: h.clock.now() });
  h.clock.advanceHours(25);
  await h.jobs.watch.handle({ type: 'MARKETING_WATCH', brandId });
  return h.publisher.ofType('MARKETING_NEXT_POST').at(-1)!.payload;
}

const strategistPrompt = (h: MarketingHarness) => h.ai.callsFor(STRATEGIST_SCHEMA_NAME).at(-1)?.prompt ?? '';
const agentRuns = (h: MarketingHarness, type: string) => h.db.table('agentRun').filter((run) => run.agentType === type);

describe('decideStage1 (the table itself)', () => {
  const ok = { status: 'ok' as const, signals: ['s'], hashtagsSkipped: false, reused: false };
  const analystOk = { status: 'ok' as const, drivers: ['d'], coldStart: false };
  const failed = { status: 'failed' as const, error: 'boom' };

  it('Scout fails, Analyst OK: stored signals, degraded scout; none and no own drivers → abort', () => {
    expect(decideStage1(failed, analystOk, ['stored'])).toMatchObject({ action: 'proceed', signals: ['stored'], degraded: ['scout'] });
    expect(decideStage1(failed, { ...analystOk, drivers: [] }, [])).toMatchObject({ action: 'abort' });
    expect(decideStage1(failed, analystOk, [])).toMatchObject({ action: 'proceed', signals: [], drivers: ['d'] });
  });

  it('Analyst fails, Scout OK: competitor signals and stored insights, degraded analyst', () => {
    expect(decideStage1(ok, failed, [])).toMatchObject({
      action: 'proceed',
      signals: ['s'],
      drivers: [],
      degraded: ['analyst'],
      useStoredInsights: true,
    });
  });

  it('Both fail: abort, never plan from nothing', () => {
    expect(decideStage1(failed, failed, ['stored'])).toMatchObject({ action: 'abort' });
    expect(decideStage1({ ...ok, signals: [] }, { ...analystOk, drivers: [] }, [])).toMatchObject({ action: 'abort' });
  });

  it('Meta budget exhausted: stored signals (scout_budget), otherwise defer', () => {
    const notBefore = new Date('2026-10-05T10:00:00Z');
    expect(decideStage1({ status: 'budget', notBefore }, analystOk, ['stored'])).toMatchObject({
      action: 'proceed',
      degraded: ['scout_budget'],
    });
    expect(decideStage1({ status: 'budget', notBefore }, analystOk, [])).toEqual({ action: 'defer', notBefore });
  });

  it('Hashtag budget exhausted: competitors only, marked hashtags: skipped', () => {
    expect(decideStage1({ ...ok, hashtagsSkipped: true }, analystOk, [])).toMatchObject({
      action: 'proceed',
      degraded: ['hashtags: skipped'],
    });
  });
});

describe('failure table, end to end', () => {
  it('Scout fails, Analyst OK → uses signals stored under 14 days and marks degraded: scout', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    await h.services.scout.run(await h.services.brands.load(brand.id), { reuseWithinMs: 0 });
    h.clock.advance(9 * DAY); // past the 7-day reuse, inside the 14-day fallback
    h.meta.failWith = new MetaUnavailableError('Meta Graph unreachable');
    const job = await analyzedPost(h, brand.id);

    await h.run(job);

    expect(agentRuns(h, 'marketing.scout').at(-1)?.status).toBe('FAILED');
    expect(strategistPrompt(h)).toContain('degraded: scout');
    const brief = h.db.table('postBrief')[0];
    expect(brief.signalIds.length).toBeGreaterThan(0);
  });

  it('Scout fails with nothing stored and no own drivers → treated as both failing', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    h.meta.failWith = new MetaUnavailableError('Meta Graph unreachable');
    const job = await analyzedPost(h, brand.id);

    await expect(h.run(job, 1, 3)).rejects.toBeInstanceOf(PlanningAbortedError);
    expect(h.ai.callsFor(STRATEGIST_SCHEMA_NAME)).toHaveLength(0);
  });

  it('Analyst fails, Scout OK → competitor signals plus stored memories, degraded: analyst', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    h.db.insert('memory', {
      brandId: brand.id,
      layer: 'STATISTICAL',
      kind: 'PERFORMANCE_INSIGHT',
      content: 'Own data: question hooks get 1.60× the median engagement rate (n=9).',
      tags: ['marketing-loop', 'driver'],
    });
    const job = await analyzedPost(h, brand.id);
    h.postAgent.failNext('accounts', 503);

    await h.run(job);

    expect(agentRuns(h, 'marketing.analyst').at(-1)?.status).toBe('FAILED');
    const prompt = strategistPrompt(h);
    expect(prompt).toContain('degraded: analyst');
    expect(prompt).toContain('question hooks get 1.60×');
    expect(prompt).toMatch(/S\d+: competitor post/);
  });

  it('Both fail → abort; SQS retries, the last attempt tells the user and the DLQ gets it', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    h.meta.failWith = new MetaUnavailableError('Meta Graph unreachable');
    const job = await analyzedPost(h, brand.id);
    h.postAgent.failNext('accounts', 503, 3);

    for (const attempt of [1, 2, 3]) {
      const run = h.run(job, attempt, 3);
      await expect(run).rejects.toBeInstanceOf(PlanningAbortedError);
      // Retryable, so SQS redelivers and finally dead-letters it.
      await expect(run).rejects.not.toBeInstanceOf(PermanentJobError);
    }

    expect(h.ai.callsFor(STRATEGIST_SCHEMA_NAME)).toHaveLength(0);
    expect(h.messages(brand.id).filter((message) => message.marketing?.kind === 'planning_failed')).toHaveLength(1);
    expect(h.db.table('analyzedPost')[0].status).toBe('FAILED');
  });

  it('Strategist returns invalid output → retried once with the error, then aborts (retryable)', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    h.ai.handlers[STRATEGIST_SCHEMA_NAME] = ({ prompt }) => {
      const output = mockStrategistFixture(prompt) as { briefs: Array<{ pillar: string }> };
      output.briefs[0].pillar = 'not a pillar';
      return output;
    };
    const job = await analyzedPost(h, brand.id);

    await expect(h.run(job, 1, 3)).rejects.toBeInstanceOf(StrategistOutputError);

    const calls = h.ai.callsFor(STRATEGIST_SCHEMA_NAME);
    expect(calls).toHaveLength(2);
    expect(calls[1].prompt).toContain('Your previous answer was rejected');
    expect(calls[1].prompt).toContain('"not a pillar" is not one of');
    expect(h.db.table('postBrief')).toHaveLength(0);
  });

  it('Strategist plans an Instagram carousel → invalid (single image only), fixed on the retry', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    let call = 0;
    h.ai.handlers[STRATEGIST_SCHEMA_NAME] = ({ prompt }) => {
      call++;
      const output = mockStrategistFixture(prompt) as { briefs: Array<{ format: string }> };
      if (call === 1) output.briefs[0].format = 'carousel';
      return output;
    };
    const job = await analyzedPost(h, brand.id);

    await h.run(job);

    expect(h.ai.callsFor(STRATEGIST_SCHEMA_NAME)[1].prompt).toContain('"carousel" cannot be published on INSTAGRAM');
    expect(h.db.table('postBrief')[0].brief.format).toBe('single_image');
  });

  it('Writer fails → retried once, then DROPPED, and the user hears about the next post', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    h.ai.handlers[WRITER_SCHEMA_NAME] = () => new Error('overloaded');
    const job = await analyzedPost(h, brand.id);

    await h.run(job);
    await h.drain();

    expect(h.ai.callsFor(WRITER_SCHEMA_NAME)).toHaveLength(2);
    expect(h.db.table('postBrief')[0].status).toBe('DROPPED');
    expect(h.messages(brand.id).some((message) => message.marketing?.kind === 'next_post_failed')).toBe(true);
  });

  it('Tagging model down → the Scout and Analyst stages count as failed; the gate continues with brandCheck: skipped', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    // Signals and a lift table from before the outage.
    await h.services.scout.run(await h.services.brands.load(brand.id), { reuseWithinMs: 0 });
    h.clock.advance(8 * DAY);
    const job = await analyzedPost(h, brand.id);
    // A fresh pillar set, so the tag cache cannot answer either.
    await h.services.brands.update(brand.id, { pillars: ['brewing tips', 'origin stories'] });
    h.ai.handlers[TAGGER_SCHEMA_NAME] = () => new UpstreamUnavailableError('anthropic', 'overloaded');

    // Both stages fail; stored signals exist, but per the table that is still "both fail".
    await expect(h.run(job, 1, 3)).rejects.toBeInstanceOf(PlanningAbortedError);
    expect(agentRuns(h, 'marketing.scout').at(-1)).toMatchObject({ status: 'FAILED', error: expect.stringMatching(/Tagging failed twice/) });
    expect(agentRuns(h, 'marketing.analyst').at(-1)?.status).toBe('FAILED');
    expect(h.db.table('postBrief')).toHaveLength(0);

    // The tagging model back for planning, down again at the gate's brand check.
    h.ai.handlers[TAGGER_SCHEMA_NAME] = ({ prompt }) => mockTaggerFixture(prompt);
    await h.run(job);
    h.ai.handlers[BRAND_CHECK_SCHEMA_NAME] = () => new UpstreamUnavailableError('anthropic', 'overloaded');
    await h.drain();
    const draft = h.postAgent.draftsAwaitingApproval()[0];
    expect(draft.brandCheck).toBe('skipped');
  });

  it('Meta hourly budget exhausted → stored signals under 14 days, degraded: scout_budget', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    await h.services.scout.run(await h.services.brands.load(brand.id), { reuseWithinMs: 0 });
    h.clock.advance(8 * DAY);
    const job = await analyzedPost(h, brand.id);
    h.db.insert('metaCallReservation', { calls: 500, purpose: 'other brand', reservedAt: h.clock.now() });

    await h.run(job);

    expect(strategistPrompt(h)).toContain('scout_budget');
    expect(h.db.table('postBrief')).toHaveLength(1);
  });

  it('Hashtag budget exhausted → competitors only, with hashtags: skipped', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand({ hashtags: ['homebrew'], hashtagSearchEnabled: true });
    for (let i = 0; i < 30; i++) {
      h.db.insert('hashtagBudgetUse', { tag: `other${i}`, firstUsedAt: h.clock.now() });
    }

    const result = await h.services.scout.run(await h.services.brands.load(brand.id), { reuseWithinMs: 0 });

    expect(result).toMatchObject({ status: 'ok', hashtagsSkipped: true });
    expect(h.meta.calls.some((call) => call.startsWith('search:'))).toBe(false);
    expect(h.db.table('trendSignal').every((signal) => signal.source === 'COMPETITOR')).toBe(true);
  });
});
