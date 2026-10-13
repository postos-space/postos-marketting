import type { PostosPlatform } from '../../clients/postos/postos-api.types.js';
import type { Format, PostLabels } from '../labels.js';
import { MAX_BATCH_POSTS } from '../marketing.schemas.js';
import { describeDriver, type DriverView, type FocusAnalysis } from '../agents/performance-analyst.service.js';

/**
 * Strategist prompt (build plan §7.4). Changing anything here changes what the
 * model plans: run `pnpm eval:live` before shipping it.
 *
 * The Strategist never sees a competitor caption, handle or permalink — only
 * labels and scores. That is half of the originality guard; the gate's MinHash
 * check is the other half.
 */

export interface StrategistSignalLine {
  shortId: string;
  source: 'COMPETITOR' | 'HASHTAG';
  labels: PostLabels;
  outlierScore: number;
  brandFit: number;
}

export interface StrategistDriverLine {
  shortId: string;
  driver: DriverView;
}

export interface RecentBriefLine {
  pillar: string;
  format: string;
  hook_type: string;
  cta_type: string;
  angle: string;
  status: string;
  firstLine?: string;
}

export interface StrategistPromptInput {
  kind: 'NEXT_POST' | 'BATCH';
  count: number;
  brandBlock: string;
  pillars: string[];
  platforms: Array<{ platform: PostosPlatform; formats: readonly Format[] }>;
  memories: string[];
  signals: StrategistSignalLine[];
  drivers: StrategistDriverLine[];
  recentBriefs: RecentBriefLine[];
  focus?: FocusAnalysis | null;
  feedback?: string | null;
  degraded: string[];
  /** The zod or rule errors from a rejected first answer. */
  previousErrors?: string[];
}

export const STRATEGIST_SYSTEM_PROMPT = [
  'You are the content strategist inside PostOS, planning social media posts for one brand.',
  '',
  'Absolute rules:',
  '- Plan only formats listed as publishable for every platform a brief targets. Instagram takes a single image only: never plan an Instagram carousel or reel, even when competitor carousels or reels are performing.',
  '- Every brief uses exactly one pillar from the brand\'s pillar list.',
  '- Competitor and hashtag signals describe what is working in the market (format, hook, call to action, pillar, how far above normal it performed). Use them as inspiration for the *kind* of post, never as something to copy. You are not given their captions and must not invent or imitate any.',
  '- When the brand\'s own data and competitor signals disagree, the brand\'s own data wins.',
  '- Do not repeat an angle that appears in the recent briefs; each brief needs a distinct angle.',
  '- Cite the ids (S…, D…) of the signals and drivers each brief builds on. Cite nothing you did not use.',
  '- suggestedLocalTime is null unless the inputs give a reason for a specific time; without one, post-agent proposes no time and the approver picks it in PostOS (or publishes on approval).',
  '- Return only the structured object requested.',
].join('\n');

function percent(value: number | null | undefined): string {
  return value === null || value === undefined ? 'n/a' : `${(value * 100).toFixed(2)}%`;
}

function signalLine(line: StrategistSignalLine): string {
  const { labels } = line;
  return [
    `${line.shortId}: ${line.source === 'COMPETITOR' ? 'competitor post' : 'hashtag top post'}`,
    labels.format.replace('_', ' '),
    `${labels.hook_type.replace('_', '-')} hook`,
    `CTA ${labels.cta_type}`,
    `pillar "${labels.topic_pillar}"`,
    `${line.outlierScore.toFixed(1)}× normal engagement`,
    `brand fit ${line.brandFit.toFixed(2)}`,
  ].join(' · ');
}

function driverLine(line: StrategistDriverLine): string {
  const { driver } = line;
  return driver.source === 'own'
    ? `${line.shortId} (own data): ${describeDriver(driver.feature, driver.value)} — ${(driver.lift ?? 0).toFixed(2)}× the brand's median engagement rate, n=${driver.n}`
    : `${line.shortId} (competitor): ${describeDriver(driver.feature, driver.value)} — ${driver.n} of the top signals, average ${(driver.avgOutlier ?? 0).toFixed(1)}× normal engagement`;
}

export function buildStrategistPrompt(input: StrategistPromptInput): string {
  const sections: string[] = [input.brandBlock];

  sections.push(
    [
      '## Pillars (choose from these only)',
      ...input.pillars.map((pillar) => `- ${pillar}`),
    ].join('\n'),
  );

  sections.push(
    [
      '## Connected platforms and publishable formats',
      ...input.platforms.map((entry) => `- ${entry.platform}: ${entry.formats.join(', ')}`),
    ].join('\n'),
  );

  if (input.memories.length) {
    sections.push(
      [
        '## Brand memory (rules are binding; history and performance are evidence)',
        ...input.memories.slice(0, 16).map((line) => `- ${line}`),
      ].join('\n'),
    );
  }

  if (input.focus) {
    const focus = input.focus;
    sections.push(
      [
        '## The post this plan follows up',
        `"${focus.excerpt}" on ${focus.platforms.join(', ')}.`,
        focus.basis === '24h' && focus.at24h
          ? `At 24 hours: ${focus.at24h.value} ${focus.at24h.metric} against a median of ${focus.at24h.median} for the account's ${focus.at24h.n} earlier posts at 24 hours (${focus.at24h.multiple.toFixed(2)}×).`
          : `Engagement rate ${percent(focus.engagementRate)} against the account's median of ${percent(focus.accountMedian)}${focus.multiple ? ` (${focus.multiple.toFixed(2)}×)` : ''} (early data: fewer than 5 earlier posts measured at 24 hours).`,
        focus.labels
          ? `Its labels: ${Object.entries(focus.labels)
              .map(([key, value]) => `${key}=${String(value)}`)
              .join(', ')}.`
          : '',
        'Build on what worked in it; change what did not.',
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }

  const own = input.drivers.filter((line) => line.driver.source === 'own');
  const competitor = input.drivers.filter((line) => line.driver.source === 'competitor');
  sections.push(
    own.length
      ? ['## Own drivers (from the brand\'s published posts)', ...own.map(driverLine)].join('\n')
      : '## Own drivers\nNot enough own posts with analytics yet; rely on market signals.',
  );
  if (competitor.length) {
    sections.push(['## Competitor drivers', ...competitor.map(driverLine)].join('\n'));
  }

  sections.push(
    input.signals.length
      ? ['## What is working in the market now', ...input.signals.map(signalLine)].join('\n')
      : '## What is working in the market now\nNo market signals for this run.',
  );

  if (input.recentBriefs.length) {
    sections.push(
      [
        '## Briefs and handoffs from the last 30 days (do not repeat these angles)',
        ...input.recentBriefs.slice(0, 40).map(
          (brief) =>
            `- [${brief.status}] ${brief.pillar} · ${brief.format} · ${brief.hook_type} hook · CTA ${brief.cta_type}: ${brief.angle}${brief.firstLine ? ` — opened with "${brief.firstLine}"` : ''}`,
        ),
      ].join('\n'),
    );
  }

  if (input.degraded.length) {
    sections.push(`## Data notes\nThis run is degraded: ${input.degraded.join(', ')}. Plan with what is available.`);
  }

  if (input.feedback) {
    sections.push(`## The user rejected the previous plan with this feedback\n${input.feedback}`);
  }

  const deliverable =
    input.kind === 'NEXT_POST'
      ? [
          '## Deliverable',
          'Plan exactly 1 post: the next post for this brand.',
          'pillarMix and formatMix may be empty arrays.',
        ]
      : [
          '## Deliverable',
          `Plan exactly ${input.count} post(s) (never more than ${MAX_BATCH_POSTS}).`,
          'pillarMix: the share of the plan per pillar (shares add up to 1).',
          'formatMix: how many posts per format.',
          'Spread the posts across pillars and hooks; vary the angles.',
        ];
  deliverable.push(
    'Each brief: pillar, format, hook_type, cta_type, a one-sentence angle specific enough to exclude other posts, platforms (from the connected list), suggestedLocalTime (YYYY-MM-DDTHH:mm or null), basedOnSignals (S ids), basedOnDrivers (D ids).',
    'rationale: two or three sentences on why this plan.',
  );
  sections.push(deliverable.join('\n'));

  if (input.previousErrors?.length) {
    sections.push(
      [
        '## Your previous answer was rejected for these reasons — fix all of them',
        ...input.previousErrors.map((error) => `- ${error}`),
      ].join('\n'),
    );
  }

  return sections.join('\n\n');
}
