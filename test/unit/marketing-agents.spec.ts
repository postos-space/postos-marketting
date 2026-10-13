import {
  validateStrategistOutput,
  validateWriterOutput,
  buildServiceDraftRequest,
  needsImage,
  normalizeHashtags,
  variantTakesImage,
} from '../../src/marketing-loop/briefs.pure.js';
import { STRATEGIST_SCHEMA_NAME, WRITER_SCHEMA_NAME } from '../../src/marketing-loop/marketing.schemas.js';
import { STRATEGIST_SYSTEM_PROMPT } from '../../src/marketing-loop/prompts/strategist.prompt.js';
import { createMarketingHarness } from '../support/marketing-harness.js';
import { fakeMedia } from '../support/marketing-fakes.js';

const BRIEF = {
  pillar: 'brewing tips',
  format: 'single_image' as const,
  hook_type: 'question' as const,
  cta_type: 'comment' as const,
  angle: 'An angle',
  platforms: ['INSTAGRAM' as const],
  suggestedLocalTime: null,
  basedOnSignals: ['S1', 'S99'],
  basedOnDrivers: [],
};

describe('validateStrategistOutput', () => {
  const constraints = {
    pillars: ['brewing tips', 'origin stories'],
    allowedPlatforms: ['INSTAGRAM' as const, 'LINKEDIN' as const],
    count: 1,
    signalIds: new Map([['S1', 'signal-uuid-1']]),
    driverIds: new Map<string, string>(),
  };

  it('maps cited short ids to real ids and drops citations the prompt never offered', () => {
    const result = validateStrategistOutput({ rationale: '', pillarMix: [], formatMix: [], briefs: [BRIEF] }, constraints);
    expect(result.ok && result.value.briefs[0].signalIds).toEqual(['signal-uuid-1']);
  });

  it('canonicalises pillar case and refuses unknown pillars, unconnected platforms and unpublishable formats', () => {
    const ok = validateStrategistOutput(
      { rationale: '', pillarMix: [], formatMix: [], briefs: [{ ...BRIEF, pillar: 'Brewing Tips' }] },
      constraints,
    );
    expect(ok.ok && ok.value.briefs[0].pillar).toBe('brewing tips');

    const bad = validateStrategistOutput(
      {
        rationale: '',
        pillarMix: [{ pillar: 'memes', share: 1 }],
        formatMix: [],
        briefs: [{ ...BRIEF, pillar: 'memes', format: 'reel', platforms: ['INSTAGRAM', 'X'] }],
      },
      { ...constraints, count: 2 },
    );
    expect(bad.ok).toBe(false);
    const errors = bad.ok ? [] : bad.errors.join('\n');
    expect(errors).toMatch(/expected exactly 2 brief/);
    expect(errors).toMatch(/pillar "memes" is not one of/);
    expect(errors).toMatch(/X is not connected/);
    expect(errors).toMatch(/"reel" cannot be published on INSTAGRAM/);
    expect(errors).toMatch(/pillarMix\[0\]/);
  });

  it('keeps a well-formed local time and discards a malformed one', () => {
    const result = validateStrategistOutput(
      {
        rationale: '',
        pillarMix: [],
        formatMix: [],
        briefs: [{ ...BRIEF, suggestedLocalTime: 'tomorrow evening' }],
      },
      constraints,
    );
    expect(result.ok && result.value.briefs[0].suggestedLocalTime).toBeNull();
  });
});

describe('validateWriterOutput', () => {
  it('needs exactly one variant per platform and a render spec when the post has an image', () => {
    const result = validateWriterOutput(
      {
        variants: [
          { platform: 'INSTAGRAM', text: 'a', hashtags: [] },
          { platform: 'INSTAGRAM', text: 'b', hashtags: [] },
          { platform: 'X', text: 'c', hashtags: [] },
        ],
        renderSpec: null,
      },
      { format: 'single_image', platforms: ['INSTAGRAM', 'LINKEDIN'] },
      { requireRenderSpec: true },
    );
    expect(result.ok).toBe(false);
    const errors = result.ok ? '' : result.errors.join('\n');
    expect(errors).toMatch(/two variants for INSTAGRAM/);
    expect(errors).toMatch(/X, which this brief does not target/);
    expect(errors).toMatch(/missing the LINKEDIN variant/);
    expect(errors).toMatch(/renderSpec is required/);
  });
});

describe('draft request and hashtags', () => {
  it('puts the image only on variants that take one, and hashtags after a blank line', () => {
    const request = buildServiceDraftRequest({
      briefId: 'brief-1',
      brief: { format: 'text', platforms: ['INSTAGRAM', 'LINKEDIN'], suggestedLocalTime: '2026-10-07T18:30' },
      draft: {
        variants: [
          { platform: 'INSTAGRAM', text: 'Hello', hashtags: ['#a'] },
          { platform: 'LINKEDIN', text: 'Hello pros', hashtags: [] },
        ],
        renderSpec: null,
      },
      mediaId: 'media-1',
      accounts: { INSTAGRAM: 'acc-ig' },
      brandCheck: 'skipped',
      originality: 'unchecked',
    });
    expect(request).toMatchObject({ idempotencyKey: 'brief-1', externalRef: 'brief-1', scheduleAt: '2026-10-07T18:30' });
    expect(request.variants).toEqual([
      { platform: 'INSTAGRAM', socialAccountId: 'acc-ig', text: 'Hello\n\n#a', mediaIds: ['media-1'] },
      { platform: 'LINKEDIN', text: 'Hello pros', mediaIds: [] },
    ]);
  });

  it('a single_image brief carries its image on Instagram only: post-agent takes no media on Facebook, LinkedIn or X', () => {
    const brief = {
      format: 'single_image' as const,
      platforms: ['INSTAGRAM' as const, 'FACEBOOK' as const, 'LINKEDIN' as const, 'X' as const],
      suggestedLocalTime: null,
    };
    const request = buildServiceDraftRequest({
      briefId: 'brief-1',
      brief,
      draft: {
        variants: brief.platforms.map((platform) => ({ platform, text: `On ${platform}`, hashtags: [] })),
        renderSpec: null,
      },
      mediaId: 'media-1',
      accounts: {},
      brandCheck: 'passed',
      originality: 'checked',
    });

    // social_media.json has a media block for Instagram only; an image anywhere else is MEDIA_NOT_SUPPORTED.
    expect(request.variants.map((variant) => [variant.platform, variant.mediaIds])).toEqual([
      ['INSTAGRAM', ['media-1']],
      ['FACEBOOK', []],
      ['LINKEDIN', []],
      ['X', []],
    ]);
    expect(['INSTAGRAM', 'FACEBOOK', 'LINKEDIN', 'X'].map((platform) => variantTakesImage(brief, platform as never))).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });

  it('needs an image only when a platform that takes one is targeted', () => {
    expect(needsImage({ format: 'single_image', platforms: ['INSTAGRAM', 'FACEBOOK'] })).toBe(true);
    // Instagram always carries the one JPEG, whatever the format says.
    expect(needsImage({ format: 'text', platforms: ['INSTAGRAM'] })).toBe(true);
    // Nothing would carry it: no render, no upload, a text post.
    expect(needsImage({ format: 'single_image', platforms: ['FACEBOOK'] })).toBe(false);
    expect(needsImage({ format: 'single_image', platforms: ['LINKEDIN', 'X'] })).toBe(false);
    expect(needsImage({ format: 'text', platforms: ['LINKEDIN'] })).toBe(false);
  });

  it('normalises hashtags: one #, no punctuation, de-duplicated, capped', () => {
    expect(normalizeHashtags(['Coffee', '#coffee', '##Home Brew!', 'x', '#latte'], 2)).toEqual(['#Coffee', '#HomeBrew']);
  });

  it('asks post-agent to propose the time exactly when the brief has no Strategist time', () => {
    const requestFor = (suggestedLocalTime: string | null | undefined) =>
      buildServiceDraftRequest({
        briefId: 'brief-1',
        brief: { format: 'single_image', platforms: ['INSTAGRAM'], suggestedLocalTime },
        draft: { variants: [{ platform: 'INSTAGRAM', text: 'Hello', hashtags: [] }], renderSpec: null },
        mediaId: 'media-1',
        accounts: {},
        brandCheck: 'passed',
        originality: 'checked',
      });

    // No Strategist time (null from the Strategist, or absent on a stored brief): post-agent picks the slot.
    for (const none of [null, undefined]) {
      const request = requestFor(none);
      expect(request.proposeSchedule).toBe(true);
      expect(request).not.toHaveProperty('scheduleAt');
    }
    // A Strategist time goes as scheduleAt, and nothing asks post-agent for another one.
    const timed = requestFor('2026-10-07T18:30');
    expect(timed.scheduleAt).toBe('2026-10-07T18:30');
    expect(timed).not.toHaveProperty('proposeSchedule');
  });
});

describe('post-agent proposes the time of drafts without a Strategist time', () => {
  const draftCalls = (h: ReturnType<typeof createMarketingHarness>) =>
    h.postAgent.calls
      .filter((call) => call.route === 'validate' || call.route === 'drafts')
      .map((call) => ({ route: call.route, body: call.body as Record<string, unknown> }));

  it('a next-post draft asks for one on the dry run and the handoff, and gets the next Instagram slot', async () => {
    const h = createMarketingHarness();
    h.seedBrand();
    h.postAgent.publishUserPost({
      text: 'Three brewing tips we wish we knew sooner. Which one do you use?',
      publishedAt: h.clock.now(),
    });
    // Tuesday 2026-10-06 10:00 UTC (the fake client is UTC).
    h.clock.advanceHours(25);
    await h.run({ type: 'MARKETING_WATCH' });
    expect((await h.drain()).errors).toEqual([]);

    const calls = draftCalls(h);
    expect(new Set(calls.map((call) => call.route))).toEqual(new Set(['validate', 'drafts']));
    for (const { body } of calls) {
      expect(body.proposeSchedule).toBe(true);
      expect(body).not.toHaveProperty('scheduleAt');
    }
    const drafts = h.postAgent.draftsAwaitingApproval();
    expect(drafts).toHaveLength(1);
    expect(h.db.table('postBrief').find((row) => row.id === drafts[0].idempotencyKey)?.kind).toBe('NEXT_POST');
    // Instagram posts Mon–Fri at 11:00 and 18:00; 11:00 today is still more than 15 minutes away.
    expect(drafts[0].scheduledAt?.toISOString()).toBe('2026-10-06T11:00:00.000Z');
  });

  it('the drafts of a batch each ask for one and get different slots', async () => {
    const h = createMarketingHarness();
    const { brand, owner, conversation } = h.seedBrand();
    const tools = h.services.tools.create({ brandId: brand.id, userId: owner.id, conversationId: conversation.id });

    await (tools.request_batch as any).execute({ count: 3 });
    await h.drain();
    await (tools.approve_plan as any).execute({});
    expect((await h.drain()).errors).toEqual([]);

    const calls = draftCalls(h);
    expect(calls.filter((call) => call.route === 'drafts')).toHaveLength(3);
    for (const { body } of calls) {
      expect(body.proposeSchedule).toBe(true);
      expect(body).not.toHaveProperty('scheduleAt');
    }
    const drafts = h.postAgent.draftsAwaitingApproval();
    expect(drafts.map((draft) => h.db.table('postBrief').find((row) => row.id === draft.idempotencyKey)?.kind)).toEqual([
      'BATCH',
      'BATCH',
      'BATCH',
    ]);
    // Monday 09:00 UTC: each draft waiting for approval keeps the next one off its slot.
    expect(drafts.map((draft) => draft.scheduledAt?.toISOString()).sort()).toEqual([
      '2026-10-05T11:00:00.000Z',
      '2026-10-05T18:00:00.000Z',
      '2026-10-06T11:00:00.000Z',
    ]);
  });
});

describe('the Strategist prompt', () => {
  it('keeps the owner-approved suggestedLocalTime wording, and a null time asks post-agent for a slot', () => {
    // The owner ruled the Strategist prompt must not change in this build. This line predates
    // proposeSchedule, so it understates what post-agent now does; rewording it needs the owner's text
    // and a `pnpm eval:live` re-record (TODOS.md).
    expect(STRATEGIST_SYSTEM_PROMPT).not.toMatch(/proposes a slot/);
    expect(STRATEGIST_SYSTEM_PROMPT).toContain(
      '- suggestedLocalTime is null unless the inputs give a reason for a specific time; without one, post-agent proposes no time and the approver picks it in PostOS (or publishes on approval).',
    );
    const request = buildServiceDraftRequest({
      briefId: 'brief-1',
      brief: { format: 'single_image', platforms: ['INSTAGRAM'], suggestedLocalTime: null },
      draft: { variants: [{ platform: 'INSTAGRAM', text: 'Hello', hashtags: [] }], renderSpec: null },
      mediaId: 'media-1',
      accounts: {},
      brandCheck: 'passed',
      originality: 'checked',
    });
    expect(request.proposeSchedule).toBe(true);
  });
});

describe('prompts never carry competitor captions, handles or links', () => {
  it('the Strategist and Writer see labels and scores only', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand({ competitors: ['secret.rival'] });
    const captions = fakeMedia(25, { prefix: 'secret.rival', now: h.clock.now() }).map((media) => media.caption);
    h.postAgent.publishUserPost({ text: 'Our post', publishedAt: h.clock.now() });
    h.clock.advanceHours(25);
    await h.run({ type: 'MARKETING_WATCH', brandId: brand.id });
    await h.drain();

    const prompts = [...h.ai.callsFor(STRATEGIST_SCHEMA_NAME), ...h.ai.callsFor(WRITER_SCHEMA_NAME)].map((call) => call.prompt);
    expect(prompts.length).toBeGreaterThanOrEqual(2);
    for (const prompt of prompts) {
      expect(prompt).not.toContain('secret.rival');
      expect(prompt).not.toContain('instagram.com/p/');
      for (const caption of captions) expect(prompt).not.toContain(caption.slice(0, 40));
    }
    // And no caption was stored.
    expect(JSON.stringify(h.db.table('trendSignal'))).not.toContain(captions[0].slice(0, 40));
  });
});
