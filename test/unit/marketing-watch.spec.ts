import { randomUUID } from 'node:crypto';
import { createMarketingHarness } from '../support/marketing-harness.js';

describe('MARKETING_WATCH', () => {
  function setup() {
    const h = createMarketingHarness();
    const seeded = h.seedBrand();
    return { h, ...seeded };
  }

  it('skips a post that is under 24 hours old', async () => {
    const { h, brand } = setup();
    h.postAgent.publishUserPost({ text: 'Fresh post', publishedAt: h.clock.now() });
    h.clock.advanceHours(23);

    const result = await h.jobs.watch.handle({ type: 'MARKETING_WATCH', brandId: brand.id });

    expect(result).toEqual({ skipped: 'nothing_eligible' });
    expect(h.db.table('analyzedPost')).toHaveLength(0);
    expect(h.publisher.ofType('MARKETING_NEXT_POST')).toHaveLength(0);
  });

  it('enqueues one next post for a post at least 24 hours old, and a second run creates no duplicate', async () => {
    const { h, brand } = setup();
    h.postAgent.publishUserPost({ text: 'Older post', publishedAt: h.clock.now() });
    h.clock.advanceHours(24);

    const first = await h.jobs.watch.handle({ type: 'MARKETING_WATCH', brandId: brand.id });
    expect(first).toMatchObject({ enqueued: expect.any(String) });
    expect(h.publisher.ofType('MARKETING_NEXT_POST')).toHaveLength(1);

    // The same hour's message delivered again (or the next hourly run).
    await h.jobs.watch.handle({ type: 'MARKETING_WATCH', brandId: brand.id });

    expect(h.db.table('analyzedPost')).toHaveLength(1);
    expect(h.publisher.ofType('MARKETING_NEXT_POST')).toHaveLength(1);
  });

  it('lets a pending next post block a new one until the user has dealt with it', async () => {
    const { h, brand } = setup();
    h.postAgent.publishUserPost({ text: 'First post', publishedAt: h.clock.now() });
    h.clock.advanceHours(25);
    await h.run({ type: 'MARKETING_WATCH', brandId: brand.id });
    await h.drain();
    const [pending] = h.postAgent.draftsAwaitingApproval();
    expect(pending).toBeDefined();

    // Another user post, old enough — but the agent's next post still awaits approval.
    h.postAgent.publishUserPost({ text: 'Second post', publishedAt: h.clock.now() });
    h.clock.advanceHours(25);
    const blocked = await h.jobs.watch.handle({ type: 'MARKETING_WATCH', brandId: brand.id });
    expect(blocked).toEqual({ skipped: 'pending_next_post' });

    // The user approves it and post-agent publishes it: the loop moves again.
    h.postAgent.approveAndPublish(pending.postId, h.clock.now());
    const unblocked = await h.jobs.watch.handle({ type: 'MARKETING_WATCH', brandId: brand.id });
    expect(unblocked).toMatchObject({ enqueued: expect.any(String) });
  });

  it('counts a next post still being written as pending', async () => {
    const { h, brand } = setup();
    h.db.insert('postBrief', {
      brandId: brand.id,
      kind: 'NEXT_POST',
      status: 'WRITTEN',
      brief: {},
      platforms: ['INSTAGRAM'],
      pillarSetVersion: 1,
    });
    h.postAgent.publishUserPost({ text: 'Post', publishedAt: h.clock.now() });
    h.clock.advanceHours(30);

    await expect(h.jobs.watch.handle({ type: 'MARKETING_WATCH', brandId: brand.id })).resolves.toEqual({
      skipped: 'pending_next_post',
    });
  });

  it('runs once per published post, however many platforms it went out on', async () => {
    const h = createMarketingHarness({
      accounts: [
        { platform: 'INSTAGRAM', accountName: 'IG' },
        { platform: 'LINKEDIN', accountName: 'LI' },
      ],
    });
    const { brand } = h.seedBrand();
    const linkedin = h.postAgent.accounts.find((account) => account.platform === 'LINKEDIN')!;
    const post = h.postAgent.publishUserPost({ text: 'Cross-posted', publishedAt: h.clock.now() });
    post.variants.push({
      ...post.variants[0],
      variantId: randomUUID(),
      platform: 'LINKEDIN',
      socialAccountId: linkedin.id,
    });
    h.clock.advanceHours(26);

    await h.jobs.watch.handle({ type: 'MARKETING_WATCH', brandId: brand.id });
    await h.jobs.watch.handle({ type: 'MARKETING_WATCH', brandId: brand.id });

    const rows = h.db.table('analyzedPost');
    expect(rows.map((row) => row.status).sort()).toEqual(['QUEUED', 'SKIPPED']);
    expect(h.publisher.ofType('MARKETING_NEXT_POST')).toHaveLength(1);
  });

  it('fans the hourly message out to linked brands only, and re-relays a stranded outbox row', async () => {
    const { h, brand } = setup();
    h.seedBrand({ linked: false });
    const brief = h.db.insert('postBrief', {
      brandId: brand.id,
      kind: 'BATCH',
      status: 'GATED',
      brief: {},
      platforms: ['INSTAGRAM'],
      pillarSetVersion: 1,
    });
    h.db.insert('handoffOutbox', { briefId: brief.id, enqueuedAt: h.clock.now(), sentAt: null });
    h.clock.advance(11 * 60_000);

    const result = await h.jobs.watch.handle({ type: 'MARKETING_WATCH' });

    expect(result).toEqual({ fannedOut: 1, relayed: 1 });
    expect(h.publisher.ofType('MARKETING_WATCH').map((job) => job.payload.brandId)).toEqual([brand.id]);
    expect(h.publisher.ofType('MARKETING_HANDOFF').map((job) => job.payload.briefId)).toEqual([brief.id]);
    expect(h.db.table('handoffOutbox')[0].sentAt).not.toBeNull();
  });
});
