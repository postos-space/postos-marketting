import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import {
  PostosApiError,
  PostosAuthError,
  PostosNotFoundError,
  PostosTransientError,
  type PostosApi,
} from '../../src/clients/postos/postos-api.client.js';
import { WatchJob } from '../../src/marketing-loop/jobs/watch.job.js';
import {
  describeRefusal,
  isKeyRefusal,
  isLinkBroken,
  isRetryable,
  linkBrokenAlert,
} from '../../src/marketing-loop/postos-refusal.js';
import { LINK, createMarketingHarness, type MarketingHarness } from '../support/marketing-harness.js';

/**
 * post-agent answers 404 WORKSPACE_NOT_FOUND or CLIENT_NOT_FOUND once the
 * brand's postosWorkspaceId/postosClientId no longer resolve for its key. The
 * gate, the handoff and the watch then raise one postos_link_broken alert per
 * job, carrying no secret, and otherwise drop or skip exactly as before.
 */

const SPEC = {
  pillar: 'brewing tips',
  format: 'single_image',
  hook_type: 'question',
  cta_type: 'comment',
  angle: 'Why grind size matters more than the beans you buy',
  platforms: ['INSTAGRAM'],
  suggestedLocalTime: null,
};

const LINK_ALERT = 'marketing.alert.postos_link_broken';

const linkAlerts = (h: MarketingHarness) => h.db.table('analyticsEvent').filter((event) => event.type === LINK_ALERT);
const otherAlerts = (h: MarketingHarness) =>
  h.db.table('analyticsEvent').filter((event) => event.type.startsWith('marketing.alert.') && event.type !== LINK_ALERT);
const row = (h: MarketingHarness, id: string) => h.db.table('postBrief').find((candidate) => candidate.id === id)!;

/** The brand now points at a workspace or client its key does not resolve; returns the stale id. */
function breakLink(h: MarketingHarness, brandId: string, part: 'workspace' | 'client'): string {
  const brand = h.db.table('brand').find((candidate) => candidate.id === brandId)!;
  const stale = randomUUID();
  if (part === 'workspace') brand.postosWorkspaceId = stale;
  else brand.postosClientId = stale;
  return stale;
}

/** The harness with the link alert turned into a no-op: what the loop did before the alert existed. */
function withoutLinkAlert(h: MarketingHarness): MarketingHarness {
  h.services.alerts.linkBroken = async () => undefined;
  return h;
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

/** A brief taken through the real write job to GATED, its handoff not yet delivered. */
async function gatedBrief(h: MarketingHarness, brandId: string, overrides: Record<string, unknown> = {}) {
  const brief = insertBrief(h, brandId, overrides);
  await h.run({ type: 'MARKETING_WRITE', brandId, briefIds: [brief.id] });
  h.publisher.clear();
  expect(row(h, brief.id).status).toBe('GATED');
  return row(h, brief.id);
}

/**
 * Records every Logger.error line from here on, so a test can read the alert's
 * structured `"event":"marketing.alert"` line (the harness silences output).
 */
const loggedErrors: string[] = [];
const originalError = Logger.prototype.error;
function recordErrors(): { lines: string[] } {
  Logger.prototype.error = function (this: Logger, message: unknown, ...rest: unknown[]) {
    loggedErrors.push(String(message));
    return originalError.call(this, message, ...rest);
  } as typeof Logger.prototype.error;
  return { lines: loggedErrors };
}

/** The alert's log lines. */
function alertLines(recorded: { lines: string[] }): string[] {
  return recorded.lines.filter((line) => line.includes('"event":"marketing.alert"'));
}

afterEach(() => {
  Logger.prototype.error = originalError;
  loggedErrors.length = 0;
});

describe('isLinkBroken (postos-refusal)', () => {
  it('is post-agent’s 404 WORKSPACE_NOT_FOUND or CLIENT_NOT_FOUND, and nothing else', () => {
    expect(isLinkBroken(new PostosNotFoundError('Workspace not found', 'WORKSPACE_NOT_FOUND'))).toBe(true);
    expect(isLinkBroken(new PostosNotFoundError('Client not found', 'CLIENT_NOT_FOUND'))).toBe(true);

    for (const other of [
      new PostosNotFoundError('Post not found', 'POST_NOT_FOUND'),
      new PostosNotFoundError('Media not found', 'MEDIA_NOT_FOUND'),
      new PostosNotFoundError('Social account not found', 'ACCOUNT_NOT_FOUND'),
      new PostosNotFoundError('Not found'),
      new PostosApiError('Media upload PUT was refused (HTTP 404)', 404),
      new PostosApiError('Client is archived', 409, 'CLIENT_ARCHIVED'),
      new PostosApiError('a 400 that names the code', 400, 'CLIENT_NOT_FOUND'),
      new PostosAuthError(401, 'API_KEY_REVOKED'),
      new PostosTransientError('post-agent HTTP 503', 503, 'INTERNAL_ERROR'),
      new Error('Client not found'),
    ]) {
      expect(isLinkBroken(other)).toBe(false);
    }
  });

  it('changes nothing about how the refusal is handled: not a key refusal, not retried, the same drop reason', () => {
    const error = new PostosNotFoundError('Client not found', 'CLIENT_NOT_FOUND');
    expect(isKeyRefusal(error)).toBe(false);
    expect(isRetryable(error)).toBe(false);
    expect(describeRefusal(error, 'accounts')).toEqual({
      dropReason: 'post-agent refused the account lookup (HTTP 404 CLIENT_NOT_FOUND): Client not found',
      why: 'PostOS refused the account lookup because the linked PostOS client was not found (HTTP 404 CLIENT_NOT_FOUND)',
    });
  });

  it('builds the alert from the status, the code, the step and the link ids, never from post-agent’s message', () => {
    const brand = { id: 'brand-1', postosWorkspaceId: 'ws-1', postosClientId: 'client-1', apiKey: LINK.apiKey };
    const error = new PostosNotFoundError(`Workspace not found for Bearer ${LINK.apiKey}`, 'WORKSPACE_NOT_FOUND');

    const alert = linkBrokenAlert(error, { brand, job: 'gate', step: 'validate', briefId: 'brief-1' });

    expect(alert).toEqual({
      message:
        'post-agent no longer finds the PostOS workspace brand brand-1 is linked to (HTTP 404 WORKSPACE_NOT_FOUND ' +
        'on the draft check, in the gate): its postosWorkspaceId and postosClientId no longer resolve for its key. ' +
        'Re-link the brand to the workspace and client its key belongs to.',
      data: {
        brandId: 'brand-1',
        job: 'gate',
        step: 'validate',
        status: 404,
        code: 'WORKSPACE_NOT_FOUND',
        postosWorkspaceId: 'ws-1',
        postosClientId: 'client-1',
        briefId: 'brief-1',
      },
    });
    expect(JSON.stringify(alert)).not.toContain(LINK.apiKey);
    expect(linkBrokenAlert(new PostosNotFoundError('x', 'CLIENT_NOT_FOUND'), { brand, job: 'watch', step: 'published' }))
      .toMatchObject({ message: expect.stringContaining('the PostOS client brand brand-1 is linked to'), data: { job: 'watch' } });
  });
});

describe('the gate meets a broken link', () => {
  async function scenario(silenced: boolean) {
    const h = createMarketingHarness();
    if (silenced) withoutLinkAlert(h);
    const { brand } = h.seedBrand();
    const briefs = [
      insertBrief(h, brand.id),
      insertBrief(h, brand.id, { brief: { ...SPEC, angle: 'A second angle on grind size' } }),
    ];
    const staleClientId = breakLink(h, brand.id, 'client');

    // Not the last attempt, yet the job settles: the refusal is not retried.
    const result = await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: briefs.map((brief) => brief.id) }, 1, 3);
    const outcome = {
      result,
      briefs: briefs.map((brief) => ({ status: row(h, brief.id).status, dropReason: row(h, brief.id).dropReason })),
      handoffs: h.publisher.ofType('MARKETING_HANDOFF').length,
      messages: h.messages(brand.id).map((message) => message.text),
    };
    return { h, brand, briefs, staleClientId, outcome };
  }

  it('drops every brief exactly as before and raises one alert for the whole job', async () => {
    const before = await scenario(true);
    const logged = recordErrors();
    const { h, brand, briefs, staleClientId, outcome } = await scenario(false);

    expect(outcome).toEqual(before.outcome);
    expect(outcome.briefs).toEqual([
      { status: 'DROPPED', dropReason: 'image upload failed (HTTP 404 CLIENT_NOT_FOUND): Client not found' },
      { status: 'DROPPED', dropReason: 'image upload failed (HTTP 404 CLIENT_NOT_FOUND): Client not found' },
    ]);
    expect(outcome.handoffs).toBe(0);
    expect(linkAlerts(before.h)).toHaveLength(0);

    const [alert, ...more] = linkAlerts(h);
    expect(more).toHaveLength(0);
    expect(otherAlerts(h)).toHaveLength(0);
    expect(alert).toMatchObject({
      brandId: brand.id,
      status: 'alert',
      payload: {
        brandId: brand.id,
        job: 'gate',
        step: 'image',
        status: 404,
        code: 'CLIENT_NOT_FOUND',
        postosWorkspaceId: LINK.workspaceId,
        postosClientId: staleClientId,
      },
    });
    expect(briefs.map((brief) => brief.id)).toContain(alert.payload.briefId);
    expect(alert.error).toBe(
      `post-agent no longer finds the PostOS client brand ${brand.id} is linked to (HTTP 404 CLIENT_NOT_FOUND on the ` +
        'image upload, in the gate): its postosWorkspaceId and postosClientId no longer resolve for its key. ' +
        'Re-link the brand to the workspace and client its key belongs to.',
    );

    // The structured line the CloudWatch alarm reads: once, and without the key.
    const lines = alertLines(logged);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ event: 'marketing.alert', kind: 'postos_link_broken', job: 'gate' });
    for (const text of [lines[0], JSON.stringify(alert)]) {
      expect(text).not.toContain(LINK.apiKey);
      expect(text).not.toMatch(/Bearer|pk_/);
    }
  });

  it('a text next post meets it at the account lookup: dropped and told as before, one alert naming the workspace', async () => {
    const run = async (silenced: boolean) => {
      const h = createMarketingHarness({ accounts: [{ platform: 'LINKEDIN', accountName: 'Brand LI' }] });
      if (silenced) withoutLinkAlert(h);
      const { brand } = h.seedBrand();
      const brief = insertBrief(h, brand.id, {
        kind: 'NEXT_POST',
        brief: { ...SPEC, format: 'text', platforms: ['LINKEDIN'] },
        platforms: ['LINKEDIN'],
      });
      breakLink(h, brand.id, 'workspace');
      await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [brief.id] }, 1, 3);
      return {
        h,
        outcome: {
          status: row(h, brief.id).status,
          dropReason: row(h, brief.id).dropReason,
          told: h.messages(brand.id).filter((message) => message.marketing?.kind === 'next_post_failed').map((m) => m.text),
        },
      };
    };
    const before = await run(true);
    const { h, outcome } = await run(false);

    expect(outcome).toEqual(before.outcome);
    expect(outcome).toEqual({
      status: 'DROPPED',
      dropReason: 'post-agent refused the account lookup (HTTP 404 WORKSPACE_NOT_FOUND): Workspace not found',
      told: [
        "I couldn't finish your next post: post-agent refused the account lookup (HTTP 404 WORKSPACE_NOT_FOUND): Workspace not found. I'll try again after your next post goes out, or ask me for one.",
      ],
    });
    expect(linkAlerts(h).map((alert) => [alert.payload.step, alert.payload.code])).toEqual([
      ['accounts', 'WORKSPACE_NOT_FOUND'],
    ]);
  });

  it('a broken link at the dry run alerts too, naming that step', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    const brief = insertBrief(h, brand.id);
    h.postAgent.failNext('validate', 404, 1, { message: 'Client not found', code: 'CLIENT_NOT_FOUND' });

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [brief.id] }, 1, 3);

    expect(row(h, brief.id)).toMatchObject({
      status: 'DROPPED',
      dropReason: 'post-agent refused the draft check (HTTP 404 CLIENT_NOT_FOUND): Client not found',
    });
    expect(linkAlerts(h).map((alert) => [alert.payload.step, alert.payload.briefId])).toEqual([['validate', brief.id]]);
  });

  it('alerts once per job: a second write job that meets it alerts again', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    const first = insertBrief(h, brand.id);
    const second = insertBrief(h, brand.id, { brief: { ...SPEC, angle: 'A second angle on grind size' } });
    breakLink(h, brand.id, 'client');

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [first.id] }, 1, 3);
    // A redelivery finds the brief dropped and asks post-agent nothing.
    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [first.id] }, 1, 3);
    expect(linkAlerts(h)).toHaveLength(1);

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [second.id] }, 1, 3);
    expect(linkAlerts(h).map((alert) => alert.payload.briefId)).toEqual([first.id, second.id]);
  });

  it('other refusals raise no link alert: a missing media 404, an archived client, a revoked key', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    const media = insertBrief(h, brand.id);
    h.postAgent.failNext('completeUpload', 404);
    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [media.id] }, 1, 3);
    expect(row(h, media.id).dropReason).toBe('image upload failed (HTTP 404 MEDIA_NOT_FOUND): Media not found');

    const archived = insertBrief(h, brand.id, { brief: { ...SPEC, angle: 'An archived client' } });
    h.postAgent.failNext('validate', 409);
    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [archived.id] }, 1, 3);
    expect(row(h, archived.id).status).toBe('DROPPED');

    const revoked = insertBrief(h, brand.id, { brief: { ...SPEC, angle: 'A revoked key' } });
    h.postAgent.keyStatus = 'revoked';
    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [revoked.id] }, 1, 3);
    expect(row(h, revoked.id).status).toBe('DROPPED');

    expect(linkAlerts(h)).toHaveLength(0);
    expect(otherAlerts(h).map((alert) => alert.type)).toEqual(['marketing.alert.postos_auth_failed']);
  });
});

describe('the handoff meets a broken link', () => {
  async function scenario(silenced: boolean) {
    const h = createMarketingHarness();
    if (silenced) withoutLinkAlert(h);
    const { brand } = h.seedBrand();
    const brief = await gatedBrief(h, brand.id, { kind: 'NEXT_POST' });
    const staleClientId = breakLink(h, brand.id, 'client');

    const result = await h.jobs.processor.handle({ type: 'MARKETING_HANDOFF', brandId: brand.id, briefId: brief.id }, 1, 3);
    const outcome = {
      result,
      status: row(h, brief.id).status,
      dropReason: row(h, brief.id).dropReason,
      told: h.messages(brand.id).filter((message) => message.marketing?.kind === 'handoff_failed').map((m) => m.text),
      drafts: h.postAgent.posts.size,
    };
    return { h, brand, brief, staleClientId, outcome };
  }

  it('drops the brief and tells the user exactly as before, with one alert', async () => {
    const before = await scenario(true);
    const logged = recordErrors();
    const { h, brand, brief, staleClientId, outcome } = await scenario(false);

    expect(outcome).toEqual(before.outcome);
    expect(outcome).toEqual({
      result: 'dropped',
      status: 'DROPPED',
      dropReason: 'post-agent refused the account lookup (HTTP 404 CLIENT_NOT_FOUND): Client not found',
      told: [
        "I wrote your next post but couldn't deliver it to PostOS: PostOS refused the account lookup because the linked PostOS client was not found (HTTP 404 CLIENT_NOT_FOUND). Ask me to try again or for a new post.",
      ],
      drafts: 0,
    });

    expect(linkAlerts(before.h)).toHaveLength(0);
    expect(linkAlerts(h)).toHaveLength(1);
    expect(linkAlerts(h)[0].payload).toEqual({
      brandId: brand.id,
      job: 'handoff',
      step: 'accounts',
      status: 404,
      code: 'CLIENT_NOT_FOUND',
      postosWorkspaceId: LINK.workspaceId,
      postosClientId: staleClientId,
      briefId: brief.id,
    });
    expect(otherAlerts(h)).toHaveLength(0);
    const lines = alertLines(logged);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(LINK.apiKey);
    expect(lines[0]).not.toMatch(/Bearer|pk_/);

    // The same message delivered again finds the brief dropped: no second alert.
    await expect(h.services.handoff.handoff(brief.id, 2, 3)).resolves.toBe('skipped');
    expect(linkAlerts(h)).toHaveLength(1);
  });

  it('a WORKSPACE_NOT_FOUND on the draft itself names the draft step', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    const brief = await gatedBrief(h, brand.id);
    h.postAgent.failNext('drafts', 404, 1, { message: 'Workspace not found', code: 'WORKSPACE_NOT_FOUND' });

    await expect(h.services.handoff.handoff(brief.id, 1, 3)).resolves.toBe('dropped');

    expect(row(h, brief.id).dropReason).toBe(
      'post-agent refused the draft (HTTP 404 WORKSPACE_NOT_FOUND): Workspace not found',
    );
    expect(linkAlerts(h).map((alert) => [alert.payload.step, alert.payload.code])).toEqual([
      ['draft', 'WORKSPACE_NOT_FOUND'],
    ]);
  });

  it('other refusals raise no link alert', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    const archived = await gatedBrief(h, brand.id);
    h.postAgent.failNext('drafts', 409);
    await expect(h.services.handoff.handoff(archived.id, 1, 3)).resolves.toBe('dropped');

    const revoked = await gatedBrief(h, brand.id, { brief: { ...SPEC, angle: 'A revoked key' } });
    h.postAgent.failNext('drafts', 401);
    await expect(h.services.handoff.handoff(revoked.id, 1, 3)).resolves.toBe('handoff_failed');

    expect(linkAlerts(h)).toHaveLength(0);
  });
});

describe('the watch meets a broken link', () => {
  /** The watch as Nest builds it, with the harness's alert service, over `postos`. */
  function watchOf(h: MarketingHarness, postos: PostosApi = h.postos) {
    const { brands, reader, briefs, alerts } = h.services;
    return new WatchJob(brands, reader, briefs, h.queue, h.prisma, postos, h.clock, alerts);
  }

  /** A next post the loop handed off: the watch asks post-agent whether it still awaits approval. */
  function handedOffNextPost(h: MarketingHarness, brandId: string) {
    return insertBrief(h, brandId, {
      kind: 'NEXT_POST',
      status: 'HANDED_OFF',
      postosPostId: randomUUID(),
      handedOffAt: h.clock.now(),
    });
  }

  function setup() {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    h.postAgent.publishUserPost({ text: 'Three brewing tips we wish we knew sooner', publishedAt: h.clock.now() });
    h.clock.advanceHours(25);
    return { h, brand };
  }

  it('the published-posts read still fails the job for SQS to retry, with one alert per watch', async () => {
    const control = setup();
    withoutLinkAlert(control.h);
    breakLink(control.h, control.brand.id, 'client');
    handedOffNextPost(control.h, control.brand.id);
    const before = await control.h.jobs.watch.handle({ type: 'MARKETING_WATCH', brandId: control.brand.id }).catch((error: unknown) => error);

    const { h, brand } = setup();
    const staleClientId = breakLink(h, brand.id, 'client');
    // Its status read meets the broken link too, but the client reads that 404 as "no such post".
    handedOffNextPost(h, brand.id);
    const watch = watchOf(h);
    const logged = recordErrors();

    const failed = await watch.handle({ type: 'MARKETING_WATCH', brandId: brand.id }).catch((error: unknown) => error);

    expect(before).toBeInstanceOf(PostosNotFoundError);
    expect(failed).toBeInstanceOf(PostosNotFoundError);
    expect(failed).toMatchObject({ status: 404, code: 'CLIENT_NOT_FOUND', message: (before as Error).message });
    expect(h.db.table('analyzedPost')).toHaveLength(0);
    expect(h.publisher.ofType('MARKETING_NEXT_POST')).toHaveLength(0);

    expect(linkAlerts(control.h)).toHaveLength(0);
    expect(linkAlerts(h).map((alert) => alert.payload)).toEqual([
      {
        brandId: brand.id,
        job: 'watch',
        step: 'published',
        status: 404,
        code: 'CLIENT_NOT_FOUND',
        postosWorkspaceId: LINK.workspaceId,
        postosClientId: staleClientId,
      },
    ]);
    const lines = alertLines(logged);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(LINK.apiKey);
    expect(lines[0]).not.toMatch(/Bearer|pk_/);

    // The next hourly watch (or SQS's retry) is another job: it alerts again.
    await expect(watch.handle({ type: 'MARKETING_WATCH', brandId: brand.id })).rejects.toBeInstanceOf(PostosNotFoundError);
    expect(linkAlerts(h)).toHaveLength(2);
  });

  it('a status read that meets it still counts the next post as pending: skipped as before, one alert', async () => {
    const brokenStatus = (h: MarketingHarness): PostosApi => ({
      forBrand: (brand) => ({
        ...h.postos.forBrand(brand),
        getPost: async () => {
          throw new PostosNotFoundError('Workspace not found', 'WORKSPACE_NOT_FOUND');
        },
      }),
    });

    const control = setup();
    handedOffNextPost(control.h, control.brand.id);
    handedOffNextPost(control.h, control.brand.id);
    const silent = watchOf(withoutLinkAlert(control.h), brokenStatus(control.h));
    const before = await silent.handle({ type: 'MARKETING_WATCH', brandId: control.brand.id });

    const { h, brand } = setup();
    handedOffNextPost(h, brand.id);
    handedOffNextPost(h, brand.id);
    const result = await watchOf(h, brokenStatus(h)).handle({ type: 'MARKETING_WATCH', brandId: brand.id });

    expect(before).toEqual({ skipped: 'pending_next_post' });
    expect(result).toEqual(before);
    expect(h.publisher.ofType('MARKETING_NEXT_POST')).toHaveLength(0);
    expect(linkAlerts(h).map((alert) => [alert.payload.job, alert.payload.step, alert.payload.code])).toEqual([
      ['watch', 'status', 'WORKSPACE_NOT_FOUND'],
    ]);
  });

  it('a transient status read is still pending, with no link alert', async () => {
    const { h, brand } = setup();
    handedOffNextPost(h, brand.id);
    const flaky: PostosApi = {
      forBrand: (link) => ({
        ...h.postos.forBrand(link),
        getPost: async () => {
          throw new PostosTransientError('post-agent did not respond in time', null);
        },
      }),
    };

    await expect(watchOf(h, flaky).handle({ type: 'MARKETING_WATCH', brandId: brand.id })).resolves.toEqual({
      skipped: 'pending_next_post',
    });
    expect(linkAlerts(h)).toHaveLength(0);
  });
});
