import type { MetaMedia } from '../../src/clients/meta/meta-graph.client.js';
import { extractMentions, suggestionMessage } from '../../src/marketing-loop/suggestions.pure.js';
import { createMarketingHarness, type MarketingHarness } from '../support/marketing-harness.js';
import { fakeMedia } from '../support/marketing-fakes.js';

/** Scout v2 §4 Step 7: accounts competitors keep @mentioning become suggestions. */

const DAY = 86_400_000;

function setup(competitors = ['rival.a', 'rival.b', 'rival.c']) {
  const h = createMarketingHarness();
  const { brand, owner, conversation } = h.seedBrand({ competitors, hashtags: [] });
  return { h, brand, owner, conversation };
}

/** Gives a competitor 25 fresh posts; `mentions` maps a post index to the handles it tags. */
function posts(h: MarketingHarness, competitor: string, mentions: Record<number, string[]> = {}, extra: MetaMedia[] = []) {
  h.meta.competitors.set(competitor, {
    username: competitor,
    followersCount: 5000,
    media: [...fakeMedia(25, { prefix: competitor, now: h.clock.now(), mentions }), ...extra],
  });
}

/** A business account Business Discovery can read (validation passes). */
function business(h: MarketingHarness, username: string) {
  h.meta.competitors.set(username, { username, followersCount: 900, media: [] });
}

async function scout(h: MarketingHarness, brandId: string) {
  return h.services.scout.run(await h.services.brands.load(brandId), { reuseWithinMs: 0 });
}

const rows = (h: MarketingHarness) => h.db.table('suggestedCompetitor');
const row = (h: MarketingHarness, username: string) => rows(h).find((entry) => entry.username === username);
const validations = (h: MarketingHarness, username: string) => h.meta.calls.filter((call) => call === `bd:${username}`);
const suggestionMessages = (h: MarketingHarness, brandId: string) =>
  h.messages(brandId).filter((message) => message.marketing?.kind === 'competitor_suggestions');

describe('extractMentions', () => {
  it('reads @handles at a word start, lowercased, never an email address or a trailing period', () => {
    expect(extractMentions('Thanks @Foo.Bar, and (@baz_) — mail hi@brand.com! @x. #tag @ends. @@double')).toEqual([
      'foo.bar',
      'baz_',
      'x',
      'ends',
    ]);
    expect(extractMentions('No mentions here #only #tags')).toEqual([]);
  });

  it('words the chat message for one or several', () => {
    expect(suggestionMessage(['a', 'b', 'c'])).toBe('3 accounts your competitors keep tagging: @a, @b, @c. Add them?');
    expect(suggestionMessage(['a'])).toBe('1 account your competitors keep tagging: @a. Add it?');
  });
});

describe('suggested competitors during the Scout run', () => {
  it('queues a handle one competitor mentions; suggests it once a second, distinct competitor does', async () => {
    const { h, brand } = setup();
    business(h, 'friend.cafe');
    posts(h, 'rival.a', { 2: ['friend.cafe'], 5: ['friend.cafe'] });
    posts(h, 'rival.b');
    posts(h, 'rival.c');

    await scout(h, brand.id);

    expect(row(h, 'friend.cafe')).toMatchObject({ status: 'QUEUED', mentionCount: 2, distinctCompetitors: 1 });
    expect(validations(h, 'friend.cafe')).toHaveLength(0);
    expect(suggestionMessages(h, brand.id)).toHaveLength(0);

    h.clock.advanceHours(24);
    posts(h, 'rival.a', { 2: ['friend.cafe'] });
    posts(h, 'rival.b', { 7: ['Friend.Cafe'] });
    await scout(h, brand.id);

    // Validated with one Business Discovery call, through the hourly Meta budget.
    expect(validations(h, 'friend.cafe')).toHaveLength(1);
    expect(h.db.table('metaCallReservation').some((entry) => entry.purpose === `suggestion:${brand.id}` && entry.calls === 1)).toBe(true);
    expect(row(h, 'friend.cafe')).toMatchObject({ status: 'SUGGESTED', mentionCount: 4, distinctCompetitors: 2 });
    expect(suggestionMessages(h, brand.id).map((message) => message.text)).toEqual([
      '1 account your competitors keep tagging: @friend.cafe. Add it?',
    ]);
    // Only the handle is stored, never the caption it came from.
    expect(JSON.stringify(rows(h))).not.toContain('story');
  });

  it('ignores the brand’s own handle, accounts it already tracks, and posts older than 30 days', async () => {
    const { h, brand } = setup(['rival.a', 'rival.b']);
    h.db.insert('socialAccount', { brandId: brand.id, platform: 'INSTAGRAM', handle: '@Northwind.Coffee' });
    const old: MetaMedia = {
      ...fakeMedia(1, { prefix: 'old', now: h.clock.now() })[0],
      id: 'rival-old',
      caption: 'Throwback with @stale.friend and @stale.friend.two',
      timestamp: new Date(h.clock.now().getTime() - 31 * DAY),
    };
    posts(h, 'rival.a', { 1: ['northwind.coffee', 'rival.b'] }, [old]);
    posts(h, 'rival.b', { 1: ['northwind.coffee', 'rival.a'] }, [{ ...old, id: 'rival-old-2' }]);

    await scout(h, brand.id);

    expect(rows(h)).toEqual([]);
  });

  it('keeps at most 5 suggested at a time, highest mention count first, and fills a slot once one is resolved', async () => {
    const { h, brand } = setup(['rival.a', 'rival.b']);
    const handles = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7'];
    for (const handle of handles) business(h, handle);
    // h1 is mentioned in 7 posts of each competitor, h7 in 1: the counts decide the order.
    const mentions: Record<number, string[]> = {};
    handles.forEach((handle, rank) => {
      for (let post = 0; post < 7 - rank; post++) (mentions[post] ??= []).push(handle);
    });
    posts(h, 'rival.a', mentions);
    posts(h, 'rival.b', mentions);

    await scout(h, brand.id);

    expect(rows(h).filter((entry) => entry.status === 'SUGGESTED').map((entry) => entry.username).sort()).toEqual([
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
    ]);
    expect(rows(h).filter((entry) => entry.status === 'QUEUED').map((entry) => entry.username).sort()).toEqual(['h6', 'h7']);
    expect(validations(h, 'h6')).toHaveLength(0);
    expect(suggestionMessages(h, brand.id).at(-1)?.text).toBe(
      '5 accounts your competitors keep tagging: @h1, @h2, @h3, @h4, @h5. Add them?',
    );

    await h.services.suggestions.dismiss(brand.id, 'h2');
    h.clock.advanceHours(24);
    await scout(h, brand.id);

    expect(row(h, 'h6')?.status).toBe('SUGGESTED');
    expect(row(h, 'h7')?.status).toBe('QUEUED');
  });

  it('marks a personal or unknown account INVALID, skips it for 30 days, then checks it again', async () => {
    const { h, brand } = setup(['rival.a', 'rival.b']);
    posts(h, 'rival.a', { 1: ['someone.personal'] });
    posts(h, 'rival.b', { 1: ['someone.personal'] });

    await scout(h, brand.id);

    expect(row(h, 'someone.personal')).toMatchObject({
      status: 'INVALID',
      recheckAfter: new Date(h.clock.now().getTime() + 30 * DAY),
    });
    expect(suggestionMessages(h, brand.id)).toHaveLength(0);

    h.clock.advanceHours(24);
    posts(h, 'rival.a', { 1: ['someone.personal'] });
    posts(h, 'rival.b', { 1: ['someone.personal'] });
    await scout(h, brand.id);
    expect(validations(h, 'someone.personal')).toHaveLength(1);

    // 30 days on it is still being mentioned, and has become a business account.
    h.clock.advance(30 * DAY);
    business(h, 'someone.personal');
    posts(h, 'rival.a', { 1: ['someone.personal'] });
    posts(h, 'rival.b', { 1: ['someone.personal'] });
    await scout(h, brand.id);
    expect(validations(h, 'someone.personal')).toHaveLength(2);
    expect(row(h, 'someone.personal')).toMatchObject({ status: 'SUGGESTED', recheckAfter: null });
  });

  it('leaves the handle queued when the hourly Meta budget is spent', async () => {
    const { h, brand } = setup(['rival.a', 'rival.b']);
    business(h, 'friend.cafe');
    posts(h, 'rival.a', { 1: ['friend.cafe'] });
    posts(h, 'rival.b', { 1: ['friend.cafe'] });
    // Room for the Scout's own two calls and nothing more.
    h.db.insert('metaCallReservation', { calls: 178, purpose: 'other brands', reservedAt: h.clock.now() });

    await scout(h, brand.id);

    expect(row(h, 'friend.cafe')?.status).toBe('QUEUED');
    expect(validations(h, 'friend.cafe')).toHaveLength(0);
  });
});

describe('approve_suggestion and dismiss_suggestion', () => {
  async function suggested(h: MarketingHarness, brandId: string, username = 'friend.cafe') {
    business(h, username);
    posts(h, 'rival.a', { 1: [username] });
    posts(h, 'rival.b', { 1: [username] });
    await scout(h, brandId);
    expect(row(h, username)?.status).toBe('SUGGESTED');
  }

  it('approve: a tracked competitor (source SUGGESTED) that the next Scout run reads', async () => {
    const { h, brand, owner, conversation } = setup(['rival.a', 'rival.b']);
    await suggested(h, brand.id);
    const tools = h.services.tools.create({ brandId: brand.id, userId: owner.id, conversationId: conversation.id });

    const result: any = await (tools.approve_suggestion as any).execute({ username: '@Friend.Cafe' });

    expect(result).toEqual({ success: true, message: 'Added @friend.cafe. The next market research includes it.' });
    expect(row(h, 'friend.cafe')?.status).toBe('APPROVED');
    expect(h.db.table('competitorHandle').find((entry) => entry.username === 'friend.cafe')).toMatchObject({
      brandId: brand.id,
      source: 'SUGGESTED',
    });
    expect(h.db.table('competitorHandle').filter((entry) => entry.username !== 'friend.cafe').every((entry) => entry.source === 'MANUAL')).toBe(true);

    const before = validations(h, 'friend.cafe').length;
    h.clock.advanceHours(24);
    await scout(h, brand.id);
    expect(validations(h, 'friend.cafe')).toHaveLength(before + 1);
  });

  it('approve is refused at 30 tracked accounts, and the suggestion stays SUGGESTED', async () => {
    const { h, brand, owner, conversation } = setup(['rival.a', 'rival.b']);
    await suggested(h, brand.id);
    for (let i = 0; i < 28; i++) {
      h.db.insert('competitorHandle', { brandId: brand.id, username: `filler.${i}`, validatedAt: h.clock.now(), source: 'SUGGESTED' });
    }
    const tools = h.services.tools.create({ brandId: brand.id, userId: owner.id, conversationId: conversation.id });

    const result: any = await (tools.approve_suggestion as any).execute({ username: 'friend.cafe' });

    expect(result).toEqual({ success: false, error: "You're tracking 30 accounts; remove one to add @friend.cafe" });
    expect(row(h, 'friend.cafe')?.status).toBe('SUGGESTED');
    expect(h.db.table('competitorHandle')).toHaveLength(30);
  });

  it('dismiss: never suggested again, however often competitors keep tagging it', async () => {
    const { h, brand, owner, conversation } = setup(['rival.a', 'rival.b']);
    await suggested(h, brand.id);
    const tools = h.services.tools.create({ brandId: brand.id, userId: owner.id, conversationId: conversation.id });

    const result: any = await (tools.dismiss_suggestion as any).execute({ username: 'friend.cafe' });
    expect(result).toEqual({ success: true, message: "Dismissed @friend.cafe; I won't suggest it again." });

    const messages = suggestionMessages(h, brand.id).length;
    h.clock.advanceHours(24);
    posts(h, 'rival.a', { 1: ['friend.cafe'], 2: ['friend.cafe'] });
    posts(h, 'rival.b', { 1: ['friend.cafe'] });
    await scout(h, brand.id);

    expect(row(h, 'friend.cafe')).toMatchObject({ status: 'DISMISSED', mentionCount: 2 });
    expect(suggestionMessages(h, brand.id)).toHaveLength(messages);
    await expect((tools.approve_suggestion as any).execute({ username: 'friend.cafe' })).resolves.toMatchObject({
      success: false,
    });
  });

  it('answers a handle that was never suggested with the reason', async () => {
    const { h, brand, owner, conversation } = setup();
    const tools = h.services.tools.create({ brandId: brand.id, userId: owner.id, conversationId: conversation.id });
    await expect((tools.dismiss_suggestion as any).execute({ username: 'nobody' })).resolves.toEqual({
      success: false,
      error: '@nobody is not a suggested account',
    });
  });
});
