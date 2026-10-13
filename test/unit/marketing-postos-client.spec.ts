import { randomUUID } from 'node:crypto';
import { Logger, type LoggerService } from '@nestjs/common';
import sharp from 'sharp';
import {
  POSTOS_MAX_POST_PAGES,
  PostosApiClient,
  PostosApiError,
  PostosAuthError,
  PostosNotConfiguredError,
  PostosNotFoundError,
  PostosTransientError,
  PostosValidationError,
} from '../../src/clients/postos/postos-api.client.js';
import {
  toPostStats,
  type PostosPlatform,
  type PostosProposedSchedule,
  type ServiceDraftRequest,
} from '../../src/clients/postos/postos-api.types.js';
import { FakeClock } from '../../src/common/clock/clock.js';
import { engagementRateOf } from '../../src/marketing-loop/lift.pure.js';
import { PlanningContextService } from '../../src/marketing-loop/services/planning-context.service.js';
import { PostosAnalyticsReader } from '../../src/marketing-loop/services/postos-analytics.reader.js';
import {
  FakePostAgent,
  fakePostosApi,
  newFakeApiKey,
  pickCommonPostingSlot,
  postingSlots,
  startFakePostAgentServer,
  zonedWeekdayTime,
} from '../support/fake-post-agent.js';
import { solidJpeg } from '../support/marketing-fakes.js';
import { PLATFORM_RULES, postingWindowSlots } from '../support/post-agent-rules.js';

/**
 * The production PostosApiClient against the fake post-agent over real HTTP:
 * routes, auth header, status and envelope mapping, the response shapes,
 * paging, the upload hand-off and the refused-time retry. The fake follows
 * post-agent's service API (see its header), so this is the contract the loop
 * relies on.
 */

Logger.overrideLogger(false);

// post-agent's ids are UUIDs: a client id that is not one never gets past its ClientGuard (see below).
const LINK = { workspaceId: randomUUID(), clientId: randomUUID(), apiKey: newFakeApiKey() };
const BRAND = { id: 'brand-1', postosWorkspaceId: LINK.workspaceId, postosClientId: LINK.clientId };
const BRIEF_ID = '7b0f3c64-1a3e-4c4a-9c51-7d3c1b2f9a10';

/** The same JPEG with its baseline frame header (SOF0) relabelled as `marker`. */
function withFrameMarker(jpeg: Buffer, marker: number): Buffer {
  const copy = Buffer.from(jpeg);
  for (let offset = 2; offset + 4 <= copy.length; offset += 2 + copy.readUInt16BE(offset + 2)) {
    if (copy[offset + 1] === 0xc0) {
      copy[offset + 1] = marker;
      return copy;
    }
  }
  throw new Error('no SOF0 frame header');
}

/** Collects what the client logs at warn level, for the duration of `run`. */
async function withWarnings<T>(run: (warnings: string[]) => Promise<T>): Promise<T> {
  const warnings: string[] = [];
  const recorder: LoggerService = {
    log: () => undefined,
    error: () => undefined,
    warn: (message: string) => {
      warnings.push(message);
    },
    debug: () => undefined,
    verbose: () => undefined,
  };
  Logger.overrideLogger(recorder);
  try {
    return await run(warnings);
  } finally {
    Logger.overrideLogger(false);
  }
}

describe('PostosApiClient over HTTP', () => {
  const clock = new FakeClock();
  let fake: FakePostAgent;
  let server: { baseUrl: string; close: () => Promise<void> };
  let client: PostosApiClient;

  beforeEach(async () => {
    fake = new FakePostAgent(clock, LINK);
    server = await startFakePostAgentServer(fake);
    client = new PostosApiClient({ baseUrl: server.baseUrl }, { getApiKey: async () => LINK.apiKey });
  });

  afterEach(async () => {
    await server.close();
  });

  const request = (mediaIds: string[], extra: Partial<ServiceDraftRequest> = {}): ServiceDraftRequest => ({
    idempotencyKey: BRIEF_ID,
    externalRef: BRIEF_ID,
    source: 'MARKETING_AGENT',
    variants: [{ platform: 'INSTAGRAM', text: 'Hello\n\n#coffee', mediaIds }],
    brandCheck: 'passed',
    originality: 'checked',
    ...extra,
  });
  const routes = () => fake.calls.map((call) => call.route);
  const sent = (route: string) => fake.calls.filter((call) => call.route === route).map((call) => call.body as any);

  it('uploads a JPEG in three steps and drafts with it: 201 first, 200 on the same key', async () => {
    const api = client.forBrand(BRAND);
    const mediaId = await api.uploadJpeg(await solidJpeg(400, 500), 'brief.jpg');
    expect(fake.media.get(mediaId)).toMatchObject({ status: 'READY', mimeType: 'image/jpeg', width: 400, height: 500 });
    expect(routes()).toEqual(['createUpload', 'put', 'completeUpload']);
    expect(sent('createUpload')[0]).toEqual({ fileName: 'brief.jpg', mimeType: 'image/jpeg', sizeBytes: expect.any(Number) });

    await expect(api.validateDraft(request([mediaId]))).resolves.toEqual({
      valid: true,
      variants: [{ platform: 'INSTAGRAM', errors: [] }],
    });
    const created = await api.createDraft(request([mediaId]));
    expect(created).toMatchObject({
      created: true,
      status: 'AWAITING_APPROVAL',
      externalRef: BRIEF_ID,
      source: 'MARKETING_AGENT',
      brandCheck: 'passed',
      originality: 'checked',
      variants: [
        {
          platform: 'INSTAGRAM',
          socialAccountId: fake.accounts[0].id,
          accountName: 'Brand IG',
          status: 'DRAFT',
          validationStatus: 'PASSED',
          mediaIds: [mediaId],
        },
      ],
      // No scheduleAt, no proposed time: the approver picks one or publishes on approval.
      proposedSchedule: null,
      warnings: [],
    });
    const again = await api.createDraft(request([mediaId]));
    expect(again).toMatchObject({ created: false, postId: created.postId, warnings: [] });
    expect(fake.posts.size).toBe(1);
  });

  it('keeps a proposed time post-agent accepts, in the client timezone', async () => {
    fake.client().timezone = 'Asia/Kolkata';
    const api = client.forBrand(BRAND);
    const mediaId = await api.uploadJpeg(await solidJpeg(400, 500), 'brief.jpg');

    const created = await api.createDraft(request([mediaId], { scheduleAt: '2026-10-07T18:30' }));

    expect(created.proposedSchedule).toEqual({
      localDateTime: '2026-10-07T18:30',
      timezone: 'Asia/Kolkata',
      utc: '2026-10-07T13:00:00.000Z',
    });
  });

  it('sends proposeSchedule on both routes: the dry run ignores it, the draft comes back with the slot post-agent stored', async () => {
    // Monday 2026-10-05 09:00 UTC is 14:30 in Kolkata, so Instagram's next window time there is 18:00.
    fake.client().timezone = 'Asia/Kolkata';
    const api = client.forBrand(BRAND);
    const mediaId = await api.uploadJpeg(await solidJpeg(400, 500), 'brief.jpg');
    const proposing = request([mediaId], { proposeSchedule: true });

    await expect(api.validateDraft(proposing)).resolves.toEqual({
      valid: true,
      variants: [{ platform: 'INSTAGRAM', errors: [] }],
    });
    expect(fake.posts.size).toBe(0);
    const created = await api.createDraft(proposing);

    expect(sent('validate')[0]).toMatchObject({ proposeSchedule: true });
    expect(sent('drafts')[0]).toMatchObject({ proposeSchedule: true });
    expect(sent('drafts')[0]).not.toHaveProperty('scheduleAt');
    const proposed: PostosProposedSchedule | null = created.proposedSchedule;
    expect(proposed).toEqual({ localDateTime: '2026-10-05T18:00', timezone: 'Asia/Kolkata', utc: '2026-10-05T12:30:00.000Z' });
    expect(fake.posts.get(created.postId)?.scheduledAt?.toISOString()).toBe('2026-10-05T12:30:00.000Z');
    // A replay rebuilds the same proposal from the stored time.
    await expect(api.createDraft(proposing)).resolves.toMatchObject({ created: false, postId: created.postId, proposedSchedule: proposed });
  });

  it('reads a proposedSchedule it cannot parse as null: the draft is stored all the same', async () => {
    const odd = new PostosApiClient({ baseUrl: server.baseUrl }, { getApiKey: async () => LINK.apiKey }, async (url, init) => {
      const response = await fetch(url, init);
      if (!url.endsWith('/posts/drafts')) return response;
      const body = (await response.json()) as Record<string, unknown>;
      return Response.json({ ...body, proposedSchedule: { localDateTime: 1800, timezone: 'UTC' } }, { status: response.status });
    });
    const api = odd.forBrand(BRAND);

    const created = await api.createDraft(request([await api.uploadJpeg(await solidJpeg(400, 500), 'x.jpg')], { proposeSchedule: true }));

    expect(created).toMatchObject({ created: true, status: 'AWAITING_APPROVAL', proposedSchedule: null });
    expect(fake.posts.get(created.postId)?.scheduledAt).not.toBeNull();
  });

  it('proposeSchedule must be a boolean (400 VALIDATION_FAILED on both routes); null counts as false', async () => {
    const api = client.forBrand(BRAND);
    const notBoolean = request([], { proposeSchedule: 'true' as unknown as boolean });

    for (const send of [() => api.validateDraft(notBoolean), () => api.createDraft(notBoolean)]) {
      await expect(send()).rejects.toMatchObject({
        name: 'PostosApiError',
        status: 400,
        code: 'VALIDATION_FAILED',
        details: [{ field: 'proposeSchedule', message: 'proposeSchedule must be a boolean value' }],
      });
    }
    const mediaId = await api.uploadJpeg(await solidJpeg(400, 500), 'x.jpg');
    const created = await api.createDraft(request([mediaId], { proposeSchedule: null as unknown as boolean }));
    expect(created).toMatchObject({ created: true, proposedSchedule: null });
  });

  it('maps 422 DRAFT_VALIDATION_FAILED to per-variant errors, with nothing stored', async () => {
    const api = client.forBrand(BRAND);

    const failure = (await api.createDraft(request([])).catch((error: unknown) => error)) as PostosValidationError;

    expect(failure).toBeInstanceOf(PostosValidationError);
    expect(failure.variants).toEqual([
      {
        platform: 'INSTAGRAM',
        errors: [{ field: 'media', code: 'MEDIA_REQUIRED', message: 'INSTAGRAM requires at least 1 media item(s)' }],
      },
    ]);
    expect(failure.summary()).toBe('INSTAGRAM: MEDIA_REQUIRED INSTAGRAM requires at least 1 media item(s)');
    expect(fake.posts.size).toBe(0);
    await expect(api.validateDraft(request([]))).resolves.toEqual({ valid: false, variants: failure.variants });
  });

  it("reports one entry per request variant, in order, with post-agent's codes and fields", async () => {
    fake.addAccount({ platform: 'X', accountName: 'Brand X' });
    const api = client.forBrand(BRAND);
    const png = await sharp({ create: { width: 400, height: 400, channels: 3, background: '#123456' } }).png().toBuffer();
    const pngUpload = fake.createUpload(LINK.clientId, { fileName: 'a.png', mimeType: 'image/png', sizeBytes: png.length });
    const pngId = pngUpload.mediaId as string;
    fake.media.get(pngId)!.bytes = png;
    fake.completeUpload(LINK.clientId, pngId);
    const jpegId = await api.uploadJpeg(await solidJpeg(400, 500), 'x.jpg');

    const failure = (await api
      .createDraft(
        request([], {
          variants: [
            { platform: 'INSTAGRAM', text: 'A PNG is not accepted', mediaIds: [pngId] },
            { platform: 'LINKEDIN', text: 'No LinkedIn account here', mediaIds: [] },
            { platform: 'X', text: 'x'.repeat(281), mediaIds: [jpegId] },
            { platform: 'INSTAGRAM', socialAccountId: randomUUID(), text: 'Someone else', mediaIds: [jpegId] },
          ],
        }),
      )
      .catch((error: unknown) => error)) as PostosValidationError;

    expect(failure).toBeInstanceOf(PostosValidationError);
    expect(failure.variants).toEqual([
      {
        platform: 'INSTAGRAM',
        errors: [
          {
            field: 'media',
            code: 'UNSUPPORTED_MEDIA_TYPE',
            message: `INSTAGRAM accepts image/jpeg (media ${pngId} is image/png)`,
          },
        ],
      },
      {
        platform: 'LINKEDIN',
        errors: [
          { field: 'platform', code: 'ACCOUNT_NOT_FOUND', message: 'No active account connected for platform LINKEDIN.' },
        ],
      },
      {
        platform: 'X',
        errors: [
          {
            field: 'text',
            code: 'TEXT_TOO_LONG',
            message: 'Field "text" exceeds maximum length of 280 characters (got 281)',
          },
          {
            field: 'media',
            code: 'MEDIA_NOT_SUPPORTED',
            message: 'X posts with media are not supported yet; remove the attachment or post text only',
          },
        ],
      },
      {
        platform: 'INSTAGRAM',
        errors: [
          {
            field: 'socialAccountId',
            code: 'ACCOUNT_NOT_FOUND',
            message: expect.stringMatching(/^Social account .+ not found or not active for platform INSTAGRAM\.$/),
          },
        ],
      },
    ]);
    expect(fake.posts.size).toBe(0);
  });

  it('maps 5xx to transient, 401 to auth, 404 to not found, and a wrong workspace to 404', async () => {
    const api = client.forBrand(BRAND);
    fake.failNext('drafts', 503);
    const outage = await api.createDraft(request([])).catch((error: unknown) => error);
    expect(outage).toBeInstanceOf(PostosTransientError);
    expect((outage as Error).message).toMatch(/HTTP 503 INTERNAL_ERROR on POST \/posts\/drafts/);
    fake.failNext('accounts', 429);
    await expect(api.listAccounts()).rejects.toBeInstanceOf(PostosTransientError);

    const wrongKey = new PostosApiClient({ baseUrl: server.baseUrl }, { getApiKey: async () => newFakeApiKey() });
    await expect(wrongKey.forBrand(BRAND).listAccounts()).rejects.toBeInstanceOf(PostosAuthError);
    await expect(wrongKey.forBrand(BRAND).listAccounts()).rejects.toMatchObject({ status: 401, code: 'API_KEY_INVALID' });
    fake.keyStatus = 'revoked';
    await expect(api.listAccounts()).rejects.toMatchObject({ name: 'PostosAuthError', status: 401, code: 'API_KEY_REVOKED' });
    fake.keyStatus = 'expired';
    await expect(api.listAccounts()).rejects.toMatchObject({ name: 'PostosAuthError', status: 401, code: 'API_KEY_EXPIRED' });
    fake.keyStatus = 'active';
    fake.scopes = ['drafts:write', 'media:write'];
    await expect(api.listAccounts()).rejects.toMatchObject({
      name: 'PostosAuthError',
      status: 403,
      code: 'API_KEY_SCOPE_MISSING',
    });
    fake.scopes = ['drafts:write', 'media:write', 'analytics:read'];

    await expect(
      client.forBrand({ ...BRAND, postosWorkspaceId: 'someone-elses' }).listAccounts(),
    ).rejects.toBeInstanceOf(PostosNotFoundError);
    await expect(
      client.forBrand({ ...BRAND, postosWorkspaceId: 'someone-elses' }).listAccounts(),
    ).rejects.toMatchObject({ status: 404, code: 'WORKSPACE_NOT_FOUND' });
    await expect(client.forBrand({ ...BRAND, postosClientId: randomUUID() }).listAccounts()).rejects.toMatchObject({
      name: 'PostosNotFoundError',
      code: 'CLIENT_NOT_FOUND',
    });
    // ClientGuard looks the client up before any ParseUUIDPipe runs, and Postgres refuses a
    // non-UUID for a uuid column (Prisma P2007): post-agent answers 500, which reads as an outage.
    await expect(client.forBrand({ ...BRAND, postosClientId: 'no-such-client' }).listAccounts()).rejects.toMatchObject({
      name: 'PostosTransientError',
      status: 500,
      code: 'INTERNAL_ERROR',
    });
    await expect(api.getPost(randomUUID())).resolves.toBeNull();
    // An id that is not a UUID is post-agent's 400 BAD_REQUEST, not a missing post.
    await expect(api.getPost('no-such-post')).rejects.toMatchObject({
      name: 'PostosApiError',
      status: 400,
      code: 'BAD_REQUEST',
    });
  });

  it('sends exactly "Bearer pk_…": a key stored with surrounding whitespace still works', async () => {
    const padded = new PostosApiClient({ baseUrl: server.baseUrl }, { getApiKey: async () => ` ${LINK.apiKey}\n` });
    await expect(padded.forBrand(BRAND).listAccounts()).resolves.toHaveLength(1);
  });

  it('parses a 400 VALIDATION_FAILED: details is an array of { field, message }', async () => {
    const api = client.forBrand(BRAND);
    const bad = request([], {
      variants: [{ platform: 'INSTAGRAM', socialAccountId: 'not-a-uuid', text: 'Hi', mediaIds: [] }],
    });

    const failure = (await api.validateDraft(bad).catch((error: unknown) => error)) as PostosApiError;

    expect(failure).toBeInstanceOf(PostosApiError);
    expect(failure).not.toBeInstanceOf(PostosTransientError);
    expect(failure).toMatchObject({
      status: 400,
      code: 'VALIDATION_FAILED',
      details: [{ field: 'variants.0.socialAccountId', message: 'socialAccountId must be a UUID' }],
    });
    expect(failure.message).toBe('Validation failed; variants.0.socialAccountId: socialAccountId must be a UUID');
  });

  it('sends JSON as application/json: without that header post-agent never parses the body (400 VALIDATION_FAILED)', async () => {
    const contentTypes: Array<string | null> = [];
    const stripped = new PostosApiClient({ baseUrl: server.baseUrl }, { getApiKey: async () => LINK.apiKey }, async (url, init) => {
      const headers = new Headers(init.headers);
      contentTypes.push(headers.get('content-type'));
      headers.delete('content-type');
      // fetch then labels the string body text/plain, which Express's JSON parser skips.
      return fetch(url, { ...init, headers });
    });

    const failure = (await stripped.forBrand(BRAND).validateDraft(request([])).catch((error: unknown) => error)) as PostosApiError;

    expect(contentTypes).toEqual(['application/json']);
    expect(failure).toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
    expect([...new Set(failure.details.map((detail) => detail.field))]).toEqual([
      'idempotencyKey',
      'externalRef',
      'source',
      'variants',
      'brandCheck',
      'originality',
    ]);
    // The same request with the header passes the body checks.
    await expect(client.forBrand(BRAND).validateDraft(request([]))).resolves.toMatchObject({ valid: false });
  });

  it('puts brandCheck on the wire; the old jevCheck name is now an unknown field', async () => {
    const api = client.forBrand(BRAND);
    const mediaId = await api.uploadJpeg(await solidJpeg(400, 500), 'brief.jpg');

    await api.createDraft(request([mediaId], { brandCheck: 'skipped' }));
    expect(sent('drafts')[0]).toMatchObject({ brandCheck: 'skipped' });
    expect(sent('drafts')[0]).not.toHaveProperty('jevCheck');

    const { brandCheck: _renamed, ...rest } = request([mediaId]);
    const legacy = { ...rest, jevCheck: 'passed' } as unknown as ServiceDraftRequest;
    const failure = (await api.validateDraft(legacy).catch((error: unknown) => error)) as PostosApiError;
    expect(failure).toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
    expect(failure.details.map((detail) => detail.field)).toEqual(expect.arrayContaining(['jevCheck', 'brandCheck']));
  });

  it('reads image sizes the way post-agent does: EXIF orientation 5–8 turns them, and only SOF0–SOF2 frames count', async () => {
    const api = client.forBrand(BRAND);
    const stored = sharp({ create: { width: 400, height: 300, channels: 3, background: '#336699' } });

    const upright = await api.uploadJpeg(await stored.clone().jpeg().toBuffer(), 'upright.jpg');
    // Stored landscape, shown portrait (a phone held upright): post-agent measures it as shown.
    const turned = await api.uploadJpeg(await stored.clone().jpeg().withMetadata({ orientation: 6 }).toBuffer(), 'turned.jpg');
    const progressive = await api.uploadJpeg(await stored.clone().jpeg({ progressive: true }).toBuffer(), 'progressive.jpg');

    expect([upright, turned, progressive].map((id) => [fake.media.get(id)!.width, fake.media.get(id)!.height])).toEqual([
      [400, 300],
      [300, 400],
      [400, 300],
    ]);
    await expect(api.validateDraft(request([upright]))).resolves.toMatchObject({ valid: true });
    await expect(api.validateDraft(request([turned]))).resolves.toEqual({
      valid: false,
      variants: [
        {
          platform: 'INSTAGRAM',
          errors: [
            {
              field: 'media',
              code: 'ASPECT_RATIO_OUT_OF_RANGE',
              message: `INSTAGRAM needs an aspect ratio between 0.8 and 1.91 (width/height); media ${turned} is 300x400 (0.75)`,
            },
          ],
        },
      ],
    });

    // An arithmetic-coded frame (SOF9): sharp decodes it, image-size finds no size, so post-agent refuses it.
    const arithmetic = withFrameMarker(await stored.clone().jpeg().toBuffer(), 0xc9);
    await expect(api.uploadJpeg(arithmetic, 'arithmetic.jpg')).rejects.toMatchObject({
      name: 'PostosApiError',
      status: 400,
      code: 'MEDIA_INVALID',
      message: 'The file is not a readable image',
    });
  });

  it('reads any envelope field on its own: a message array, or odd details, still give the status and code', async () => {
    const answers = [
      { statusCode: 400, error: 'Bad Request', message: ['first problem', 'second problem'] },
      { statusCode: 409, message: 'Client is archived', code: 'CLIENT_ARCHIVED', details: 'not an array' },
    ];
    const stub = new PostosApiClient({ baseUrl: 'http://post-agent.test' }, { getApiKey: async () => LINK.apiKey }, async () => {
      const answer = answers.shift()!;
      return Response.json(answer, { status: answer.statusCode });
    });
    const api = stub.forBrand(BRAND);

    await expect(api.listAccounts()).rejects.toMatchObject({
      status: 400,
      code: undefined,
      message: 'first problem; second problem',
    });
    await expect(api.listAccounts()).rejects.toMatchObject({
      status: 409,
      code: 'CLIENT_ARCHIVED',
      message: 'Client is archived',
      details: [],
    });
  });

  it('409: CLIENT_ARCHIVED on the create routes, IDEMPOTENCY_KEY_CONFLICT for a key another client used', async () => {
    const api = client.forBrand(BRAND);
    const jpeg = await solidJpeg(400, 500);
    const otherClientId = fake.addClient({ accounts: [{ platform: 'INSTAGRAM', accountName: 'Other IG' }] });
    const other = client.forBrand({ id: 'brand-2', postosWorkspaceId: LINK.workspaceId, postosClientId: otherClientId });
    await other.createDraft(request([await other.uploadJpeg(jpeg, 'other.jpg')]));

    const conflict = await api.createDraft(request([await api.uploadJpeg(jpeg, 'mine.jpg')])).catch((error: unknown) => error);

    expect(conflict).toBeInstanceOf(PostosApiError);
    expect(conflict).not.toBeInstanceOf(PostosTransientError);
    expect(conflict).toMatchObject({
      status: 409,
      code: 'IDEMPOTENCY_KEY_CONFLICT',
      message: 'This idempotency key was already used for a post of another client',
    });

    fake.client().archived = true;
    for (const refused of [
      () => api.createDraft(request([])),
      () => api.validateDraft(request([])),
      () => api.uploadJpeg(jpeg, 'x.jpg'),
    ]) {
      await expect(refused()).rejects.toMatchObject({ name: 'PostosApiError', status: 409, code: 'CLIENT_ARCHIVED' });
    }
    // Reads are not refused for an archived client.
    await expect(api.listAccounts()).resolves.toHaveLength(1);
  });

  it('reads a draft through GET posts/drafts/:postId; 404 (unknown, or not a service draft) is null', async () => {
    const api = client.forBrand(BRAND);
    const created = await api.createDraft(request([await api.uploadJpeg(await solidJpeg(400, 500), 'x.jpg')]));

    await expect(api.getPost(created.postId)).resolves.toEqual({
      postId: created.postId,
      status: 'AWAITING_APPROVAL',
      externalRef: BRIEF_ID,
    });
    fake.approveAndPublish(created.postId, clock.now());
    await expect(api.getPost(created.postId)).resolves.toMatchObject({ status: 'PUBLISHED' });

    const userPost = fake.publishUserPost({ text: 'Mine', publishedAt: clock.now() });
    await expect(api.getPost(userPost.postId)).resolves.toBeNull();
    await expect(api.getPost(randomUUID())).resolves.toBeNull();
    expect(sent('post').map((body) => body.postId)).toEqual([created.postId, created.postId, userPost.postId, expect.any(String)]);
  });

  it('reads accounts and published posts with publishedSince, including externalRef and text', async () => {
    const api = client.forBrand(BRAND);
    const post = fake.publishUserPost({ text: 'Published text', publishedAt: clock.now() });

    const accounts = await api.listAccounts();
    const posts = await api.listPublishedPosts(accounts[0], new Date(clock.now().getTime() - 1000));

    expect(accounts).toEqual([expect.objectContaining({ accountId: fake.accounts[0].id, platform: 'INSTAGRAM' })]);
    expect(posts).toEqual([
      // A post made in PostOS: no source and no externalRef.
      expect.objectContaining({ postId: post.postId, text: 'Published text', source: null, externalRef: null }),
    ]);
    expect(await api.listPublishedPosts(accounts[0], new Date(clock.now().getTime() + 1000))).toEqual([]);
  });

  it('maps the accounts list: a bare array of AnalyticsAccountDto, without disconnected accounts', async () => {
    const instagram = fake.accounts[0];
    const linkedin = fake.addAccount({ platform: 'LINKEDIN', accountName: 'Brand LI', status: 'NEEDS_RECONNECT' });
    const x = fake.addAccount({ platform: 'X', accountName: 'Brand X', needsReconnect: true });
    fake.addAccount({ platform: 'FACEBOOK', accountName: 'Gone', status: 'DISCONNECTED' });

    const accounts = await client.forBrand(BRAND).listAccounts();

    // post-agent's order: platform (enum order), then name.
    expect(accounts).toEqual([
      // LinkedIn has no analytics API, so it never "needs a reconnect" for them.
      { accountId: linkedin.id, platform: 'LINKEDIN', name: 'Brand LI', handle: null, status: 'NEEDS_RECONNECT', needsReconnect: false },
      { accountId: instagram.id, platform: 'INSTAGRAM', name: 'Brand IG', handle: null, status: 'ACTIVE', needsReconnect: false },
      { accountId: x.id, platform: 'X', name: 'Brand X', handle: null, status: 'ACTIVE', needsReconnect: true },
    ]);
    // A draft names an ACTIVE account; needsReconnect is about analytics scopes and does not stop a draft...
    expect(PostosAnalyticsReader.accountMap(accounts)).toEqual({ INSTAGRAM: instagram.id, X: x.id });
    // ...and the Strategist plans for platforms with an ACTIVE account.
    expect(PlanningContextService.publishablePlatforms(accounts)).toEqual(['INSTAGRAM', 'X']);
  });

  it('maps a posts row: the platform from the account, text, link, first media, stats', async () => {
    const api = client.forBrand(BRAND);
    const linkedin = fake.addAccount({ platform: 'LINKEDIN', accountName: 'Brand LI' });
    const post = fake.publishUserPost({ text: '  Three tips  ', publishedAt: clock.now() });
    fake.posts.get(post.postId)!.variants[0].mediaIds = [randomUUID()];
    fake.publishUserPost({ platform: 'LINKEDIN', text: 'On LinkedIn', publishedAt: clock.now() });
    const since = new Date(clock.now().getTime() - 1000);

    const [row] = await api.listPublishedPosts({ accountId: fake.accounts[0].id, platform: 'INSTAGRAM' }, since);
    const [linkedinRow] = await api.listPublishedPosts({ accountId: linkedin.id, platform: 'LINKEDIN' }, since);

    expect(row).toEqual({
      postId: post.postId,
      variantId: post.variants[0].variantId,
      platform: 'INSTAGRAM',
      externalRef: null,
      source: null,
      text: '  Three tips  ',
      publishedAt: clock.now().toISOString(),
      mediaType: null,
      mediaCount: 1,
      permalink: post.variants[0].externalPostUrl,
      // post-agent's Instagram keys (views, reach, likes, comments, saves, shares, engagement), mapped.
      stats: { views: 1000, impressions: 1000, reach: 800, likes: 60, comments: 8, shares: 2, saves: 5, capturedAt: null },
    });
    // LinkedIn reports no analytics: the row is there, its stats are not.
    expect(linkedinRow).toMatchObject({ platform: 'LINKEDIN', text: 'On LinkedIn', mediaCount: 0, stats: null });
  });

  it('asks for range=all with publishedSince, newest first: the bound is inclusive and older posts count', async () => {
    const api = client.forBrand(BRAND);
    const account = { accountId: fake.accounts[0].id, platform: 'INSTAGRAM' };
    const old = fake.publishUserPost({ text: 'A hundred days ago', publishedAt: new Date(clock.now().getTime() - 100 * 86_400_000) });
    const recent = fake.publishUserPost({ text: 'Today', publishedAt: clock.now() });

    const sinceOld = await api.listPublishedPosts(account, old.publishedAt!);
    const afterOld = await api.listPublishedPosts(account, new Date(old.publishedAt!.getTime() + 1));

    // post-agent's default range=30 would have cut the 100-day-old post.
    expect(sinceOld.map((row) => row.postId)).toEqual([recent.postId, old.postId]);
    expect(afterOld.map((row) => row.postId)).toEqual([recent.postId]);
    expect(sent('posts')[0]).toEqual({
      accountId: account.accountId,
      query: {
        range: 'all',
        publishedSince: old.publishedAt!.toISOString(),
        sort: 'date',
        dir: 'desc',
        page: '1',
        pageSize: '50',
      },
    });
  });

  it('pages through the posts list until the last page', async () => {
    const api = client.forBrand(BRAND);
    for (let i = 0; i < 120; i++) {
      fake.publishUserPost({ text: `Post ${i}`, publishedAt: new Date(clock.now().getTime() - i * 60_000) });
    }

    const posts = await api.listPublishedPosts(
      { accountId: fake.accounts[0].id, platform: 'INSTAGRAM' },
      new Date(clock.now().getTime() - 86_400_000),
    );

    expect(posts.map((post) => post.text)).toEqual(Array.from({ length: 120 }, (_, i) => `Post ${i}`));
    expect(sent('posts').map((body) => [body.query.page, body.query.pageSize])).toEqual([
      ['1', '50'],
      ['2', '50'],
      ['3', '50'],
    ]);
  });

  it('stops at the page cap and warns that older posts were not read', async () => {
    let requests = 0;
    const endless = new PostosApiClient({ baseUrl: 'http://post-agent.test' }, { getApiKey: async () => LINK.apiKey }, async (url) => {
      requests++;
      const page = Number(new URL(url).searchParams.get('page'));
      return Response.json({
        columns: [],
        rows: [{ variantId: `v-${page}`, postId: `p-${page}`, caption: '', text: '', publishedAt: clock.now().toISOString(), stats: {} }],
        total: 5000,
        page,
        pageSize: 50,
        totalPages: 100,
        sort: 'date',
        dir: 'desc',
        range: null,
      });
    });

    const { posts, warnings } = await withWarnings(async (warnings) => ({
      posts: await endless.forBrand(BRAND).listPublishedPosts({ accountId: 'acc-1', platform: 'X' }, new Date(0)),
      warnings,
    }));

    expect(requests).toBe(POSTOS_MAX_POST_PAGES);
    expect(posts).toHaveLength(POSTOS_MAX_POST_PAGES);
    expect(warnings).toEqual([expect.stringMatching(/account acc-1: stopped after 40 pages .*older posts were not read/)]);
  });

  it('fails the upload, not as transient, when the completed media is not READY', async () => {
    const tampered = new PostosApiClient({ baseUrl: server.baseUrl }, { getApiKey: async () => LINK.apiKey }, async (url, init) => {
      const response = await fetch(url, init);
      if (!url.endsWith('/complete')) return response;
      const media = (await response.json()) as Record<string, unknown>;
      return Response.json({ ...media, status: 'FAILED', failureReason: 'The file is not a readable image' });
    });

    const failure = await tampered.forBrand(BRAND).uploadJpeg(await solidJpeg(400, 500), 'x.jpg').catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(PostosApiError);
    expect(failure).not.toBeInstanceOf(PostosTransientError);
    expect(failure).toMatchObject({ code: 'MEDIA_NOT_READY', message: expect.stringMatching(/is FAILED \(The file is not a readable image\)$/) });
  });

  it('a refused PUT fails the upload; a failing one is transient', async () => {
    const api = client.forBrand(BRAND);
    const jpeg = await solidJpeg(400, 500);
    fake.failNext('put', 403);
    const refused = await api.uploadJpeg(jpeg, 'x.jpg').catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(PostosApiError);
    expect(refused).not.toBeInstanceOf(PostosTransientError);
    fake.failNext('put', 503);
    await expect(api.uploadJpeg(jpeg, 'x.jpg')).rejects.toBeInstanceOf(PostosTransientError);
    // Nothing was completed.
    expect(routes().filter((route) => route === 'completeUpload')).toHaveLength(0);
  });

  it('times out into a transient error and treats an unreachable post-agent the same way', async () => {
    const dead = new PostosApiClient({ baseUrl: 'http://127.0.0.1:9' }, { getApiKey: async () => LINK.apiKey });
    await expect(dead.forBrand(BRAND).listAccounts()).rejects.toBeInstanceOf(PostosTransientError);
  });

  it('refuses to call out for a brand that is not linked', () => {
    expect(() => client.forBrand({ id: 'b', postosWorkspaceId: null, postosClientId: 'c' })).toThrow(
      PostosNotConfiguredError,
    );
  });

  describe('a proposed time post-agent refuses (400 SCHEDULE_TIME_INVALID)', () => {
    const PAST = '2026-10-01T09:00';

    it('createDraft: sent once more without scheduleAt, logged, and the draft is stored without a time', async () => {
      const api = client.forBrand(BRAND);
      const mediaId = await api.uploadJpeg(await solidJpeg(400, 500), 'x.jpg');

      const { created, warnings } = await withWarnings(async (warnings) => ({
        created: await api.createDraft(request([mediaId], { scheduleAt: PAST })),
        warnings,
      }));

      expect(created).toMatchObject({ created: true, proposedSchedule: null });
      const drafts = sent('drafts');
      expect(drafts).toHaveLength(2);
      expect(drafts[0]).toMatchObject({ scheduleAt: PAST });
      expect(drafts[1]).not.toHaveProperty('scheduleAt');
      expect([...fake.posts.values()][0].scheduledAt).toBeNull();
      expect(warnings).toEqual(
        expect.arrayContaining([expect.stringMatching(/refused the proposed time 2026-10-01T09:00 for 7b0f3c64.*without scheduleAt/)]),
      );
      expect(warnings.join('\n')).not.toContain(LINK.apiKey);
    });

    it('validateDraft: the same, so the gate judges the draft and not the time', async () => {
      const api = client.forBrand(BRAND);
      const mediaId = await api.uploadJpeg(await solidJpeg(400, 500), 'x.jpg');

      await expect(api.validateDraft(request([mediaId], { scheduleAt: PAST }))).resolves.toEqual({
        valid: true,
        variants: [{ platform: 'INSTAGRAM', errors: [] }],
      });
      expect(sent('validate').map((body) => body.scheduleAt)).toEqual([PAST, undefined]);
    });

    it('a second failure is surfaced, not retried again', async () => {
      const api = client.forBrand(BRAND);
      fake.failNext('drafts', 400, 2, { message: 'Scheduled time must be at least 1 minute in the future.', code: 'SCHEDULE_TIME_INVALID' });

      const failure = await api.createDraft(request([], { scheduleAt: '2026-10-07T09:00' })).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(PostosApiError);
      expect(failure).toMatchObject({ status: 400, code: 'SCHEDULE_TIME_INVALID' });
      expect(sent('drafts')).toHaveLength(2);
      expect(fake.posts.size).toBe(0);
    });

    it('is not retried for a request without scheduleAt, or for another 400', async () => {
      const api = client.forBrand(BRAND);
      fake.failNext('drafts', 400, 1, { message: 'Scheduled time is not a valid date.', code: 'SCHEDULE_TIME_INVALID' });
      await expect(api.createDraft(request([]))).rejects.toMatchObject({ code: 'SCHEDULE_TIME_INVALID' });
      expect(sent('drafts')).toHaveLength(1);

      // A time in the wrong format is a body error (VALIDATION_FAILED), not a refused time.
      await expect(api.validateDraft(request([], { scheduleAt: '2026-10-07 09:00' }))).rejects.toMatchObject({
        status: 400,
        code: 'VALIDATION_FAILED',
        details: [{ field: 'scheduleAt', message: 'scheduleAt must be a local date-time in YYYY-MM-DDTHH:mm format' }],
      });
      expect(sent('validate')).toHaveLength(1);
    });

    it('takes out only scheduleAt: the retry asks post-agent for a time only when the request already did', async () => {
      const api = client.forBrand(BRAND);
      const mediaId = await api.uploadJpeg(await solidJpeg(400, 500), 'x.jpg');

      // What buildServiceDraftRequest sends for a Strategist time (no proposeSchedule): the retry asks for none.
      const timed = await api.createDraft(request([mediaId], { scheduleAt: PAST }));
      // Both fields (the loop never sends that): the caller's proposeSchedule survives the retry.
      const otherKey = randomUUID();
      const both = await api.createDraft(
        request([mediaId], { idempotencyKey: otherKey, externalRef: otherKey, scheduleAt: PAST, proposeSchedule: true }),
      );

      expect(timed.proposedSchedule).toBeNull();
      expect(both.proposedSchedule).toEqual({ localDateTime: '2026-10-05T11:00', timezone: 'UTC', utc: '2026-10-05T11:00:00.000Z' });
      expect(sent('drafts').map((body) => [body.scheduleAt, body.proposeSchedule])).toEqual([
        [PAST, undefined],
        [undefined, undefined],
        [PAST, true],
        [undefined, true],
      ]);
    });
  });
});

/**
 * The fake proposes a time for `proposeSchedule` the way post-agent does
 * (SchedulingService.proposeDraftSlot, scheduling.pure.ts pickCommonPostingSlot),
 * so the loop's unit and E2E tests meet the proposals the real post-agent makes.
 * Through the production client, in-process.
 */
describe("the fake's proposed time (post-agent's proposeDraftSlot)", () => {
  /** A Monday. */
  const MONDAY_9AM_UTC = '2026-10-05T09:00:00.000Z';
  const MON_FRI = ['MON', 'TUE', 'WED', 'THU', 'FRI'];
  const at = (days: string[], times: string[]) => days.flatMap((day) => times.map((time) => `${day} ${time}`));

  /** A fake whose client has one ACTIVE account on each platform the loop plans for, and a READY JPEG. */
  async function setup(timezone = 'UTC') {
    const clock = new FakeClock(MONDAY_9AM_UTC);
    const fake = new FakePostAgent(
      clock,
      LINK,
      ['INSTAGRAM', 'LINKEDIN', 'FACEBOOK', 'X'].map((platform) => ({ platform })),
    );
    fake.client().timezone = timezone;
    const api = fakePostosApi(fake).forBrand(BRAND);
    const mediaId = await api.uploadJpeg(await solidJpeg(400, 500), 'brief.jpg');
    const draft = (platforms: PostosPlatform[], extra: Partial<ServiceDraftRequest> = {}): ServiceDraftRequest => {
      const key = randomUUID();
      return {
        idempotencyKey: key,
        externalRef: key,
        source: 'MARKETING_AGENT',
        variants: platforms.map((platform) => ({
          platform,
          text: `Post ${key}`,
          mediaIds: platform === 'INSTAGRAM' ? [mediaId] : [],
        })),
        proposeSchedule: true,
        brandCheck: 'passed',
        originality: 'checked',
        ...extra,
      };
    };
    /** Stores a draft and returns the UTC time post-agent proposed for it, or null. */
    const proposed = async (platforms: PostosPlatform[], extra?: Partial<ServiceDraftRequest>) =>
      (await api.createDraft(draft(platforms, extra))).proposedSchedule?.utc ?? null;
    return { clock, fake, api, draft, proposed };
  }

  it("mirrors social_media.json: each platform's posting windows and minimum gap", () => {
    const rules = Object.fromEntries(
      Object.keys(PLATFORM_RULES).map((platform) => [
        platform,
        { slots: postingWindowSlots(platform), minGapMinutes: PLATFORM_RULES[platform].scheduling?.minGapMinutes ?? null },
      ]),
    );
    expect(rules).toEqual({
      LINKEDIN: { slots: at(['TUE', 'WED', 'THU'], ['08:00', '10:00', '12:00']), minGapMinutes: 720 },
      INSTAGRAM: { slots: at(MON_FRI, ['11:00', '18:00']), minGapMinutes: 240 },
      FACEBOOK: { slots: at(MON_FRI, ['09:00', '13:00']), minGapMinutes: 240 },
      X: { slots: at(MON_FRI, ['09:00', '12:00', '17:00']), minGapMinutes: 60 },
      TIKTOK: { slots: [], minGapMinutes: null },
      YOUTUBE: { slots: [], minGapMinutes: null },
    });
  });

  it("one platform: its next window time in the client's timezone, at least 15 minutes ahead", async () => {
    const utc = await setup();
    expect(await utc.proposed(['INSTAGRAM'])).toBe('2026-10-05T11:00:00.000Z');

    // 09:00 UTC is 14:30 in Kolkata: 18:00 there.
    const kolkata = await setup('Asia/Kolkata');
    await expect(kolkata.api.createDraft(kolkata.draft(['INSTAGRAM']))).resolves.toMatchObject({
      proposedSchedule: { localDateTime: '2026-10-05T18:00', timezone: 'Asia/Kolkata', utc: '2026-10-05T12:30:00.000Z' },
    });

    const late = await setup();
    // 11:00 is only 10 minutes away.
    late.clock.set('2026-10-05T10:50:00.000Z');
    expect(await late.proposed(['INSTAGRAM'])).toBe('2026-10-05T18:00:00.000Z');
    // Friday after 18:00: the weekend has no Instagram window, so Monday 11:00.
    late.clock.set('2026-10-09T18:30:00.000Z');
    expect(await late.proposed(['INSTAGRAM'])).toBe('2026-10-12T11:00:00.000Z');
  });

  it('several platforms: the earliest slot every platform shares, or none and the draft is stored without a time', async () => {
    const { api, draft, fake, proposed } = await setup();

    // X (09:00/12:00/17:00 Mon–Fri) and LinkedIn (08:00/10:00/12:00 Tue–Thu) share 12:00 Tue–Thu.
    expect(await proposed(['X', 'LINKEDIN'])).toBe('2026-10-06T12:00:00.000Z');
    // X and Facebook (09:00/13:00 Mon–Fri) share 09:00; Monday's is now, so Tuesday's.
    expect(await proposed(['X', 'FACEBOOK'])).toBe('2026-10-06T09:00:00.000Z');
    // Instagram (11:00/18:00) and LinkedIn never coincide: no time, still 201.
    const apart = await api.createDraft(draft(['INSTAGRAM', 'LINKEDIN']));
    expect(apart).toMatchObject({ created: true, status: 'AWAITING_APPROVAL', proposedSchedule: null });
    expect(fake.posts.get(apart.postId)?.scheduledAt).toBeNull();
  });

  it('each platform keeps its own minimum gap, from busy times on that platform only', async () => {
    const { proposed } = await setup();

    // LinkedIn keeps 720 minutes: after Tuesday 08:00 the rest of Tuesday is too close.
    expect(await proposed(['LINKEDIN'])).toBe('2026-10-06T08:00:00.000Z');
    expect(await proposed(['LINKEDIN'])).toBe('2026-10-07T08:00:00.000Z');
    // X keeps 60 minutes, and LinkedIn's drafts are not busy for it: Monday 12:00.
    expect(await proposed(['X'])).toBe('2026-10-05T12:00:00.000Z');
    // Both: 12:00 on Tuesday and Wednesday is within 12 hours of LinkedIn's 08:00 drafts; Thursday's is free.
    expect(await proposed(['X', 'LINKEDIN'])).toBe('2026-10-08T12:00:00.000Z');
  });

  it('drafts sent one after another get different slots: waiting drafts with a time and scheduled posts are both busy', async () => {
    const { api, draft, fake, proposed } = await setup();

    const first = await api.createDraft(draft(['INSTAGRAM']));
    expect(first.proposedSchedule?.utc).toBe('2026-10-05T11:00:00.000Z');
    expect(await proposed(['INSTAGRAM'])).toBe('2026-10-05T18:00:00.000Z');
    expect(await proposed(['INSTAGRAM'])).toBe('2026-10-06T11:00:00.000Z');

    // Approved for its time, the first is SCHEDULED and still busy (else Monday 11:00 would come back);
    // a PostOS chat draft waiting with a time is busy too.
    fake.approveAndSchedule(first.postId);
    fake.addChatDraft({ scheduledAt: new Date('2026-10-06T18:00:00.000Z') });
    expect(await proposed(['INSTAGRAM'])).toBe('2026-10-07T11:00:00.000Z');
  });

  it("is busy only for this client's waiting or scheduled posts that have a time", async () => {
    const { api, clock, draft, fake, proposed } = await setup();

    const otherClient = fake.addClient({ accounts: [{ platform: 'INSTAGRAM', accountName: 'Other IG' }] });
    fake.addChatDraft({ clientId: otherClient, scheduledAt: new Date('2026-10-05T11:00:00.000Z') });
    // Proposed Monday 11:00, then approved and published: no longer busy.
    const published = await api.createDraft(draft(['INSTAGRAM']));
    expect(published.proposedSchedule?.utc).toBe('2026-10-05T11:00:00.000Z');
    fake.approveAndPublish(published.postId, clock.now());
    // Stored without a time.
    await expect(api.createDraft(draft(['INSTAGRAM'], { proposeSchedule: false }))).resolves.toMatchObject({
      proposedSchedule: null,
    });

    expect(await proposed(['INSTAGRAM'])).toBe('2026-10-05T11:00:00.000Z');
  });

  it("scheduleAt wins over proposeSchedule, and the draft's time is busy for the next proposal", async () => {
    const { api, draft, proposed } = await setup();

    await expect(api.createDraft(draft(['INSTAGRAM'], { scheduleAt: '2026-10-05T12:00' }))).resolves.toMatchObject({
      proposedSchedule: { localDateTime: '2026-10-05T12:00', timezone: 'UTC', utc: '2026-10-05T12:00:00.000Z' },
    });
    // Instagram keeps 240 minutes from 12:00: not 11:00, but 18:00.
    expect(await proposed(['INSTAGRAM'])).toBe('2026-10-05T18:00:00.000Z');
  });

  it('the dry run ignores it, a 422 proposes nothing, and a replay returns the stored proposal', async () => {
    const { api, clock, draft, fake } = await setup();
    const request = draft(['INSTAGRAM']);

    await expect(api.validateDraft(request)).resolves.toEqual({ valid: true, variants: [{ platform: 'INSTAGRAM', errors: [] }] });
    // Instagram without its image: 422 DRAFT_VALIDATION_FAILED, nothing stored.
    const noImage = draft(['INSTAGRAM']);
    noImage.variants[0].mediaIds = [];
    await expect(api.createDraft(noImage)).rejects.toBeInstanceOf(PostosValidationError);
    expect(fake.posts.size).toBe(0);

    // Neither took a slot.
    const created = await api.createDraft(request);
    expect(created.proposedSchedule?.utc).toBe('2026-10-05T11:00:00.000Z');
    // A day later the same key returns the stored proposal; nothing is proposed again.
    clock.advanceHours(24);
    await expect(api.createDraft(request)).resolves.toMatchObject({
      created: false,
      postId: created.postId,
      proposedSchedule: created.proposedSchedule,
    });
    expect(fake.posts.size).toBe(1);
  });

  it('pickCommonPostingSlot: none without platforms, with one without windows, or with no free slot in the horizon', () => {
    const now = new Date(MONDAY_9AM_UTC);
    const { postingWindows: windows, minGapMinutes } = PLATFORM_RULES.INSTAGRAM.scheduling!;
    const instagram = { windows, minGapMinutes, busy: [] };

    expect(pickCommonPostingSlot({ now, timeZone: 'UTC', platforms: [instagram] })?.localDateTime).toBe('2026-10-05T11:00');
    expect(pickCommonPostingSlot({ now, timeZone: 'UTC', platforms: [] })).toBeNull();
    // TikTok and YouTube have no posting windows.
    expect(pickCommonPostingSlot({ now, timeZone: 'UTC', platforms: [instagram, { windows: [], minGapMinutes: 0, busy: [] }] })).toBeNull();
    // A Saturday with a horizon of today only.
    expect(
      pickCommonPostingSlot({ now: new Date('2026-10-10T09:00:00.000Z'), timeZone: 'UTC', platforms: [instagram], horizonDays: 0 }),
    ).toBeNull();
    // Local today plus 14 days: Monday 2026-10-05 to Monday 2026-10-19, 11 weekdays with 2 times each.
    const all = postingSlots({ now, timeZone: 'UTC', windows, busy: [], minGapMinutes });
    expect(all).toHaveLength(22);
    expect(all[all.length - 1].localDateTime).toBe('2026-10-19T18:00');
    expect(pickCommonPostingSlot({ now, timeZone: 'UTC', platforms: [{ ...instagram, busy: all.map((slot) => slot.at) }] })).toBeNull();
  });

  it('skips a local time that does not exist (a daylight-saving gap) and reads weekdays in the timezone', () => {
    // New York springs forward at 02:00 on Sunday 2026-03-08; 06:00 UTC is 01:00 there.
    const slots = postingSlots({
      now: new Date('2026-03-08T06:00:00.000Z'),
      timeZone: 'America/New_York',
      windows: [{ days: ['SUN'], times: ['02:30', '09:00'] }],
      busy: [],
      minGapMinutes: 0,
      horizonDays: 0,
    });
    expect(slots.map((slot) => [slot.localDateTime, slot.at.toISOString()])).toEqual([
      ['2026-03-08T09:00', '2026-03-08T13:00:00.000Z'],
    ]);
    expect(zonedWeekdayTime(new Date('2026-10-05T12:30:00.000Z'), 'Asia/Kolkata')).toBe('MON 18:00');
    expect(zonedWeekdayTime(new Date('2026-10-05T20:00:00.000Z'), 'Asia/Tokyo')).toBe('TUE 05:00');
  });
});

describe('the in-process transport', () => {
  it('runs the production client against the fake without a socket', async () => {
    const clock = new FakeClock();
    const fake = new FakePostAgent(clock, LINK);
    fake.publishUserPost({ text: 'In-process', publishedAt: clock.now() });

    const api = fakePostosApi(fake).forBrand(BRAND);
    const [account] = await api.listAccounts();

    await expect(api.listPublishedPosts(account, new Date(0))).resolves.toEqual([
      expect.objectContaining({ text: 'In-process', platform: 'INSTAGRAM' }),
    ]);
    expect(() => fakePostosApi(fake).forBrand({ id: 'b', postosWorkspaceId: null, postosClientId: null })).toThrow(
      PostosNotConfiguredError,
    );
  });
});

describe('toPostStats: post-agent metric keys in the loop’s terms', () => {
  it('maps each alias metrics.pure.ts uses, per platform', () => {
    // Instagram
    expect(toPostStats({ reach: 700, views: 900, likes: 50, comments: 6, saves: 4, shares: 1, engagement: 6.79 })).toEqual({
      views: 900,
      impressions: 900,
      reach: 700,
      likes: 50,
      comments: 6,
      shares: 1,
      saves: 4,
      capturedAt: null,
    });
    // Facebook: reactions are its likes.
    expect(toPostStats({ views: 900, reach: 700, reactions: 30, comments: 5, shares: 2, clicks: 9, engagement: 5.11 })).toEqual({
      views: 900,
      impressions: 900,
      reach: 700,
      likes: 30,
      comments: 5,
      shares: 2,
      capturedAt: null,
    });
    // X: replies, reposts and bookmarks.
    expect(toPostStats({ views: 300, likes: 9, replies: 2, reposts: 1, bookmarks: 3, engagement: 5 })).toEqual({
      views: 300,
      impressions: 300,
      likes: 9,
      comments: 2,
      shares: 1,
      saves: 3,
      capturedAt: null,
    });
  });

  it('prefers the primary key when post-agent sends both', () => {
    expect(
      toPostStats({ impressions: 1200, views: 900, likes: 1, reactions: 2, comments: 3, replies: 4, shares: 5, reposts: 6, saves: 7, bookmarks: 8 }),
    ).toEqual({ views: 900, impressions: 1200, likes: 1, comments: 3, shares: 5, saves: 7, capturedAt: null });
  });

  it("never copies post-agent's engagement percent: lift computes every rate itself", () => {
    const stats = toPostStats({ views: 0, likes: 3, engagement: 0 });
    expect(stats).toEqual({ views: 0, impressions: 0, likes: 3, capturedAt: null });
    expect(stats).not.toHaveProperty('engagementRate');
    // Nothing to divide by: no rate at all, not post-agent's 0.
    expect(engagementRateOf(stats)).toBeNull();
    expect(engagementRateOf(toPostStats({ reach: 200, likes: 8, comments: 2, engagement: 99 }))).toBe(0.05);
  });

  it('is null when none of the counts is there, so no performance is recorded without data', () => {
    expect(toPostStats({})).toBeNull();
    expect(toPostStats({ engagement: 4.2, clicks: 3 })).toBeNull();
    expect(toPostStats({ likes: 'many', views: null })).toBeNull();
    expect(toPostStats(null)).toBeNull();
    expect(toPostStats(undefined)).toBeNull();
  });
});

describe('PostosAnalyticsReader.accountMap', () => {
  const account = (accountId: string, platform: string, status = 'ACTIVE', needsReconnect = false) => ({
    accountId,
    platform,
    name: null,
    handle: null,
    status,
    needsReconnect,
  });

  it('takes the first ACTIVE account per platform that needs no reconnect', () => {
    expect(
      PostosAnalyticsReader.accountMap([
        account('ig-reconnect', 'INSTAGRAM', 'NEEDS_RECONNECT'),
        account('ig-analytics', 'INSTAGRAM', 'ACTIVE', true),
        account('ig-1', 'INSTAGRAM'),
        account('ig-2', 'INSTAGRAM'),
        account('li-1', 'LINKEDIN', 'NEEDS_RECONNECT'),
        account('threads-1', 'THREADS'),
        // A platform post-agent may add later is skipped, not a parse error.
        account('reddit-1', 'REDDIT'),
      ]),
    ).toEqual({ INSTAGRAM: 'ig-1', THREADS: 'threads-1' });
  });

  it('falls back to an ACTIVE account that only lacks analytics scopes: post-agent drafts to it', () => {
    // Left out, two ACTIVE accounts would make post-agent answer ACCOUNT_AMBIGUOUS.
    expect(
      PostosAnalyticsReader.accountMap([
        account('ig-reconnect', 'INSTAGRAM', 'NEEDS_RECONNECT'),
        account('ig-analytics-1', 'INSTAGRAM', 'ACTIVE', true),
        account('ig-analytics-2', 'INSTAGRAM', 'ACTIVE', true),
      ]),
    ).toEqual({ INSTAGRAM: 'ig-analytics-1' });
  });
});

describe('PostosAnalyticsReader.draftAccounts', () => {
  const account = (accountId: string, platform: string, status = 'ACTIVE') => ({
    accountId,
    platform,
    name: null,
    handle: null,
    status,
    needsReconnect: false,
  });
  const accounts = [
    account('ig-main', 'INSTAGRAM'),
    account('ig-second', 'INSTAGRAM'),
    account('ig-old', 'INSTAGRAM', 'NEEDS_RECONNECT'),
    account('li-1', 'LINKEDIN'),
  ];

  it('keeps an account the brief asks for while it is an ACTIVE account of that platform', () => {
    expect(PostosAnalyticsReader.draftAccounts(accounts, { INSTAGRAM: 'ig-second' })).toEqual({
      INSTAGRAM: 'ig-second',
      LINKEDIN: 'li-1',
    });
  });

  it('falls back to the account map for one that needs a reconnect, is gone, or is on another platform', () => {
    const map = { INSTAGRAM: 'ig-main', LINKEDIN: 'li-1' };
    expect(PostosAnalyticsReader.draftAccounts(accounts, { INSTAGRAM: 'ig-old' })).toEqual(map);
    expect(PostosAnalyticsReader.draftAccounts(accounts, { INSTAGRAM: 'disconnected-since' })).toEqual(map);
    expect(PostosAnalyticsReader.draftAccounts(accounts, { INSTAGRAM: 'li-1' })).toEqual(map);
    expect(PostosAnalyticsReader.draftAccounts(accounts, { THREADS: 'th-1' })).toEqual(map);
    expect(PostosAnalyticsReader.draftAccounts(accounts)).toEqual(map);
  });
});
