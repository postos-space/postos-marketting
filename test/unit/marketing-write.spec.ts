import { minhash } from '../../src/marketing-loop/minhash.pure.js';
import { UpstreamUnavailableError } from '../../src/common/errors/app.errors.js';
import { BRAND_CHECK_SCHEMA_NAME, WRITER_SCHEMA_NAME } from '../../src/marketing-loop/marketing.schemas.js';
import { mockBrandCheckFixture, mockWriterFixture } from '../../src/ai/providers/mock-marketing.fixtures.js';
import { createMarketingHarness, type MarketingHarness } from '../support/marketing-harness.js';
import { solidJpeg } from '../support/marketing-fakes.js';

const SPEC = {
  pillar: 'brewing tips',
  format: 'single_image',
  hook_type: 'question',
  cta_type: 'comment',
  angle: 'Why grind size matters more than the beans you buy',
  platforms: ['INSTAGRAM'],
  suggestedLocalTime: null,
};

/** The brand check asks every variant for a rewrite. */
const revise = ({ prompt }: { prompt: string }) => ({
  variants: (mockBrandCheckFixture(prompt) as { variants: Array<{ platform: string }> }).variants.map((variant) => ({
    platform: variant.platform,
    verdict: 'REVISE',
    reason: 'does not sound like the brand; match its voice and audience',
  })),
});

const COMPETITOR_CAPTION =
  'Your grinder matters more than your beans. Here is the one setting change that fixed our bitter espresso for good.';

function setup() {
  const h = createMarketingHarness();
  const seeded = h.seedBrand();
  const signal = h.db.insert('trendSignal', {
    brandId: seeded.brand.id,
    scoutRunId: '00000000-0000-4000-8000-000000000001',
    source: 'COMPETITOR',
    mediaId: 'm-1',
    mediaType: 'IMAGE',
    commentsCount: 10,
    postedAt: h.clock.now(),
    labels: { format: 'single_image', hook_type: 'contrarian', cta_type: 'save', topic_pillar: 'brewing tips' },
    pillarSetVersion: 1,
    outlierScore: 3.2,
    brandFit: 0.8,
    percentile: 1,
    finalScore: 0.8,
    rank: 1,
    selected: true,
    minhash: minhash(COMPETITOR_CAPTION),
  });
  return { h, signal, ...seeded };
}

function insertBrief(h: MarketingHarness, brandId: string, overrides: Record<string, unknown> = {}) {
  return h.db.insert('postBrief', {
    brandId,
    kind: 'BATCH',
    status: 'PLANNED',
    brief: SPEC,
    platforms: ['INSTAGRAM'],
    pillarSetVersion: 1,
    ...overrides,
  });
}

const writerCalls = (h: MarketingHarness) => h.ai.callsFor(WRITER_SCHEMA_NAME).length;
const brief = (h: MarketingHarness, id: string) => h.db.table('postBrief').find((row) => row.id === id)!;

describe('MARKETING_WRITE resume by status', () => {
  it('PLANNED: writes, renders, gates, and arms the handoff', async () => {
    const { h, brand, signal } = setup();
    const row = insertBrief(h, brand.id, { signalIds: [signal.id] });

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] });

    expect(writerCalls(h)).toBe(1);
    expect(brief(h, row.id).status).toBe('GATED');
    expect(brief(h, row.id).imageKey).toMatch(/^brands\/.+\/renders\//);
    expect(h.db.table('handoffOutbox').find((outbox) => outbox.briefId === row.id)?.sentAt).not.toBeNull();
    expect(h.publisher.ofType('MARKETING_HANDOFF').map((job) => job.payload.briefId)).toEqual([row.id]);
  });

  it('WRITTEN: gates the stored draft without calling the Writer again', async () => {
    const { h, brand } = setup();
    const imageKey = `brands/${brand.id}/renders/2026/10/existing.jpg`;
    await h.storageProvider.upload({ key: imageKey, body: await solidJpeg(1024, 1280), contentType: 'image/jpeg' });
    const draft = mockWriterFixture(`Angle: ${SPEC.angle}\nPillar: brewing tips\nexactly one per platform (INSTAGRAM)\nrenderSpec: required`);
    const row = insertBrief(h, brand.id, { status: 'WRITTEN', draft, imageKey });

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] });

    expect(writerCalls(h)).toBe(0);
    expect(h.imageProvider.calls).toHaveLength(0);
    expect(brief(h, row.id).status).toBe('GATED');
  });

  it('GATED without an outbox row: writes the row and relays it; GATED already sent: does nothing', async () => {
    const { h, brand } = setup();
    const stranded = insertBrief(h, brand.id, { status: 'GATED' });
    const inFlight = insertBrief(h, brand.id, { status: 'GATED' });
    h.db.insert('handoffOutbox', { briefId: inFlight.id, enqueuedAt: h.clock.now(), sentAt: h.clock.now() });

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [stranded.id, inFlight.id] });

    expect(h.publisher.ofType('MARKETING_HANDOFF').map((job) => job.payload.briefId)).toEqual([stranded.id]);
    expect(h.db.table('handoffOutbox')).toHaveLength(2);
    expect(writerCalls(h)).toBe(0);
  });

  it('HANDED_OFF and terminal briefs are skipped', async () => {
    const { h, brand } = setup();
    const done = insertBrief(h, brand.id, { status: 'HANDED_OFF' });
    const dropped = insertBrief(h, brand.id, { status: 'DROPPED' });

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [done.id, dropped.id] });

    expect(writerCalls(h)).toBe(0);
    expect(h.publisher.ofType('MARKETING_HANDOFF')).toHaveLength(0);
  });

  it('writes the outbox row in the same transaction that sets GATED', async () => {
    const { h, brand } = setup();
    const row = insertBrief(h, brand.id);

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] });

    const upsert = h.db.log.findIndex((entry) => entry.model === 'handoffOutbox' && entry.method === 'upsert');
    expect(upsert).toBeGreaterThan(0);
    expect(h.db.log[upsert].inTransaction).toBe(true);
    expect(h.db.log[upsert - 1]).toEqual({ model: 'postBrief', method: 'updateMany', inTransaction: true });
  });
});

describe('images go only where post-agent takes them', () => {
  it('a single_image brief for Instagram and Facebook is handed off with the image on Instagram only', async () => {
    const h = createMarketingHarness({
      accounts: [
        { platform: 'INSTAGRAM', accountName: 'Brand IG' },
        { platform: 'FACEBOOK', accountName: 'Brand FB' },
      ],
    });
    const { brand } = h.seedBrand();
    const row = insertBrief(h, brand.id, {
      brief: { ...SPEC, platforms: ['FACEBOOK', 'INSTAGRAM'] },
      platforms: ['FACEBOOK', 'INSTAGRAM'],
    });

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] });
    await h.drain();

    expect(brief(h, row.id)).toMatchObject({ status: 'HANDED_OFF', revisionsUsed: 0 });
    const media = (route: string) =>
      h.postAgent.calls
        .filter((call) => call.route === route)
        .map((call) => (call.body as { variants: Array<{ platform: string; mediaIds: string[] }> }).variants)
        .map((variants) => variants.map((variant) => `${variant.platform}:${variant.mediaIds.length}`));
    expect(media('validate')).toEqual([['FACEBOOK:0', 'INSTAGRAM:1']]);
    expect(media('drafts')).toEqual([['FACEBOOK:0', 'INSTAGRAM:1']]);
    const [draft] = h.postAgent.draftsAwaitingApproval();
    expect(draft.variants.map((variant) => [variant.platform, variant.mediaIds])).toEqual([
      ['FACEBOOK', []],
      ['INSTAGRAM', [brief(h, row.id).postosMediaId]],
    ]);
  });

  it('a single_image brief for Facebook alone renders and uploads nothing, and goes out as text', async () => {
    const h = createMarketingHarness({ accounts: [{ platform: 'FACEBOOK', accountName: 'Brand FB' }] });
    const { brand } = h.seedBrand();
    const row = insertBrief(h, brand.id, { brief: { ...SPEC, platforms: ['FACEBOOK'] }, platforms: ['FACEBOOK'] });

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] });
    await h.drain();

    expect(brief(h, row.id)).toMatchObject({ status: 'HANDED_OFF', imageKey: null, postosMediaId: null });
    expect(h.imageProvider.calls).toHaveLength(0);
    expect(h.ai.callsFor(WRITER_SCHEMA_NAME)[0].prompt).toContain('renderSpec: null');
    expect(h.postAgent.calls.some((call) => call.route === 'createUpload')).toBe(false);
    expect(h.postAgent.draftsAwaitingApproval()[0].variants).toMatchObject([{ platform: 'FACEBOOK', mediaIds: [] }]);
  });
});

describe('post-agent refusals at the gate', () => {
  const alerts = (h: MarketingHarness) =>
    h.db.table('analyticsEvent').filter((event) => event.type === 'marketing.alert.postos_auth_failed');

  it('a revoked key drops the brief at once, alerts, and tells the user, without retries', async () => {
    const { h, brand } = setup();
    const row = insertBrief(h, brand.id, { kind: 'NEXT_POST' });
    h.postAgent.keyStatus = 'revoked';

    // Not the last attempt, yet nothing is left for a retry to fix.
    await expect(h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] }, 1, 3)).resolves.toBeDefined();

    expect(brief(h, row.id)).toMatchObject({
      status: 'DROPPED',
      dropReason: 'post-agent rejected the API key (HTTP 401 API_KEY_REVOKED)',
    });
    expect(alerts(h)).toHaveLength(1);
    expect(writerCalls(h)).toBe(1);
    const told = h.messages(brand.id).filter((message) => message.marketing?.kind === 'next_post_failed');
    expect(told.map((message) => message.text)).toEqual([
      "I couldn't finish your next post: post-agent rejected the API key (HTTP 401 API_KEY_REVOKED). I'll try again after your next post goes out, or ask me for one.",
    ]);
  });

  it('an expired key on a text brief (no image, so the account lookup comes first) is the same', async () => {
    const h = createMarketingHarness({ accounts: [{ platform: 'LINKEDIN', accountName: 'Brand LI' }] });
    const { brand } = h.seedBrand();
    const row = insertBrief(h, brand.id, { brief: { ...SPEC, format: 'text', platforms: ['LINKEDIN'] }, platforms: ['LINKEDIN'] });
    h.postAgent.keyStatus = 'expired';

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] }, 1, 3);

    expect(brief(h, row.id)).toMatchObject({
      status: 'DROPPED',
      dropReason: 'post-agent rejected the API key (HTTP 401 API_KEY_EXPIRED)',
    });
    expect(alerts(h)).toHaveLength(1);
  });

  it('a wrong-scope key raises one alert for the whole job, however many briefs it stops', async () => {
    const { h, brand } = setup();
    const rows = [insertBrief(h, brand.id), insertBrief(h, brand.id, { brief: { ...SPEC, angle: 'A second angle' } })];
    h.postAgent.scopes = ['drafts:write', 'analytics:read'];

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: rows.map((row) => row.id) }, 1, 3);

    expect(rows.map((row) => [brief(h, row.id).status, brief(h, row.id).dropReason])).toEqual([
      ['DROPPED', 'post-agent rejected the API key (HTTP 403 API_KEY_SCOPE_MISSING)'],
      ['DROPPED', 'post-agent rejected the API key (HTTP 403 API_KEY_SCOPE_MISSING)'],
    ]);
    expect(alerts(h)).toHaveLength(1);
  });

  it('a 409 at the dry run drops the brief at once, naming what post-agent refused', async () => {
    const { h, brand } = setup();
    const row = insertBrief(h, brand.id);
    h.postAgent.failNext('validate', 409);

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] }, 1, 3);

    expect(brief(h, row.id)).toMatchObject({
      status: 'DROPPED',
      dropReason: 'post-agent refused the draft check (HTTP 409 CLIENT_ARCHIVED): Client is archived',
    });
    expect(h.postAgent.calls.filter((call) => call.route === 'validate')).toHaveLength(1);
    expect(alerts(h)).toHaveLength(0);
  });

  it('a 404 at the account lookup drops the brief at once', async () => {
    const { h, brand } = setup();
    const row = insertBrief(h, brand.id);
    h.postAgent.failNext('accounts', 404);

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] }, 1, 3);

    expect(brief(h, row.id)).toMatchObject({
      status: 'DROPPED',
      dropReason: 'post-agent refused the account lookup (HTTP 404 CLIENT_NOT_FOUND): Client not found',
    });
  });

  it('a refused image upload names its status and code', async () => {
    const { h, brand } = setup();
    const row = insertBrief(h, brand.id);
    h.postAgent.failNext('createUpload', 400, 1, { message: 'Unsupported file type image/jpeg', code: 'MEDIA_TYPE_NOT_ALLOWED' });

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] }, 1, 3);

    expect(brief(h, row.id)).toMatchObject({
      status: 'DROPPED',
      dropReason: 'image upload failed (HTTP 400 MEDIA_TYPE_NOT_ALLOWED): Unsupported file type image/jpeg',
    });
  });

  it('a 5xx at the dry run is still retried, without writing again', async () => {
    const { h, brand } = setup();
    const row = insertBrief(h, brand.id);
    h.postAgent.failNext('validate', 503);

    await expect(h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] }, 1, 3)).rejects.toThrow(/503/);
    expect(brief(h, row.id).status).toBe('WRITTEN');

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] }, 2, 3);
    expect(brief(h, row.id).status).toBe('GATED');
    expect(writerCalls(h)).toBe(1);
  });
});

describe('Writer failures', () => {
  it('retries the Writer once, then drops the brief', async () => {
    const { h, brand } = setup();
    h.ai.handlers[WRITER_SCHEMA_NAME] = () => new Error('model unavailable');
    const row = insertBrief(h, brand.id);

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] });

    expect(writerCalls(h)).toBe(2);
    expect(brief(h, row.id).status).toBe('DROPPED');
    expect(brief(h, row.id).dropReason).toMatch(/Writer failed twice/);
  });

  it('feeds a broken answer back for the retry, and accepts the fixed one', async () => {
    const { h, brand } = setup();
    let call = 0;
    h.ai.handlers[WRITER_SCHEMA_NAME] = ({ prompt }) => {
      call++;
      const output = mockWriterFixture(prompt) as { variants: unknown[] };
      // First answer forgets the Instagram variant.
      return call === 1 ? { ...output, variants: [] } : output;
    };
    const row = insertBrief(h, brand.id);

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] });

    expect(writerCalls(h)).toBe(2);
    expect(h.ai.callsFor(WRITER_SCHEMA_NAME)[1].prompt).toContain('Your previous answer was rejected');
    expect(brief(h, row.id).status).toBe('GATED');
  });
});

describe('the gate', () => {
  it('REVISE once, then DROPPED when the rewrite still fails', async () => {
    const { h, brand } = setup();
    h.ai.handlers[BRAND_CHECK_SCHEMA_NAME] = revise;
    const row = insertBrief(h, brand.id);

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] });

    const result = brief(h, row.id);
    expect(writerCalls(h)).toBe(2);
    expect(h.ai.callsFor(WRITER_SCHEMA_NAME)[1].prompt).toContain('This is the one revision this post gets');
    expect(result.revisionsUsed).toBe(1);
    expect(result.status).toBe('DROPPED');
    expect(result.dropReason).toMatch(/still failing after its one revision/);
  });

  it('REVISE once, then GATED when the rewrite passes', async () => {
    const { h, brand } = setup();
    let gateCalls = 0;
    h.ai.handlers[BRAND_CHECK_SCHEMA_NAME] = (input) => (++gateCalls === 1 ? revise(input) : mockBrandCheckFixture(input.prompt));
    const row = insertBrief(h, brand.id);

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] });

    expect(brief(h, row.id)).toMatchObject({ status: 'GATED', revisionsUsed: 1, revisionReason: null });
  });

  it('rejects a draft whose similarity to a signal behind the brief is ≥ 0.4, with no revision', async () => {
    const { h, brand, signal } = setup();
    h.ai.handlers[WRITER_SCHEMA_NAME] = ({ prompt }) => {
      const output = mockWriterFixture(prompt) as { variants: Array<{ text: string }> };
      output.variants[0].text = COMPETITOR_CAPTION;
      return output;
    };
    const row = insertBrief(h, brand.id, { signalIds: [signal.id] });

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] });

    expect(brief(h, row.id).status).toBe('DROPPED');
    expect(brief(h, row.id).dropReason).toMatch(/too_similar/);
    expect(writerCalls(h)).toBe(1);
  });

  it('compares against the brand\'s remaining fingerprints when the brief\'s signals were deleted', async () => {
    const { h, brand } = setup();
    h.ai.handlers[WRITER_SCHEMA_NAME] = ({ prompt }) => {
      const output = mockWriterFixture(prompt) as { variants: Array<{ text: string }> };
      output.variants[0].text = COMPETITOR_CAPTION;
      return output;
    };
    const row = insertBrief(h, brand.id, { signalIds: ['00000000-0000-4000-8000-00000000dead'] });

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] });

    expect(brief(h, row.id).dropReason).toMatch(/too_similar/);
  });

  it('marks originality unchecked — never checked — when no fingerprints are left', async () => {
    const { h, brand } = setup();
    h.db.tables.trendSignal = [];
    const row = insertBrief(h, brand.id, { signalIds: [] });

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] });

    expect(brief(h, row.id)).toMatchObject({ status: 'GATED', originality: 'UNCHECKED' });
  });

  it('continues with brandCheck skipped when the brand-check model is down', async () => {
    const { h, brand } = setup();
    h.ai.handlers[BRAND_CHECK_SCHEMA_NAME] = () => new UpstreamUnavailableError('anthropic');
    const row = insertBrief(h, brand.id);

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] });

    expect(brief(h, row.id)).toMatchObject({ status: 'GATED', brandCheck: 'SKIPPED' });
  });

  it('sends a banned word back for the one revision', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand({ bannedWords: ['cheap'] });
    let call = 0;
    h.ai.handlers[WRITER_SCHEMA_NAME] = ({ prompt }) => {
      call++;
      const output = mockWriterFixture(prompt) as { variants: Array<{ text: string }> };
      if (call === 1) output.variants[0].text += ' Cheap and cheerful.';
      return output;
    };
    const row = insertBrief(h, brand.id);

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] });

    expect(h.ai.callsFor(WRITER_SCHEMA_NAME)[1].prompt).toContain('banned word(s): cheap');
    expect(brief(h, row.id).status).toBe('GATED');
  });

  it("validates through post-agent's dry run, and a validation failure takes the revision", async () => {
    const { h, brand } = setup();
    let call = 0;
    h.ai.handlers[WRITER_SCHEMA_NAME] = ({ prompt }) => {
      call++;
      const output = mockWriterFixture(prompt) as { variants: Array<{ text: string }> };
      if (call === 1) output.variants[0].text = 'x'.repeat(2300);
      return output;
    };
    const row = insertBrief(h, brand.id);

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] });

    expect(h.postAgent.calls.filter((entry) => entry.route === 'validate')).toHaveLength(2);
    expect(h.ai.callsFor(WRITER_SCHEMA_NAME)[1].prompt).toContain('TEXT_TOO_LONG');
    expect(brief(h, row.id).status).toBe('GATED');
  });
});
