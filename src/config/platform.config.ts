import { ContentType, Platform } from '@prisma/client';
import { AspectRatio } from './image-dimensions.config.js';

/**
 * Per-platform behaviour (§5, §28) lives here as data, not as branches inside
 * the agents. Adding a platform means adding one entry plus its enum value.
 */
export interface PlatformProfile {
  platform: Platform;
  label: string;
  supportedContentTypes: ContentType[];
  supportedAspectRatios: AspectRatio[];
  defaultAspectRatio: AspectRatio;

  /** Hard ceiling enforced by the platform itself. */
  captionHardLimit: number;
  /** What we actually aim for — well inside the hard limit. */
  captionTargetChars: [min: number, max: number];
  hashtagRange: [min: number, max: number];

  emojiPolicy: 'none' | 'sparing' | 'moderate' | 'liberal';
  /** Whether line breaks / bullets help or hurt readability here. */
  formatting: 'plain' | 'line-breaks' | 'rich';
  supportsThreads: boolean;
  /** Guidance injected verbatim into agent prompts. */
  priorities: string[];
  avoid: string[];
  ctaStyle: string;
  hookGuidance: string;
}

const PROFILES: Record<Platform, PlatformProfile> = {
  [Platform.INSTAGRAM]: {
    platform: Platform.INSTAGRAM,
    label: 'Instagram',
    supportedContentTypes: [
      ContentType.TEXT,
      ContentType.IMAGE_POST,
      ContentType.CAROUSEL,
      ContentType.VIDEO,
    ],
    supportedAspectRatios: ['1:1', '4:5', '9:16'],
    defaultAspectRatio: '4:5',
    captionHardLimit: 2200,
    captionTargetChars: [120, 700],
    hashtagRange: [8, 15],
    emojiPolicy: 'moderate',
    formatting: 'line-breaks',
    supportsThreads: false,
    priorities: [
      'A strong visual hook that works before the caption is read',
      'Short, scannable on-image text',
      'A caption with personality and a distinct voice',
      'Save and share CTAs over generic "link in bio"',
      'Visual storytelling across the frame or slides',
    ],
    avoid: ['Walls of unbroken text', 'Corporate or press-release tone'],
    ctaStyle: 'Invite a save, share, or comment. Keep it one short line.',
    hookGuidance:
      'First line must earn the tap on "more" — curiosity, tension, or a concrete promise.',
  },

  [Platform.FACEBOOK]: {
    platform: Platform.FACEBOOK,
    label: 'Facebook',
    supportedContentTypes: [
      ContentType.TEXT,
      ContentType.IMAGE_POST,
      ContentType.CAROUSEL,
      ContentType.VIDEO,
    ],
    supportedAspectRatios: ['1:1', '4:5', '16:9'],
    defaultAspectRatio: '1:1',
    captionHardLimit: 5000,
    captionTargetChars: [80, 600],
    hashtagRange: [0, 3],
    emojiPolicy: 'moderate',
    formatting: 'line-breaks',
    supportsThreads: false,
    priorities: [
      'Conversational, neighbourly tone',
      'Community engagement — ask something answerable',
      'Shareability: a reason to send it to someone specific',
      'One clear, explicit CTA',
    ],
    avoid: ['Hashtag stuffing', 'Jargon that excludes casual readers'],
    ctaStyle: 'Ask a direct question or point to one clear next step.',
    hookGuidance: 'Open with a relatable situation, not a product name.',
  },

  [Platform.LINKEDIN]: {
    platform: Platform.LINKEDIN,
    label: 'LinkedIn',
    supportedContentTypes: [
      ContentType.TEXT,
      ContentType.IMAGE_POST,
      ContentType.CAROUSEL,
      ContentType.VIDEO,
    ],
    supportedAspectRatios: ['1:1', '4:5', '16:9'],
    defaultAspectRatio: '1:1',
    captionHardLimit: 3000,
    captionTargetChars: [400, 1600],
    hashtagRange: [3, 5],
    emojiPolicy: 'sparing',
    formatting: 'line-breaks',
    supportsThreads: false,
    priorities: [
      'A strong opening line above the "see more" fold',
      'Professional but recognisably human — no press-release voice',
      'A concrete industry insight or lesson, not a slogan',
      'Narrative structure: situation, tension, resolution, takeaway',
      'A discussion-oriented closing question',
    ],
    avoid: [
      'Emoji bullet spam',
      'Hashtag walls',
      'Engagement bait ("Agree? 👇")',
      'Humble-brag framing',
    ],
    ctaStyle:
      'Invite professional discussion — ask for the reader’s experience or counter-view.',
    hookGuidance:
      'First two lines carry the post. State a specific, slightly counterintuitive claim.',
  },

  [Platform.X]: {
    platform: Platform.X,
    label: 'X',
    supportedContentTypes: [
      ContentType.TEXT,
      ContentType.IMAGE_POST,
      ContentType.CAROUSEL,
      ContentType.VIDEO,
    ],
    supportedAspectRatios: ['1:1', '16:9'],
    defaultAspectRatio: '16:9',
    captionHardLimit: 280,
    captionTargetChars: [70, 240],
    hashtagRange: [0, 2],
    emojiPolicy: 'sparing',
    formatting: 'plain',
    supportsThreads: true,
    priorities: [
      'Ruthless concision — every word load-bearing',
      'A first sentence that stands alone',
      'Conversational, opinionated register',
      'Minimal formatting; no decorative bullets',
    ],
    avoid: ['Hashtag chains', 'Thread numbering when the post is standalone'],
    ctaStyle: 'Prompt a reply or a quote-post. Often no explicit CTA is better.',
    hookGuidance: 'Lead with the claim. No preamble, no "thread 🧵" theatre.',
  },

  [Platform.TIKTOK]: {
    platform: Platform.TIKTOK,
    label: 'TikTok',
    supportedContentTypes: [
      ContentType.TEXT,
      ContentType.IMAGE_POST,
      ContentType.CAROUSEL,
      ContentType.VIDEO,
    ],
    supportedAspectRatios: ['9:16', '1:1'],
    defaultAspectRatio: '9:16',
    captionHardLimit: 2200,
    captionTargetChars: [40, 250],
    hashtagRange: [3, 6],
    emojiPolicy: 'liberal',
    formatting: 'plain',
    supportsThreads: false,
    priorities: [
      'A hook that lands inside the first second',
      'Spoken-language phrasing, not written-language phrasing',
      'Short-form story beats with visible motion',
      'Video-first creative planning — shots before copy',
    ],
    avoid: ['Corporate voice', 'Static talking-head-only concepts'],
    ctaStyle: 'Casual and low-friction: follow, comment, or try it.',
    hookGuidance:
      'Frame 1 must show the payoff or the problem. Assume the thumb is already moving.',
  },

  [Platform.YOUTUBE]: {
    platform: Platform.YOUTUBE,
    label: 'YouTube',
    supportedContentTypes: [
      ContentType.TEXT,
      ContentType.IMAGE_POST,
      ContentType.VIDEO,
    ],
    supportedAspectRatios: ['16:9', '9:16'],
    defaultAspectRatio: '16:9',
    captionHardLimit: 5000,
    captionTargetChars: [200, 1500],
    hashtagRange: [2, 5],
    emojiPolicy: 'sparing',
    formatting: 'rich',
    supportsThreads: false,
    priorities: [
      'A title that matches real search intent',
      'A description that front-loads the answer',
      'A thumbnail concept with one readable focal idea',
      'Retention-oriented structure with chapter beats',
    ],
    avoid: ['Clickbait that the content does not pay off', 'Keyword stuffing'],
    ctaStyle: 'Subscribe or watch-next, tied to a specific reason.',
    hookGuidance: 'Title plus thumbnail are the hook. Optimise them together.',
  },

  [Platform.THREADS]: {
    platform: Platform.THREADS,
    label: 'Threads',
    supportedContentTypes: [
      ContentType.TEXT,
      ContentType.IMAGE_POST,
      ContentType.CAROUSEL,
    ],
    supportedAspectRatios: ['1:1', '4:5'],
    defaultAspectRatio: '1:1',
    captionHardLimit: 500,
    captionTargetChars: [60, 400],
    hashtagRange: [0, 1],
    emojiPolicy: 'moderate',
    formatting: 'plain',
    supportsThreads: true,
    priorities: [
      'Conversational, off-the-cuff register',
      'One thought per post',
      'Community interaction over broadcast',
      'Natural writing — it should read like a person typing',
    ],
    avoid: ['Hashtags beyond one', 'Marketing cadence', 'Formatted lists'],
    ctaStyle: 'Usually just an open question. Never a hard sell.',
    hookGuidance: 'Say the interesting part immediately; there is no fold to earn.',
  },

  [Platform.BLUESKY]: {
    platform: Platform.BLUESKY,
    label: 'Bluesky',
    supportedContentTypes: [ContentType.TEXT, ContentType.IMAGE_POST],
    supportedAspectRatios: ['1:1', '4:5', '16:9'],
    defaultAspectRatio: '1:1',
    // post-agent counts graphemes: an emoji is one character.
    captionHardLimit: 300,
    captionTargetChars: [60, 260],
    hashtagRange: [0, 2],
    emojiPolicy: 'sparing',
    formatting: 'plain',
    supportsThreads: true,
    priorities: [
      'One clear, specific thought that fits in 300 characters',
      'A human, slightly informal voice',
      'Something people want to reply to or repost',
    ],
    avoid: ['Marketing slogans', 'Hashtag strings', 'Cut-off sentences to fit the limit'],
    ctaStyle: 'An open question or nothing; never a hard sell.',
    hookGuidance: 'Lead with the most interesting sentence; there is no fold.',
  },

  [Platform.MASTODON]: {
    platform: Platform.MASTODON,
    label: 'Mastodon',
    supportedContentTypes: [ContentType.TEXT, ContentType.IMAGE_POST],
    supportedAspectRatios: ['1:1', '4:5', '16:9'],
    defaultAspectRatio: '1:1',
    // Most servers allow 500; each link counts as 23.
    captionHardLimit: 500,
    captionTargetChars: [80, 450],
    hashtagRange: [1, 3],
    emojiPolicy: 'sparing',
    formatting: 'line-breaks',
    supportsThreads: true,
    priorities: [
      'Useful, sincere content over promotion',
      'CamelCase hashtags, which is how people search and how screen readers read them',
      'A conversational tone that invites replies',
    ],
    avoid: ['Ad-like copy', 'Engagement bait', 'Hashtags inside every sentence'],
    ctaStyle: 'Invite a reply or a boost, gently.',
    hookGuidance: 'State the point in the first line; long preambles get scrolled past.',
  },

  // Not a Writer target yet (service drafts carry no title): see PUBLISHABLE_FORMATS.
  [Platform.PINTEREST]: {
    platform: Platform.PINTEREST,
    label: 'Pinterest',
    supportedContentTypes: [ContentType.IMAGE_POST],
    supportedAspectRatios: ['4:5', '9:16', '1:1'],
    defaultAspectRatio: '4:5',
    captionHardLimit: 800,
    captionTargetChars: [100, 500],
    hashtagRange: [0, 5],
    emojiPolicy: 'none',
    formatting: 'plain',
    supportsThreads: false,
    priorities: [
      'Searchable, keyword-rich description of what the pin shows',
      'A vertical image that reads at thumbnail size',
      'A clear reason to save or click through',
    ],
    avoid: ['Vague mood copy without keywords', 'Hashtag walls'],
    ctaStyle: 'Save it for later, or one clear click-through.',
    hookGuidance: 'The image is the hook; the first words of the description should name the idea.',
  },

  // Not a Writer target yet (service drafts carry no title): see PUBLISHABLE_FORMATS.
  [Platform.DRIBBBLE]: {
    platform: Platform.DRIBBBLE,
    label: 'Dribbble',
    supportedContentTypes: [ContentType.IMAGE_POST],
    // post-agent letterboxes every shot to 800x600.
    supportedAspectRatios: ['1:1', '16:9'],
    defaultAspectRatio: '16:9',
    // Dribbble documents no description limit; this is a generous ceiling.
    captionHardLimit: 5000,
    captionTargetChars: [80, 600],
    hashtagRange: [0, 0],
    emojiPolicy: 'none',
    formatting: 'line-breaks',
    supportsThreads: false,
    priorities: [
      'The design decision behind the work, in a designer’s words',
      'Process and constraints, not marketing claims',
    ],
    avoid: ['Sales copy', 'Hashtags (Dribbble uses tags instead)'],
    ctaStyle: 'Invite feedback on the work.',
    hookGuidance: 'The shot is the hook; the description explains the thinking.',
  },
};

export function getPlatformProfile(platform: Platform): PlatformProfile {
  const profile = PROFILES[platform];
  if (!profile) {
    throw new Error(`No platform profile registered for ${platform}`);
  }
  return profile;
}

export function platformSupports(
  platform: Platform,
  contentType: ContentType,
): boolean {
  return getPlatformProfile(platform).supportedContentTypes.includes(contentType);
}

export function allPlatformProfiles(): PlatformProfile[] {
  return Object.values(PROFILES);
}
