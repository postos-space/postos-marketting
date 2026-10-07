/**
 * post-agent's platform rules for one draft variant, as its
 * ContentValidatorService applies them (post-agent apps/api:
 * src/social/platform-spec/configs/social_media.json,
 * src/social/platform-spec/content-validator.service.ts,
 * src/social/platform-spec/x-text-length.pure.ts,
 * src/social/content-sanitizer.service.ts, src/social/linkedin-text.pure.ts).
 * The fake post-agent validates drafts with these, and the prompt eval measures
 * captions with them, so both agree with the real gate. Same codes, fields and
 * messages as post-agent. The `scheduling` blocks are where the fake proposes
 * a time for `proposeSchedule` (post-agent src/scheduling/scheduling.pure.ts).
 */

export type Weekday = 'SUN' | 'MON' | 'TUE' | 'WED' | 'THU' | 'FRI' | 'SAT';

/** One `scheduling.postingWindows` entry: client-local `HH:mm` times on those weekdays. */
export interface PostingWindow {
  days: readonly Weekday[];
  times: readonly string[];
}

/** social_media.json `scheduling`: the posting windows and the minimum gap between two posts. */
export interface SchedulingRules {
  postingWindows: readonly PostingWindow[];
  minGapMinutes: number;
}

export interface MediaRules {
  minItems: number;
  maxItems: number;
  allowedMimeTypes: readonly string[];
  maxSizeBytes?: number;
  /** width / height */
  minAspectRatio?: number;
  maxAspectRatio?: number;
}

export interface PlatformRules {
  enabled: boolean;
  requiredFields: readonly string[];
  /** hardConstraints.text.maxLength; TikTok and YouTube have no `text` (and are disabled). */
  textMaxLength?: number;
  /** Platforms without a `media` block take none (maxItems 0). */
  media: MediaRules;
  /** Without a `scheduling` block (TikTok, YouTube) post-agent proposes no time for the platform. */
  scheduling?: SchedulingRules;
}

const NO_MEDIA: MediaRules = { minItems: 0, maxItems: 0, allowedMimeTypes: [] };
const WEEKDAYS_MON_FRI: readonly Weekday[] = ['MON', 'TUE', 'WED', 'THU', 'FRI'];

/** social_media.json, verified 2026-09-30; the `scheduling` blocks verified 2026-10-07. */
export const PLATFORM_RULES: Readonly<Record<string, PlatformRules>> = {
  LINKEDIN: {
    enabled: true,
    requiredFields: ['text'],
    textMaxLength: 3000,
    media: NO_MEDIA,
    scheduling: {
      postingWindows: [{ days: ['TUE', 'WED', 'THU'], times: ['08:00', '10:00', '12:00'] }],
      minGapMinutes: 720,
    },
  },
  INSTAGRAM: {
    enabled: true,
    requiredFields: [],
    textMaxLength: 2200,
    media: {
      minItems: 1,
      maxItems: 1,
      allowedMimeTypes: ['image/jpeg'],
      maxSizeBytes: 8_388_608,
      minAspectRatio: 0.8,
      maxAspectRatio: 1.91,
    },
    scheduling: { postingWindows: [{ days: WEEKDAYS_MON_FRI, times: ['11:00', '18:00'] }], minGapMinutes: 240 },
  },
  FACEBOOK: {
    enabled: true,
    requiredFields: ['text'],
    textMaxLength: 63_206,
    media: NO_MEDIA,
    scheduling: { postingWindows: [{ days: WEEKDAYS_MON_FRI, times: ['09:00', '13:00'] }], minGapMinutes: 240 },
  },
  X: {
    enabled: true,
    requiredFields: ['text'],
    textMaxLength: 280,
    media: NO_MEDIA,
    scheduling: {
      postingWindows: [{ days: WEEKDAYS_MON_FRI, times: ['09:00', '12:00', '17:00'] }],
      minGapMinutes: 60,
    },
  },
  TIKTOK: { enabled: false, requiredFields: ['title'], media: NO_MEDIA },
  YOUTUBE: { enabled: false, requiredFields: ['title', 'description'], media: NO_MEDIA },
};

/**
 * Every `WEEKDAY HH:mm` of the platform's posting windows (e.g. `MON 11:00`),
 * the client-local times post-agent may propose for it; empty without windows.
 */
export function postingWindowSlots(platform: string): string[] {
  const windows = PLATFORM_RULES[platform]?.scheduling?.postingWindows ?? [];
  return windows.flatMap((window) => window.days.flatMap((day) => window.times.map((time) => `${day} ${time}`)));
}

/** One problem with one variant (post-agent's ValidationError). */
export interface DraftIssue {
  field: string;
  code: string;
  message: string;
}

/** What the validator knows about an attached media item (VariantMediaInfo). */
export interface DraftMediaInfo {
  id: string;
  mimeType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  ready: boolean;
}

/** LinkedIn's Little Text Format reserved characters, escaped with a backslash. */
export function escapeLinkedInText(text: string): string {
  return text ? text.replace(/[\\()[\]{}<>@#*_~|]/g, '\\$&') : '';
}

const URL_PATTERN = /https?:\/\/[^\s]+/g;
const TRAILING_PUNCTUATION_PATTERN = /[.,!?:;)\]"']+$/;
const CJK_REGEX =
  /[\u1100-\u11FF\u2E80-\u2FFF\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u3130-\u318F\u31F0-\u31FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/;
const EMOJI_REGEX = /\p{Extended_Pictographic}/u;

/** X's weighted length: a URL is 23, an emoji or CJK grapheme 2, anything else 1. */
export function calculateXTextLength(text: string): number {
  if (!text) return 0;
  const normalized = text.normalize('NFC');
  const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
  let weighted = 0;
  let lastIndex = 0;
  const count = (part: string) => {
    for (const { segment } of segmenter.segment(part)) {
      weighted += EMOJI_REGEX.test(segment) || CJK_REGEX.test(segment) ? 2 : 1;
    }
  };
  for (const match of normalized.matchAll(URL_PATTERN)) {
    const index = match.index ?? 0;
    if (index > lastIndex) count(normalized.slice(lastIndex, index));
    let url = match[0];
    const trailing = TRAILING_PUNCTUATION_PATTERN.exec(url)?.[0] ?? '';
    if (trailing) url = url.slice(0, -trailing.length);
    if (url.length > 0) weighted += 23;
    if (trailing) count(trailing);
    lastIndex = index + match[0].length;
  }
  if (lastIndex < normalized.length) count(normalized.slice(lastIndex));
  return weighted;
}

/** The text rules: required and non-empty where the platform requires text, and the length cap. */
export function textIssues(platform: string, text: string): DraftIssue[] {
  const rules = PLATFORM_RULES[platform];
  if (!rules) return [];
  const issues: DraftIssue[] = [];
  if (rules.requiredFields.includes('text') && text.trim().length === 0) {
    issues.push({ field: 'text', code: 'EMPTY_TEXT', message: 'Field "text" cannot be empty' });
  }
  if (rules.textMaxLength !== undefined) {
    // Measured on what the platform receives: LinkedIn after escaping, X weighted.
    const rendered = platform === 'LINKEDIN' ? escapeLinkedInText(text) : text;
    const length = platform === 'X' ? calculateXTextLength(rendered) : rendered.length;
    if (length > rules.textMaxLength) {
      const detail =
        rendered.length !== text.length
          ? ` (got ${length} after platform escaping, raw was ${text.length})`
          : ` (got ${length})`;
      issues.push({
        field: 'text',
        code: 'TEXT_TOO_LONG',
        message: `Field "text" exceeds maximum length of ${rules.textMaxLength} characters${detail}`,
      });
    }
  }
  return issues;
}

const formatMb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/** The media rules for the attached items (ContentValidatorService.validateMedia). */
export function mediaIssues(platform: string, media: readonly DraftMediaInfo[]): DraftIssue[] {
  const rules = PLATFORM_RULES[platform]?.media ?? NO_MEDIA;
  const issues: DraftIssue[] = [];
  if (rules.maxItems === 0) {
    if (media.length > 0) {
      issues.push({
        field: 'media',
        code: 'MEDIA_NOT_SUPPORTED',
        message: `${platform} posts with media are not supported yet; remove the attachment or post text only`,
      });
    }
    return issues;
  }
  if (media.length < rules.minItems) {
    issues.push({
      field: 'media',
      code: 'MEDIA_REQUIRED',
      message: `${platform} requires at least ${rules.minItems} media item(s)`,
    });
  }
  if (media.length > rules.maxItems) {
    issues.push({
      field: 'media',
      code: 'TOO_MANY_MEDIA',
      message: `${platform} allows at most ${rules.maxItems} media item(s) (got ${media.length})`,
    });
  }
  for (const item of media) {
    if (!item.ready) {
      issues.push({ field: 'media', code: 'MEDIA_NOT_READY', message: `Media ${item.id} has not finished uploading` });
      continue;
    }
    if (rules.allowedMimeTypes.length > 0 && !rules.allowedMimeTypes.includes(item.mimeType)) {
      issues.push({
        field: 'media',
        code: 'UNSUPPORTED_MEDIA_TYPE',
        message: `${platform} accepts ${rules.allowedMimeTypes.join(', ')} (media ${item.id} is ${item.mimeType})`,
      });
    }
    if (rules.maxSizeBytes !== undefined && item.sizeBytes > rules.maxSizeBytes) {
      issues.push({
        field: 'media',
        code: 'MEDIA_TOO_LARGE',
        message: `${platform} accepts files up to ${formatMb(rules.maxSizeBytes)} (media ${item.id} is ${formatMb(item.sizeBytes)})`,
      });
    }
    if (item.width && item.height) {
      const ratio = item.width / item.height;
      if (
        (rules.minAspectRatio !== undefined && ratio < rules.minAspectRatio - 0.005) ||
        (rules.maxAspectRatio !== undefined && ratio > rules.maxAspectRatio + 0.005)
      ) {
        issues.push({
          field: 'media',
          code: 'ASPECT_RATIO_OUT_OF_RANGE',
          message: `${platform} needs an aspect ratio between ${rules.minAspectRatio ?? 'any'} and ${rules.maxAspectRatio ?? 'any'} (width/height); media ${item.id} is ${item.width}x${item.height} (${ratio.toFixed(2)})`,
        });
      }
    }
  }
  return issues;
}

/** Everything ContentValidatorService.validate reports for a variant's text and media. */
export function contentIssues(platform: string, text: string, media: readonly DraftMediaInfo[]): DraftIssue[] {
  const rules = PLATFORM_RULES[platform];
  if (!rules?.enabled) {
    return [{ field: 'platform', code: 'PLATFORM_DISABLED', message: `Platform ${platform} is currently disabled` }];
  }
  return [...textIssues(platform, text), ...mediaIssues(platform, media)];
}
