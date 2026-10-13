import type { Screenshot } from '../browser/headless-browser.js';
import { LAYOUT_SLOTS, LAYOUTS, type Canvas, type ImagePostPlatform } from '../post-image.schemas.js';
import type { TrendBrief } from '../trend-brief.pure.js';

export const POST_DESIGNER_SYSTEM_PROMPT = `You are the art director of a social media agency. You design one static post image that stops the scroll on the platform it is for.

You do not paint the image. You choose a layout, the screenshots it shows, the words on it and its colours, and a fixed template renders exactly that. So:
- Every word on the image is one of your fields (eyebrow, headline, subtext, cta). Keep them short: the headline is read in under two seconds on a phone. No hashtags, no URLs except a bare domain when it is the point of the post.
- Pick screenshots by their number (S1, S2, …) and only from the list you are given. Look at them: choose the ones that show the product best (a clean hero, a striking section), not ones covered by a banner or mostly empty.
- Respect each layout's slots: a desktop shot goes in a browser frame, a mobile shot in a phone frame.
- Use "statement" when there are no screenshots, or when none of them is good enough to show.
- Colours: start from the brand's colours. The text colour must read clearly on the background (strong contrast); the accent is for the eyebrow and the call to action.

What to say comes from the user's request, the site's own text and the brand. Never invent features, numbers, prices or client names that none of them states.

How to say it follows what performs. When you are given the Scout's signals for this niche, lead with the hook and call to action they favour and say so in the rationale. Without them, use what you know performs on this platform for this kind of business right now, and say that in the rationale. Never copy a competitor's words or look.

Write in the language of the user's request.`;

const LAYOUT_NOTES: Record<(typeof LAYOUTS)[number], string> = {
  browser_hero: 'one desktop screenshot in a browser window under a big headline',
  phone_hero: 'one mobile screenshot in a phone frame beside or under the headline',
  browser_and_phone: 'a desktop screenshot in a browser window with a phone (mobile screenshot) overlapping its corner; the "we shipped it on every screen" look',
  screens_stack: 'two or three screenshots of any kind fanned as cards; shows breadth',
  statement: 'no screenshot: a bold typographic post on the brand colours',
};

export interface DesignerBrand {
  name: string;
  description: string | null;
  industry: string | null;
  targetAudience: string | null;
  tone: string | null;
  colors: { primary: string; secondary: string; accent: string };
}

export interface DesignerSite {
  url: string;
  title: string;
  description: string;
  headings: string[];
  text: string;
}

export function buildPostDesignerPrompt(input: {
  platform: ImagePostPlatform;
  canvas: Canvas;
  brief: string;
  brand: DesignerBrand | null;
  site: DesignerSite | null;
  screenshots: readonly Pick<Screenshot, 'kind' | 'label'>[];
  trend: TrendBrief;
}): string {
  const { platform, canvas, brief, brand, site, screenshots, trend } = input;
  const lines: string[] = [
    `Platform: ${platform} (${canvas.width}x${canvas.height} image)`,
    '',
    'What the user asked for:',
    brief,
    '',
  ];

  if (brand) {
    lines.push(
      `Brand: ${brand.name}`,
      ...(brand.description ? [`About: ${brand.description}`] : []),
      ...(brand.industry ? [`Industry: ${brand.industry}`] : []),
      ...(brand.targetAudience ? [`Audience: ${brand.targetAudience}`] : []),
      ...(brand.tone ? [`Tone: ${brand.tone}`] : []),
      `Brand colours: primary ${brand.colors.primary}, secondary ${brand.colors.secondary}, accent ${brand.colors.accent}`,
      '',
    );
  } else {
    lines.push('Brand: no brand profile is linked; take the look from the site, or choose a clean palette.', '');
  }

  if (site) {
    lines.push(
      `The site (${site.url}):`,
      `Title: ${site.title || '(none)'}`,
      ...(site.description ? [`Description: ${site.description}`] : []),
      ...(site.headings.length ? [`Headings: ${site.headings.join(' | ')}`] : []),
      `Text: ${site.text || '(none)'}`,
      '',
    );
  }

  if (screenshots.length) {
    lines.push(
      'Screenshots (the images above, in this order):',
      ...screenshots.map((shot, index) => `S${index + 1}: ${shot.kind}, ${shot.label}`),
      '',
    );
  } else {
    lines.push('Screenshots: none. Use the "statement" layout.', '');
  }

  lines.push(
    'Layouts (slots: d = desktop shot, m = mobile shot, * = either):',
    ...LAYOUTS.map((layout) => {
      const slots = LAYOUT_SLOTS[layout].map((slot) => (slot === 'desktop' ? 'd' : slot === 'mobile' ? 'm' : '*'));
      return `- ${layout} [${slots.join(', ') || 'no shots'}]: ${LAYOUT_NOTES[layout]}`;
    }),
    '',
  );

  if (trend.source === 'scout') {
    lines.push(...trend.lines);
  } else {
    lines.push(
      `No Scout signals for this niche yet. Use what you know performs on ${platform} for this kind of business right now.`,
    );
  }

  return lines.join('\n');
}
