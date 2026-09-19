import { z } from 'zod';

/**
 * Every agent returns structured JSON validated against one of these schemas
 * (§7). They are the contract between the orchestrator and its sub-agents, and
 * the schema handed to the LLM provider for structured output.
 *
 * Schema names are stable identifiers — providers and fixtures key off them.
 */

const nonEmpty = (max: number) => z.string().trim().min(1).max(max);

// ── Strategy (§9) ───────────────────────────────────────────────────────────

export const StrategySchema = z.object({
  angle: nonEmpty(400),
  hook: nonEmpty(400),
  keyMessage: nonEmpty(400),
  tone: nonEmpty(120),
  audience: nonEmpty(300),
  cta: nonEmpty(200),
  visualDirection: nonEmpty(600),
});
export type Strategy = z.infer<typeof StrategySchema>;
export const STRATEGY_SCHEMA_NAME = 'postos_strategy';

// ── Copy (§10) ──────────────────────────────────────────────────────────────

export const CopySchema = z.object({
  hook: nonEmpty(300),
  headline: nonEmpty(120),
  body: nonEmpty(4000),
  caption: nonEmpty(5000),
  cta: nonEmpty(160),
  /** Optional short subtitle for on-image rendering. */
  subtitle: z.string().trim().max(160).optional(),
});
export type Copy = z.infer<typeof CopySchema>;
export const COPY_SCHEMA_NAME = 'postos_copy';

// ── Hashtags (§11) ──────────────────────────────────────────────────────────

export const HashtagsSchema = z.object({
  hashtags: z.array(z.string().trim().min(2).max(60)).max(30),
});
export type Hashtags = z.infer<typeof HashtagsSchema>;
export const HASHTAGS_SCHEMA_NAME = 'postos_hashtags';

// ── Visual (§12) ────────────────────────────────────────────────────────────

export const TextElementType = z.enum([
  'headline',
  'subtitle',
  'body',
  'specs',
  'cta',
  'badge',
]);

export const TextPlacement = z.enum([
  'top',
  'top-left',
  'top-right',
  'center',
  'bottom',
  'bottom-left',
  'bottom-right',
]);

export const VisualTextElementSchema = z.object({
  type: TextElementType,
  text: z.string().trim().max(600),
  placement: TextPlacement,
  /** Spec lists render as one bullet per item. */
  items: z.array(z.string().trim().min(1).max(120)).max(8).optional(),
});
export type VisualTextElement = z.infer<typeof VisualTextElementSchema>;

export const VisualSpecSchema = z.object({
  concept: nonEmpty(600),
  style: nonEmpty(300),
  composition: nonEmpty(400),
  subject: nonEmpty(400),
  background: nonEmpty(400),
  lighting: nonEmpty(300),
  camera: nonEmpty(300),
  colorPalette: z.array(z.string().trim().min(3).max(32)).max(8),
  aspectRatio: z.enum(['1:1', '4:5', '9:16', '16:9']),
  /**
   * Describes the scene only. Marketing text is rendered deterministically by
   * Sharp + SVG, never by the image model (§4, §12).
   */
  imagePrompt: nonEmpty(2000),
  textElements: z.array(VisualTextElementSchema).max(6),
});
export type VisualSpec = z.infer<typeof VisualSpecSchema>;
export const VISUAL_SCHEMA_NAME = 'postos_visual';

// ── Carousel (§16) ──────────────────────────────────────────────────────────

export const CarouselDesignSystemSchema = z.object({
  theme: nonEmpty(300),
  visualStyle: nonEmpty(400),
  colorPalette: z.array(z.string().trim().min(3).max(32)).min(1).max(6),
  typography: z.object({
    headlineWeight: z.number().int().min(300).max(900).default(800),
    headlineCase: z.enum(['upper', 'title', 'sentence']).default('upper'),
    bodyWeight: z.number().int().min(300).max(700).default(400),
  }),
  layoutSystem: nonEmpty(400),
  backgroundStyle: nonEmpty(400),
});
export type CarouselDesignSystem = z.infer<typeof CarouselDesignSystemSchema>;
export const CAROUSEL_DESIGN_SCHEMA_NAME = 'postos_carousel_design';

export const CarouselSlideSchema = z.object({
  number: z.number().int().min(1).max(20),
  purpose: nonEmpty(80),
  headline: nonEmpty(120),
  body: z.string().trim().max(400),
  visualPrompt: nonEmpty(1200),
  cta: z.string().trim().max(120).optional(),
});
export type CarouselSlide = z.infer<typeof CarouselSlideSchema>;

export const CarouselSlidesSchema = z.object({
  slides: z.array(CarouselSlideSchema).min(2).max(20),
});
export type CarouselSlides = z.infer<typeof CarouselSlidesSchema>;
export const CAROUSEL_SLIDES_SCHEMA_NAME = 'postos_carousel_slides';

// ── Video plan (§6 — MVP returns a plan, not a rendered video) ───────────────

export const VideoPlanSchema = z.object({
  title: nonEmpty(200),
  premise: nonEmpty(600),
  durationSeconds: z.number().int().min(5).max(900),
  hook: nonEmpty(300),
  scenes: z
    .array(
      z.object({
        number: z.number().int().min(1).max(40),
        durationSeconds: z.number().int().min(1).max(300),
        shot: nonEmpty(300),
        onScreenText: z.string().trim().max(200),
        voiceover: z.string().trim().max(600),
        bRoll: z.string().trim().max(300).optional(),
      }),
    )
    .min(1)
    .max(20),
  soundDirection: z.string().trim().max(300),
  thumbnailConcept: nonEmpty(400),
  cta: nonEmpty(160),
});
export type VideoPlan = z.infer<typeof VideoPlanSchema>;
export const VIDEO_PLAN_SCHEMA_NAME = 'postos_video_plan';

// ── Quality (§17) ───────────────────────────────────────────────────────────

export const QaSeverity = z.enum(['critical', 'warning']);

export const QaFindingSchema = z.object({
  severity: QaSeverity,
  category: z.enum(['brand', 'copy', 'platform', 'image', 'claims', 'other']),
  message: nonEmpty(500),
  /** Which field to change on a regeneration. */
  field: z.string().trim().max(80).optional(),
});
export type QaFinding = z.infer<typeof QaFindingSchema>;

export const QaResultSchema = z.object({
  passed: z.boolean(),
  issues: z.array(QaFindingSchema).max(20),
  warnings: z.array(QaFindingSchema).max(20),
});
export type QaResult = z.infer<typeof QaResultSchema>;
export const QA_SCHEMA_NAME = 'postos_qa';
