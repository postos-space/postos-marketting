import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createMarketingHarness } from '../support/marketing-harness.js';
import { fakeMedia } from '../support/marketing-fakes.js';

const ROOT = join(import.meta.dirname, '../..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith('.ts') ? [path] : [];
  });
}

/**
 * Scout v2 through the real services on fakes (docs/SCOUT_V2_BUILD_PLAN.md §4):
 * the shipped competitor pipeline and the chat's "Accounts:" note.
 */

describe('Scout v2: the shipped competitor pipeline', () => {
  it('keeps only posts at 2× or more of their account’s mature median, ranked by multiple × relevance', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand({ competitors: ['rival.roasters'], hashtags: [] });

    const result = await h.services.scout.run(await h.services.brands.load(brand.id), { reuseWithinMs: 0 });

    expect(result).toMatchObject({ status: 'ok', reused: false });
    const rows = h.db.table('trendSignal');
    // fakeMedia's three viral posts (6× likes) are the only ones at 2× or more.
    expect(rows.map((row) => row.mediaId).sort()).toEqual(['rival.roasters-1', 'rival.roasters-4', 'rival.roasters-9']);
    for (const row of rows) {
      expect(row.source).toBe('COMPETITOR');
      expect(row.outlierScore).toBeGreaterThanOrEqual(2);
      expect(row.finalScore).toBeCloseTo(row.outlierScore * row.relevance, 10);
      expect(row.selected).toBe(true);
    }
    const byRank = [...rows].sort((a, b) => a.rank - b.rank);
    expect(byRank.map((row) => row.finalScore)).toEqual([...byRank.map((row) => row.finalScore)].sort((a, b) => b - a));
  });

  it('names accounts it could not score in the plan’s "Accounts:" note, and never in the Strategist prompt', async () => {
    const h = createMarketingHarness();
    const { brand, owner, conversation } = h.seedBrand({ competitors: ['rival.roasters', 'tiny.cafe'], hashtags: [] });
    // Three posts: no image of this account has 5 mature ones to compare with.
    h.meta.competitors.set('tiny.cafe', {
      username: 'tiny.cafe',
      followersCount: 300,
      media: fakeMedia(3, { prefix: 'tiny.cafe', now: h.clock.now(), viral: [] }),
    });
    const tools = h.services.tools.create({ brandId: brand.id, userId: owner.id, conversationId: conversation.id });

    await (tools.request_batch as any).execute({ count: 2 });
    expect((await h.drain()).errors).toEqual([]);

    const plan = h.messages(brand.id).find((message) => message.marketing?.kind === 'batch_plan');
    expect(plan?.text).toContain('Accounts: @tiny.cafe: images not scored, too little history.');
    expect(plan?.text).not.toContain('@rival.roasters');
    for (const call of h.ai.calls) expect(call.prompt).not.toContain('tiny.cafe');
  });
});

describe('Scout v2: Hashtag Search is off by default', () => {
  it('a brand that never turned it on makes zero Hashtag Search calls and uses no hashtag budget', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand({ competitors: ['rival.roasters'], hashtags: ['homebrew', 'latteart'] });
    expect(brand.hashtagSearchEnabled).toBe(false);

    const result = await h.services.scout.run(await h.services.brands.load(brand.id), { reuseWithinMs: 0 });

    expect(result).toMatchObject({ status: 'ok', hashtagsSkipped: false });
    expect(h.meta.calls).toEqual(['bd:rival.roasters']);
    expect(h.db.table('hashtagBudgetUse')).toHaveLength(0);
    // The hourly reservation covers the one competitor call, nothing for hashtags.
    expect(h.db.table('metaCallReservation').map((row) => row.calls)).toEqual([1]);
    expect(h.db.table('trendSignal').every((row) => row.source === 'COMPETITOR' && row.hashtag === null)).toBe(true);
  });

  it('with it on, the v1 path runs: hashtag search + top media, both sources merged by percentile', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand({
      competitors: ['rival.roasters'],
      hashtags: ['homebrew'],
      hashtagSearchEnabled: true,
    });

    const result = await h.services.scout.run(await h.services.brands.load(brand.id), { reuseWithinMs: 0 });

    expect(result).toMatchObject({ status: 'ok', hashtagsSkipped: false });
    expect(h.meta.calls).toEqual(['bd:rival.roasters', 'search:homebrew', 'top:h-homebrew']);
    expect(h.db.table('hashtagBudgetUse').map((row) => row.tag)).toEqual(['homebrew']);
    expect(h.db.table('metaCallReservation').map((row) => row.calls)).toEqual([3]);
    const rows = h.db.table('trendSignal');
    // v1 stores every candidate (25 competitor + 30 hashtag posts), the top 15 selected, at least 5 competitors among them.
    expect(rows).toHaveLength(55);
    expect(rows.filter((row) => row.selected)).toHaveLength(15);
    expect(rows.filter((row) => row.selected && row.source === 'COMPETITOR').length).toBeGreaterThanOrEqual(5);
    expect(new Set(rows.map((row) => row.source))).toEqual(new Set(['COMPETITOR', 'HASHTAG']));
  });

  it('is a per-brand setting, read and written with the other marketing settings', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();

    expect(await h.services.brands.settings(brand.id)).toMatchObject({ hashtagSearchEnabled: false });
    await expect(h.services.brands.update(brand.id, { hashtagSearchEnabled: true })).resolves.toMatchObject({
      hashtagSearchEnabled: true,
    });
    // Turning it on changes nothing else, the pillar-set version included.
    expect(await h.services.brands.settings(brand.id)).toMatchObject({ pillarSetVersion: 1, linked: true });
  });
});

describe('Scout v2: competitor media snapshots', () => {
  it('writes one snapshot per fetched competitor media every run, counts only', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand({ competitors: ['rival.a', 'rival.b'], hashtags: [] });

    await h.services.scout.run(await h.services.brands.load(brand.id), { reuseWithinMs: 0 });

    const snapshots = h.db.table('competitorMediaSnapshot');
    expect(snapshots).toHaveLength(50);
    const handleIds = new Set(h.db.table('competitorHandle').map((row) => row.id));
    for (const snapshot of snapshots) {
      expect(Object.keys(snapshot).sort()).toEqual(
        ['ageHours', 'brandId', 'capturedAt', 'competitorHandleId', 'createdAt', 'engagement', 'id', 'mediaFamily', 'mediaId', 'updatedAt', 'viewCount'],
      );
      expect(handleIds.has(snapshot.competitorHandleId)).toBe(true);
      expect(snapshot.capturedAt).toEqual(h.clock.now());
    }
    // rival.a-0: one day old, 100 likes + 5 comments, an image-family carousel.
    expect(snapshots.find((row) => row.mediaId === 'rival.a-0')).toMatchObject({
      mediaFamily: 'IMAGE',
      ageHours: 24,
      engagement: 105,
      viewCount: null,
    });
    expect(JSON.stringify(snapshots)).not.toContain('story');
  });

  it('writes them on the v1 path too, records the Reel family and views, and none for a reused run', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand({ competitors: ['rival.a'], hashtags: ['homebrew'], hashtagSearchEnabled: true });
    const media = fakeMedia(25, { prefix: 'rival.a', now: h.clock.now() });
    media[0] = { ...media[0], mediaType: 'VIDEO', mediaProductType: 'REELS', viewCount: 12_000, likeCount: null };
    h.meta.competitors.set('rival.a', { username: 'rival.a', followersCount: 5000, media });

    await h.services.scout.run(await h.services.brands.load(brand.id), { reuseWithinMs: 0 });
    await h.services.scout.run(await h.services.brands.load(brand.id));

    // Competitor media only: hashtag top media are not snapshotted. The second run reused the first.
    expect(h.db.table('competitorMediaSnapshot')).toHaveLength(25);
    expect(h.db.table('competitorMediaSnapshot').find((row) => row.mediaId === 'rival.a-0')).toMatchObject({
      mediaFamily: 'REEL',
      viewCount: 12_000,
      engagement: 5,
    });
  });

  it('are deleted after 90 days with the signals and the tag cache', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand({ competitors: ['rival.a'], hashtags: [] });
    await h.services.scout.run(await h.services.brands.load(brand.id), { reuseWithinMs: 0 });
    expect(h.db.table('tagCache').length).toBeGreaterThan(0);

    h.clock.advanceHours(24 * 89);
    expect(await h.run({ type: 'MARKETING_RETENTION' })).toMatchObject({ snapshots: 0, tagCache: 0 });
    h.clock.advanceHours(24 * 2);
    const result: any = await h.run({ type: 'MARKETING_RETENTION' });

    expect(result).toMatchObject({ snapshots: 25, tagCache: 3 });
    expect(h.db.table('competitorMediaSnapshot')).toHaveLength(0);
    expect(h.db.table('tagCache')).toHaveLength(0);
  });

  it('go at once with their competitor or brand: the migration cascades both', () => {
    const sql = readFileSync(join(ROOT, 'prisma/migrations/20261007000000_scout_v2/migration.sql'), 'utf8');
    expect(sql).toContain(
      'ALTER TABLE "competitor_media_snapshots" ADD CONSTRAINT "competitor_media_snapshots_competitorHandleId_fkey" FOREIGN KEY ("competitorHandleId") REFERENCES "competitor_handles"("id") ON DELETE CASCADE',
    );
    expect(sql).toContain(
      'ALTER TABLE "competitor_media_snapshots" ADD CONSTRAINT "competitor_media_snapshots_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "brands"("id") ON DELETE CASCADE',
    );
    for (const table of ['suggested_competitors', 'own_post_snapshots', 'tag_cache']) {
      expect(sql).toContain(`ALTER TABLE "${table}" ADD CONSTRAINT "${table}_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "brands"("id") ON DELETE CASCADE`);
    }
  });

  it('are not read by anything yet (same-age baselines are a later version)', () => {
    const readers = sourceFiles(join(ROOT, 'src')).filter((file) => readFileSync(file, 'utf8').includes('competitorMediaSnapshot'));
    expect(readers.map((file) => relative(ROOT, file))).toEqual(['src/marketing-loop/services/signal-store.service.ts']);
    const store = readFileSync(join(ROOT, 'src/marketing-loop/services/signal-store.service.ts'), 'utf8');
    expect(store).not.toMatch(/competitorMediaSnapshot\.(findMany|findFirst|findUnique|count|aggregate|groupBy)/);
  });
});

describe('the Scout v2 migration stores no caption and no embedding', () => {
  it('adds no text column that could hold a caption, and no vector column', () => {
    const sql = readFileSync(join(ROOT, 'prisma/migrations/20261007000000_scout_v2/migration.sql'), 'utf8')
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('--'))
      .join('\n');
    expect(sql).not.toMatch(/caption|embedding|vector|"text"/i);
    // Every TEXT column it adds is a handle, an id, a label or a media product type.
    const textColumns = [...sql.matchAll(/"(\w+)" TEXT/g)].map((match) => match[1]).sort();
    expect(textColumns).toEqual(['mediaId', 'mediaId', 'mediaProductType', 'postosVariantId', 'source', 'username']);
  });
});
