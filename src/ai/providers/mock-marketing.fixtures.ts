import { CTA_TYPES, HOOK_TYPES } from '../../marketing-loop/labels.js';

/**
 * Offline fixtures for the marketing loop's Strategist and Writer, built from
 * the prompt so they satisfy the brand rules the real model is held to (pillar
 * in the set, publishable formats, one variant per platform). They let the
 * E2E harness and `AI_PROVIDER=mock` run the whole loop with no model.
 */

function section(prompt: string, heading: string): string[] {
  const start = prompt.indexOf(heading);
  if (start < 0) return [];
  const rest = prompt.slice(start + heading.length);
  const end = rest.search(/\n## /);
  return (end < 0 ? rest : rest.slice(0, end))
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- '))
    .map((line) => line.slice(2).trim());
}

function line(prompt: string, label: string): string {
  const match = prompt.match(new RegExp(`^${label}:\\s*(.+)$`, 'mi'));
  return match?.[1]?.trim() ?? '';
}

const ANGLE_SEEDS = [
  'the one checklist step most teams skip before a launch',
  'what a slow Monday morning taught us about planning',
  'three numbers we watch every week and why',
  'a common belief about posting times that our data contradicts',
  'how a customer turned a small habit into a routine',
  'the question we ask before writing any caption',
  'a behind-the-scenes look at how one idea becomes a post',
  'five tiny edits that make a post easier to read',
];

export function mockStrategistFixture(prompt: string): unknown {
  const pillars = section(prompt, '## Pillars (choose from these only)');
  const platforms = section(prompt, '## Connected platforms and publishable formats').map((entry) => {
    const [platform, formats = ''] = entry.split(':');
    return { platform: platform.trim(), formats: formats.split(',').map((format) => format.trim()) };
  });
  const count = Number(prompt.match(/Plan exactly (\d+) post/)?.[1] ?? '1');
  const signal = /\bS1:/.test(prompt) ? ['S1'] : [];
  const driver = /\bD1 \(/.test(prompt) ? ['D1'] : [];

  const briefs = Array.from({ length: count }, (_, index) => {
    const imagePlatforms = platforms.filter((entry) => entry.formats.includes('single_image'));
    const chosen = (imagePlatforms.length ? imagePlatforms : platforms).map((entry) => entry.platform);
    return {
      pillar: pillars[index % Math.max(1, pillars.length)] ?? 'general',
      format: imagePlatforms.length ? 'single_image' : 'text',
      hook_type: HOOK_TYPES[index % HOOK_TYPES.length],
      cta_type: CTA_TYPES[(index + 1) % CTA_TYPES.length],
      angle: `Post ${index + 1}: ${ANGLE_SEEDS[index % ANGLE_SEEDS.length]}`,
      platforms: chosen.slice(0, 2),
      suggestedLocalTime: null,
      basedOnSignals: signal,
      basedOnDrivers: driver,
    };
  });

  const share = pillars.length ? 1 / pillars.length : 1;
  return {
    rationale: 'Mock plan: spreads the posts across pillars and hook types.',
    pillarMix: pillars.map((pillar) => ({ pillar, share })),
    formatMix: [{ format: briefs[0]?.format ?? 'single_image', count }],
    briefs,
  };
}

const WORDS = [
  'quietly', 'practical', 'honest', 'small', 'steady', 'useful', 'clear', 'patient',
  'curious', 'simple', 'careful', 'bright', 'focused', 'calm', 'bold', 'fresh',
];

/** Deterministic, but different for every angle — the gate compares drafts. */
function vary(seed: string, count: number): string[] {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) hash = Math.imul(hash ^ seed.charCodeAt(i), 16777619);
  return Array.from({ length: count }, (_, index) => WORDS[(hash >>> (index * 3)) % WORDS.length]);
}

export function mockWriterFixture(prompt: string): unknown {
  const angle = line(prompt, 'Angle') || 'a useful idea for this week';
  const pillar = line(prompt, 'Pillar') || 'general';
  const platforms = (prompt.match(/exactly one per platform \(([^)]+)\)/)?.[1] ?? 'INSTAGRAM')
    .split(',')
    .map((platform) => platform.trim())
    .filter(Boolean);
  const needsImage = /renderSpec: required/.test(prompt);
  const [a, b, c, d] = vary(angle, 4);
  const topic = angle.replace(/^Post \d+:\s*/, '');

  return {
    variants: platforms.map((platform) => ({
      platform,
      text: [
        `Have you ever thought about ${topic}?`,
        `We tried a ${a} approach to it on the ${pillar} side of our work, and the ${b} result surprised the whole team.`,
        `If you want the ${c} version, keep it ${d} and start with ${topic}.`,
        'Tell us what you would try first.',
      ].join('\n\n'),
      hashtags: [`#${pillar.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase() || 'brand'}`, '#marketing', '#smallbusiness'],
    })),
    renderSpec: needsImage
      ? {
          headline: topic.split(' ').slice(0, 5).join(' '),
          subtext: null,
          layoutId: 'headline_top',
          backdropPrompt: `Soft editorial photograph about ${topic}, calm natural light, no text, no lettering`,
        }
      : null,
  };
}

/**
 * Offline tagger (AI_TAGGING_MODEL's schema), read from the prompt the way a
 * model would: the known format, a "?" or a number in the opening for the
 * hook, the usual call-to-action words, the pillar whose name the post uses
 * (else "other"), and high relevance when a pillar matched.
 */
export function mockTaggerFixture(prompt: string): unknown {
  const pillars = section(prompt, '## Pillars')
    .map((entry) => entry.replace(/\s*\(none of the above\)$/, ''))
    .filter((pillar) => pillar !== 'other');
  const posts = [...prompt.matchAll(/<post id="(P\d+)"(?: known_format="([a-z_]+)")?>\n([\s\S]*?)\n<\/post>/g)];
  return {
    items: posts.map(([, id, format, text]) => {
      const lower = text.toLowerCase();
      const opening = text.split(/[.!?\n]/)[0] ?? text;
      const pillar = pillars.find((candidate) => lower.includes(candidate.toLowerCase()));
      return {
        id,
        format: format ?? 'single_image',
        hook_type: /\?/.test(text.slice(0, 120)) ? 'question' : /\d/.test(opening) ? 'stat' : 'story',
        cta_type: /tell us|comment|reply|below/.test(lower)
          ? 'comment'
          : /\bsave\b/.test(lower)
            ? 'save'
            : /link in bio|shop now/.test(lower)
              ? 'link'
              : 'none',
        topic_pillar: pillar ?? 'other',
        relevance: pillar ? 0.9 : 0.6,
      };
    }),
  };
}

/**
 * Offline brand check: PASS for every variant in the prompt. Banned words
 * have their own exact match in the gate (findBannedWords); judging voice,
 * claims and the brief is the real model's job, measured by the brand-check eval.
 */
export function mockBrandCheckFixture(prompt: string): unknown {
  const variants = [...prompt.matchAll(/<variant platform="([A-Z_]+)">/g)];
  return { variants: variants.map(([, platform]) => ({ platform, verdict: 'PASS', reason: '' })) };
}
