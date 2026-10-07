import { Logger } from '@nestjs/common';
import type { z } from 'zod';
import { safeErrorMessage } from '../../common/observability/redact.js';
import { type PostosCredentials } from './postos-credentials.js';
import {
  analyticsAccountsResponseSchema,
  analyticsPostsPageSchema,
  createUploadResponseSchema,
  errorEnvelopeSchema,
  mediaSchema,
  serviceDraftResponseSchema,
  serviceDraftStatusSchema,
  toAnalyticsPost,
  validateDraftResponseSchema,
  type CreateUploadRequest,
  type PostosAnalyticsAccount,
  type PostosAnalyticsPost,
  type PostosErrorDetail,
  type PostosErrorEnvelope,
  type PostosPostDetail,
  type PostosVariantErrors,
  type ServiceDraftRequest,
  type ServiceDraftResponse,
  type ValidateDraftResponse,
} from './postos-api.types.js';

/**
 * HTTP client for post-agent's service API (docs/postos-service-api.md).
 * post-agent is the only system that publishes; nothing here can — the routes
 * it calls only store drafts for a human to approve, upload media, and read
 * analytics.
 */

export class PostosApiError extends Error {
  constructor(
    message: string,
    /** HTTP status; null when post-agent never answered with an error status. */
    readonly status: number | null,
    /** post-agent's error `code` (its ErrorCode), when there is one. */
    readonly code?: string,
    /** The failed constraints of a 400 VALIDATION_FAILED. */
    readonly details: PostosErrorDetail[] = [],
  ) {
    super(message);
    this.name = 'PostosApiError';
  }
}

/** 422 DRAFT_VALIDATION_FAILED: nothing was stored and the key is still free. */
export class PostosValidationError extends PostosApiError {
  constructor(
    message: string,
    readonly variants: PostosVariantErrors[],
  ) {
    super(message, 422, 'DRAFT_VALIDATION_FAILED');
    this.name = 'PostosValidationError';
  }

  /** One line per failing variant, for the rewrite prompt and the drop reason. */
  summary(): string {
    return this.variants
      .filter((variant) => variant.errors.length > 0)
      .map(
        (variant) =>
          `${variant.platform}: ${variant.errors.map((error) => `${error.code} ${error.message}`.trim()).join('; ')}`,
      )
      .join(' | ') || this.message;
  }
}

/** 5xx, 429, timeout or connection failure: retry the same request later. */
export class PostosTransientError extends PostosApiError {
  constructor(message: string, status: number | null, code?: string) {
    super(message, status, code);
    this.name = 'PostosTransientError';
  }
}

/** 401/403: an unknown, revoked, expired or wrong-scope key. Retrying cannot fix it. */
export class PostosAuthError extends PostosApiError {
  constructor(status: number, code?: string) {
    super(`post-agent rejected the API key (HTTP ${status}${code ? ` ${code}` : ''})`, status, code);
    this.name = 'PostosAuthError';
  }
}

/** 404: the workspace, client, post, media or account is not there (see `code`). */
export class PostosNotFoundError extends PostosApiError {
  constructor(message: string, code?: string) {
    super(message, 404, code);
    this.name = 'PostosNotFoundError';
  }
}

/** The brand is not linked to a post-agent client, or the API is unconfigured. */
export class PostosNotConfiguredError extends PostosApiError {
  constructor(message: string) {
    super(message, null);
    this.name = 'PostosNotConfiguredError';
  }
}

export interface PostosBrandLink {
  id: string;
  postosWorkspaceId: string | null;
  postosClientId: string | null;
}

/** Everything the loop does in post-agent, scoped to one brand's client. */
export interface PostosBrandApi {
  /**
   * The checks of createDraft, nothing stored; `proposeSchedule` changes nothing here. A proposed
   * time post-agent refuses is dropped (see below).
   */
  validateDraft(request: ServiceDraftRequest): Promise<ValidateDraftResponse>;
  /**
   * created: true on 201; false on 200, when the idempotency key had already stored the post.
   * `proposedSchedule` is the time stored on the post (`scheduleAt`, or post-agent's slot for
   * `proposeSchedule`), or null when it has none.
   */
  createDraft(request: ServiceDraftRequest): Promise<ServiceDraftResponse & { created: boolean }>;
  /** createUpload → PUT bytes → completeUpload; returns the id of the READY media. */
  uploadJpeg(bytes: Buffer, fileName: string): Promise<string>;
  /** Every account of the client post-agent has not disconnected, ACTIVE or not. */
  listAccounts(): Promise<PostosAnalyticsAccount[]>;
  /** Every variant published on the account at or after `publishedSince`, newest first, all pages. */
  listPublishedPosts(
    account: Pick<PostosAnalyticsAccount, 'accountId' | 'platform'>,
    publishedSince: Date,
  ): Promise<PostosAnalyticsPost[]>;
  /** A draft this loop stored, or null when post-agent answers 404. */
  getPost(postId: string): Promise<PostosPostDetail | null>;
}

export const POSTOS_API = Symbol('POSTOS_API');

export interface PostosApi {
  forBrand(brand: PostosBrandLink): PostosBrandApi;
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface PostosApiClientOptions {
  baseUrl: string;
  timeoutMs?: number;
  uploadTimeoutMs?: number;
}

/** post-agent's largest page of the posts list. */
export const POSTOS_POSTS_PAGE_SIZE = 50;
/** Pages read per account before giving up on older posts (2,000 posts). */
export const POSTOS_MAX_POST_PAGES = 40;

export class PostosApiClient implements PostosApi {
  private readonly logger = new Logger(PostosApiClient.name);

  constructor(
    private readonly options: PostosApiClientOptions,
    private readonly credentials: PostosCredentials,
    private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init),
  ) {}

  forBrand(brand: PostosBrandLink): PostosBrandApi {
    const { postosWorkspaceId, postosClientId } = brand;
    if (!postosWorkspaceId || !postosClientId) {
      throw new PostosNotConfiguredError(`Brand ${brand.id} is not linked to a post-agent client`);
    }
    if (!this.options.baseUrl) {
      throw new PostosNotConfiguredError('POSTOS_API_BASE_URL is not set');
    }
    const root =
      `${this.options.baseUrl.replace(/\/+$/, '')}/api/v1/service/workspaces/` +
      `${encodeURIComponent(postosWorkspaceId)}/clients/${encodeURIComponent(postosClientId)}`;

    const call = async <T>(
      method: 'GET' | 'POST',
      path: string,
      schema: z.ZodType<T>,
      body?: unknown,
    ): Promise<{ status: number; data: T }> => {
      // post-agent accepts exactly `Bearer pk_…`: a key stored with a leading space would be a 401.
      const apiKey = (await this.credentials.getApiKey(brand.id)).trim();
      const response = await this.send(`${root}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 15_000),
      });
      const json: unknown = await response.json().catch(() => null);
      if (!response.ok) throw this.mapError(response.status, json, `${method} ${path}`);
      const parsed = schema.safeParse(json);
      if (!parsed.success) {
        throw new PostosApiError(
          `post-agent ${method} ${path} returned an unexpected body: ${parsed.error.issues
            .slice(0, 3)
            .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
            .join('; ')}`,
          response.status,
        );
      }
      return { status: response.status, data: parsed.data };
    };

    /**
     * post-agent refuses a proposed time in the past, under a minute away or more
     * than 365 days out (400 SCHEDULE_TIME_INVALID). The approver picks the time in
     * post-agent anyway, so the draft goes without one rather than not at all.
     * Retried once; whatever the second call returns is final. Only `scheduleAt`
     * is taken out: the retry asks for no proposed time unless the request
     * already had `proposeSchedule` (buildServiceDraftRequest sends it only
     * without a Strategist time).
     */
    const withoutRefusedTime = async <T>(
      request: ServiceDraftRequest,
      send: (body: ServiceDraftRequest) => Promise<T>,
    ): Promise<T> => {
      try {
        return await send(request);
      } catch (error) {
        if (request.scheduleAt === undefined || !isScheduleTimeInvalid(error)) throw error;
        const { scheduleAt, ...withoutTime } = request;
        this.logger.warn(
          `post-agent refused the proposed time ${scheduleAt} for ${request.externalRef} ` +
            `(${safeErrorMessage(error)}); sending the draft without scheduleAt, the approver picks the time`,
        );
        return send(withoutTime);
      }
    };

    return {
      validateDraft: (request) =>
        withoutRefusedTime(request, async (body) =>
          (await call('POST', '/posts/drafts/validate', validateDraftResponseSchema, body)).data,
        ),

      createDraft: (request) =>
        withoutRefusedTime(request, async (body) => {
          const { status, data } = await call('POST', '/posts/drafts', serviceDraftResponseSchema, body);
          return { ...data, created: status === 201 };
        }),

      uploadJpeg: async (bytes, fileName) => {
        const upload: CreateUploadRequest = {
          fileName,
          mimeType: 'image/jpeg',
          sizeBytes: bytes.length,
        };
        const { data: target } = await call(
          'POST',
          '/media/uploads',
          createUploadResponseSchema,
          upload,
        );
        // Exactly the returned headers: the presigned URL signs Content-Type and size.
        const put = await this.send(target.uploadUrl, {
          method: target.method,
          headers: { 'Content-Type': upload.mimeType, ...target.headers },
          body: new Uint8Array(bytes),
          signal: AbortSignal.timeout(this.options.uploadTimeoutMs ?? 60_000),
        });
        if (!put.ok) {
          throw put.status >= 500 || put.status === 429
            ? new PostosTransientError(`Media upload PUT failed (HTTP ${put.status})`, put.status)
            : new PostosApiError(`Media upload PUT was refused (HTTP ${put.status})`, put.status);
        }
        const { data: media } = await call(
          'POST',
          `/media/uploads/${encodeURIComponent(target.mediaId)}/complete`,
          mediaSchema,
        );
        if (media.status !== 'READY') {
          throw new PostosApiError(
            `post-agent did not accept the image: media ${media.id} is ${media.status}` +
              (media.failureReason ? ` (${media.failureReason})` : ''),
            null,
            'MEDIA_NOT_READY',
          );
        }
        return media.id;
      },

      listAccounts: async () =>
        (await call('GET', '/analytics/accounts', analyticsAccountsResponseSchema)).data,

      listPublishedPosts: async (account, publishedSince) => {
        const since = publishedSince.toISOString();
        const posts: PostosAnalyticsPost[] = [];
        const seen = new Set<string>();
        for (let page = 1; page <= POSTOS_MAX_POST_PAGES; page++) {
          // range=all: post-agent's default 30-day window would otherwise cut publishedSince short.
          const query = new URLSearchParams({
            range: 'all',
            publishedSince: since,
            sort: 'date',
            dir: 'desc',
            page: String(page),
            pageSize: String(POSTOS_POSTS_PAGE_SIZE),
          });
          const { data } = await call(
            'GET',
            `/analytics/accounts/${encodeURIComponent(account.accountId)}/posts?${query.toString()}`,
            analyticsPostsPageSchema,
          );
          for (const row of data.rows) {
            // A post published while paging shifts the rows by one; never count one twice.
            if (seen.has(row.variantId)) continue;
            seen.add(row.variantId);
            posts.push(toAnalyticsPost(row, account.platform));
          }
          // post-agent answers a page past the end with the last page again.
          if (data.page >= data.totalPages || data.rows.length === 0) return posts;
        }
        this.logger.warn(
          `post-agent account ${account.accountId}: stopped after ${POSTOS_MAX_POST_PAGES} pages ` +
            `(${posts.length} posts published since ${since}); older posts were not read`,
        );
        return posts;
      },

      getPost: async (postId) => {
        try {
          const { data } = await call(
            'GET',
            `/posts/drafts/${encodeURIComponent(postId)}`,
            serviceDraftStatusSchema,
          );
          return { postId: data.postId, status: data.status, externalRef: data.externalRef ?? null };
        } catch (error) {
          if (error instanceof PostosNotFoundError) return null;
          throw error;
        }
      },
    };
  }

  private async send(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, init);
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new PostosTransientError(
        timedOut ? 'post-agent did not respond in time' : `post-agent unreachable: ${safeErrorMessage(error)}`,
        null,
      );
    }
  }

  private mapError(status: number, body: unknown, what: string): PostosApiError {
    const parsed = errorEnvelopeSchema.safeParse(body);
    const envelope: PostosErrorEnvelope = parsed.success ? parsed.data : {};
    const { code } = envelope;
    const details = envelope.details ?? [];
    const tag = `HTTP ${status}${code ? ` ${code}` : ''}`;
    const said = [
      envelope.message,
      ...details.map((detail) => (detail.field ? `${detail.field}: ${detail.message}` : detail.message)),
    ]
      .filter(Boolean)
      .join('; ');
    const message = said || `post-agent ${tag} on ${what}`;

    if (status === 422) return new PostosValidationError(message, envelope.variants ?? []);
    if (status === 401 || status === 403) return new PostosAuthError(status, code);
    if (status === 404) return new PostosNotFoundError(message, code);
    if (status === 429 || status >= 500) {
      return new PostosTransientError(`post-agent ${tag} on ${what}${said ? `: ${said}` : ''}`, status, code);
    }
    this.logger.warn(`post-agent refused ${what} (${tag}): ${message}`);
    return new PostosApiError(message, status, code, details);
  }
}

function isScheduleTimeInvalid(error: unknown): error is PostosApiError {
  return error instanceof PostosApiError && error.status === 400 && error.code === 'SCHEDULE_TIME_INVALID';
}
