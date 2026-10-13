import { z } from 'zod';

/**
 * post-agent's service API, as the marketing agent calls it
 * (docs/postos-service-api.md). The source of truth is post-agent's code,
 * apps/api: the controllers and DTOs in src/service-api/**,
 * src/agents/tools/drafts.service.ts, src/media/dto/media.dto.ts,
 * src/analytics/dto/analytics.dto.ts, src/analytics/analytics.service.ts,
 * src/analytics/metrics.pure.ts, and the error envelope in src/common/errors/**
 * and src/common/filters/all-exceptions.filter.ts. Reconcile this file, the
 * doc and test/support/fake-post-agent.ts together when post-agent moves.
 *
 * Every route lives under
 * `/api/v1/service/workspaces/:workspaceId/clients/:clientId/` and takes a
 * workspace API key (`Authorization: Bearer pk_…`). Response schemas strip
 * unknown keys, so post-agent can add fields without breaking this side, and
 * the `to…` mappers turn post-agent's DTOs into the loop's own types.
 */

/**
 * post-agent's `Platform` enum, all of it, so data about any platform post-agent
 * supports parses here. Which ones the Writer targets is PUBLISHABLE_FORMATS.
 */
export const POSTOS_PLATFORMS = [
  'INSTAGRAM',
  'FACEBOOK',
  'LINKEDIN',
  'X',
  'TIKTOK',
  'YOUTUBE',
  'THREADS',
  'BLUESKY',
  'MASTODON',
  'PINTEREST',
  'DRIBBBLE',
] as const;
export type PostosPlatform = (typeof POSTOS_PLATFORMS)[number];

// ── Request bodies ──────────────────────────────────────────────────────────

export interface ServiceDraftVariant {
  platform: PostosPlatform;
  /** An ACTIVE account of the client; optional when it has exactly one on the platform. */
  socialAccountId?: string;
  text: string;
  mediaIds: string[];
}

/** Body of `POST posts/drafts` and `POST posts/drafts/validate` (CreateServiceDraftDto). */
export interface ServiceDraftRequest {
  /** The PostBrief id (a UUID): re-sending it returns the stored post (200). */
  idempotencyKey: string;
  externalRef: string;
  source: 'MARKETING_AGENT';
  variants: ServiceDraftVariant[];
  /**
   * Client-local `YYYY-MM-DDTHH:mm`, 1 minute to 365 days ahead. Wins over
   * `proposeSchedule` when both are sent.
   */
  scheduleAt?: string;
  /**
   * Without `scheduleAt`: true lets post-agent propose the time itself (default
   * false: no time, the approver picks one or publishes on approval). It takes
   * the earliest slot in the next 14 days that is a posting slot of every
   * variant's platform (social_media.json windows in the client's timezone,
   * each platform's minimum gap kept from the client's scheduled posts and
   * from drafts that already carry a proposed time), stores it as the post's
   * `scheduledAt` and returns it as `proposedSchedule`; null when the platforms
   * share no slot. Never an error. Inert on `POST posts/drafts/validate`.
   */
  proposeSchedule?: boolean;
  brandCheck: 'passed' | 'skipped';
  originality: 'checked' | 'unchecked';
}

/** Body of `POST media/uploads` (CreateUploadDto). */
export interface CreateUploadRequest {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
}

// ── Errors ──────────────────────────────────────────────────────────────────

/** One problem with one draft variant (DraftValidationIssueDto). */
export const validationIssueSchema = z.object({
  field: z.string().optional(),
  code: z.string().default('VALIDATION_ERROR'),
  message: z.string().default(''),
});
export type PostosValidationIssue = z.infer<typeof validationIssueSchema>;

/** The result for one request variant, in request order (DraftVariantValidationDto). */
export const variantErrorsSchema = z.object({
  platform: z.string(),
  errors: z.array(validationIssueSchema).default([]),
});
export type PostosVariantErrors = z.infer<typeof variantErrorsSchema>;

/** One failed constraint of a 400 VALIDATION_FAILED (ValidationErrorDetailDto). */
export const errorDetailSchema = z.object({
  field: z.string().default(''),
  message: z.string().default(''),
});
export type PostosErrorDetail = z.infer<typeof errorDetailSchema>;

/**
 * post-agent's error envelope (ErrorResponseDto, written by AllExceptionsFilter):
 * `{ statusCode, error, message, code }`, plus `details: [{ field, message }]`
 * on 400 VALIDATION_FAILED and `variants` on 422 DRAFT_VALIDATION_FAILED. Each
 * field is read on its own, so one odd field never hides the code.
 */
export const errorEnvelopeSchema = z.object({
  statusCode: z.number().optional().catch(undefined),
  error: z.string().optional().catch(undefined),
  message: z
    .union([z.string(), z.array(z.string()).transform((parts) => parts.join('; '))])
    .optional()
    .catch(undefined),
  code: z.string().optional().catch(undefined),
  details: z.array(errorDetailSchema).optional().catch(undefined),
  variants: z.array(variantErrorsSchema).optional().catch(undefined),
});
export type PostosErrorEnvelope = z.infer<typeof errorEnvelopeSchema>;

// ── Drafts (scope drafts:write) ─────────────────────────────────────────────

/** `200` of `POST posts/drafts/validate` (ServiceDraftValidationResponseDto). */
export const validateDraftResponseSchema = z.object({
  valid: z.boolean(),
  /** One entry per request variant, in request order; `errors` is empty when it passes. */
  variants: z.array(variantErrorsSchema).default([]),
});
export type ValidateDraftResponse = z.infer<typeof validateDraftResponseSchema>;

/**
 * A proposed publish time (ServiceDraftProposedScheduleDto): the request's
 * `scheduleAt`, or the slot post-agent picked for `proposeSchedule`.
 */
export const proposedScheduleSchema = z.object({
  /** Client-local `YYYY-MM-DDTHH:mm`. */
  localDateTime: z.string(),
  /** The client's IANA timezone. */
  timezone: z.string(),
  /** The same instant in UTC ISO 8601: what post-agent stores as `Post.scheduledAt`. */
  utc: z.string(),
});
export type PostosProposedSchedule = z.infer<typeof proposedScheduleSchema>;

/**
 * `201` (stored) or `200` (the idempotency key already stored it) of
 * `POST posts/drafts` (ServiceDraftResponseDto). The post exists by the time
 * this arrives, so only `postId` and `status` may fail the parse.
 */
export const serviceDraftResponseSchema = z.object({
  postId: z.string(),
  status: z.string(),
  externalRef: z.string().nullish(),
  source: z.string().nullish(),
  brandCheck: z.string().nullish(),
  originality: z.string().nullish(),
  createdAt: z.string().nullish(),
  /** Request order. */
  variants: z
    .array(
      z.object({
        variantId: z.string(),
        platform: z.string(),
        socialAccountId: z.string().nullish(),
        accountName: z.string().nullish(),
        status: z.string().nullish(),
        validationStatus: z.string().nullish(),
        mediaIds: z.array(z.string()).default([]),
      }),
    )
    .catch([]),
  /**
   * The time stored on the post: `scheduleAt`, or post-agent's slot for
   * `proposeSchedule` (a replay rebuilds it from the stored time). null: no
   * time was proposed (none asked for, or no slot every platform shares); the
   * approver picks one or publishes on approval. A malformed value reads as null.
   */
  proposedSchedule: proposedScheduleSchema.nullable().catch(null),
  /** Non-blocking signals such as DUPLICATE_CONTENT; empty on a replay. */
  warnings: z
    .array(z.object({ code: z.string(), message: z.string(), platform: z.string().nullish() }))
    .catch([]),
});
export type ServiceDraftResponse = z.infer<typeof serviceDraftResponseSchema>;

/**
 * `200` of `GET posts/drafts/:postId` (ServiceDraftStatusResponseDto). Only
 * posts created through the service API answer; anything else is 404 POST_NOT_FOUND.
 */
export const serviceDraftStatusSchema = z.object({
  postId: z.string(),
  status: z.string(),
  externalRef: z.string().nullish(),
  source: z.string().nullish(),
  scheduledAt: z.string().nullish(),
  publishedAt: z.string().nullish(),
  variants: z
    .array(
      z.object({
        variantId: z.string(),
        platform: z.string(),
        status: z.string(),
        externalPostUrl: z.string().nullish(),
        publishedAt: z.string().nullish(),
      }),
    )
    .catch([]),
});

/** What the watch job's pile-up guard reads about a handed-off draft. */
export interface PostosPostDetail {
  postId: string;
  /** post-agent's PostStatus, e.g. AWAITING_APPROVAL until a user approves or cancels it. */
  status: string;
  externalRef: string | null;
}

// ── Media (scope media:write) ───────────────────────────────────────────────

/**
 * `201` of `POST media/uploads` (CreateUploadResponseDto): PUT the bytes to
 * `uploadUrl` with exactly `headers` (Content-Type and size are signed).
 */
export const createUploadResponseSchema = z.object({
  mediaId: z.string(),
  uploadUrl: z.string(),
  method: z.literal('PUT'),
  headers: z.record(z.string(), z.string()).default({}),
  expiresInSeconds: z.number().nullish(),
});
export type CreateUploadResponse = z.infer<typeof createUploadResponseSchema>;

/** `200` of `POST media/uploads/:mediaId/complete` (MediaDto). Only READY media can go on a draft. */
export const mediaSchema = z.object({
  id: z.string(),
  status: z.string(),
  mimeType: z.string().nullish(),
  sizeBytes: z.number().nullish(),
  width: z.number().nullish(),
  height: z.number().nullish(),
  failureReason: z.string().nullish(),
});
export type PostosMedia = z.infer<typeof mediaSchema>;

// ── Analytics (scope analytics:read) ────────────────────────────────────────

/** One element of `GET analytics/accounts` (AnalyticsAccountDto). */
export const analyticsAccountSchema = z.object({
  id: z.string(),
  platform: z.string(),
  accountType: z.string().nullish(),
  accountName: z.string().nullish(),
  avatarUrl: z.string().nullish(),
  /** ACTIVE or NEEDS_RECONNECT (DISCONNECTED accounts are not listed). Drafts go to ACTIVE accounts only. */
  status: z.string(),
  followerCount: z.number().nullish(),
  lastSyncedAt: z.string().nullish(),
  /** The account must reconnect to grant analytics scopes. */
  needsReconnect: z.boolean().default(false),
  missingScopes: z.array(z.string()).default([]),
  /** Why the account has no analytics (e.g. LinkedIn: NO_API), or null. */
  unavailable: z.object({ cause: z.string(), message: z.string() }).nullish(),
});
export type AnalyticsAccountDto = z.infer<typeof analyticsAccountSchema>;

/** A connected account of the client, as the loop uses it. */
export interface PostosAnalyticsAccount {
  accountId: string;
  platform: string;
  /** post-agent's accountName. */
  name: string | null;
  /** post-agent reports no handle. */
  handle: string | null;
  status: string;
  needsReconnect: boolean;
}

export function toAnalyticsAccount(account: AnalyticsAccountDto): PostosAnalyticsAccount {
  return {
    accountId: account.id,
    platform: account.platform,
    name: account.accountName ?? null,
    handle: null,
    status: account.status,
    needsReconnect: account.needsReconnect,
  };
}

/** `200` of `GET analytics/accounts`: a bare array, every account post-agent has not disconnected. */
export const analyticsAccountsResponseSchema = z
  .array(analyticsAccountSchema)
  .transform((accounts) => accounts.map(toAnalyticsAccount));

/** One row of `GET analytics/accounts/:accountId/posts` (AnalyticsPostRowDto): a published variant. */
export const analyticsPostRowSchema = z.object({
  variantId: z.string(),
  postId: z.string(),
  /** `text`, trimmed. */
  caption: z.string().nullish(),
  /** The full text that went out, which may differ from what was handed over. */
  text: z.string().nullish(),
  publishedAt: z.string(),
  externalPostUrl: z.string().nullish(),
  /** The first attached media, if any. */
  mediaId: z.string().nullish(),
  /** The PostBrief id for posts this loop created; null for posts made in PostOS. */
  externalRef: z.string().nullish(),
  source: z.string().nullish(),
  /** Latest lifetime value per post-agent metric key; a missing key is not synced yet. */
  stats: z.record(z.string(), z.unknown()).nullish(),
});
export type AnalyticsPostRowDto = z.infer<typeof analyticsPostRowSchema>;

/** `200` of the posts list (AnalyticsPostsPageDto). `pageSize` is at most 50. */
export const analyticsPostsPageSchema = z.object({
  rows: z.array(analyticsPostRowSchema),
  total: z.number().nullish(),
  page: z.number(),
  pageSize: z.number().nullish(),
  totalPages: z.number(),
  sort: z.string().nullish(),
  dir: z.string().nullish(),
  /** null: all time. */
  range: z.number().nullish(),
});
export type AnalyticsPostsPageDto = z.infer<typeof analyticsPostsPageSchema>;

/** Engagement counts in the loop's terms (see `toPostStats`). */
export interface PostosPostStats {
  /** post-agent's `views` (Instagram, Facebook, X); also the fallback for `impressions`. */
  views?: number;
  impressions?: number;
  reach?: number;
  likes?: number;
  comments?: number;
  shares?: number;
  saves?: number;
  /** post-agent sends no per-row capture time. */
  capturedAt: string | null;
}

/** One published variant, as the loop uses it. */
export interface PostosAnalyticsPost {
  postId: string;
  variantId: string;
  /** The account's platform: post-agent's rows do not carry one. */
  platform: string;
  externalRef: string | null;
  source: string | null;
  text: string | null;
  publishedAt: string;
  /** post-agent reports no media type. */
  mediaType: string | null;
  /** 1 when the row names a first media, else 0. */
  mediaCount: number;
  permalink: string | null;
  /** null when post-agent has none of the metrics below for the post. */
  stats: PostosPostStats | null;
}

type CountKey = Exclude<keyof PostosPostStats, 'capturedAt'>;

/**
 * Where each count comes from among post-agent's metric keys
 * (src/analytics/metrics.pure.ts): Instagram reports views and saves, Facebook
 * reactions, X replies, reposts and bookmarks; none reports impressions today.
 * The first key with a number wins.
 */
const STAT_SOURCES: ReadonlyArray<readonly [CountKey, readonly string[]]> = [
  ['views', ['views']],
  ['impressions', ['impressions', 'views']],
  ['reach', ['reach']],
  ['likes', ['likes', 'reactions']],
  ['comments', ['comments', 'replies']],
  ['shares', ['shares', 'reposts']],
  ['saves', ['saves', 'bookmarks']],
];

/**
 * post-agent's per-metric stats in the loop's terms. post-agent's own
 * `engagement` (a percent, 0 when it had nothing to divide by) is not copied:
 * lift.pure computes every rate the same way from the counts. Null when none of
 * the counts is present, so nothing is recorded for a post without data.
 */
export function toPostStats(stats: Readonly<Record<string, unknown>> | null | undefined): PostosPostStats | null {
  if (!stats) return null;
  const mapped: PostosPostStats = { capturedAt: null };
  let found = false;
  for (const [target, sources] of STAT_SOURCES) {
    const value = sources
      .map((key) => stats[key])
      .find((candidate): candidate is number => typeof candidate === 'number' && Number.isFinite(candidate));
    if (value !== undefined) {
      mapped[target] = value;
      found = true;
    }
  }
  return found ? mapped : null;
}

export function toAnalyticsPost(row: AnalyticsPostRowDto, platform: string): PostosAnalyticsPost {
  return {
    postId: row.postId,
    variantId: row.variantId,
    platform,
    externalRef: row.externalRef ?? null,
    source: row.source ?? null,
    text: row.text || row.caption || null,
    publishedAt: row.publishedAt,
    mediaType: null,
    mediaCount: row.mediaId ? 1 : 0,
    permalink: row.externalPostUrl ?? null,
    stats: toPostStats(row.stats),
  };
}
