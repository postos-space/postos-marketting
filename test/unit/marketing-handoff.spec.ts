import { WRITER_SCHEMA_NAME } from '../../src/marketing-loop/marketing.schemas.js';
import { minhash } from '../../src/marketing-loop/minhash.pure.js';
import { createMarketingHarness, type MarketingHarness } from '../support/marketing-harness.js';

const SPEC = {
  pillar: 'brewing tips',
  format: 'single_image',
  hook_type: 'question',
  cta_type: 'comment',
  angle: 'Why grind size matters more than the beans you buy',
  platforms: ['INSTAGRAM'],
  suggestedLocalTime: null,
};

/** A brief taken through the real write job to GATED, its handoff not yet delivered. */
async function gatedBrief(h: MarketingHarness, brandId: string, overrides: Record<string, unknown> = {}) {
  const row = h.db.insert('postBrief', {
    brandId,
    kind: 'BATCH',
    status: 'PLANNED',
    brief: SPEC,
    platforms: ['INSTAGRAM'],
    pillarSetVersion: 1,
    ...overrides,
  });
  await h.run({ type: 'MARKETING_WRITE', brandId, briefIds: [row.id] });
  h.publisher.clear();
  const brief = h.db.table('postBrief').find((candidate) => candidate.id === row.id)!;
  expect(brief.status).toBe('GATED');
  return brief;
}

describe('MARKETING_HANDOFF', () => {
  it('stores the draft in post-agent and marks the brief HANDED_OFF', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    const brief = await gatedBrief(h, brand.id);

    await expect(h.jobs.processor.handle({ type: 'MARKETING_HANDOFF', brandId: brand.id, briefId: brief.id }, 1, 3)).resolves.toBe('handed_off');

    expect(brief.status).toBe('HANDED_OFF');
    expect(brief.postosPostId).toEqual(h.postAgent.draftsAwaitingApproval()[0].postId);
  });

  it('on 422 with revisionsUsed=0: back to WRITTEN with the errors, rewritten and gated again', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    const brief = await gatedBrief(h, brand.id);
    h.postAgent.failNext('drafts', 422);

    await expect(h.services.handoff.handoff(brief.id, 1, 3)).resolves.toBe('rewrite');

    expect(brief).toMatchObject({ status: 'WRITTEN', revisionsUsed: 1 });
    expect(brief.revisionReason).toMatch(/post-agent rejected the draft/);
    expect(h.publisher.ofType('MARKETING_WRITE').map((job) => job.payload.briefIds)).toEqual([[brief.id]]);

    const writerCallsBefore = h.ai.callsFor(WRITER_SCHEMA_NAME).length;
    await h.drain();
    expect(h.ai.callsFor(WRITER_SCHEMA_NAME).length).toBe(writerCallsBefore + 1);
    expect(brief.status).toBe('HANDED_OFF');
    expect(h.postAgent.draftsAwaitingApproval()).toHaveLength(1);
  });

  it('on 422 with revisionsUsed=1: HANDOFF_REJECTED, no rewrite', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    const brief = await gatedBrief(h, brand.id);
    brief.revisionsUsed = 1;
    h.postAgent.failNext('drafts', 422);

    await expect(h.services.handoff.handoff(brief.id, 1, 3)).resolves.toBe('handoff_rejected');

    expect(brief.status).toBe('HANDOFF_REJECTED');
    expect(h.publisher.ofType('MARKETING_WRITE')).toHaveLength(0);
  });

  it('on 5xx: retried by SQS, and HANDOFF_FAILED after the third attempt, with a chat message', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    const brief = await gatedBrief(h, brand.id, { kind: 'NEXT_POST' });
    h.postAgent.failNext('drafts', 503, 3);
    const writerCalls = h.ai.callsFor(WRITER_SCHEMA_NAME).length;

    await expect(h.services.handoff.handoff(brief.id, 1, 3)).rejects.toThrow(/503/);
    await expect(h.services.handoff.handoff(brief.id, 2, 3)).rejects.toThrow(/503/);
    expect(brief.status).toBe('GATED');
    await expect(h.services.handoff.handoff(brief.id, 3, 3)).resolves.toBe('handoff_failed');

    expect(brief.status).toBe('HANDOFF_FAILED');
    // A post-agent outage retries only the handoff, never the writing.
    expect(h.ai.callsFor(WRITER_SCHEMA_NAME).length).toBe(writerCalls);
    expect(h.messages(brand.id).some((message) => message.marketing?.kind === 'handoff_failed')).toBe(true);
  });

  it('is idempotent: concurrent deliveries store one post and say so once', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    const brief = await gatedBrief(h, brand.id, { kind: 'NEXT_POST' });

    // SQS delivers the message twice at once: both read GATED, both POST.
    await Promise.all([
      h.services.handoff.handoff(brief.id, 1, 3),
      h.services.handoff.handoff(brief.id, 1, 3),
    ]);
    // A late redelivery sees HANDED_OFF and does nothing.
    await expect(h.services.handoff.handoff(brief.id, 1, 3)).resolves.toBe('skipped');

    expect(h.postAgent.posts.size).toBe(1);
    expect(brief.status).toBe('HANDED_OFF');
    expect(h.messages(brand.id).filter((message) => message.marketing?.kind === 'next_post_ready')).toHaveLength(1);
  });

  it('a revoked key fails the handoff at once and alerts', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    const brief = await gatedBrief(h, brand.id);
    h.postAgent.failNext('drafts', 401);

    await expect(h.services.handoff.handoff(brief.id, 1, 3)).resolves.toBe('handoff_failed');

    expect(brief.status).toBe('HANDOFF_FAILED');
    expect(h.db.table('analyticsEvent').some((event) => event.type === 'marketing.alert.postos_auth_failed')).toBe(true);
  });

  it('sends the brief id as the idempotency key and external ref, with the gate flags', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    // One stored fingerprint, so originality can actually be checked.
    h.db.insert('trendSignal', {
      brandId: brand.id,
      scoutRunId: '00000000-0000-4000-8000-000000000002',
      source: 'HASHTAG',
      mediaId: 'h-1',
      mediaType: 'IMAGE',
      postedAt: h.clock.now(),
      pillarSetVersion: 1,
      outlierScore: 1,
      brandFit: 1,
      percentile: 1,
      finalScore: 1,
      rank: 1,
      minhash: minhash('An unrelated caption about weekend hiking trails and campfire recipes for families'),
    });
    const brief = await gatedBrief(h, brand.id);

    await h.services.handoff.handoff(brief.id, 1, 3);

    const request = h.postAgent.calls.find((call) => call.route === 'drafts')!.body as Record<string, any>;
    expect(request).toMatchObject({
      idempotencyKey: brief.id,
      externalRef: brief.id,
      source: 'MARKETING_AGENT',
      brandCheck: 'passed',
      originality: 'checked',
    });
    expect(request.variants[0].text).toMatch(/\n\n#/);
    expect(request.variants[0].mediaIds).toEqual([brief.postosMediaId]);
  });

  it('a 409 CLIENT_ARCHIVED drops the brief, naming what post-agent refused, and tells the user', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    const brief = await gatedBrief(h, brand.id, { kind: 'NEXT_POST' });
    h.postAgent.client().archived = true;

    await expect(h.services.handoff.handoff(brief.id, 1, 3)).resolves.toBe('dropped');

    expect(brief.status).toBe('DROPPED');
    expect(brief.dropReason).toBe('post-agent refused the draft (HTTP 409 CLIENT_ARCHIVED): Client is archived');
    const told = h.messages(brand.id).filter((message) => message.marketing?.kind === 'handoff_failed');
    expect(told.map((message) => message.text)).toEqual([
      "I wrote your next post but couldn't deliver it to PostOS: PostOS refused the draft because the brand's PostOS client is archived (HTTP 409 CLIENT_ARCHIVED). Ask me to try again or for a new post.",
    ]);
    expect(h.postAgent.posts.size).toBe(0);
  });

  it('a 409 IDEMPOTENCY_KEY_CONFLICT (the key is another client’s) drops the brief and says so, not "image"', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    const brief = await gatedBrief(h, brand.id);
    const otherClientId = h.postAgent.addClient({ accounts: [{ platform: 'LINKEDIN', accountName: 'Other LI' }] });
    h.postAgent.createDraft(otherClientId, {
      idempotencyKey: brief.id,
      externalRef: brief.id,
      source: 'MARKETING_AGENT',
      variants: [{ platform: 'LINKEDIN', text: 'Another client used this key first', mediaIds: [] }],
      brandCheck: 'passed',
      originality: 'checked',
    });

    await expect(h.services.handoff.handoff(brief.id, 1, 3)).resolves.toBe('dropped');

    expect(brief.status).toBe('DROPPED');
    expect(brief.dropReason).toBe(
      'post-agent refused the draft (HTTP 409 IDEMPOTENCY_KEY_CONFLICT): This idempotency key was already used for a post of another client',
    );
    expect(brief.dropReason).not.toMatch(/image/);
  });

  it('an image post-agent will not take at handoff is dropped as a refused image upload', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    const brief = await gatedBrief(h, brand.id, { kind: 'NEXT_POST' });
    // Not uploaded yet (say the gate ran before a re-render), so the handoff uploads it.
    brief.postosMediaId = null;
    h.postAgent.failNext('createUpload', 400, 1, {
      message: 'Unsupported file type image/jpeg. Allowed: image/png',
      code: 'MEDIA_TYPE_NOT_ALLOWED',
    });

    await expect(h.services.handoff.handoff(brief.id, 1, 3)).resolves.toBe('dropped');

    expect(brief.dropReason).toBe(
      'post-agent refused the image upload (HTTP 400 MEDIA_TYPE_NOT_ALLOWED): Unsupported file type image/jpeg. Allowed: image/png',
    );
    const told = h.messages(brand.id).find((message) => message.marketing?.kind === 'handoff_failed');
    expect(told?.text).toContain('PostOS refused the image upload (HTTP 400 MEDIA_TYPE_NOT_ALLOWED)');
    expect(h.postAgent.calls.some((call) => call.route === 'drafts')).toBe(false);
  });

  it('a failure post-agent did not answer with is not called a refusal', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    const brief = await gatedBrief(h, brand.id, { kind: 'NEXT_POST' });
    brief.postosMediaId = null;
    brief.imageKey = null;

    await expect(h.services.handoff.handoff(brief.id, 1, 3)).resolves.toBe('dropped');

    expect(brief.dropReason).toBe('the image upload failed: the brief has no image to upload');
    const told = h.messages(brand.id).find((message) => message.marketing?.kind === 'handoff_failed');
    expect(told?.text).toContain('the image upload failed (the brief has no image to upload)');
    expect(told?.text).not.toMatch(/refused/);
  });

  describe('which account a draft names', () => {
    const named = (h: MarketingHarness, route: 'validate' | 'drafts') =>
      h.postAgent.calls
        .filter((call) => call.route === route)
        .map((call) => (call.body as { variants: Array<{ socialAccountId?: string }> }).variants[0].socialAccountId);

    /** A user post on `accountId`, 26 hours on, the watch and everything it queues. */
    async function nextPostFrom(h: MarketingHarness, brandId: string, accountId: string) {
      h.postAgent.publishUserPost({ text: 'Our brewing tips post', publishedAt: h.clock.now(), socialAccountId: accountId });
      h.clock.advanceHours(26);
      await h.run({ type: 'MARKETING_WATCH', brandId });
      const { errors } = await h.drain();
      expect(errors).toEqual([]);
      return h.db.table('postBrief').find((row) => row.kind === 'NEXT_POST')!;
    }

    it('two ACTIVE accounts that only lack analytics scopes: the first is named, not left to ACCOUNT_AMBIGUOUS', async () => {
      const h = createMarketingHarness({
        accounts: [
          { platform: 'INSTAGRAM', accountName: 'IG a', needsReconnect: true },
          { platform: 'INSTAGRAM', accountName: 'IG b', needsReconnect: true },
        ],
      });
      const { brand } = h.seedBrand();
      const [first] = h.postAgent.accounts;

      const brief = await gatedBrief(h, brand.id);
      await expect(h.services.handoff.handoff(brief.id, 1, 3)).resolves.toBe('handed_off');

      expect(named(h, 'validate')).toEqual([first.id]);
      expect(named(h, 'drafts')).toEqual([first.id]);
    });

    it('a next post goes out on the account the post it follows went out on, and the gate checks that account', async () => {
      const h = createMarketingHarness({
        accounts: [
          { platform: 'INSTAGRAM', accountName: 'IG main' },
          { platform: 'INSTAGRAM', accountName: 'IG second' },
        ],
      });
      const { brand } = h.seedBrand();
      const second = h.postAgent.accounts.find((account) => account.accountName === 'IG second')!;

      const brief = await nextPostFrom(h, brand.id, second.id);

      expect(brief.status).toBe('HANDED_OFF');
      expect(named(h, 'validate')).toEqual([second.id]);
      expect(named(h, 'drafts')).toEqual([second.id]);
    });

    it('a next post whose account now needs a reconnect goes to an ACTIVE account, the same one the gate checked', async () => {
      const h = createMarketingHarness({
        accounts: [
          { platform: 'INSTAGRAM', accountName: 'IG main' },
          { platform: 'INSTAGRAM', accountName: 'IG old', status: 'NEEDS_RECONNECT' },
        ],
      });
      const { brand } = h.seedBrand();
      const main = h.postAgent.accounts.find((account) => account.accountName === 'IG main')!;
      const old = h.postAgent.accounts.find((account) => account.accountName === 'IG old')!;

      const brief = await nextPostFrom(h, brand.id, old.id);

      expect(brief).toMatchObject({ status: 'HANDED_OFF', revisionsUsed: 0 });
      expect(named(h, 'validate')).toEqual([main.id]);
      expect(named(h, 'drafts')).toEqual([main.id]);
      expect(h.postAgent.draftsAwaitingApproval()).toHaveLength(1);
    });
  });

  it('a proposed time post-agent refuses costs nothing: gated and handed off without it', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    // Four days before the harness clock: post-agent answers 400 SCHEDULE_TIME_INVALID.
    const brief = await gatedBrief(h, brand.id, { brief: { ...SPEC, suggestedLocalTime: '2026-10-01T09:00' } });

    await expect(h.services.handoff.handoff(brief.id, 1, 3)).resolves.toBe('handed_off');

    const scheduleAt = (route: string) =>
      h.postAgent.calls.filter((call) => call.route === route).map((call) => (call.body as { scheduleAt?: string }).scheduleAt);
    expect(scheduleAt('validate')).toEqual(['2026-10-01T09:00', undefined]);
    expect(scheduleAt('drafts')).toEqual(['2026-10-01T09:00', undefined]);
    const [stored] = h.postAgent.draftsAwaitingApproval();
    expect(stored.postId).toBe(brief.postosPostId);
    expect(stored.scheduledAt).toBeNull();
  });
});
