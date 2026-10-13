/**
 * The closed label sets the tagger classifies against (build plan §7.1; the
 * Scout v2 tagger runs on AI_TAGGING_MODEL).
 *
 * The Scout and the Analyst tag with the same lists, which is what makes a
 * competitor's "question hook" comparable to one of the brand's own.
 */

export const FORMATS = ['reel', 'carousel', 'single_image', 'text'] as const;
export type Format = (typeof FORMATS)[number];

export const HOOK_TYPES = [
  'question',
  'stat',
  'contrarian',
  'how_to',
  'story',
  'list',
  'offer',
] as const;
export type HookType = (typeof HOOK_TYPES)[number];

export const CTA_TYPES = ['none', 'comment', 'save', 'share', 'link', 'dm'] as const;
export type CtaType = (typeof CTA_TYPES)[number];

/** Every brand pillar set is extended with this catch-all. */
export const OTHER_PILLAR = 'other';

export interface PostLabels {
  format: Format;
  hook_type: HookType;
  cta_type: CtaType;
  topic_pillar: string;
}

export const LABEL_FEATURES = ['format', 'hook_type', 'cta_type', 'topic_pillar'] as const;
export type LabelFeature = (typeof LABEL_FEATURES)[number];

/** The label definitions the tagger prompt gives the model. */
export const FORMAT_CRITERIA: Record<Format, string> = {
  reel: 'A short video (an Instagram Reel or similar)',
  carousel: 'Several images or slides in one post',
  single_image: 'One image or photo',
  text: 'Text only, no image or video',
};

export const HOOK_TYPE_CRITERIA: Record<HookType, string> = {
  question: 'Opens with a question addressed to the reader',
  stat: 'Opens with a number, statistic or data point',
  contrarian: 'Opens by challenging a common belief or practice',
  how_to: 'Promises to show how to do something',
  story: 'Opens with a personal, team or customer story',
  list: 'Presents a list of tips, steps, reasons or items',
  offer: 'Leads with a promotion, discount, launch or offer',
};

export const CTA_TYPE_CRITERIA: Record<CtaType, string> = {
  none: 'Asks the reader to do nothing in particular',
  comment: 'Asks the reader to comment, reply or answer',
  save: 'Asks the reader to save or bookmark the post',
  share: 'Asks the reader to share it or send it to someone',
  link: 'Points to a link, the bio link, a website or a shop',
  dm: 'Asks the reader to send a direct message',
};

/** The brand's current pillars plus `other`, de-duplicated case-insensitively. */
export function pillarLabels(pillars: readonly string[]): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const raw of [...pillars, OTHER_PILLAR]) {
    const pillar = raw.trim();
    const key = pillar.toLowerCase();
    if (!pillar || seen.has(key)) continue;
    seen.add(key);
    labels.push(pillar);
  }
  return labels;
}

/**
 * Format comes from Meta's `media_type`, not from a classifier: it is a fact
 * about the media, and guessing it from the caption would only add noise.
 */
export function formatFromMediaType(
  mediaType: string | null | undefined,
  mediaProductType?: string | null,
): Format {
  const productType = mediaProductType?.toUpperCase();
  if (productType === 'REELS') return 'reel';
  switch (mediaType?.toUpperCase()) {
    case 'CAROUSEL_ALBUM':
      return 'carousel';
    case 'VIDEO':
    case 'REELS':
      return 'reel';
    case 'IMAGE':
      return 'single_image';
    default:
      return 'single_image';
  }
}

export function isFormat(value: unknown): value is Format {
  return typeof value === 'string' && (FORMATS as readonly string[]).includes(value);
}

export function isHookType(value: unknown): value is HookType {
  return typeof value === 'string' && (HOOK_TYPES as readonly string[]).includes(value);
}

export function isCtaType(value: unknown): value is CtaType {
  return typeof value === 'string' && (CTA_TYPES as readonly string[]).includes(value);
}
