import { z } from 'zod';
import { POSTOS_PLATFORMS, type PostosPlatform } from '../clients/postos/postos-api.types.js';
import { CTA_TYPES, FORMATS, HOOK_TYPES, type Format } from './labels.js';

/**
 * Contracts for the marketing loop: what the Strategist and Writer must return
 * (handed to the provider as structured-output schemas), what a stored
 * BatchPlan looks like, and the SQS job payloads.
 *
 * The LLM-facing schemas are deliberately plain — required fields, nulls
 * instead of optionals, no regexes — because structured output supports only
 * a subset of JSON Schema. Rules that need the brand (pillar in the set,
 * format publishable on the platform) are checked after parsing, in
 * `briefs.pure.ts`, and a violation counts as invalid output.
 */

export const PlatformSchema = z.enum(POSTOS_PLATFORMS);

/**
 * What post-agent can publish from a service draft today (build plan §7.4,
 * amendment 4; connectors build plan Phase 7). The Writer only targets these,
 * and only where the brand has an ACTIVE account. Instagram is a single JPEG
 * only. This steers planning; the dry-run validate call in the gate stays the
 * authority on platform rules. A `single_image` brief that also targets
 * Facebook, LinkedIn, X, Threads, Bluesky or Mastodon goes out as text there
 * (see IMAGE_PLATFORMS).
 *
 * Left out on purpose:
 * - YOUTUBE and TIKTOK need a video, which this agent does not make.
 *   TODO: Generate short videos for YouTube/TikTok.
 * - PINTEREST and DRIBBBLE need a title (and Pinterest a board), which service
 *   drafts cannot carry (text and media only), so their drafts would always be
 *   refused. TODO: Pinterest and Dribbble once service drafts take a title.
 */
export const PUBLISHABLE_FORMATS: Partial<Record<PostosPlatform, readonly Format[]>> = {
  INSTAGRAM: ['single_image'],
  FACEBOOK: ['single_image', 'text'],
  LINKEDIN: ['single_image', 'text'],
  X: ['single_image', 'text'],
  THREADS: ['single_image', 'text'],
  BLUESKY: ['single_image', 'text'],
  MASTODON: ['single_image', 'text'],
};

/** Platforms whose drafts post-agent rejects without exactly one JPEG. */
export const IMAGE_REQUIRED_PLATFORMS: readonly PostosPlatform[] = ['INSTAGRAM'];

/**
 * Platforms whose drafts post-agent lets carry an image: those with a `media`
 * block in its social_media.json. Anywhere else an attachment is refused with
 * MEDIA_NOT_SUPPORTED. Add a platform here when post-agent adds media for it.
 * TODO: Threads takes one JPEG/PNG up to 8 MB in post-agent; add THREADS here
 * once the image-choice messages are ready to name it.
 */
export const IMAGE_PLATFORMS: readonly PostosPlatform[] = ['INSTAGRAM'];

/** Instagram's size ceiling for a feed JPEG. */
export const INSTAGRAM_MAX_JPEG_BYTES = 8 * 1024 * 1024;

/** Instagram's feed aspect ratios, width ÷ height (post-agent's social_media.json): 4:5 to 1.91:1. */
export const INSTAGRAM_MIN_ASPECT_RATIO = 0.8;
export const INSTAGRAM_MAX_ASPECT_RATIO = 1.91;

export const MAX_BATCH_POSTS = 18;

// ── Strategist ──────────────────────────────────────────────────────────────

export const StrategistBriefSchema = z.object({
  pillar: z.string().trim().min(1).max(80),
  format: z.enum(FORMATS),
  hook_type: z.enum(HOOK_TYPES),
  cta_type: z.enum(CTA_TYPES),
  angle: z.string().trim().min(1).max(400),
  platforms: z.array(PlatformSchema).min(1).max(5),
  /**
   * Client-local `YYYY-MM-DDTHH:mm`, or null: the draft then asks post-agent to
   * propose the time (`proposeSchedule`), and without a slot every platform
   * shares the approver picks one.
   */
  suggestedLocalTime: z.string().nullable(),
  /** Short ids from the prompt (S1…, D1…) of the inputs this brief builds on. */
  basedOnSignals: z.array(z.string().max(8)).max(15),
  basedOnDrivers: z.array(z.string().max(8)).max(20),
});
export type StrategistBrief = z.infer<typeof StrategistBriefSchema>;

export const StrategistOutputSchema = z.object({
  rationale: z.string().trim().max(800),
  pillarMix: z
    .array(z.object({ pillar: z.string().trim().min(1).max(80), share: z.number().min(0).max(1) }))
    .max(12),
  formatMix: z
    .array(z.object({ format: z.enum(FORMATS), count: z.number().int().min(0).max(MAX_BATCH_POSTS) }))
    .max(4),
  briefs: z.array(StrategistBriefSchema).min(1).max(MAX_BATCH_POSTS),
});
export type StrategistOutput = z.infer<typeof StrategistOutputSchema>;
export const STRATEGIST_SCHEMA_NAME = 'postos_marketing_strategist';

// ── Writer ──────────────────────────────────────────────────────────────────

export const LAYOUT_IDS = ['headline_top', 'headline_center', 'headline_bottom'] as const;

export const RenderSpecInputSchema = z.object({
  headline: z.string().trim().min(1).max(80),
  subtext: z.string().trim().max(140).nullable(),
  layoutId: z.enum(LAYOUT_IDS),
  /** Describes the scene only; every word on the image is drawn by the renderer. */
  backdropPrompt: z.string().trim().min(1).max(1500),
});
export type RenderSpecInput = z.infer<typeof RenderSpecInputSchema>;

export const WriterOutputSchema = z.object({
  variants: z
    .array(
      z.object({
        platform: PlatformSchema,
        text: z.string().trim().min(1).max(5000),
        hashtags: z.array(z.string().trim().min(1).max(60)).max(30),
      }),
    )
    .min(1)
    .max(5),
  renderSpec: RenderSpecInputSchema.nullable(),
});
export type WriterOutput = z.infer<typeof WriterOutputSchema>;
export const WRITER_SCHEMA_NAME = 'postos_marketing_writer';

// ── Tagger and brand check (Scout v2: AI_TAGGING_MODEL) ─────────────────────

/**
 * One structured call per batch of up to 25 captions. The wire schema closes
 * the fixed label sets; the brand's pillars and the 0..1 range are checked per
 * item afterwards, so one bad item never fails the whole batch.
 */
export const TaggerOutputSchema = z.object({
  items: z.array(
    z.object({
      /** The P-number the prompt gave the post. */
      id: z.string(),
      format: z.enum(FORMATS),
      hook_type: z.enum(HOOK_TYPES),
      cta_type: z.enum(CTA_TYPES),
      topic_pillar: z.string(),
      /** 0..1: how well the post fits the brand's pillars and description. */
      relevance: z.number(),
    }),
  ),
});
export type TaggerOutput = z.infer<typeof TaggerOutputSchema>;
export const TAGGER_SCHEMA_NAME = 'postos_marketing_tagger';

export const BRAND_CHECK_VERDICTS = ['PASS', 'REVISE', 'REJECT'] as const;

/** The gate's brand check: one verdict per variant of a draft. */
export const BrandCheckOutputSchema = z.object({
  variants: z.array(
    z.object({
      platform: z.string(),
      verdict: z.enum(BRAND_CHECK_VERDICTS),
      /** What to fix (REVISE) or why it cannot go out (REJECT); empty on PASS. */
      reason: z.string(),
    }),
  ),
});
export type BrandCheckOutput = z.infer<typeof BrandCheckOutputSchema>;
export const BRAND_CHECK_SCHEMA_NAME = 'postos_marketing_brand_check';

// ── Stored shapes ───────────────────────────────────────────────────────────

const LOCAL_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

/** `PostBrief.brief` and one entry of a BatchPlan. */
export const BriefSpecSchema = z.object({
  pillar: z.string().trim().min(1).max(80),
  format: z.enum(FORMATS),
  hook_type: z.enum(HOOK_TYPES),
  cta_type: z.enum(CTA_TYPES),
  angle: z.string().trim().min(1).max(400),
  platforms: z.array(PlatformSchema).min(1).max(5),
  suggestedLocalTime: z.string().regex(LOCAL_TIME).nullish(),
});
export type BriefSpec = z.infer<typeof BriefSpecSchema>;

export const PlanBriefSchema = BriefSpecSchema.extend({
  id: z.string().uuid(),
  imageSource: z.enum(['GENERATE', 'USER_UPLOAD']).default('GENERATE'),
  userImageKey: z.string().max(500).nullish(),
  signalIds: z.array(z.string()).max(15).default([]),
  driverIds: z.array(z.string()).max(20).default([]),
});
export type PlanBrief = z.infer<typeof PlanBriefSchema>;

/** `BatchPlan.plan`. Edits made in chat are re-validated against this. */
export const BatchPlanDocSchema = z.object({
  rationale: z.string().max(800).default(''),
  pillarMix: z
    .array(z.object({ pillar: z.string().trim().min(1).max(80), share: z.number().min(0).max(1) }))
    .max(12)
    .default([]),
  formatMix: z
    .array(z.object({ format: z.enum(FORMATS), count: z.number().int().min(0).max(MAX_BATCH_POSTS) }))
    .max(4)
    .default([]),
  briefs: z.array(PlanBriefSchema).min(1).max(MAX_BATCH_POSTS),
});
export type BatchPlanDoc = z.infer<typeof BatchPlanDocSchema>;

/** `PostBrief.draft`: the writer output after normalisation. */
export const BriefDraftSchema = z.object({
  variants: z.array(
    z.object({
      platform: PlatformSchema,
      text: z.string(),
      hashtags: z.array(z.string()),
    }),
  ),
  renderSpec: RenderSpecInputSchema.nullable(),
  model: z.string().optional(),
  writtenAt: z.string().optional(),
});
export type BriefDraft = z.infer<typeof BriefDraftSchema>;

// ── Jobs ────────────────────────────────────────────────────────────────────

const notBefore = z.string().datetime().optional();

export const MarketingJobSchema = z.discriminatedUnion('type', [
  /** Hourly (EventBridge). Without brandId it fans out to every linked brand. */
  z.object({ type: z.literal('MARKETING_WATCH'), brandId: z.string().uuid().optional(), notBefore }),
  z.object({
    type: z.literal('MARKETING_NEXT_POST'),
    brandId: z.string().uuid(),
    analyzedPostId: z.string().uuid(),
    notBefore,
  }),
  z.object({
    type: z.literal('MARKETING_BATCH_PLAN'),
    brandId: z.string().uuid(),
    /** Set by the producer; a redelivered message finds the plan it already made. */
    requestKey: z.string().uuid(),
    count: z.number().int().min(1).max(MAX_BATCH_POSTS),
    conversationId: z.string().uuid().optional(),
    requestedById: z.string().uuid().optional(),
    feedback: z.string().max(2000).optional(),
    previousPlanId: z.string().uuid().optional(),
    rejectCount: z.number().int().min(0).default(0),
    notBefore,
  }),
  z.object({
    type: z.literal('MARKETING_WRITE'),
    brandId: z.string().uuid(),
    briefIds: z.array(z.string().uuid()).min(1).max(MAX_BATCH_POSTS),
    batchPlanId: z.string().uuid().optional(),
  }),
  z.object({ type: z.literal('MARKETING_HANDOFF'), brandId: z.string().uuid(), briefId: z.string().uuid() }),
  /** Weekly. Without brandId it fans out. */
  z.object({ type: z.literal('MARKETING_REFRESH'), brandId: z.string().uuid().optional(), notBefore }),
  /** Daily: the house token. */
  z.object({ type: z.literal('MARKETING_TOKEN_CHECK') }),
  /** Daily: 90-day signal retention and batch-plan expiry. */
  z.object({ type: z.literal('MARKETING_RETENTION') }),
]);
export type MarketingJob = z.infer<typeof MarketingJobSchema>;
export type MarketingJobType = MarketingJob['type'];
export type MarketingJobOf<T extends MarketingJobType> = Extract<MarketingJob, { type: T }>;
