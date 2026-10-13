import { z } from 'zod';

/**
 * Post images made on request (post-agent's chat asks; this agent designs).
 *
 * Claude cannot paint pixels, so the image is designed, not generated: the
 * model looks at the site's screenshots and the Scout's signals, picks a
 * layout, the screenshots and the words, and a fixed HTML template renders
 * that design to a JPEG. Every word on the image comes from the design; the
 * template draws it.
 */

/** The platforms a post image can be made for: the ones post-agent attaches images to. */
export const IMAGE_POST_PLATFORMS = ['INSTAGRAM', 'THREADS', 'PINTEREST', 'DRIBBBLE'] as const;
export type ImagePostPlatform = (typeof IMAGE_POST_PLATFORMS)[number];

export interface Canvas {
  width: number;
  height: number;
  /** The platform's file limit; the render steps quality down until it fits. */
  maxBytes: number;
}

const MB = 1_048_576;

/**
 * Instagram and Threads take a 4:5 feed image (Instagram up to 8 MB), Pinterest
 * a 2:3 pin, Dribbble a 4:3 shot (post-agent fits it to 800x600).
 */
export const CANVASES: Record<ImagePostPlatform, Canvas> = {
  INSTAGRAM: { width: 1080, height: 1350, maxBytes: 8 * MB },
  THREADS: { width: 1080, height: 1350, maxBytes: 8 * MB },
  PINTEREST: { width: 1000, height: 1500, maxBytes: 20 * MB },
  DRIBBBLE: { width: 1600, height: 1200, maxBytes: 20 * MB },
};

export const LAYOUTS = [
  /** One desktop screenshot in a browser frame under the headline. */
  'browser_hero',
  /** One mobile screenshot in a phone frame beside or under the headline. */
  'phone_hero',
  /** A desktop screenshot in a browser frame with a phone overlapping it. */
  'browser_and_phone',
  /** Two or three screenshots stacked as cards. */
  'screens_stack',
  /** No screenshot: a typographic statement post. */
  'statement',
] as const;
export type Layout = (typeof LAYOUTS)[number];

/** How many screenshots each layout shows, and of which kind (null = either). */
export const LAYOUT_SLOTS: Record<Layout, ReadonlyArray<'desktop' | 'mobile' | null>> = {
  browser_hero: ['desktop'],
  phone_hero: ['mobile'],
  browser_and_phone: ['desktop', 'mobile'],
  screens_stack: [null, null, null],
  statement: [],
};

/**
 * The wire schema. Structured outputs do not enforce string lengths or
 * patterns, so the limits are stated to the model in the descriptions and
 * enforced afterwards by `normalizeDesign` — a long rationale is trimmed, not
 * a failed request.
 */
export const PostDesignSchema = z.object({
  layout: z.enum(LAYOUTS),
  screenshots: z
    .array(z.number().int())
    .describe('Screenshot numbers (S1 = 1) in the order the layout shows them; at most 3, empty for "statement"'),
  eyebrow: z.string().nullable().describe('A short label above the headline, e.g. "JUST SHIPPED"; at most 32 characters, or null'),
  headline: z.string().describe('At most 60 characters; readable in two seconds'),
  subtext: z.string().nullable().describe('One supporting line, at most 120 characters, or null'),
  cta: z.string().nullable().describe('A short call to action drawn as a pill, e.g. "Link in bio"; at most 28 characters, or null'),
  palette: z.object({
    background: z.string().describe('#RRGGBB'),
    backgroundEnd: z.string().describe('#RRGGBB, the second gradient stop; the same as background for a flat fill'),
    text: z.string().describe('#RRGGBB, strong contrast on the background'),
    accent: z.string().describe('#RRGGBB, for the eyebrow and the call to action'),
  }),
  rationale: z.string().describe('One or two short sentences, at most 300 characters: why this design, and what in the signals it follows'),
});
export const POST_DESIGN_SCHEMA_NAME = 'postos_post_image_design';

const HEX = /^#[0-9a-fA-F]{6}$/;

export interface PostDesign {
  layout: Layout;
  screenshots: number[];
  eyebrow: string | null;
  headline: string;
  subtext: string | null;
  cta: string | null;
  palette: { background: string; backgroundEnd: string; text: string; accent: string };
  rationale: string;
}

/** Cuts at a word boundary, with an ellipsis when it had to cut. */
export function clip(value: string, max: number): string {
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  // A word that ends exactly at the cut is kept whole.
  const space = text[max - 1] === ' ' ? cut.length : cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, '')}…`;
}

function optional(value: string | null, max: number): string | null {
  const text = value?.trim();
  return text ? clip(text, max) : null;
}

/**
 * Holds the model's design to the template's limits: words clipped to fit,
 * colours that are not #RRGGBB replaced from the fallback palette, at most
 * three distinct screenshot numbers.
 */
export function normalizeDesign(
  raw: z.infer<typeof PostDesignSchema>,
  fallback: { background: string; text: string; accent: string },
): PostDesign {
  const color = (value: string, otherwise: string) => (HEX.test(value.trim()) ? value.trim() : otherwise);
  const background = color(raw.palette.background, fallback.background);
  return {
    layout: raw.layout,
    screenshots: [...new Set(raw.screenshots)].slice(0, 3),
    eyebrow: optional(raw.eyebrow, 32),
    headline: clip(raw.headline || 'Take a look', 70),
    subtext: optional(raw.subtext, 140),
    cta: optional(raw.cta, 32),
    palette: {
      background,
      backgroundEnd: color(raw.palette.backgroundEnd, background),
      text: color(raw.palette.text, fallback.text),
      accent: color(raw.palette.accent, fallback.accent),
    },
    rationale: clip(raw.rationale || 'Designed for this platform.', 400),
  };
}

/** Where the trend guidance came from: the Scout's stored signals, or the model alone. */
export type TrendSource = 'scout' | 'model';
