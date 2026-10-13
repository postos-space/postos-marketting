import { Logger } from '@nestjs/common';
import { z } from 'zod';
import type { MediaFamily } from '../../marketing-loop/ranking.pure.js';

/**
 * Read-only Meta Graph client for the PostOS house Instagram account
 * (build plan §5.2): Business Discovery for competitors, Hashtag Search for
 * seed hashtags, and `debug_token` for the daily token check.
 *
 * Both data sources read public posts through the house account, so no client
 * credential is involved. Budgets are enforced by the callers (see
 * `meta-budget.service.ts`); this class only speaks HTTP.
 */

export const META_GRAPH_CLIENT = Symbol('META_GRAPH_CLIENT');

export interface MetaMedia {
  id: string;
  caption: string;
  /** Absent when the owner hides like counts. */
  likeCount: number | null;
  commentsCount: number;
  /** Business Discovery's view count (Reels); null when Meta sends none. */
  viewCount: number | null;
  timestamp: Date;
  mediaType: string;
  /** Meta's media_product_type (REELS, FEED, STORY, AD); null when absent. */
  mediaProductType: string | null;
  permalink: string | null;
}

/**
 * REEL when Meta says `media_product_type: REELS`, or when the media is a
 * VIDEO and Meta sent no product type. Everything else (IMAGE,
 * CAROUSEL_ALBUM, a FEED video) is IMAGE.
 */
export function mediaFamilyOf(
  media: { mediaType?: string | null; mediaProductType?: string | null },
): MediaFamily {
  const productType = media.mediaProductType?.trim().toUpperCase();
  if (productType === 'REELS') return 'REEL';
  if (!productType && media.mediaType?.trim().toUpperCase() === 'VIDEO') return 'REEL';
  return 'IMAGE';
}

export interface BusinessDiscoveryResult {
  username: string;
  followersCount: number | null;
  media: MetaMedia[];
}

export interface TokenDebugInfo {
  isValid: boolean;
  /** Null when the token never expires (Meta reports 0). */
  expiresAt: Date | null;
  dataAccessExpiresAt: Date | null;
  scopes: string[];
  error: string | null;
}

export interface MetaGraphApi {
  businessDiscovery(username: string, limit?: number): Promise<BusinessDiscoveryResult>;
  searchHashtag(tag: string): Promise<string>;
  hashtagTopMedia(hashtagId: string, limit?: number): Promise<MetaMedia[]>;
  debugToken(): Promise<TokenDebugInfo>;
}

export class MetaGraphError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly code: number | null,
    readonly subcode: number | null,
  ) {
    super(message);
    this.name = 'MetaGraphError';
  }
}

/** Meta's own throttling, or ours; `notBefore` is when to try again. */
export class MetaRateLimitError extends MetaGraphError {
  constructor(
    message: string,
    readonly notBefore: Date | null,
    status: number | null = null,
    code: number | null = null,
  ) {
    super(message, status, code, null);
    this.name = 'MetaRateLimitError';
  }
}

/** The 30-hashtags-per-7-days limit Meta enforces on top of ours. */
export class MetaHashtagLimitError extends MetaGraphError {
  constructor(message: string) {
    super(message, 400, null, null);
    this.name = 'MetaHashtagLimitError';
  }
}

/** Token expired, revoked or missing a permission (OAuth code 190 and kin). */
export class MetaAuthError extends MetaGraphError {
  constructor(message: string, status: number | null, code: number | null) {
    super(message, status, code, null);
    this.name = 'MetaAuthError';
  }
}

/** Unknown username, or a personal account Business Discovery cannot see. */
export class MetaAccountNotFoundError extends MetaGraphError {
  constructor(readonly username: string) {
    super(
      `@${username} was not found, or is a personal account. Business Discovery only sees business and creator accounts.`,
      400,
      110,
      2207013,
    );
    this.name = 'MetaAccountNotFoundError';
  }
}

export class MetaUnavailableError extends MetaGraphError {
  constructor(message: string, status: number | null = null) {
    super(message, status, null, null);
    this.name = 'MetaUnavailableError';
  }
}

export class MetaNotConfiguredError extends MetaGraphError {
  constructor() {
    super(
      'Meta Graph is not configured (META_HOUSE_IG_USER_ID / META_PAGE_ACCESS_TOKEN)',
      null,
      null,
      null,
    );
    this.name = 'MetaNotConfiguredError';
  }
}

const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80001, 80002]);
const AUTH_CODES = new Set([102, 190, 200, 10]);

const mediaSchema = z.object({
  id: z.string(),
  caption: z.string().optional(),
  like_count: z.number().optional(),
  comments_count: z.number().optional(),
  view_count: z.number().optional(),
  timestamp: z.string(),
  media_type: z.string().optional(),
  media_product_type: z.string().optional(),
  permalink: z.string().optional(),
});

const businessDiscoverySchema = z.object({
  business_discovery: z.object({
    username: z.string().optional(),
    followers_count: z.number().optional(),
    media: z.object({ data: z.array(mediaSchema).default([]) }).optional(),
  }),
});

const errorSchema = z.object({
  error: z
    .object({
      message: z.string().optional(),
      code: z.number().optional(),
      error_subcode: z.number().optional(),
      type: z.string().optional(),
    })
    .passthrough(),
});

export interface MetaGraphClientOptions {
  graphVersion: string;
  igUserId: string;
  accessToken: string;
  baseUrl?: string;
  timeoutMs?: number;
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** Business Discovery media fields (Scout v2: views and the product type, to tell Reels apart). */
const MEDIA_FIELDS =
  'id,caption,like_count,comments_count,view_count,timestamp,media_type,media_product_type,permalink';
/**
 * Hashtag top_media keeps the fields it always asked for: the hashtag path runs
 * unchanged, and those two fields are Business Discovery's.
 */
const HASHTAG_MEDIA_FIELDS = 'id,caption,like_count,comments_count,timestamp,media_type,permalink';

export class MetaGraphClient implements MetaGraphApi {
  private readonly logger = new Logger(MetaGraphClient.name);

  constructor(
    private readonly options: MetaGraphClientOptions,
    private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init),
  ) {}

  get configured(): boolean {
    return Boolean(this.options.igUserId && this.options.accessToken);
  }

  async businessDiscovery(username: string, limit = 25): Promise<BusinessDiscoveryResult> {
    const handle = normalizeUsername(username);
    const fields = `business_discovery.username(${handle}){username,followers_count,media.limit(${limit}){${MEDIA_FIELDS}}}`;
    let body: unknown;
    try {
      body = await this.get(`/${this.options.igUserId}`, { fields });
    } catch (error) {
      if (
        error instanceof MetaGraphError &&
        !(error instanceof MetaRateLimitError) &&
        !(error instanceof MetaAuthError) &&
        !(error instanceof MetaUnavailableError) &&
        (error.code === 110 || error.subcode === 2207013 || error.code === 100)
      ) {
        throw new MetaAccountNotFoundError(handle);
      }
      throw error;
    }

    const parsed = businessDiscoverySchema.safeParse(body);
    if (!parsed.success) {
      throw new MetaUnavailableError('Business Discovery returned an unexpected body');
    }
    const discovery = parsed.data.business_discovery;
    return {
      username: discovery.username ?? handle,
      followersCount: discovery.followers_count ?? null,
      media: (discovery.media?.data ?? []).map(toMedia),
    };
  }

  async searchHashtag(tag: string): Promise<string> {
    const body = await this.get('/ig_hashtag_search', {
      user_id: this.options.igUserId,
      q: tag.replace(/^#+/, ''),
    });
    const parsed = z.object({ data: z.array(z.object({ id: z.string() })) }).safeParse(body);
    const id = parsed.success ? parsed.data.data[0]?.id : undefined;
    if (!id) throw new MetaGraphError(`No Instagram hashtag found for #${tag}`, 404, null, null);
    return id;
  }

  async hashtagTopMedia(hashtagId: string, limit = 50): Promise<MetaMedia[]> {
    const body = await this.get(`/${hashtagId}/top_media`, {
      user_id: this.options.igUserId,
      fields: HASHTAG_MEDIA_FIELDS,
      limit: String(limit),
    });
    const parsed = z.object({ data: z.array(mediaSchema).default([]) }).safeParse(body);
    if (!parsed.success) {
      throw new MetaUnavailableError('Hashtag top_media returned an unexpected body');
    }
    return parsed.data.data.map(toMedia);
  }

  async debugToken(): Promise<TokenDebugInfo> {
    const body = await this.get('/debug_token', { input_token: this.options.accessToken });
    const parsed = z
      .object({
        data: z
          .object({
            is_valid: z.boolean().default(false),
            expires_at: z.number().optional(),
            data_access_expires_at: z.number().optional(),
            scopes: z.array(z.string()).default([]),
            error: z.object({ message: z.string().optional() }).passthrough().optional(),
          })
          .passthrough(),
      })
      .safeParse(body);
    if (!parsed.success) {
      throw new MetaUnavailableError('debug_token returned an unexpected body');
    }
    const data = parsed.data.data;
    return {
      isValid: data.is_valid,
      expiresAt: epochOrNull(data.expires_at),
      dataAccessExpiresAt: epochOrNull(data.data_access_expires_at),
      scopes: data.scopes,
      error: data.error?.message ?? null,
    };
  }

  private async get(path: string, params: Record<string, string>): Promise<unknown> {
    if (!this.configured) throw new MetaNotConfiguredError();

    const base = (this.options.baseUrl ?? 'https://graph.facebook.com').replace(/\/+$/, '');
    const query = new URLSearchParams({ ...params, access_token: this.options.accessToken });
    const url = `${base}/${this.options.graphVersion}${path}?${query.toString()}`;

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 15_000),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new MetaUnavailableError(timedOut ? 'Meta Graph timed out' : 'Meta Graph unreachable');
    }

    const body: unknown = await response.json().catch(() => null);
    if (response.ok) return body;
    throw this.mapError(response, body);
  }

  private mapError(response: Response, body: unknown): MetaGraphError {
    const parsed = errorSchema.safeParse(body);
    const error = parsed.success ? parsed.data.error : {};
    const code = error.code ?? null;
    const subcode = error.error_subcode ?? null;
    // Never echo the URL: it carries the access token.
    const message = error.message ?? `Meta Graph HTTP ${response.status}`;

    if (response.status === 429 || (code !== null && RATE_LIMIT_CODES.has(code))) {
      return new MetaRateLimitError(message, regainAccessAt(response), response.status, code);
    }
    if (/30 unique hashtags|hashtag.*(limit|quota)/i.test(message)) {
      return new MetaHashtagLimitError(message);
    }
    if (code !== null && AUTH_CODES.has(code)) {
      return new MetaAuthError(message, response.status, code);
    }
    if (response.status >= 500) {
      return new MetaUnavailableError(message, response.status);
    }
    this.logger.warn(`Meta Graph error ${response.status} (code ${code ?? '-'}): ${message}`);
    return new MetaGraphError(message, response.status, code, subcode);
  }
}

export function normalizeUsername(username: string): string {
  return username.trim().replace(/^@+/, '').toLowerCase();
}

function toMedia(media: z.infer<typeof mediaSchema>): MetaMedia {
  return {
    id: media.id,
    caption: media.caption ?? '',
    likeCount: typeof media.like_count === 'number' ? media.like_count : null,
    commentsCount: media.comments_count ?? 0,
    viewCount: typeof media.view_count === 'number' ? media.view_count : null,
    timestamp: new Date(media.timestamp),
    mediaType: media.media_type ?? 'IMAGE',
    mediaProductType: media.media_product_type ?? null,
    permalink: media.permalink ?? null,
  };
}

function epochOrNull(seconds: number | undefined): Date | null {
  return seconds && seconds > 0 ? new Date(seconds * 1000) : null;
}

/** Meta reports `estimated_time_to_regain_access` (minutes) in a usage header. */
function regainAccessAt(response: Response): Date | null {
  const header =
    response.headers.get('x-business-use-case-usage') ?? response.headers.get('x-app-usage');
  if (!header) return null;
  try {
    const usage = JSON.parse(header) as Record<string, unknown>;
    let minutes = 0;
    for (const value of Object.values(usage)) {
      const entries = Array.isArray(value) ? value : [value];
      for (const entry of entries) {
        const estimate = (entry as { estimated_time_to_regain_access?: number })
          ?.estimated_time_to_regain_access;
        if (typeof estimate === 'number') minutes = Math.max(minutes, estimate);
      }
    }
    return minutes > 0 ? new Date(Date.now() + minutes * 60_000) : null;
  } catch {
    return null;
  }
}
