import {
  CTA_TYPES,
  FORMATS,
  HOOK_TYPES,
  OTHER_PILLAR,
  pillarLabels,
  type CtaType,
  type Format,
  type HookType,
} from './labels.js';

/**
 * The tagger's decisions (Scout v2 §4 Step 4), apart from the model call:
 * which captions are too short to judge, whether one answered item is valid,
 * and what an item becomes when it is not.
 */

/** Captions per structured call. */
export const TAG_BATCH_SIZE = 25;
/** Under this many words (emoji, @handles and #tags removed) a caption is not sent. */
export const SHORT_CAPTION_WORDS = 5;
/** The relevance of a post the tagger could not judge. */
export const NEUTRAL_RELEVANCE = 0.5;

export interface PostTags {
  format: Format;
  hook_type: HookType;
  cta_type: CtaType;
  topic_pillar: string;
  /** 0..1: how well the post fits the brand's pillars and description. */
  relevance: number;
  /** The caption was too short to judge, so relevance is the neutral 0.5. */
  relevanceUnknown: boolean;
}

const TAG_PATTERN = /[@#][\p{L}\p{N}_.]+/gu;
const EMOJI_PATTERN = /\p{Extended_Pictographic}|\p{Emoji_Modifier}|\u200D|\uFE0F|\u20E3/gu;
const WORD_PATTERN = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;

export function captionWordCount(text: string): number {
  const cleaned = text.replace(TAG_PATTERN, ' ').replace(EMOJI_PATTERN, ' ');
  return cleaned.match(WORD_PATTERN)?.length ?? 0;
}

export function isShortCaption(text: string | null | undefined): boolean {
  return captionWordCount(text ?? '') < SHORT_CAPTION_WORDS;
}

/**
 * What an item gets when the model cannot label it: a short caption (relevance
 * unknown), or an answer that was still invalid after its retry.
 */
export function fallbackTags(format: Format | null | undefined, relevanceUnknown: boolean): PostTags {
  return {
    format: format ?? 'single_image',
    hook_type: 'story',
    cta_type: 'none',
    topic_pillar: OTHER_PILLAR,
    relevance: NEUTRAL_RELEVANCE,
    relevanceUnknown,
  };
}

export type ItemCheck =
  | { ok: true; tags: Omit<PostTags, 'relevanceUnknown'> }
  | { ok: false; error: string };

/**
 * One answered item against the brand's current pillars (plus "other",
 * case-insensitively, returned as written in the pillar set) and the 0..1
 * relevance range. A missing item is invalid too.
 */
export function checkTaggedItem(raw: unknown, pillars: readonly string[]): ItemCheck {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'missing from the answer' };
  const item = raw as Record<string, unknown>;
  const errors: string[] = [];

  const format = item.format;
  if (typeof format !== 'string' || !(FORMATS as readonly string[]).includes(format)) errors.push(`format ${String(format)}`);
  const hook = item.hook_type;
  if (typeof hook !== 'string' || !(HOOK_TYPES as readonly string[]).includes(hook)) errors.push(`hook_type ${String(hook)}`);
  const cta = item.cta_type;
  if (typeof cta !== 'string' || !(CTA_TYPES as readonly string[]).includes(cta)) errors.push(`cta_type ${String(cta)}`);
  const pillar =
    typeof item.topic_pillar === 'string'
      ? pillarLabels(pillars).find((label) => label.toLowerCase() === (item.topic_pillar as string).trim().toLowerCase())
      : undefined;
  if (!pillar) errors.push(`topic_pillar ${String(item.topic_pillar)} is not a pillar`);
  const relevance = item.relevance;
  if (typeof relevance !== 'number' || !Number.isFinite(relevance) || relevance < 0 || relevance > 1) {
    errors.push(`relevance ${String(relevance)} is not 0..1`);
  }

  if (errors.length) return { ok: false, error: errors.join('; ') };
  return {
    ok: true,
    tags: {
      format: format as Format,
      hook_type: hook as HookType,
      cta_type: cta as CtaType,
      topic_pillar: pillar!,
      relevance: relevance as number,
    },
  };
}

export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
