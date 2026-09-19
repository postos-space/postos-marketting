/**
 * API response shapes (§27).
 *
 * Lowercase platform/contentType and a per-content-type body, matching the
 * spec's examples — the wire format is deliberately not the database enum casing.
 */

export interface ContentStrategyResponse {
  objective: string;
  angle: string;
  audience: string;
  hook?: string;
  keyMessage?: string;
  tone?: string;
  visualDirection?: string;
}

export interface ContentCopyResponse {
  hook: string;
  headline?: string;
  body: string;
  caption?: string;
  cta: string;
}

export interface ContentVisualResponse {
  concept: string;
  aspectRatio: string;
  imageUrl: string | null;
  assetId: string | null;
}

export interface ContentSlideResponse {
  number: number;
  purpose?: string;
  headline: string;
  body: string;
  imageUrl: string | null;
  assetId: string | null;
}

export interface ContentQaResponse {
  passed: boolean;
  warnings: string[];
}

export interface ContentResponse {
  id: string;
  platform: string;
  contentType: string;
  status: string;
  topic: string | null;
  brandId: string;
  productId: string | null;
  campaignId: string | null;

  strategy?: ContentStrategyResponse;
  content?: ContentCopyResponse;
  hashtags: string[];

  /** Image posts. */
  visual?: ContentVisualResponse;
  /** Carousels. */
  slides?: ContentSlideResponse[];
  caption?: string;
  /** Video content type — a plan, not a rendered video, in the MVP. */
  videoPlan?: unknown;

  qa?: ContentQaResponse;
  error?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface JobAcceptedResponse {
  jobId: string;
  status: 'queued';
  contentId: string;
}

export interface JobStatusResponse {
  jobId: string;
  status: string;
  contentId: string | null;
  attempts: number;
  durationMs: number | null;
  error: string | null;
  result?: unknown;
}

export interface AssetResponse {
  assetId: string;
  kind: string;
  url: string;
  contentType: string;
  width: number | null;
  height: number | null;
  bytes: number;
  createdAt: Date;
}
