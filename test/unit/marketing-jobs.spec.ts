import { MetaAuthError } from '../../src/clients/meta/meta-graph.client.js';
import { MAX_SQS_DELAY_SECONDS } from '../../src/marketing-loop/budget.pure.js';
import { META_TOKEN_STATE } from '../../src/marketing-loop/services/system-state.service.js';
import { PermanentJobError } from '../../src/queues/queue.constants.js';
import { createMarketingHarness } from '../support/marketing-harness.js';

describe('MarketingProcessor', () => {
  it('refuses a malformed payload permanently', async () => {
    const h = createMarketingHarness();
    await expect(h.run({ type: 'MARKETING_NOPE' } as never)).rejects.toBeInstanceOf(PermanentJobError);
    await expect(h.run({ type: 'MARKETING_WRITE', brandId: 'x', briefIds: [] } as never)).rejects.toBeInstanceOf(
      PermanentJobError,
    );
  });

  it('re-queues a job whose notBefore is ahead in ≤15-minute hops, then runs it when due', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    const notBefore = new Date(h.clock.now().getTime() + 40 * 60_000).toISOString();

    await expect(h.run({ type: 'MARKETING_WATCH', brandId: brand.id, notBefore })).resolves.toMatchObject({
      deferred: true,
      delaySeconds: MAX_SQS_DELAY_SECONDS,
    });
    expect(h.publisher.ofType('MARKETING_WATCH')).toHaveLength(1);

    // Hop 1 and 2 (15 + 15 minutes) re-queue again; hop 3 (10 minutes) runs.
    const hops: number[] = [];
    for (let i = 0; i < 4; i++) {
      const [job] = h.publisher.pendingJobs();
      h.clock.set(new Date(job.availableAt));
      const next = h.publisher.takeNextDue()!;
      hops.push(next.options?.delaySeconds ?? 0);
      const result: any = await h.run(next.payload);
      if (!result?.deferred) break;
    }
    expect(hops).toEqual([900, 900, 600]);
    expect(h.clock.now().toISOString()).toBe(notBefore);
  });
});

describe('Meta hourly budget', () => {
  it('defers the next post with notBefore and tells the user the ETA once, when no stored signals exist', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    h.postAgent.publishUserPost({ text: 'A post', publishedAt: h.clock.now() });
    h.clock.advanceHours(24.5);
    // Someone else's Scout used the whole hour.
    h.db.insert('metaCallReservation', { calls: 180, purpose: 'other brand', reservedAt: h.clock.now() });

    await h.run({ type: 'MARKETING_WATCH', brandId: brand.id });
    const next = h.publisher.ofType('MARKETING_NEXT_POST')[0];
    const result: any = await h.run(next.payload);

    expect(result.deferred).toBe(true);
    const deferred = h.publisher.ofType('MARKETING_NEXT_POST').at(-1)!;
    expect(new Date(deferred.payload.notBefore).getTime()).toBeGreaterThan(h.clock.now().getTime());
    const eta = h.messages(brand.id).filter((message) => message.marketing?.kind === 'deferred');
    expect(eta).toHaveLength(1);
    expect(eta[0].text).toMatch(/ready around \d\d:\d\d UTC/);

    // When the window frees up, the deferred job plans and the post gets written.
    h.clock.advanceHours(1);
    const { errors } = await h.drain();
    expect(errors).toEqual([]);
    expect(h.postAgent.draftsAwaitingApproval()).toHaveLength(1);
    expect(h.messages(brand.id).filter((message) => message.marketing?.kind === 'deferred')).toHaveLength(1);
  });
});

describe('MARKETING_TOKEN_CHECK', () => {
  it('alerts and degrades the Scout when the house token is invalid', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    h.meta.token = { isValid: false, expiresAt: null, dataAccessExpiresAt: null, scopes: [], error: 'password changed' };

    await h.run({ type: 'MARKETING_TOKEN_CHECK' });

    expect(h.db.table('analyticsEvent').map((event) => event.type)).toContain('marketing.alert.meta_token_invalid');
    expect((await h.services.state.get<{ valid: boolean }>(META_TOKEN_STATE))?.valid).toBe(false);
    const scout = await h.services.scout.run(await h.services.brands.load(brand.id), { reuseWithinMs: 0 });
    expect(scout.status).toBe('failed');
    expect(h.meta.calls.filter((call) => call.startsWith('bd:'))).toHaveLength(0);
  });

  it('treats a token Meta refuses outright as invalid', async () => {
    const h = createMarketingHarness();
    h.meta.failWith = new MetaAuthError('Error validating access token', 400, 190);

    await h.run({ type: 'MARKETING_TOKEN_CHECK' });

    expect(h.db.table('analyticsEvent').map((event) => event.type)).toContain('marketing.alert.meta_token_invalid');
  });

  it('alerts when the token expires in under 7 days, and stays quiet otherwise', async () => {
    const h = createMarketingHarness();
    h.meta.token = {
      isValid: true,
      expiresAt: null,
      dataAccessExpiresAt: new Date(h.clock.now().getTime() + 5 * 86_400_000),
      scopes: [],
      error: null,
    };
    await h.run({ type: 'MARKETING_TOKEN_CHECK' });
    expect(h.db.table('analyticsEvent').map((event) => event.type)).toContain('marketing.alert.meta_token_expiring');

    const quiet = createMarketingHarness();
    quiet.meta.token = { ...h.meta.token, dataAccessExpiresAt: new Date(quiet.clock.now().getTime() + 60 * 86_400_000) };
    await quiet.run({ type: 'MARKETING_TOKEN_CHECK' });
    expect(quiet.db.table('analyticsEvent')).toHaveLength(0);
    expect((await quiet.services.state.get<{ valid: boolean }>(META_TOKEN_STATE))?.valid).toBe(true);
  });
});

describe('MARKETING_REFRESH', () => {
  it('records CreativePerformance for posts this loop created, re-tagging what was published', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    h.postAgent.publishUserPost({ text: 'User post', publishedAt: h.clock.now() });
    h.clock.advanceHours(25);
    await h.run({ type: 'MARKETING_WATCH', brandId: brand.id });
    await h.drain();
    const [draft] = h.postAgent.draftsAwaitingApproval();
    // The user edits the caption before approving it.
    draft.variants[0].text = 'Edited by the user: does your grinder matter? Tell us below.';
    h.postAgent.approveAndPublish(draft.postId, h.clock.now());
    h.clock.advanceHours(48);

    await h.run({ type: 'MARKETING_REFRESH', brandId: brand.id });

    const performance = h.db.table('creativePerformance');
    expect(performance).toHaveLength(1);
    const brief = h.db.table('postBrief').find((row) => row.id === draft.externalRef)!;
    expect(performance[0].contentId).toBe(brief.contentId);
    expect(performance[0].features).toMatchObject({ hook_type: 'question', cta_type: 'comment' });
    expect(h.db.table('memory').some((memory) => memory.kind === 'PERFORMANCE_INSIGHT')).toBe(true);
  });

  it('keeps the old signals on failure, lets SQS retry, and alerts after 2 failed weeks in a row', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    await h.services.scout.run(await h.services.brands.load(brand.id), { reuseWithinMs: 0 });
    const signalsBefore = h.db.table('trendSignal').length;
    expect(signalsBefore).toBeGreaterThan(0);
    h.postAgent.failNext('accounts', 503, 10);

    // Week 1: three attempts, the last one counts the failure.
    for (const attempt of [1, 2, 3]) {
      await expect(h.run({ type: 'MARKETING_REFRESH', brandId: brand.id }, attempt, 3)).rejects.toThrow();
    }
    expect(h.db.table('analyticsEvent').filter((event) => event.type === 'marketing.alert.refresh_failing')).toHaveLength(0);

    // Week 2: the second failed week alerts.
    h.clock.advanceHours(24 * 7);
    await expect(h.run({ type: 'MARKETING_REFRESH', brandId: brand.id }, 3, 3)).rejects.toThrow();
    expect(h.db.table('analyticsEvent').filter((event) => event.type === 'marketing.alert.refresh_failing')).toHaveLength(1);
    expect(h.db.table('trendSignal').length).toBeGreaterThanOrEqual(signalsBefore);
  });
});

describe('MARKETING_RETENTION', () => {
  it('deletes signals older than 90 days and expires plans left waiting 7 days', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    await h.services.scout.run(await h.services.brands.load(brand.id), { reuseWithinMs: 0 });
    const old = h.db.table('trendSignal').length;
    h.db.insert('batchPlan', {
      brandId: brand.id,
      requestedCount: 2,
      pillarSetVersion: 1,
      plan: { briefs: [] },
      stage1At: h.clock.now(),
      expiresAt: new Date(h.clock.now().getTime() + 7 * 86_400_000),
    });

    h.clock.advanceHours(24 * 91);
    const result: any = await h.run({ type: 'MARKETING_RETENTION' });

    expect(result.signals).toBe(old);
    expect(h.db.table('trendSignal')).toHaveLength(0);
    expect(h.db.table('batchPlan')[0].status).toBe('EXPIRED');
  });
});
