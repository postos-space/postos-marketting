import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Clock } from '../../src/common/clock/clock.js';
import { PostosApiClient, type PostosApi } from '../../src/clients/postos/postos-api.client.js';
import {
  PLATFORM_RULES,
  contentIssues,
  type DraftIssue,
  type DraftMediaInfo,
  type PostingWindow,
  type Weekday,
} from './post-agent-rules.js';

/**
 * A fake post-agent that answers like post-agent's service API
 * (docs/postos-service-api.md; post-agent apps/api: src/service-api/**,
 * src/agents/tools/drafts.service.ts, src/media/media.service.ts,
 * src/analytics/analytics.service.ts, src/common/guards/api-key.guard.ts,
 * src/common/filters/all-exceptions.filter.ts) for everything the marketing
 * loop calls: the same routes, guard order, status codes, bodies, error
 * envelopes and codes.
 *
 * - Key: exactly `Bearer pk_<43 base64url>`. 401 API_KEY_INVALID / _REVOKED /
 *   _EXPIRED, 404 WORKSPACE_NOT_FOUND, 403 API_KEY_SCOPE_MISSING, then 404
 *   CLIENT_NOT_FOUND and, on the create routes, 409 CLIENT_ARCHIVED. A client
 *   id that is not a UUID is a bare 500 INTERNAL_ERROR: ClientGuard queries
 *   Postgres with it before any pipe runs.
 * - Only a body sent as `application/json` is read (Express's JSON parser,
 *   strict). Bodies and queries are checked like Nest's ValidationPipe
 *   (whitelist, forbidNonWhitelisted): 400 VALIDATION_FAILED with `details:
 *   [{ field, message }]`. Path ids that are not UUIDs are 400 BAD_REQUEST.
 * - Drafts: an idempotency key already used → 200 with that post, or 409
 *   IDEMPOTENCY_KEY_CONFLICT from another client; a bad `scheduleAt` → 400
 *   SCHEDULE_TIME_INVALID; then every variant through post-agent's checks
 *   (ACTIVE account, the client's media, social_media.json) → 422
 *   DRAFT_VALIDATION_FAILED with one `variants` entry per request variant,
 *   nothing stored. The stored time is `scheduleAt`; without it and with
 *   `proposeSchedule: true`, the slot SchedulingService.proposeDraftSlot would
 *   pick (see `proposeDraftSlot` below), or none; else none. The dry run
 *   accepts `proposeSchedule` and ignores it. The status read answers for
 *   service drafts only (404 POST_NOT_FOUND otherwise).
 * - Media: createUpload → PUT to the presigned URL (Content-Type and size are
 *   signed) → complete, which reads the bytes like image-size does (409
 *   MEDIA_UPLOAD_INCOMPLETE, 400 MEDIA_INVALID; the displayed size, EXIF
 *   orientation applied) and answers MediaDto.
 * - Analytics: accounts as a bare array, the paged posts list (pageSize ≤ 50,
 *   `range` and `publishedSince` both narrow the window), metrics in
 *   post-agent's keys per platform. User posts have source and externalRef null.
 *
 * "Now" is the test's clock. Used two ways: `fakePostosApi()` runs the
 * production PostosApiClient against it in-process (no sockets), and
 * `startFakePostAgentServer` puts the same handler behind a real HTTP server.
 */

// ── post-agent's constants ──────────────────────────────────────────────────

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const API_KEY = /^pk_[A-Za-z0-9_-]{43}$/;
const BEARER_API_KEY = /^[Bb][Ee][Aa][Rr][Ee][Rr] (pk_[A-Za-z0-9_-]{43})$/;
const LOCAL_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const ISO_DATE_TIME_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** The Platform enum, in declaration order (Postgres sorts enums by it). */
const PLATFORMS = ['LINKEDIN', 'INSTAGRAM', 'FACEBOOK', 'X', 'TIKTOK', 'YOUTUBE'];
export const FAKE_SCOPES = ['drafts:write', 'media:write', 'analytics:read'] as const;
export type FakeScope = (typeof FAKE_SCOPES)[number];

const UPLOAD_TYPES: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png' };
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const UPLOAD_URL_TTL_SECONDS = 15 * 60;
const SCHEDULE_MIN_LEAD_MS = 60_000;
const SCHEDULE_MAX_HORIZON_MS = 365 * 86_400_000;
const DUPLICATE_LOOKBACK_MS = 30 * 86_400_000;
const DEFAULT_PAGE_SIZE = 10;
const SERVICE_DRAFT_MAX_VARIANTS = 20;
const SERVICE_DRAFT_MAX_MEDIA_PER_VARIANT = 10;
const DAY_MS = 86_400_000;
/** scheduling.pure.ts POSTING_SLOT_HORIZON_DAYS: proposed slots are local today plus up to 14 days. */
const POSTING_SLOT_HORIZON_DAYS = 14;
/** suggestPostingSlots' default lead: no slot sooner than 15 minutes from now. */
const POSTING_SLOT_MIN_LEAD_MS = 15 * 60_000;
/** Variant statuses whose post's scheduledAt is busy, whatever the post's status. */
const BUSY_VARIANT_STATUSES = ['SCHEDULED', 'PUBLISHING'];

/** metrics.pure.ts: the per-post metrics each platform reports (followers are account-only). */
const POST_METRICS: Record<string, readonly string[]> = {
  INSTAGRAM: ['reach', 'views', 'likes', 'comments', 'saves', 'shares', 'engagement'],
  FACEBOOK: ['views', 'reach', 'reactions', 'comments', 'shares', 'clicks', 'engagement'],
  X: ['views', 'likes', 'replies', 'reposts', 'bookmarks', 'engagement'],
};
const PLATFORM_PRIMARY: Record<string, string> = { INSTAGRAM: 'reach', FACEBOOK: 'reach', X: 'views' };
const METRIC_LABELS: Record<string, string> = {
  impressions: 'Impressions',
  reach: 'Reach',
  views: 'Views',
  likes: 'Likes',
  reactions: 'Reactions',
  comments: 'Comments',
  replies: 'Replies',
  shares: 'Shares',
  reposts: 'Reposts',
  saves: 'Saves',
  bookmarks: 'Bookmarks',
  clicks: 'Link clicks',
  engagement: 'Engagement rate',
};
const ENGAGEMENT_PARTS = ['likes', 'reactions', 'comments', 'replies', 'shares', 'reposts', 'saves', 'bookmarks', 'clicks'];

const ERROR_TITLES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  503: 'Service Unavailable',
};

// ── State ───────────────────────────────────────────────────────────────────

export type FakeAccountStatus = 'ACTIVE' | 'NEEDS_RECONNECT' | 'DISCONNECTED';

/** A social account of one client (post-agent's SocialAccount). */
export interface FakeAccount {
  id: string;
  clientId: string;
  platform: string;
  accountType: 'PERSON' | 'ORGANIZATION';
  accountName: string;
  avatarUrl: string | null;
  status: FakeAccountStatus;
  followerCount: number | null;
  /** Analytics need a reconnect (missing scopes); publishing is unaffected. */
  needsReconnect: boolean;
}

export type FakeAccountInput = Partial<Omit<FakeAccount, 'platform' | 'clientId'>> & { platform: string };

export interface FakeClient {
  clientId: string;
  /** IANA timezone `scheduleAt` is read in and proposed slots are picked in. */
  timezone: string;
  archived: boolean;
}

export interface FakeVariant {
  variantId: string;
  platform: string;
  socialAccountId: string;
  text: string;
  mediaIds: string[];
  /** post-agent's VariantStatus: DRAFT until approved, PUBLISHED once out. */
  status: string;
  publishedAt: Date | null;
  externalPostUrl: string | null;
  /** Latest value per post-agent metric key; empty until the analytics sync ran. */
  stats: Record<string, number>;
}

export interface FakePost {
  postId: string;
  clientId: string;
  /** post-agent's PostStatus. */
  status: string;
  /** Service drafts only, like source, externalRef and the two checks. */
  idempotencyKey: string | null;
  externalRef: string | null;
  source: string | null;
  brandCheck: string | null;
  originality: string | null;
  scheduledAt: Date | null;
  publishedAt: Date | null;
  createdAt: Date;
  variants: FakeVariant[];
}

export interface FakeMedia {
  mediaId: string;
  clientId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  /** What was PUT to the presigned URL. */
  bytes: Buffer | null;
  status: 'PENDING' | 'READY' | 'FAILED';
  width: number | null;
  height: number | null;
  failureReason: string | null;
  createdAt: Date;
  uploadSignature: string;
  uploadExpiresAt: Date;
}

export type Route =
  | 'validate'
  | 'drafts'
  | 'post'
  | 'createUpload'
  | 'put'
  | 'completeUpload'
  | 'accounts'
  | 'posts'
  | 'postDetail';

export interface FakeHttpRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  /** Lower-case names. */
  headers: Record<string, string | undefined>;
  body: Buffer;
}

export interface FakeHttpResponse {
  status: number;
  json?: unknown;
  text?: string;
  contentType?: string;
}

/** A post-agent error response: status and envelope. */
export class FakePostAgentError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
  ) {
    super(`fake post-agent HTTP ${status}`);
  }
}

/** A key in post-agent's format: `pk_` + 32 random bytes in base64url. */
export function newFakeApiKey(): string {
  return `pk_${randomBytes(32).toString('base64url')}`;
}

/** The base URL of the in-process transport `fakePostosApi()` uses. */
export const IN_PROCESS_BASE_URL = 'http://post-agent.in-process.invalid';

/** Engagement counts a test thinks in; `postAgentStats` turns them into a platform's metric keys. */
export interface FakeCounts {
  views: number;
  reach: number;
  likes: number;
  comments: number;
  shares: number;
  saves: number;
}

const USER_POST_COUNTS: FakeCounts = { views: 1000, reach: 800, likes: 60, comments: 8, shares: 2, saves: 5 };
const APPROVED_POST_COUNTS: FakeCounts = { views: 900, reach: 700, likes: 50, comments: 6, shares: 1, saves: 4 };

/**
 * What post-agent's analytics sync stores for a post on `platform`: only that
 * platform's metric keys, plus its `engagement` percent (parts ÷ views, or
 * reach, × 100; 0 with nothing to divide by). LinkedIn reports none.
 */
export function postAgentStats(platform: string, counts: FakeCounts): Record<string, number> {
  const byKey: Record<string, number> = {
    views: counts.views,
    reach: counts.reach,
    likes: counts.likes,
    reactions: counts.likes,
    comments: counts.comments,
    replies: counts.comments,
    shares: counts.shares,
    reposts: counts.shares,
    saves: counts.saves,
    bookmarks: counts.saves,
    clicks: 0,
  };
  const keys = POST_METRICS[platform] ?? [];
  const stats: Record<string, number> = {};
  for (const key of keys) {
    if (key in byKey) stats[key] = byKey[key];
  }
  if (keys.includes('engagement')) {
    const parts = ENGAGEMENT_PARTS.reduce((sum, key) => sum + (stats[key] ?? 0), 0);
    const denominator = (stats.views ?? 0) > 0 ? stats.views : (stats.reach ?? 0) > 0 ? stats.reach : 0;
    stats.engagement = denominator > 0 ? Math.round((parts / denominator) * 100 * 100) / 100 : 0;
  }
  return stats;
}

// ── The fake ────────────────────────────────────────────────────────────────

interface DraftVariantDto {
  platform: string;
  socialAccountId?: string;
  text: string;
  mediaIds: string[];
}

interface DraftDto {
  idempotencyKey: string;
  externalRef: string;
  source: string;
  variants: DraftVariantDto[];
  scheduleAt?: string;
  /** false when absent or null (@IsOptional). */
  proposeSchedule: boolean;
  brandCheck: string;
  originality: string;
}

interface VariantReport {
  platform: string;
  errors: DraftIssue[];
}

type Detail = { field: string; message: string };

export class FakePostAgent {
  readonly posts = new Map<string, FakePost>();
  readonly media = new Map<string, FakeMedia>();
  readonly clients = new Map<string, FakeClient>();
  /** Every account of every client. */
  readonly accounts: FakeAccount[] = [];
  /** Every request that got past the key and client checks. */
  readonly calls: Array<{ route: Route; body?: unknown }> = [];
  /** Scopes of the key in `link`. */
  scopes: FakeScope[] = [...FAKE_SCOPES];
  /** `ownerRemoved`: the key owner left the workspace. */
  keyStatus: 'active' | 'revoked' | 'expired' | 'ownerRemoved' = 'active';
  storageConfigured = true;
  baseUrl = IN_PROCESS_BASE_URL;
  uploadBaseUrl = 'http://uploads.in-process.invalid';
  private readonly failures: Array<{
    route: Route;
    status: number;
    times: number;
    body?: Record<string, unknown>;
  }> = [];

  constructor(
    private readonly clock: Clock,
    /** The workspace, its first client, and a key for that workspace. */
    readonly link: { workspaceId: string; clientId: string; apiKey: string },
    accounts: FakeAccountInput[] = [{ platform: 'INSTAGRAM', accountName: 'Brand IG' }],
  ) {
    if (!API_KEY.test(link.apiKey)) {
      throw new Error('fake post-agent: a key is pk_ + 43 base64url characters (use newFakeApiKey())');
    }
    if (!UUID.test(link.workspaceId) || !UUID.test(link.clientId)) {
      throw new Error('fake post-agent: workspace and client ids are UUIDs, as post-agent hands them out');
    }
    this.addClient({ clientId: link.clientId, accounts });
  }

  /** Another client of the same workspace. */
  addClient(
    input: { clientId?: string; timezone?: string; archived?: boolean; accounts?: FakeAccountInput[] } = {},
  ): string {
    const clientId = input.clientId ?? randomUUID();
    this.clients.set(clientId, { clientId, timezone: input.timezone ?? 'UTC', archived: input.archived ?? false });
    for (const account of input.accounts ?? []) this.addAccount(account, clientId);
    return clientId;
  }

  addAccount(input: FakeAccountInput, clientId = this.link.clientId): FakeAccount {
    const account: FakeAccount = {
      id: input.id ?? randomUUID(),
      clientId,
      platform: input.platform,
      accountType: input.accountType ?? 'PERSON',
      accountName: input.accountName ?? `Brand ${input.platform}`,
      avatarUrl: input.avatarUrl ?? null,
      status: input.status ?? 'ACTIVE',
      followerCount: input.followerCount ?? 1200,
      needsReconnect: input.needsReconnect ?? false,
    };
    this.accounts.push(account);
    return account;
  }

  client(clientId = this.link.clientId): FakeClient {
    const client = this.clients.get(clientId);
    if (!client) throw new Error(`fake post-agent: no client ${clientId}`);
    return client;
  }

  /**
   * Make the next `times` requests to `route` fail with `status` and
   * post-agent's envelope for it (merged with `body`), after the key and
   * client checks, before anything else.
   */
  failNext(route: Route, status: number, times = 1, body?: Record<string, unknown>): void {
    this.failures.push({ route, status, times, body });
  }

  // ── transport ─────────────────────────────────────────────────────────────

  /** One HTTP request, answered the way post-agent (or, for uploads, S3) would. */
  handle(request: FakeHttpRequest): FakeHttpResponse {
    try {
      return this.dispatch(request);
    } catch (error) {
      if (error instanceof FakePostAgentError) return { status: error.status, json: error.body };
      // A bug in the fake or the test: say so instead of hiding it like post-agent's 500 does.
      return {
        status: 500,
        json: {
          statusCode: 500,
          error: 'Internal Server Error',
          message: `fake post-agent crashed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`,
          code: 'INTERNAL_ERROR',
        },
      };
    }
  }

  /** `fetch` for the production client, without a socket. */
  async fetch(input: string, init: RequestInit = {}): Promise<Response> {
    const url = new URL(input);
    const reachable = [this.baseUrl, this.uploadBaseUrl, IN_PROCESS_BASE_URL].map((base) => new URL(base).origin);
    if (!reachable.includes(url.origin)) throw new TypeError('fetch failed');
    if (init.signal?.aborted) throw init.signal.reason;
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const result = this.handle({
      method: (init.method ?? 'GET').toUpperCase(),
      path: url.pathname,
      query: url.searchParams,
      headers,
      body: toBuffer(init.body),
    });
    const payload = result.json !== undefined ? JSON.stringify(result.json) : (result.text ?? null);
    const contentType = result.json !== undefined ? 'application/json; charset=utf-8' : result.contentType;
    return new Response(payload, {
      status: result.status,
      headers: payload !== null && contentType ? { 'Content-Type': contentType } : undefined,
    });
  }

  private dispatch(request: FakeHttpRequest): FakeHttpResponse {
    const upload = /^\/__upload\/([^/]+)$/.exec(request.path);
    if (upload) return this.putUpload(decodeURIComponent(upload[1]), request);

    const scoped = /^\/api\/v1\/service\/workspaces\/([^/]+)\/clients\/([^/]+)(\/.*)$/.exec(request.path);
    const found = scoped ? findRoute(request.method, scoped[3]) : null;
    if (!scoped || !found) {
      const message = `Cannot ${request.method} ${request.path}`;
      throw failure(404, message, notFoundCode(message));
    }
    const { spec, params } = found;

    // Express parses the body before any guard runs, and only a JSON one: without
    // `Content-Type: application/json` the body stays unread and the
    // ValidationPipe sees {} (400 VALIDATION_FAILED for every required field).
    const readsBody = spec.method === 'POST' && isJsonRequest(request.headers['content-type']);
    const body = readsBody ? parseJson(request.body) : undefined;
    // ApiKeyGuard, WorkspaceGuard, ClientGuard.
    this.authenticate(request.headers.authorization, decodeURIComponent(scoped[1]), spec.scope);
    const clientId = decodeURIComponent(scoped[2]);
    // ClientGuard looks the client up before any pipe runs, and Postgres refuses a
    // non-UUID for the uuid column (Prisma P2007): AllExceptionsFilter's bare 500.
    if (!UUID.test(clientId)) throw failure(500, 'An internal server error occurred', 'INTERNAL_ERROR');
    const client = this.clients.get(clientId);
    if (!client) throw failure(404, 'Client not found', 'CLIENT_NOT_FOUND');
    if (spec.disallowArchived && client.archived) throw failure(409, 'Client is archived', 'CLIENT_ARCHIVED');

    this.hit(spec.route, spec.record(params, body, request.query), body, spec.scope);
    // ParseUUIDPipe on the path ids.
    if (params.some((value) => !UUID.test(value))) {
      throw failure(400, 'Validation failed (uuid is expected)', 'BAD_REQUEST');
    }
    return spec.run(this, { clientId, params, body, query: request.query });
  }

  private authenticate(header: string | undefined, workspaceId: string, scope: FakeScope): void {
    const secret = header ? BEARER_API_KEY.exec(header)?.[1] : undefined;
    if (!secret || secret !== this.link.apiKey) throw failure(401, 'Invalid API key', 'API_KEY_INVALID');
    if (this.keyStatus === 'revoked') throw failure(401, 'API key has been revoked', 'API_KEY_REVOKED');
    if (this.keyStatus === 'expired') throw failure(401, 'API key has expired', 'API_KEY_EXPIRED');
    if (workspaceId !== this.link.workspaceId) throw failure(404, 'Workspace not found', 'WORKSPACE_NOT_FOUND');
    if (!this.scopes.includes(scope)) {
      throw failure(403, `API key lacks the ${scope} scope`, 'API_KEY_SCOPE_MISSING');
    }
    if (this.keyStatus === 'ownerRemoved') throw failure(401, 'API key has been revoked', 'API_KEY_REVOKED');
  }

  private hit(route: Route, recorded: unknown, requestBody: unknown, scope?: FakeScope): void {
    this.calls.push({ route, body: recorded });
    const injected = this.failures.find((entry) => entry.route === route && entry.times > 0);
    if (!injected) return;
    injected.times--;
    throw new FakePostAgentError(injected.status, {
      ...injectedEnvelope(route, injected.status, requestBody, scope),
      ...injected.body,
    });
  }

  // ── drafts (drafts:write) ─────────────────────────────────────────────────

  /**
   * POST posts/drafts/validate: the checks of createDraft, nothing stored, the key not looked up.
   * `proposeSchedule` is validated like any field and then ignored: no slot is looked up.
   */
  validateDraft(clientId: string, body: unknown): { valid: boolean; variants: VariantReport[] } {
    const dto = draftDto(body);
    const checks = this.checkDraft(clientId, dto);
    return { valid: checks.valid, variants: checks.variants };
  }

  /** POST posts/drafts. */
  createDraft(clientId: string, body: unknown): FakeHttpResponse {
    const dto = draftDto(body);
    const existing = [...this.posts.values()].find((post) => post.idempotencyKey === dto.idempotencyKey);
    if (existing) {
      if (existing.clientId !== clientId) {
        throw failure(
          409,
          'This idempotency key was already used for a post of another client',
          'IDEMPOTENCY_KEY_CONFLICT',
        );
      }
      return { status: 200, json: this.draftBody(existing, []) };
    }

    const checks = this.checkDraft(clientId, dto);
    if (!checks.valid) {
      throw failure(422, 'Draft validation failed', 'DRAFT_VALIDATION_FAILED', { variants: checks.variants });
    }
    // scheduleAt wins when both are sent: proposeSchedule only applies without it, and only
    // once every variant passed (a 422 proposes nothing).
    const scheduledAt =
      dto.proposeSchedule && !dto.scheduleAt
        ? this.proposeDraftSlot(
            clientId,
            checks.resolved.map(({ variant }) => variant.platform),
          )
        : checks.scheduledAt;
    const warnings = this.duplicateWarnings(checks.resolved);
    const post: FakePost = {
      postId: randomUUID(),
      clientId,
      status: 'AWAITING_APPROVAL',
      idempotencyKey: dto.idempotencyKey,
      externalRef: dto.externalRef,
      source: dto.source,
      brandCheck: dto.brandCheck,
      originality: dto.originality,
      scheduledAt,
      publishedAt: null,
      createdAt: this.clock.now(),
      variants: checks.resolved.map(({ variant, account }) => ({
        variantId: randomUUID(),
        platform: variant.platform,
        socialAccountId: account.id,
        text: variant.text,
        mediaIds: [...variant.mediaIds],
        status: 'DRAFT',
        publishedAt: null,
        externalPostUrl: null,
        stats: {},
      })),
    };
    this.posts.set(post.postId, post);
    return { status: 201, json: this.draftBody(post, warnings) };
  }

  /** GET posts/drafts/:postId: service drafts of this client only. */
  draftStatus(clientId: string, postId: string): Record<string, unknown> {
    const post = this.posts.get(postId);
    if (!post || post.clientId !== clientId || post.source === null) {
      throw failure(404, 'Post not found', 'POST_NOT_FOUND');
    }
    return {
      postId: post.postId,
      status: post.status,
      externalRef: post.externalRef,
      source: post.source,
      scheduledAt: post.scheduledAt?.toISOString() ?? null,
      publishedAt: post.publishedAt?.toISOString() ?? null,
      variants: post.variants.map((variant) => ({
        variantId: variant.variantId,
        platform: variant.platform,
        status: variant.status,
        externalPostUrl: variant.externalPostUrl,
        publishedAt: variant.publishedAt?.toISOString() ?? null,
      })),
    };
  }

  /** runServiceDraftChecks: the proposed time (400), then every variant through every check. */
  private checkDraft(clientId: string, dto: DraftDto) {
    const scheduledAt = this.resolveSchedule(clientId, dto.scheduleAt);
    const variants: VariantReport[] = [];
    const resolved: Array<{ variant: DraftVariantDto; account: FakeAccount }> = [];
    const variantByAccount = new Map<string, number>();
    dto.variants.forEach((variant, index) => {
      const errors: DraftIssue[] = [];
      const account = this.resolveAccount(clientId, variant);
      if ('issue' in account) {
        errors.push(account.issue);
      } else {
        const earlier = variantByAccount.get(account.value.id);
        if (earlier !== undefined) {
          errors.push({
            field: 'socialAccountId',
            code: 'DUPLICATE_ACCOUNT',
            message: `Variant ${earlier + 1} already publishes to ${variant.platform} account "${account.value.accountName}"; each variant needs a different account.`,
          });
        } else {
          variantByAccount.set(account.value.id, index);
          resolved.push({ variant, account: account.value });
        }
      }
      const media = this.resolveMedia(clientId, variant);
      if ('issue' in media) errors.push(media.issue);
      // Unresolved media: the rules ran without it, so their media errors say nothing.
      const content = contentIssues(variant.platform, variant.text, 'issue' in media ? [] : media.value);
      errors.push(...('issue' in media ? content.filter((issue) => issue.field !== 'media') : content));
      variants.push({ platform: variant.platform, errors });
    });
    const valid = variants.every((variant) => variant.errors.length === 0) && resolved.length === dto.variants.length;
    return { valid, variants, resolved, scheduledAt };
  }

  private resolveAccount(
    clientId: string,
    variant: DraftVariantDto,
  ): { value: FakeAccount } | { issue: DraftIssue } {
    const active = this.accounts.filter(
      (account) => account.clientId === clientId && account.platform === variant.platform && account.status === 'ACTIVE',
    );
    if (!active.length) {
      return {
        issue: {
          field: 'platform',
          code: 'ACCOUNT_NOT_FOUND',
          message: `No active account connected for platform ${variant.platform}.`,
        },
      };
    }
    if (variant.socialAccountId) {
      const found = active.find((account) => account.id === variant.socialAccountId);
      return found
        ? { value: found }
        : {
            issue: {
              field: 'socialAccountId',
              code: 'ACCOUNT_NOT_FOUND',
              message: `Social account ${variant.socialAccountId} not found or not active for platform ${variant.platform}.`,
            },
          };
    }
    if (active.length > 1) {
      const list = active.map((account) => `"${account.accountName}" (${account.id})`).join(', ');
      return {
        issue: {
          field: 'socialAccountId',
          code: 'ACCOUNT_AMBIGUOUS',
          message: `Multiple active accounts exist for ${variant.platform}: ${list}. Please specify socialAccountId.`,
        },
      };
    }
    return { value: active[0] };
  }

  private resolveMedia(
    clientId: string,
    variant: DraftVariantDto,
  ): { value: DraftMediaInfo[] } | { issue: DraftIssue } {
    const ids = variant.mediaIds;
    if (new Set(ids).size !== ids.length) {
      return {
        issue: {
          field: 'mediaIds',
          code: 'DUPLICATE_MEDIA',
          message: `The same media is attached twice to the ${variant.platform} variant.`,
        },
      };
    }
    const found = ids.map((id) => this.media.get(id));
    if (found.some((media) => !media || media.clientId !== clientId)) {
      return {
        issue: {
          field: 'mediaIds',
          code: 'MEDIA_NOT_FOUND',
          message: `Some media for ${variant.platform} was not found in this client's media library.`,
        },
      };
    }
    return {
      value: found.map((media) => ({
        id: media!.mediaId,
        mimeType: media!.mimeType,
        sizeBytes: media!.sizeBytes,
        width: media!.width,
        height: media!.height,
        ready: media!.status === 'READY',
      })),
    };
  }

  /** The proposed time in the client's timezone: 1 minute to 365 days ahead, else 400 SCHEDULE_TIME_INVALID. */
  private resolveSchedule(clientId: string, scheduleAt: string | undefined): Date | null {
    if (!scheduleAt) return null;
    const { timezone } = this.client(clientId);
    const scheduledAt = zonedLocalToUtc(scheduleAt, timezone);
    if (typeof scheduledAt === 'string') {
      throw failure(400, `Invalid scheduleAt: ${scheduledAt}`, 'SCHEDULE_TIME_INVALID');
    }
    const now = this.clock.now();
    const lead = scheduledAt.getTime() - now.getTime();
    const problem =
      lead < SCHEDULE_MIN_LEAD_MS
        ? 'Scheduled time must be at least 1 minute in the future. Use publish now instead.'
        : lead > SCHEDULE_MAX_HORIZON_MS
          ? 'Scheduled time cannot be more than 365 days in the future.'
          : null;
    if (problem) {
      throw failure(
        400,
        `${problem} (client local time now: ${formatZonedLocal(now, timezone)} ${timezone})`,
        'SCHEDULE_TIME_INVALID',
      );
    }
    return scheduledAt;
  }

  /**
   * SchedulingService.proposeDraftSlot: the time post-agent proposes for a draft sent with
   * `proposeSchedule` and no `scheduleAt`. From the same building blocks: the client's timezone,
   * each platform's `scheduling` block of social_media.json (post-agent-rules.ts) and the 14-day
   * horizon. A post has one scheduledAt, so it is the earliest slot of EVERY platform of the
   * draft (pickCommonPostingSlot); null when a platform has no posting windows or the platforms
   * share no slot in the horizon, and the draft is then stored without a time.
   *
   * Busy times, per platform, across the client's accounts on it, between now and now + 15 days:
   *  - variants that are SCHEDULED or PUBLISHING (approved posts, as suggestPostingTimes counts);
   *  - variants of the client's AWAITING_APPROVAL posts that already carry a proposed time, of
   *    any source. Without these, drafts sent one after another (a batch, none approved yet)
   *    would all be proposed the same slot.
   *
   * Simplification against post-agent: "now" is the test's clock (post-agent uses its wall
   * clock). Requests run one at a time here, which matches post-agent: it proposes one client's
   * drafts sent at the same moment one at a time too (a per-client lock taken before the
   * busy-time read and held until the post is stored), so they never read the same free slot.
   */
  private proposeDraftSlot(clientId: string, platforms: readonly string[]): Date | null {
    const { timezone } = this.client(clientId);
    const now = this.clock.now();
    const horizonEnd = now.getTime() + (POSTING_SLOT_HORIZON_DAYS + 1) * DAY_MS;
    const wanted = [...new Set(platforms)];
    const clientAccounts = new Set(
      this.accounts.filter((account) => account.clientId === clientId).map((account) => account.id),
    );
    const busy = [...this.posts.values()].flatMap((post) => {
      const at = post.scheduledAt;
      if (!at || at.getTime() < now.getTime() || at.getTime() > horizonEnd) return [];
      const awaiting = post.status === 'AWAITING_APPROVAL' && post.clientId === clientId;
      return post.variants
        .filter(
          (variant) =>
            wanted.includes(variant.platform) &&
            clientAccounts.has(variant.socialAccountId) &&
            (BUSY_VARIANT_STATUSES.includes(variant.status) || awaiting),
        )
        .map((variant) => ({ platform: variant.platform, at }));
    });
    const slot = pickCommonPostingSlot({
      now,
      timeZone: timezone,
      platforms: wanted.map((platform) => {
        const scheduling = PLATFORM_RULES[platform]?.scheduling;
        return {
          windows: scheduling?.postingWindows ?? [],
          minGapMinutes: scheduling?.minGapMinutes ?? 0,
          busy: busy.filter((entry) => entry.platform === platform).map((entry) => entry.at),
        };
      }),
    });
    return slot?.at ?? null;
  }

  /** The same text published in the last 30 days, or scheduled, on the same account. */
  private duplicateWarnings(resolved: Array<{ variant: DraftVariantDto; account: FakeAccount }>) {
    const since = this.clock.now().getTime() - DUPLICATE_LOOKBACK_MS;
    const existing = [...this.posts.values()]
      .reverse()
      .flatMap((post) => post.variants.map((variant) => ({ post, variant })))
      .filter(
        ({ variant }) =>
          (variant.status === 'PUBLISHED' && (variant.publishedAt?.getTime() ?? 0) >= since) ||
          variant.status === 'SCHEDULED' ||
          variant.status === 'PUBLISHING',
      );
    const warnings: Array<{ code: 'DUPLICATE_CONTENT'; message: string; platform: string }> = [];
    for (const { variant, account } of resolved) {
      const match = existing.find(
        (entry) => entry.variant.socialAccountId === account.id && normalizeText(entry.variant.text) === normalizeText(variant.text),
      );
      if (!match) continue;
      const when =
        match.variant.status === 'PUBLISHED'
          ? `was published on ${match.variant.publishedAt?.toISOString()}`
          : `is already scheduled for ${match.post.scheduledAt?.toISOString() ?? 'a future time'}`;
      warnings.push({
        code: 'DUPLICATE_CONTENT',
        message: `The same ${variant.platform} text ${when} on this account.`,
        platform: variant.platform,
      });
    }
    return warnings;
  }

  /** ServiceDraftResponseDto; a replay rebuilds the proposed time from scheduledAt. */
  private draftBody(post: FakePost, warnings: unknown[]): Record<string, unknown> {
    const { timezone } = this.client(post.clientId);
    return {
      postId: post.postId,
      status: post.status,
      externalRef: post.externalRef,
      source: post.source,
      brandCheck: post.brandCheck,
      originality: post.originality,
      createdAt: post.createdAt.toISOString(),
      variants: post.variants.map((variant) => ({
        variantId: variant.variantId,
        platform: variant.platform,
        socialAccountId: variant.socialAccountId,
        accountName: this.accounts.find((account) => account.id === variant.socialAccountId)?.accountName ?? '',
        status: variant.status,
        validationStatus: 'PASSED',
        mediaIds: [...variant.mediaIds],
      })),
      proposedSchedule: post.scheduledAt
        ? {
            localDateTime: formatZonedLocal(post.scheduledAt, timezone),
            timezone,
            utc: post.scheduledAt.toISOString(),
          }
        : null,
      warnings,
    };
  }

  // ── media (media:write) ───────────────────────────────────────────────────

  /** POST media/uploads: a PENDING media item and a presigned PUT. */
  createUpload(clientId: string, body: unknown): Record<string, unknown> {
    const dto = uploadDto(body);
    if (!this.storageConfigured) {
      throw failure(503, 'Media storage is not configured', 'MEDIA_STORAGE_NOT_CONFIGURED');
    }
    const now = this.clock.now();
    const media: FakeMedia = {
      mediaId: randomUUID(),
      clientId,
      fileName: cleanFilename(dto.fileName),
      mimeType: dto.mimeType,
      sizeBytes: dto.sizeBytes,
      bytes: null,
      status: 'PENDING',
      width: null,
      height: null,
      failureReason: null,
      createdAt: now,
      uploadSignature: randomBytes(16).toString('hex'),
      uploadExpiresAt: new Date(now.getTime() + UPLOAD_URL_TTL_SECONDS * 1000),
    };
    this.media.set(media.mediaId, media);
    return {
      mediaId: media.mediaId,
      uploadUrl: `${this.uploadBaseUrl}/__upload/${media.mediaId}?X-Amz-Expires=${UPLOAD_URL_TTL_SECONDS}&X-Amz-Signature=${media.uploadSignature}`,
      method: 'PUT',
      headers: { 'Content-Type': dto.mimeType },
      expiresInSeconds: UPLOAD_URL_TTL_SECONDS,
    };
  }

  /** The presigned PUT, answered like S3: it signed the URL, Content-Type and size. */
  private putUpload(mediaId: string, request: FakeHttpRequest): FakeHttpResponse {
    const refused = (code: string): FakeHttpResponse => ({
      status: 403,
      text: `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code></Error>`,
      contentType: 'application/xml',
    });
    if (request.method !== 'PUT') return refused('SignatureDoesNotMatch');
    this.hit('put', { mediaId }, undefined);
    const media = this.media.get(mediaId);
    if (!media || request.query.get('X-Amz-Signature') !== media.uploadSignature) {
      return refused('SignatureDoesNotMatch');
    }
    if (this.clock.now().getTime() > media.uploadExpiresAt.getTime()) return refused('AccessDenied');
    if (request.headers['content-type'] !== media.mimeType || request.body.length !== media.sizeBytes) {
      return refused('SignatureDoesNotMatch');
    }
    media.bytes = request.body;
    return { status: 200 };
  }

  /** POST media/uploads/:mediaId/complete: reads the bytes, READY or FAILED. Idempotent for READY. */
  completeUpload(clientId: string, mediaId: string): Record<string, unknown> {
    const media = this.media.get(mediaId);
    if (!media || media.clientId !== clientId) throw failure(404, 'Media not found', 'MEDIA_NOT_FOUND');
    if (media.status === 'READY') return mediaDto(media);
    if (media.status === 'FAILED') {
      throw failure(400, media.failureReason ?? 'Upload verification failed', 'MEDIA_INVALID');
    }
    if (!media.bytes) {
      throw failure(
        409,
        'The file has not been uploaded yet. PUT it to uploadUrl, then call complete.',
        'MEDIA_UPLOAD_INCOMPLETE',
      );
    }
    const info = readImageInfo(media.bytes);
    const problem =
      media.bytes.length !== media.sizeBytes
        ? `Uploaded size ${media.bytes.length} bytes does not match the declared ${media.sizeBytes} bytes`
        : !info
          ? 'The file is not a readable image'
          : info.type !== UPLOAD_TYPES[media.mimeType]
            ? `The file content is ${info.type}, but it was declared as ${media.mimeType}`
            : null;
    if (problem || !info) {
      media.status = 'FAILED';
      media.failureReason = problem ?? 'The file is not a readable image';
      media.bytes = null;
      throw failure(400, media.failureReason, 'MEDIA_INVALID');
    }
    media.status = 'READY';
    media.width = info.width;
    media.height = info.height;
    return mediaDto(media);
  }

  // ── analytics (analytics:read) ────────────────────────────────────────────

  /** GET analytics/accounts: every account of the client that is not DISCONNECTED. */
  listAccounts(clientId: string): Array<Record<string, unknown>> {
    return this.accounts
      .filter((account) => account.clientId === clientId && account.status !== 'DISCONNECTED')
      .sort(
        (a, b) =>
          PLATFORMS.indexOf(a.platform) - PLATFORMS.indexOf(b.platform) || a.accountName.localeCompare(b.accountName),
      )
      .map(accountDto);
  }

  /** GET analytics/accounts/:accountId/posts (AnalyticsService.posts). */
  listPosts(clientId: string, accountId: string, query: URLSearchParams): Record<string, unknown> {
    const params = postsQuery(query);
    const account = this.analyticsAccount(clientId, accountId);
    const now = this.clock.now();
    const range = params.range === 'all' ? null : Number(params.range ?? 30);
    const metrics = unavailableFor(account) ? [] : (POST_METRICS[account.platform] ?? []);

    // The later of the two lower bounds wins.
    const bounds: number[] = [];
    if (range) bounds.push(now.getTime() - range * 86_400_000);
    if (params.publishedSince !== undefined) bounds.push(Date.parse(params.publishedSince));
    const from = bounds.length ? Math.max(...bounds) : null;

    const rows = [...this.posts.values()]
      .flatMap((post) => post.variants.map((variant) => ({ post, variant })))
      .filter(
        ({ variant }) =>
          variant.socialAccountId === account.id &&
          variant.status === 'PUBLISHED' &&
          variant.publishedAt !== null &&
          (from === null || variant.publishedAt.getTime() >= from),
      )
      .sort((a, b) => b.variant.publishedAt!.getTime() - a.variant.publishedAt!.getTime())
      .map(({ post, variant }) => ({
        variantId: variant.variantId,
        postId: post.postId,
        caption: variant.text.trim(),
        text: variant.text,
        publishedAt: variant.publishedAt!.toISOString(),
        externalPostUrl: variant.externalPostUrl,
        mediaId: variant.mediaIds[0] ?? null,
        externalRef: post.externalRef,
        source: post.source,
        stats: pickStats(variant.stats, metrics),
      }));

    const primary = PLATFORM_PRIMARY[account.platform] ?? 'date';
    const sort =
      params.sort === 'date' || (params.sort !== undefined && metrics.includes(params.sort)) ? params.sort : primary;
    const dir = params.dir ?? 'desc';
    const sign = dir === 'asc' ? 1 : -1;
    rows.sort((a, b) =>
      sort === 'date'
        ? sign * a.publishedAt.localeCompare(b.publishedAt)
        : sign * ((a.stats[sort] ?? 0) - (b.stats[sort] ?? 0)) || b.publishedAt.localeCompare(a.publishedAt),
    );

    const pageSize = params.pageSize ?? DEFAULT_PAGE_SIZE;
    const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
    const page = Math.min(params.page ?? 1, totalPages);
    return {
      columns: metrics.map((key) => ({ key, label: METRIC_LABELS[key] ?? key, kind: key === 'engagement' ? 'percent' : 'count' })),
      rows: rows.slice((page - 1) * pageSize, page * pageSize),
      total: rows.length,
      page,
      pageSize,
      totalPages,
      sort,
      dir,
      range,
    };
  }

  /** GET analytics/posts/:variantId: published variants of the client only. */
  postDetail(clientId: string, variantId: string): Record<string, unknown> {
    const found = [...this.posts.values()]
      .filter((post) => post.clientId === clientId)
      .flatMap((post) => post.variants.map((variant) => ({ post, variant })))
      .find(({ variant }) => variant.variantId === variantId && variant.status === 'PUBLISHED' && variant.publishedAt);
    const account = found && this.accounts.find((candidate) => candidate.id === found.variant.socialAccountId);
    if (!found || !account) throw failure(404, 'Published post not found', 'POST_VARIANT_NOT_FOUND');
    const { post, variant } = found;
    const metrics = unavailableFor(account) ? [] : (POST_METRICS[variant.platform] ?? []);
    return {
      variantId: variant.variantId,
      postId: post.postId,
      account: accountDto(account),
      caption: variant.text.trim(),
      publishedAt: variant.publishedAt!.toISOString(),
      externalPostUrl: variant.externalPostUrl,
      mediaIds: [...variant.mediaIds],
      syncedAt: null,
      nextSyncAt: null,
      tiles: metrics.map((key) => {
        const value = variant.stats[key];
        return {
          key,
          label: METRIC_LABELS[key] ?? key,
          kind: key === 'engagement' ? 'percent' : 'count',
          value: value ?? null,
          isPrimary: key === PLATFORM_PRIMARY[variant.platform],
          history: value === undefined ? [] : [{ date: variant.publishedAt!.toISOString().slice(0, 10), value }],
        };
      }),
    };
  }

  private analyticsAccount(clientId: string, accountId: string): FakeAccount {
    const account = this.accounts.find(
      (candidate) => candidate.id === accountId && candidate.clientId === clientId && candidate.status !== 'DISCONNECTED',
    );
    if (!account) throw failure(404, 'Social account not found', 'ACCOUNT_NOT_FOUND');
    return account;
  }

  // ── test controls ─────────────────────────────────────────────────────────

  /** A post the user made and published in PostOS: no source, no externalRef. */
  publishUserPost(input: {
    platform?: string;
    text: string;
    publishedAt: Date;
    /** In post-agent's metric keys; by default what the sync would store for these counts. */
    stats?: Record<string, number>;
    clientId?: string;
    /** The account it went out on; by default the client's first one on `platform`. */
    socialAccountId?: string;
  }): FakePost {
    const clientId = input.clientId ?? this.link.clientId;
    const account = input.socialAccountId
      ? this.accounts.find((candidate) => candidate.id === input.socialAccountId && candidate.clientId === clientId)
      : this.accounts.find(
          (candidate) =>
            candidate.clientId === clientId &&
            candidate.platform === (input.platform ?? 'INSTAGRAM') &&
            candidate.status !== 'DISCONNECTED',
        );
    if (!account) {
      throw new Error(`fake post-agent: no ${input.socialAccountId ?? input.platform ?? 'INSTAGRAM'} account in client ${clientId}`);
    }
    const { platform } = account;
    const variantId = randomUUID();
    const post: FakePost = {
      postId: randomUUID(),
      clientId,
      status: 'PUBLISHED',
      idempotencyKey: null,
      externalRef: null,
      source: null,
      brandCheck: null,
      originality: null,
      scheduledAt: null,
      publishedAt: input.publishedAt,
      createdAt: input.publishedAt,
      variants: [
        {
          variantId,
          platform,
          socialAccountId: account.id,
          text: input.text,
          mediaIds: [],
          status: 'PUBLISHED',
          publishedAt: input.publishedAt,
          externalPostUrl: permalinkFor(platform, variantId),
          stats: input.stats ?? postAgentStats(platform, USER_POST_COUNTS),
        },
      ],
    };
    this.posts.set(post.postId, post);
    return post;
  }

  /** The human approves the draft and it is published; the analytics sync then stores its metrics. */
  approveAndPublish(postId: string, at: Date, counts: FakeCounts = APPROVED_POST_COUNTS): void {
    const post = this.posts.get(postId);
    if (!post) throw new Error(`no post ${postId}`);
    post.status = 'PUBLISHED';
    post.publishedAt = at;
    for (const variant of post.variants) {
      variant.status = 'PUBLISHED';
      variant.publishedAt = at;
      variant.externalPostUrl = permalinkFor(variant.platform, variant.variantId);
      variant.stats = postAgentStats(variant.platform, counts);
    }
  }

  /** The human approves the draft for its proposed time (or `at`): SCHEDULED, not published yet. */
  approveAndSchedule(postId: string, at?: Date): void {
    const post = this.posts.get(postId);
    if (!post) throw new Error(`no post ${postId}`);
    const scheduledAt = at ?? post.scheduledAt;
    if (!scheduledAt) throw new Error(`post ${postId} has no proposed time: pass one`);
    post.status = 'SCHEDULED';
    post.scheduledAt = scheduledAt;
    for (const variant of post.variants) variant.status = 'SCHEDULED';
  }

  /**
   * A draft the PostOS chat made, waiting for approval with the time it proposed: no source or
   * externalRef, so the service API never shows it, but its time is busy for proposeSchedule.
   */
  addChatDraft(input: { platform?: string; text?: string; scheduledAt: Date; clientId?: string }): FakePost {
    const clientId = input.clientId ?? this.link.clientId;
    const platform = input.platform ?? 'INSTAGRAM';
    const account = this.accounts.find(
      (candidate) => candidate.clientId === clientId && candidate.platform === platform && candidate.status === 'ACTIVE',
    );
    if (!account) throw new Error(`fake post-agent: no ACTIVE ${platform} account in client ${clientId}`);
    const post: FakePost = {
      postId: randomUUID(),
      clientId,
      status: 'AWAITING_APPROVAL',
      idempotencyKey: null,
      externalRef: null,
      source: null,
      brandCheck: null,
      originality: null,
      scheduledAt: input.scheduledAt,
      publishedAt: null,
      createdAt: this.clock.now(),
      variants: [
        {
          variantId: randomUUID(),
          platform,
          socialAccountId: account.id,
          text: input.text ?? 'A draft from the PostOS chat',
          mediaIds: [],
          status: 'DRAFT',
          publishedAt: null,
          externalPostUrl: null,
          stats: {},
        },
      ],
    };
    this.posts.set(post.postId, post);
    return post;
  }

  draftsAwaitingApproval(): FakePost[] {
    return [...this.posts.values()].filter((post) => post.status === 'AWAITING_APPROVAL');
  }
}

// ── Routes ──────────────────────────────────────────────────────────────────

interface RouteSpec {
  route: Route;
  method: 'GET' | 'POST';
  /** Below `/api/v1/service/workspaces/:workspaceId/clients/:clientId`; groups are UUID path ids. */
  pattern: RegExp;
  scope: FakeScope;
  /** @DisallowArchived(): 409 CLIENT_ARCHIVED for an archived client. */
  disallowArchived?: boolean;
  /** What `calls` records. */
  record: (params: string[], body: unknown, query: URLSearchParams) => unknown;
  run: (
    fake: FakePostAgent,
    input: { clientId: string; params: string[]; body: unknown; query: URLSearchParams },
  ) => FakeHttpResponse;
}

const ROUTES: RouteSpec[] = [
  {
    route: 'validate',
    method: 'POST',
    pattern: /^\/posts\/drafts\/validate$/,
    scope: 'drafts:write',
    disallowArchived: true,
    record: (_params, body) => body,
    run: (fake, { clientId, body }) => ({ status: 200, json: fake.validateDraft(clientId, body) }),
  },
  {
    route: 'drafts',
    method: 'POST',
    pattern: /^\/posts\/drafts$/,
    scope: 'drafts:write',
    disallowArchived: true,
    record: (_params, body) => body,
    run: (fake, { clientId, body }) => fake.createDraft(clientId, body),
  },
  {
    route: 'post',
    method: 'GET',
    pattern: /^\/posts\/drafts\/([^/]+)$/,
    scope: 'drafts:write',
    record: ([postId]) => ({ postId }),
    run: (fake, { clientId, params: [postId] }) => ({ status: 200, json: fake.draftStatus(clientId, postId) }),
  },
  {
    route: 'createUpload',
    method: 'POST',
    pattern: /^\/media\/uploads$/,
    scope: 'media:write',
    disallowArchived: true,
    record: (_params, body) => body,
    run: (fake, { clientId, body }) => ({ status: 201, json: fake.createUpload(clientId, body) }),
  },
  {
    route: 'completeUpload',
    method: 'POST',
    pattern: /^\/media\/uploads\/([^/]+)\/complete$/,
    scope: 'media:write',
    record: ([mediaId]) => ({ mediaId }),
    run: (fake, { clientId, params: [mediaId] }) => ({ status: 200, json: fake.completeUpload(clientId, mediaId) }),
  },
  {
    route: 'accounts',
    method: 'GET',
    pattern: /^\/analytics\/accounts$/,
    scope: 'analytics:read',
    record: () => undefined,
    run: (fake, { clientId }) => ({ status: 200, json: fake.listAccounts(clientId) }),
  },
  {
    route: 'posts',
    method: 'GET',
    pattern: /^\/analytics\/accounts\/([^/]+)\/posts$/,
    scope: 'analytics:read',
    record: ([accountId], _body, query) => ({ accountId, query: Object.fromEntries(query) }),
    run: (fake, { clientId, params: [accountId], query }) => ({
      status: 200,
      json: fake.listPosts(clientId, accountId, query),
    }),
  },
  {
    route: 'postDetail',
    method: 'GET',
    pattern: /^\/analytics\/posts\/([^/]+)$/,
    scope: 'analytics:read',
    record: ([variantId]) => ({ variantId }),
    run: (fake, { clientId, params: [variantId] }) => ({ status: 200, json: fake.postDetail(clientId, variantId) }),
  },
];

function findRoute(method: string, path: string): { spec: RouteSpec; params: string[] } | null {
  for (const spec of ROUTES) {
    const match = spec.method === method ? spec.pattern.exec(path) : null;
    if (match) return { spec, params: match.slice(1).map((value) => decodeURIComponent(value)) };
  }
  return null;
}

// ── Envelopes ───────────────────────────────────────────────────────────────

function failure(
  status: number,
  message: string,
  code: string,
  extra: Record<string, unknown> = {},
): FakePostAgentError {
  return new FakePostAgentError(status, {
    statusCode: status,
    error: ERROR_TITLES[status] ?? (status >= 500 ? 'Internal Server Error' : 'Error'),
    message,
    code,
    ...extra,
  });
}

function validationFailed(details: Detail[]): FakePostAgentError {
  return failure(400, 'Validation failed', 'VALIDATION_FAILED', { details });
}

/** AllExceptionsFilter's code for a 404 without one, read off the message. */
function notFoundCode(message: string): string {
  const rules: Array<[RegExp, string]> = [
    [/conversation/i, 'CONVERSATION_NOT_FOUND'],
    [/postvariant/i, 'POST_VARIANT_NOT_FOUND'],
    [/variant/i, 'VARIANT_NOT_FOUND'],
    [/post/i, 'POST_NOT_FOUND'],
    [/agentrun/i, 'AGENT_RUN_NOT_FOUND'],
    [/account/i, 'ACCOUNT_NOT_FOUND'],
    [/client/i, 'CLIENT_NOT_FOUND'],
    [/workspace/i, 'WORKSPACE_NOT_FOUND'],
  ];
  return rules.find(([pattern]) => pattern.test(message))?.[1] ?? 'NOT_FOUND';
}

const NOT_FOUND_BY_ROUTE: Partial<Record<Route, readonly [string, string]>> = {
  post: ['Post not found', 'POST_NOT_FOUND'],
  completeUpload: ['Media not found', 'MEDIA_NOT_FOUND'],
  posts: ['Social account not found', 'ACCOUNT_NOT_FOUND'],
  postDetail: ['Published post not found', 'POST_VARIANT_NOT_FOUND'],
};
const CLIENT_NOT_FOUND: readonly [string, string] = ['Client not found', 'CLIENT_NOT_FOUND'];

/** What post-agent sends with `status` on `route`, for failNext(). */
function injectedEnvelope(route: Route, status: number, requestBody: unknown, scope?: string): Record<string, unknown> {
  const envelope = (message: string, code: string, extra: Record<string, unknown> = {}) =>
    failure(status, message, code, extra).body;
  switch (status) {
    case 400:
      // Pass { code, message, details } to failNext for a specific 400.
      return envelope('Bad Request', 'BAD_REQUEST');
    case 401:
      return envelope('Invalid API key', 'API_KEY_INVALID');
    case 403:
      return envelope(`API key lacks the ${scope ?? 'required'} scope`, 'API_KEY_SCOPE_MISSING');
    case 404: {
      const [message, code] = NOT_FOUND_BY_ROUTE[route] ?? CLIENT_NOT_FOUND;
      return envelope(message, code);
    }
    case 409:
      return route === 'completeUpload'
        ? envelope('The file has not been uploaded yet. PUT it to uploadUrl, then call complete.', 'MEDIA_UPLOAD_INCOMPLETE')
        : envelope('Client is archived', 'CLIENT_ARCHIVED');
    case 422: {
      const variants = isRecord(requestBody) && Array.isArray(requestBody.variants) ? requestBody.variants : [];
      return envelope('Draft validation failed', 'DRAFT_VALIDATION_FAILED', {
        variants: variants.map((variant: unknown) => ({
          platform: isRecord(variant) ? variant.platform : null,
          errors: [{ field: 'text', code: 'INJECTED_FAILURE', message: 'injected by the test' }],
        })),
      });
    }
    case 429:
      return envelope('Too Many Requests', 'RATE_LIMITED');
    default:
      // post-agent never shows the cause of a 5xx without its own code.
      return status >= 500
        ? envelope('An internal server error occurred', 'INTERNAL_ERROR')
        : envelope(`injected HTTP ${status}`, 'BAD_REQUEST');
  }
}

// ── ValidationPipe (whitelist, forbidNonWhitelisted, class-validator messages) ──

const DRAFT_KEYS = [
  'idempotencyKey',
  'externalRef',
  'source',
  'variants',
  'scheduleAt',
  'proposeSchedule',
  'brandCheck',
  'originality',
];
const VARIANT_KEYS = ['platform', 'socialAccountId', 'text', 'mediaIds'];
const UPLOAD_KEYS = ['fileName', 'mimeType', 'sizeBytes'];
const POSTS_QUERY_KEYS = ['range', 'publishedSince', 'sort', 'dir', 'page', 'pageSize'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

function unknownProperties(keys: Iterable<string>, allowed: readonly string[], prefix = ''): Detail[] {
  return [...keys]
    .filter((key) => !allowed.includes(key))
    .map((key) => ({ field: `${prefix}${key}`, message: `property ${key} should not exist` }));
}

/** CreateServiceDraftDto. */
function draftDto(body: unknown): DraftDto {
  const dto = isRecord(body) ? body : {};
  const details = unknownProperties(Object.keys(dto), DRAFT_KEYS);
  const add = (field: string, message: string) => details.push({ field, message });

  if (!isUuid(dto.idempotencyKey)) add('idempotencyKey', 'idempotencyKey must be a UUID');
  if (typeof dto.externalRef !== 'string') add('externalRef', 'externalRef must be a string');
  else if (dto.externalRef.length < 1) add('externalRef', 'externalRef must be longer than or equal to 1 characters');
  else if (dto.externalRef.length > 200) add('externalRef', 'externalRef must be shorter than or equal to 200 characters');
  if (dto.source !== 'MARKETING_AGENT') add('source', 'source must be one of the following values: MARKETING_AGENT');
  if (!Array.isArray(dto.variants)) {
    add('variants', 'variants must be an array');
  } else {
    if (dto.variants.length < 1) add('variants', 'variants must contain at least 1 elements');
    if (dto.variants.length > SERVICE_DRAFT_MAX_VARIANTS) {
      add('variants', `variants must contain no more than ${SERVICE_DRAFT_MAX_VARIANTS} elements`);
    }
    dto.variants.forEach((variant: unknown, index) => {
      const at = `variants.${index}`;
      if (!isRecord(variant)) {
        add(at, 'nested property variants must be either object or array');
        return;
      }
      details.push(...unknownProperties(Object.keys(variant), VARIANT_KEYS, `${at}.`));
      if (typeof variant.platform !== 'string' || !PLATFORMS.includes(variant.platform)) {
        add(`${at}.platform`, `platform must be one of the following values: ${PLATFORMS.join(', ')}`);
      }
      if (variant.socialAccountId != null && !isUuid(variant.socialAccountId)) {
        add(`${at}.socialAccountId`, 'socialAccountId must be a UUID');
      }
      if (typeof variant.text !== 'string') add(`${at}.text`, 'text must be a string');
      if (!Array.isArray(variant.mediaIds)) {
        add(`${at}.mediaIds`, 'mediaIds must be an array');
      } else {
        if (variant.mediaIds.length > SERVICE_DRAFT_MAX_MEDIA_PER_VARIANT) {
          add(`${at}.mediaIds`, `mediaIds must contain no more than ${SERVICE_DRAFT_MAX_MEDIA_PER_VARIANT} elements`);
        }
        if (!variant.mediaIds.every(isUuid)) add(`${at}.mediaIds`, 'each value in mediaIds must be a UUID');
      }
    });
  }
  if (dto.scheduleAt != null) {
    if (typeof dto.scheduleAt !== 'string') add('scheduleAt', 'scheduleAt must be a string');
    else if (!LOCAL_DATE_TIME.test(dto.scheduleAt)) {
      add('scheduleAt', 'scheduleAt must be a local date-time in YYYY-MM-DDTHH:mm format');
    }
  }
  // @IsOptional() @IsBoolean(): null counts as omitted; "true" or 1 is not a boolean.
  if (dto.proposeSchedule != null && typeof dto.proposeSchedule !== 'boolean') {
    add('proposeSchedule', 'proposeSchedule must be a boolean value');
  }
  if (typeof dto.brandCheck !== 'string' || !['passed', 'skipped'].includes(dto.brandCheck)) {
    add('brandCheck', 'brandCheck must be one of the following values: passed, skipped');
  }
  if (typeof dto.originality !== 'string' || !['checked', 'unchecked'].includes(dto.originality)) {
    add('originality', 'originality must be one of the following values: checked, unchecked');
  }
  if (details.length) throw validationFailed(details);

  return {
    idempotencyKey: dto.idempotencyKey as string,
    externalRef: dto.externalRef as string,
    source: dto.source as string,
    variants: (dto.variants as Array<Record<string, unknown>>).map((variant) => ({
      platform: variant.platform as string,
      // @IsOptional: null counts as omitted.
      socialAccountId: (variant.socialAccountId as string | null | undefined) ?? undefined,
      text: variant.text as string,
      mediaIds: variant.mediaIds as string[],
    })),
    scheduleAt: (dto.scheduleAt as string | null | undefined) ?? undefined,
    proposeSchedule: dto.proposeSchedule === true,
    brandCheck: dto.brandCheck as string,
    originality: dto.originality as string,
  };
}

/** CreateUploadDto. */
function uploadDto(body: unknown): { fileName: string; mimeType: string; sizeBytes: number } {
  const dto = isRecord(body) ? body : {};
  const details = unknownProperties(Object.keys(dto), UPLOAD_KEYS);
  const add = (field: string, message: string) => details.push({ field, message });
  if (typeof dto.fileName !== 'string') add('fileName', 'fileName must be a string');
  else if (dto.fileName.length < 1) add('fileName', 'fileName must be longer than or equal to 1 characters');
  else if (dto.fileName.length > 255) add('fileName', 'fileName must be shorter than or equal to 255 characters');
  if (typeof dto.mimeType !== 'string' || !(dto.mimeType in UPLOAD_TYPES)) {
    add('mimeType', `mimeType must be one of the following values: ${Object.keys(UPLOAD_TYPES).join(', ')}`);
  }
  details.push(...integerDetails('sizeBytes', dto.sizeBytes, 1, MAX_UPLOAD_BYTES));
  if (details.length) throw validationFailed(details);
  return { fileName: dto.fileName as string, mimeType: dto.mimeType as string, sizeBytes: dto.sizeBytes as number };
}

/** AnalyticsPostsQueryDto (query strings, `@Type(() => Number)` for the numbers). */
function postsQuery(query: URLSearchParams): {
  range?: string;
  publishedSince?: string;
  sort?: string;
  dir?: 'asc' | 'desc';
  page?: number;
  pageSize?: number;
} {
  const details = unknownProperties(new Set(query.keys()), POSTS_QUERY_KEYS);
  const add = (field: string, message: string) => details.push({ field, message });
  const value = (key: string) => query.get(key) ?? undefined;
  const range = value('range');
  const publishedSince = value('publishedSince');
  const dir = value('dir');
  const page = value('page');
  const pageSize = value('pageSize');

  if (range !== undefined && !['7', '30', '90', 'all'].includes(range)) {
    add('range', 'range must be one of the following values: 7, 30, 90, all');
  }
  if (publishedSince !== undefined) {
    if (!isIsoDateTime(publishedSince)) add('publishedSince', 'publishedSince must be a valid ISO 8601 date string');
    if (!ISO_DATE_TIME_WITH_OFFSET.test(publishedSince)) {
      add('publishedSince', 'publishedSince must be an ISO 8601 date-time with an explicit timezone offset or Z');
    }
  }
  if (dir !== undefined && dir !== 'asc' && dir !== 'desc') add('dir', 'dir must be one of the following values: asc, desc');
  if (page !== undefined) details.push(...integerDetails('page', Number(page), 1));
  if (pageSize !== undefined) details.push(...integerDetails('pageSize', Number(pageSize), 1, 50));
  if (details.length) throw validationFailed(details);
  return {
    range,
    publishedSince,
    sort: value('sort'),
    dir: dir as 'asc' | 'desc' | undefined,
    page: page === undefined ? undefined : Number(page),
    pageSize: pageSize === undefined ? undefined : Number(pageSize),
  };
}

function integerDetails(field: string, value: unknown, min: number, max?: number): Detail[] {
  const details: Detail[] = [];
  const number = typeof value === 'number' ? value : NaN;
  if (!Number.isInteger(number)) details.push({ field, message: `${field} must be an integer number` });
  if (!(number >= min)) details.push({ field, message: `${field} must not be less than ${min}` });
  if (max !== undefined && !(number <= max)) details.push({ field, message: `${field} must not be greater than ${max}` });
  return details;
}

/** A calendar-valid ISO 8601 date or date-time (IsISO8601 strict). */
function isIsoDateTime(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(value);
  if (!match) return false;
  const [year, month, day] = match.slice(1, 4).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day && !Number.isNaN(Date.parse(value));
}

/** body-parser's json() type check: the media type is application/json (any parameters). */
function isJsonRequest(contentType: string | undefined): boolean {
  return contentType?.split(';')[0].trim().toLowerCase() === 'application/json';
}

/** body-parser's json() in strict mode: an object or array, else 400 INVALID_JSON. */
function parseJson(body: Buffer): unknown {
  if (!body.length) return undefined;
  const text = body.toString('utf8');
  const first = /^[ \t\n\r]*([^ \t\n\r])/.exec(text)?.[1];
  try {
    if (first !== '{' && first !== '[') throw new SyntaxError('strict mode: not an object or array');
    return JSON.parse(text);
  } catch {
    throw failure(400, 'Malformed JSON in request body', 'INVALID_JSON');
  }
}

// ── post-agent's helpers ────────────────────────────────────────────────────

function accountDto(account: FakeAccount): Record<string, unknown> {
  const unavailable = unavailableFor(account);
  return {
    id: account.id,
    platform: account.platform,
    accountType: account.accountType,
    accountName: account.accountName,
    avatarUrl: account.avatarUrl,
    status: account.status,
    followerCount: account.followerCount,
    lastSyncedAt: null,
    needsReconnect: !unavailable && account.needsReconnect,
    missingScopes: [],
    unavailable,
  };
}

/** analyticsAvailability(): LinkedIn has no analytics API; platforms without metrics are unsupported. */
function unavailableFor(account: FakeAccount): { cause: string; message: string } | null {
  if (account.platform === 'LINKEDIN') {
    return {
      cause: 'NO_API',
      message:
        account.accountType === 'ORGANIZATION'
          ? 'LinkedIn Page analytics aren’t wired up yet.'
          : 'LinkedIn doesn’t share analytics for personal profiles. Only Company Pages have analytics.',
    };
  }
  if (!POST_METRICS[account.platform]) {
    return { cause: 'UNSUPPORTED', message: 'PostOS can’t read analytics for this platform yet.' };
  }
  return null;
}

function pickStats(stats: Record<string, number>, metrics: readonly string[]): Record<string, number> {
  const picked: Record<string, number> = {};
  for (const key of metrics) {
    if (typeof stats[key] === 'number') picked[key] = stats[key];
  }
  return picked;
}

function mediaDto(media: FakeMedia): Record<string, unknown> {
  return {
    id: media.mediaId,
    status: media.status,
    mimeType: media.mimeType,
    sizeBytes: media.sizeBytes,
    width: media.width,
    height: media.height,
    originalFilename: media.fileName,
    failureReason: media.failureReason,
    previewUrl: null,
    createdAt: media.createdAt.toISOString(),
  };
}

function cleanFilename(name: string): string {
  // eslint-disable-next-line no-control-regex
  return name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 255) || 'upload';
}

const normalizeText = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase();

function permalinkFor(platform: string, variantId: string): string {
  const hosts: Record<string, string> = {
    INSTAGRAM: 'https://www.instagram.com/p/',
    FACEBOOK: 'https://www.facebook.com/',
    LINKEDIN: 'https://www.linkedin.com/feed/update/',
    X: 'https://x.com/i/status/',
  };
  return `${hosts[platform] ?? 'https://example.invalid/'}${variantId}`;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** media.pure.ts IMAGE_HEADER_BYTES: completeUpload reads only this much of the file. */
const IMAGE_HEADER_BYTES = 512 * 1024;

/**
 * The real format and displayed size of an image, from the start of its bytes,
 * as post-agent's readImageInfo reads them with image-size 2.x: EXIF
 * orientations 5–8 swap width and height. Null when unreadable.
 */
function readImageInfo(bytes: Buffer): { type: 'jpg' | 'png'; width: number; height: number } | null {
  const head = bytes.subarray(0, IMAGE_HEADER_BYTES);
  if (head.length >= 24 && head.subarray(0, 8).equals(PNG_SIGNATURE) && head.toString('latin1', 12, 16) === 'IHDR') {
    const width = head.readUInt32BE(16);
    const height = head.readUInt32BE(20);
    return width && height ? { type: 'png', width, height } : null;
  }
  if (head.length < 2 || head[0] !== 0xff || head[1] !== 0xd8) return null;
  const size = jpegSize(head);
  if (!size || !size.width || !size.height) return null;
  const rotated = size.orientation !== undefined && size.orientation >= 5;
  return { type: 'jpg', width: rotated ? size.height : size.width, height: rotated ? size.width : size.height };
}

/** image-size's reader for a byte the input does not have: NaN, never a throw. */
const byteAt = (input: Buffer, index: number) => (index >= 0 && index < input.length ? input[index] : NaN);
const u16 = (input: Buffer, index: number, bigEndian = true) =>
  bigEndian ? byteAt(input, index) * 256 + byteAt(input, index + 1) : byteAt(input, index) + byteAt(input, index + 1) * 256;
const u32 = (input: Buffer, index: number, bigEndian: boolean) =>
  bigEndian
    ? u16(input, index) * 65_536 + u16(input, index + 2)
    : u16(input, index, false) + u16(input, index + 2, false) * 65_536;

/**
 * image-size 2.x's JPEG walk (types/jpg.js): from the segment after SOI's first
 * marker, segment by segment, the size comes from the first SOF0, SOF1 or SOF2
 * header (other frame types are skipped, so their files have no size), and an
 * EXIF segment on the way gives the orientation.
 */
function jpegSize(bytes: Buffer): { width: number; height: number; orientation?: number } | null {
  let input = bytes.subarray(4);
  let orientation: number | undefined;
  while (input.length) {
    const i = u16(input, 0);
    // "Corrupt JPG, exceeded buffer limits"
    if (i > input.length) return null;
    if (byteAt(input, i) !== 0xff) {
      input = input.subarray(1);
      continue;
    }
    if (input.toString('hex', 2, 6) === '45786966') orientation = exifOrientation(input.subarray(2, i));
    const next = byteAt(input, i + 1);
    if (next === 0xc0 || next === 0xc1 || next === 0xc2) {
      const height = u16(input, i + 5);
      const width = u16(input, i + 7);
      return { width, height, ...(orientation ? { orientation } : {}) };
    }
    input = input.subarray(i + 2);
  }
  // "Invalid JPG, no size found"
  return null;
}

/** The EXIF orientation tag (0x0112, one SHORT) in IFD0, read where image-size reads it. */
function exifOrientation(exif: Buffer): number | undefined {
  const byteAlign = exif.toString('hex', 6, 8);
  if (byteAlign !== '4d4d' && byteAlign !== '4949') return undefined;
  const bigEndian = byteAlign === '4d4d';
  // "Exif\0\0" (6 bytes), then IFD0 at its usual offset of 8 into the TIFF header.
  const offset = 6 + 8;
  const entries = u16(exif, offset, bigEndian);
  for (let entry = 0; entry < entries; entry++) {
    const start = offset + 2 + entry * 12;
    if (start > exif.length) return undefined;
    const block = exif.subarray(start, start + 12);
    if (u16(block, 0, bigEndian) !== 0x0112) continue;
    if (u16(block, 2, bigEndian) !== 3 || u32(block, 4, bigEndian) !== 1) return undefined;
    return u16(block, 8, bigEndian);
  }
  return undefined;
}

// zoned-time.pure.ts: client-local wall-clock time in an IANA timezone.

const HOUR_MS = 3_600_000;

function zonedParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    second: get('second'),
  };
}

const pad = (value: number, width = 2) => String(value).padStart(width, '0');

/** `YYYY-MM-DDTHH:mm` in the timezone. */
export function formatZonedLocal(date: Date, timeZone: string): string {
  const p = zonedParts(date, timeZone);
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

function offsetMs(instant: number, timeZone: string): number {
  const p = zonedParts(new Date(instant), timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(instant / 1000) * 1000;
}

/** The UTC instant of a local time (the earlier one when ambiguous), or post-agent's reason there is none. */
function zonedLocalToUtc(local: string, timeZone: string): Date | string {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local);
  if (!match) return `Expected local date-time in YYYY-MM-DDTHH:mm format, got "${local}"`;
  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  const naive = Date.UTC(year, month - 1, day, hour, minute);
  const check = new Date(naive);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    hour > 23 ||
    minute > 59
  ) {
    return `"${local}" is not a valid calendar date-time`;
  }
  const offsets = new Set([offsetMs(naive - 12 * HOUR_MS, timeZone), offsetMs(naive + 12 * HOUR_MS, timeZone)]);
  const candidates = [...offsets]
    .map((offset) => naive - offset)
    .filter((instant) => formatZonedLocal(new Date(instant), timeZone) === local)
    .sort((a, b) => a - b);
  if (!candidates.length) return `${local} does not exist in ${timeZone} (daylight saving time gap)`;
  return new Date(candidates[0]);
}

const WEEKDAYS: readonly Weekday[] = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

/** Whole calendar days added to a `YYYY-MM-DD` date. */
function addDaysToLocalDate(localDate: string, days: number): string {
  const [year, month, day] = localDate.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

/** The weekday of a `YYYY-MM-DD` calendar date. */
function weekdayOfLocalDate(localDate: string): Weekday {
  const [year, month, day] = localDate.split('-').map(Number);
  return WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
}

/** The instant as the client sees it, `WEEKDAY HH:mm` (e.g. `TUE 11:00`), to compare with postingWindowSlots. */
export function zonedWeekdayTime(date: Date, timeZone: string): string {
  const local = formatZonedLocal(date, timeZone);
  return `${weekdayOfLocalDate(local.slice(0, 10))} ${local.slice(11)}`;
}

// scheduling.pure.ts: the slots post-agent suggests and proposes.

export interface FakePostingSlot {
  at: Date;
  /** Client-local `YYYY-MM-DDTHH:mm`. */
  localDateTime: string;
}

/** One platform of a draft: its posting windows (empty when it has none), gap and busy times. */
export interface FakeSlotPlatform {
  windows: readonly PostingWindow[];
  minGapMinutes: number;
  busy: readonly Date[];
}

/**
 * suggestPostingSlots without a limit: from local today to `horizonDays` ahead, every window time
 * at least `minLeadMs` after now and `minGapMinutes` away from every busy time. A local time in a
 * daylight-saving gap does not exist and is skipped (window times are always well-formed, so that
 * is the only way zonedLocalToUtc can refuse one here).
 */
export function postingSlots(input: {
  now: Date;
  timeZone: string;
  windows: readonly PostingWindow[];
  busy: readonly Date[];
  minGapMinutes: number;
  horizonDays?: number;
  minLeadMs?: number;
}): FakePostingSlot[] {
  const earliest = input.now.getTime() + (input.minLeadMs ?? POSTING_SLOT_MIN_LEAD_MS);
  const gapMs = input.minGapMinutes * 60_000;
  const today = formatZonedLocal(input.now, input.timeZone).slice(0, 10);
  const slots: FakePostingSlot[] = [];
  const seen = new Set<number>();
  for (let day = 0; day <= (input.horizonDays ?? POSTING_SLOT_HORIZON_DAYS); day++) {
    const localDate = addDaysToLocalDate(today, day);
    const weekday = weekdayOfLocalDate(localDate);
    const times = [
      ...new Set(input.windows.filter((window) => window.days.includes(weekday)).flatMap((window) => window.times)),
    ].sort();
    for (const time of times) {
      const localDateTime = `${localDate}T${time}`;
      const at = zonedLocalToUtc(localDateTime, input.timeZone);
      if (typeof at === 'string') continue;
      const ms = at.getTime();
      if (ms < earliest || seen.has(ms)) continue;
      if (input.busy.some((busy) => Math.abs(busy.getTime() - ms) < gapMs)) continue;
      seen.add(ms);
      slots.push({ at, localDateTime });
    }
  }
  return slots;
}

/**
 * pickCommonPostingSlot: the earliest slot that postingSlots offers for EVERY platform, each with
 * its own windows, gap and busy times. null without platforms, when one has no posting windows,
 * or when they share no slot in the horizon.
 */
export function pickCommonPostingSlot(input: {
  now: Date;
  timeZone: string;
  platforms: readonly FakeSlotPlatform[];
  horizonDays?: number;
  minLeadMs?: number;
}): FakePostingSlot | null {
  const { platforms } = input;
  if (!platforms.length || platforms.some((platform) => platform.windows.length === 0)) return null;
  const [first, ...others] = platforms.map((platform) =>
    postingSlots({
      now: input.now,
      timeZone: input.timeZone,
      windows: platform.windows,
      busy: platform.busy,
      minGapMinutes: platform.minGapMinutes,
      horizonDays: input.horizonDays,
      minLeadMs: input.minLeadMs,
    }),
  );
  const otherTimes = others.map((slots) => new Set(slots.map((slot) => slot.at.getTime())));
  let earliest: FakePostingSlot | null = null;
  for (const slot of first) {
    if (!otherTimes.every((times) => times.has(slot.at.getTime()))) continue;
    if (!earliest || slot.at.getTime() < earliest.at.getTime()) earliest = slot;
  }
  return earliest;
}

function toBuffer(body: RequestInit['body']): Buffer {
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  // Copies, so the fake never shares memory with the caller's buffer.
  if (body instanceof ArrayBuffer) return Buffer.from(new Uint8Array(body));
  if (ArrayBuffer.isView(body)) return Buffer.from(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  throw new TypeError('fake post-agent: unsupported request body');
}

// ── Wiring ──────────────────────────────────────────────────────────────────

/** The production PostosApiClient, talking to the fake in-process. */
export function fakePostosApi(fake: FakePostAgent): PostosApi {
  return new PostosApiClient(
    { baseUrl: IN_PROCESS_BASE_URL },
    { getApiKey: async () => fake.link.apiKey },
    (input, init) => fake.fetch(input, init),
  );
}

/**
 * The same fake behind a real HTTP server, so the production client is
 * exercised over the wire; presigned uploads go to the same server.
 */
export async function startFakePostAgentServer(
  fake: FakePostAgent,
  port = 0,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server: Server = createServer((request, response) => {
    void serve(fake, request, response);
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const { port: bound } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${bound}`;
  fake.baseUrl = baseUrl;
  fake.uploadBaseUrl = baseUrl;
  return {
    baseUrl,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function serve(fake: FakePostAgent, request: IncomingMessage, response: ServerResponse): Promise<void> {
  let result: FakeHttpResponse;
  try {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const headers: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(request.headers)) {
      headers[key] = Array.isArray(value) ? value.join(', ') : value;
    }
    result = fake.handle({
      method: request.method ?? 'GET',
      path: url.pathname,
      query: url.searchParams,
      headers,
      body: await readBody(request),
    });
  } catch (error) {
    result = { status: 500, text: String(error), contentType: 'text/plain' };
  }
  if (result.json !== undefined) {
    response.writeHead(result.status, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(result.json));
  } else {
    response.writeHead(result.status, result.contentType ? { 'Content-Type': result.contentType } : {});
    response.end(result.text ?? '');
  }
}

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}
