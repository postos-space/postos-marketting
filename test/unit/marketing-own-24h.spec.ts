import { STRATEGIST_SCHEMA_NAME } from '../../src/marketing-loop/marketing.schemas.js';
import { compareAt24h } from '../../src/marketing-loop/own24h.pure.js';
import { createMarketingHarness, type MarketingHarness } from '../support/marketing-harness.js';

/** Scout v2 §4 Step 9: the brand's own post at 24 hours, against its own posts at 24 hours. */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const image = (engagement: number, views: number | null = null) => ({ mediaFamily: 'IMAGE' as const, views, engagement });
const reel = (engagement: number, views: number | null) => ({ mediaFamily: 'REEL' as const, views, engagement });

describe('compareAt24h', () => {
  it('compares engagement with the median of 5+ earlier posts of the same family', () => {
    expect(compareAt24h(image(120), [image(20), image(30), image(40), image(50), image(60), reel(9000, 1)])).toEqual({
      metric: 'engagement',
      value: 120,
      median: 40,
      n: 5,
      multiple: 3,
    });
  });

  it('compares a Reel on views when it and 5 earlier Reels have them', () => {
    expect(compareAt24h(reel(10, 6000), [1000, 2000, 3000, 4000, 5000].map((views) => reel(1, views)))).toMatchObject({
      metric: 'views',
      median: 3000,
      multiple: 2,
    });
  });

  it('has no answer with fewer than 5 earlier posts of the family: the "early data" path', () => {
    expect(compareAt24h(image(50), [image(1), image(2), image(3), image(4), reel(5, 5)])).toBeNull();
  });
});

describe('the WATCH job records the 24-hour value', () => {
  function setup() {
    const h = createMarketingHarness();
    const seeded = h.seedBrand();
    return { h, ...seeded };
  }
  const snapshots = (h: MarketingHarness) => h.db.table('ownPostSnapshot');

  it('writes one OwnPostSnapshot the first time it sees a post at 24h or older, before it enqueues NEXT_POST', async () => {
    const { h, brand } = setup();
    const post = h.postAgent.publishUserPost({ text: 'Older post', publishedAt: h.clock.now() });
    const publish = h.publisher.publish.bind(h.publisher);
    const atEnqueue: number[] = [];
    h.publisher.publish = async (queue, jobName, payload, options) => {
      if ((payload as { type?: string }).type === 'MARKETING_NEXT_POST') atEnqueue.push(snapshots(h).length);
      return publish(queue, jobName, payload, options);
    };

    h.clock.advanceHours(23);
    await h.jobs.watch.handle({ type: 'MARKETING_WATCH', brandId: brand.id });
    expect(snapshots(h)).toHaveLength(0);

    h.clock.advanceHours(2);
    await h.jobs.watch.handle({ type: 'MARKETING_WATCH', brandId: brand.id });

    expect(atEnqueue).toEqual([1]);
    expect(snapshots(h)).toEqual([
      expect.objectContaining({
        brandId: brand.id,
        postosVariantId: post.variants[0].variantId,
        mediaFamily: 'IMAGE',
        // post-agent's default user-post counts: 1000 views, 60 likes + 8 comments.
        views: 1000,
        engagement: 68,
        ageHours: 25,
        capturedAt: h.clock.now(),
      }),
    ]);
  });

  it('writes it even when the pile-up guard skips NEXT_POST, and a later watch writes no duplicate', async () => {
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
    expect(snapshots(h)).toHaveLength(1);
    expect(h.publisher.ofType('MARKETING_NEXT_POST')).toHaveLength(0);

    h.clock.advanceHours(1);
    await h.jobs.watch.handle({ type: 'MARKETING_WATCH', brandId: brand.id });
    expect(snapshots(h)).toHaveLength(1);
    expect(snapshots(h)[0].ageHours).toBe(30);
  });

  it('waits for analytics: a post with none yet gets its snapshot when they arrive', async () => {
    const { h, brand } = setup();
    const post = h.postAgent.publishUserPost({ text: 'Not synced yet', publishedAt: h.clock.now(), stats: {} });
    h.clock.advanceHours(25);
    await h.jobs.watch.handle({ type: 'MARKETING_WATCH', brandId: brand.id });
    expect(snapshots(h)).toHaveLength(0);

    post.variants[0].stats = { views: 400, likes: 30, comments: 2 };
    h.clock.advanceHours(1);
    await h.jobs.watch.handle({ type: 'MARKETING_WATCH', brandId: brand.id });
    expect(snapshots(h)).toEqual([expect.objectContaining({ views: 400, engagement: 32, ageHours: 26 })]);
  });
});

describe('the Analyst compares the new post at 24h with earlier posts at 24h', () => {
  /** `earlier` posts of the same account, each with its 24-hour snapshot, then the post to follow up. */
  async function followUp(earlier: number[]) {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    earlier.forEach((engagement, index) => {
      const days = 20 - index;
      const old = h.postAgent.publishUserPost({
        text: `Earlier post ${index}`,
        publishedAt: new Date(h.clock.now().getTime() - days * DAY),
      });
      h.db.insert('ownPostSnapshot', {
        brandId: brand.id,
        postosVariantId: old.variants[0].variantId,
        mediaFamily: 'IMAGE',
        views: null,
        engagement,
        ageHours: 24,
        capturedAt: new Date(h.clock.now().getTime() - (days - 1) * DAY),
      });
    });
    h.postAgent.publishUserPost({
      text: 'Three brewing tips we wish we knew sooner. Which one do you use?',
      publishedAt: h.clock.now(),
      stats: { views: 2000, reach: 1500, likes: 100, comments: 20 },
    });
    h.clock.advanceHours(25);
    await h.run({ type: 'MARKETING_WATCH', brandId: brand.id });
    expect((await h.drain()).errors).toEqual([]);
    return h.ai.callsFor(STRATEGIST_SCHEMA_NAME).at(-1)!.prompt;
  }

  it('with 5 earlier posts at 24h: the 24-hour multiple goes to the Strategist', async () => {
    const prompt = await followUp([20, 30, 40, 50, 60]);
    expect(prompt).toContain(
      "At 24 hours: 120 engagement against a median of 40 for the account's 5 earlier posts at 24 hours (3.00×).",
    );
    expect(prompt).not.toContain('early data');
  });

  it('with fewer than 5: the lifetime path, labelled "early data"', async () => {
    const prompt = await followUp([20, 30, 40, 50]);
    expect(prompt).toMatch(/Engagement rate [\d.]+% against the account's median of [\d.]+%.*\(early data: fewer than 5 earlier posts measured at 24 hours\)\./);
    expect(prompt).not.toContain('At 24 hours');
  });
});
