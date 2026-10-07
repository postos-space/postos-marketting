import type { PostosPlatform } from '../../clients/postos/postos-api.types.js';
import { getPlatformProfile } from '../../config/platform.config.js';
import type { BriefDraft, BriefSpec } from '../marketing.schemas.js';

/**
 * Writer prompt (build plan §7.4): the existing copywriter and hashtag prompts
 * merged into one, so every platform variant and its hashtags come back from a
 * single structured call per brief. Run `pnpm eval:live` before shipping a
 * change here.
 */

export interface WriterPromptInput {
  brandBlock: string;
  productBlock: string;
  brief: BriefSpec;
  /** Abstract, LLM-free descriptions of the signals behind the brief. */
  signalNotes: string[];
  driverNotes: string[];
  memories: string[];
  /** First lines of the brand's recent posts and drafts, to avoid repeating. */
  recentOpenings: string[];
  needsRenderSpec: boolean;
  revision?: { reason: string; previous: BriefDraft | null } | null;
  /** Zod or rule errors from the previous attempt of this same call. */
  previousErrors?: string[];
}

export function writerSystemPrompt(preamble: string): string {
  return [
    preamble,
    '',
    'Craft rules:',
    '- Write in the brand voice, for each platform, to this audience. Each platform gets its own variant; do not paste one post everywhere.',
    '- The first line is the hook and must follow the brief\'s hook type. The close follows the brief\'s call-to-action type.',
    '- Cut every sentence that does not earn its place. No filler openers.',
    '- Put no hashtags in the text; hashtags go in the hashtags list.',
    '- Do not describe the image. Write the words that go with it.',
    '- Never imitate a specific competitor post. You are given what kinds of posts work, not what they say.',
    '',
    'Hashtag rules:',
    '- Stay inside each platform\'s hashtag range. More is not better.',
    '- Mix reach tiers: a few broad tags, several niche tags, and brand-specific tags.',
    '- Every tag must be one real accounts use. No invented compounds, no tags implying unsupported claims (#1, #best, #guaranteed).',
    '- Lowercase unless the tag is a proper noun or an established camel-case tag.',
    '',
    'Image rules (only when a renderSpec is requested):',
    '- headline: at most 6 words, drawn on the image by the renderer, so it must read on its own.',
    '- subtext: at most 10 words, or null.',
    '- layoutId: where the text sits — headline_top, headline_center or headline_bottom.',
    '- backdropPrompt: describes the scene only. No text, lettering, logos or watermarks in the scene.',
  ].join('\n');
}

function platformLine(platform: PostosPlatform): string {
  const profile = getPlatformProfile(platform);
  const [minChars, maxChars] = profile.captionTargetChars;
  const [minTags, maxTags] = profile.hashtagRange;
  return [
    `- ${profile.label}: ${minChars}–${maxChars} characters of text (hard limit ${profile.captionHardLimit}, hashtags included)`,
    `hashtags ${minTags}–${maxTags}`,
    `emoji ${profile.emojiPolicy}`,
    `hook: ${profile.hookGuidance}`,
    `CTA: ${profile.ctaStyle}`,
  ].join('; ');
}

export function buildWriterPrompt(input: WriterPromptInput): string {
  const { brief } = input;
  const sections: string[] = [input.brandBlock, input.productBlock];

  sections.push(
    [
      '## Brief (follow it exactly)',
      `Pillar: ${brief.pillar}`,
      `Format: ${brief.format.replace('_', ' ')}`,
      `Hook type: ${brief.hook_type.replace('_', '-')}`,
      `Call to action: ${brief.cta_type}`,
      `Angle: ${brief.angle}`,
    ].join('\n'),
  );

  sections.push(
    ['## Platforms (one variant each)', ...brief.platforms.map(platformLine)].join('\n'),
  );

  if (input.driverNotes.length || input.signalNotes.length) {
    sections.push(
      [
        '## Why this brief (evidence, not text to reuse)',
        ...input.driverNotes.map((line) => `- ${line}`),
        ...input.signalNotes.map((line) => `- ${line}`),
      ].join('\n'),
    );
  }

  if (input.memories.length) {
    sections.push(
      ['## Brand memory', ...input.memories.slice(0, 12).map((line) => `- ${line}`)].join('\n'),
    );
  }

  if (input.recentOpenings.length) {
    sections.push(
      [
        '## Recent openings for this brand (do not reuse or paraphrase them)',
        ...input.recentOpenings.slice(0, 20).map((line) => `- "${line}"`),
      ].join('\n'),
    );
  }

  if (input.revision) {
    const previous = input.revision.previous;
    sections.push(
      [
        '## This is the one revision this post gets. The previous draft was sent back for:',
        input.revision.reason,
        ...(previous
          ? [
              'Previous draft:',
              ...previous.variants.map((variant) => `- ${variant.platform}: ${variant.text}`),
            ]
          : []),
        'Fix every reason. Keep what was not criticised.',
      ].join('\n'),
    );
  }

  sections.push(
    [
      '## Deliverable',
      `variants: exactly one per platform (${brief.platforms.join(', ')}), each with text (no hashtags) and hashtags.`,
      input.needsRenderSpec
        ? 'renderSpec: required — this post is published with one image.'
        : 'renderSpec: null — this post has no image.',
    ].join('\n'),
  );

  if (input.previousErrors?.length) {
    sections.push(
      [
        '## Your previous answer was rejected — fix all of these',
        ...input.previousErrors.map((error) => `- ${error}`),
      ].join('\n'),
    );
  }

  return sections.join('\n\n');
}
