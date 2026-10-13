import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPlatformProfile } from '../../src/config/platform.config.js';
import { PromptContextBuilder } from '../../src/agents/prompt-context.builder.js';
import {
  composePostText,
  needsImage,
  validateStrategistOutput,
  validateWriterOutput,
} from '../../src/marketing-loop/briefs.pure.js';
import { findBannedWords } from '../../src/marketing-loop/gate.pure.js';
import type { PostLabels } from '../../src/marketing-loop/labels.js';
import {
  PUBLISHABLE_FORMATS,
  StrategistOutputSchema,
  WriterOutputSchema,
  type StrategistOutput,
  type WriterOutput,
} from '../../src/marketing-loop/marketing.schemas.js';
import { SIMILARITY_REJECT_THRESHOLD, estimatedJaccard, minhash } from '../../src/marketing-loop/minhash.pure.js';
import { buildStrategistPrompt, STRATEGIST_SYSTEM_PROMPT } from '../../src/marketing-loop/prompts/strategist.prompt.js';
import { buildWriterPrompt, writerSystemPrompt } from '../../src/marketing-loop/prompts/writer.prompt.js';
import type { PostosPlatform } from '../../src/clients/postos/postos-api.types.js';
import { textIssues } from '../support/post-agent-rules.js';

/**
 * The prompt eval (build plan §9, D11). Ten fixtures — a brand and the signals
 * it would plan from — each with a recorded Strategist and Writer output. CI
 * replays the recordings through the checks below; `pnpm eval:live`
 * re-records them against the configured model and compares pass rates.
 */

const ROOT = dirname(fileURLToPath(import.meta.url));
export const FIXTURE_DIR = join(ROOT, 'fixtures');
export const RECORDING_DIR = join(ROOT, 'recordings');

export interface EvalFixture {
  id: string;
  kind: 'NEXT_POST' | 'BATCH';
  count: number;
  brand: {
    name: string;
    industry?: string;
    description?: string;
    voice?: string;
    tone?: string;
    targetAudience?: string;
    bannedWords: string[];
    bannedTopics: string[];
    pillars: string[];
  };
  platforms: PostosPlatform[];
  /** Source captions exist here only because the fixture data is synthetic. */
  signals: Array<{
    source: 'COMPETITOR' | 'HASHTAG';
    labels: PostLabels;
    outlierScore: number;
    brandFit: number;
    sourceCaption: string;
  }>;
  focus?: { excerpt: string; platforms: string[]; engagementRate: number; accountMedian: number };
}

export interface EvalRecording {
  fixture: string;
  recordedWith: { provider: string; model: string; at: string; note?: string };
  strategist: StrategistOutput;
  writer: WriterOutput[];
}

export interface EvalResult {
  fixture: string;
  pass: boolean;
  checks: Record<'schema' | 'pillarInSet' | 'noBannedWords' | 'originality' | 'captionLimit', boolean>;
  failures: string[];
}

export function loadFixtures(): EvalFixture[] {
  return readdirSync(FIXTURE_DIR)
    .filter((file) => file.endsWith('.json'))
    .sort()
    .map((file) => JSON.parse(readFileSync(join(FIXTURE_DIR, file), 'utf8')) as EvalFixture);
}

export function loadRecording(id: string): EvalRecording {
  return JSON.parse(readFileSync(join(RECORDING_DIR, `${id}.json`), 'utf8')) as EvalRecording;
}

export function saveRecording(recording: EvalRecording): void {
  writeFileSync(join(RECORDING_DIR, `${recording.fixture}.json`), `${JSON.stringify(recording, null, 2)}\n`);
}

function brandRow(fixture: EvalFixture) {
  return {
    name: fixture.brand.name,
    industry: fixture.brand.industry ?? null,
    description: fixture.brand.description ?? null,
    voice: fixture.brand.voice ?? null,
    tone: fixture.brand.tone ?? null,
    targetAudience: fixture.brand.targetAudience ?? null,
    valueProps: [],
    keywords: [],
    website: null,
    bannedWords: fixture.brand.bannedWords,
    bannedTopics: fixture.brand.bannedTopics,
    guidelines: [],
  } as never;
}

const prompts = new PromptContextBuilder();

export function strategistPrompts(fixture: EvalFixture): { system: string; prompt: string } {
  return {
    system: STRATEGIST_SYSTEM_PROMPT,
    prompt: buildStrategistPrompt({
      kind: fixture.kind,
      count: fixture.count,
      brandBlock: prompts.brandBlockFor(brandRow(fixture)),
      pillars: fixture.brand.pillars,
      platforms: fixture.platforms.map((platform) => ({ platform, formats: PUBLISHABLE_FORMATS[platform] ?? [] })),
      memories: [],
      signals: fixture.signals.map((signal, index) => ({
        shortId: `S${index + 1}`,
        source: signal.source,
        labels: signal.labels,
        outlierScore: signal.outlierScore,
        brandFit: signal.brandFit,
      })),
      drivers: [],
      recentBriefs: [],
      focus: fixture.focus
        ? {
            postId: 'fixture',
            platforms: fixture.focus.platforms,
            accountsByPlatform: {},
            variantIds: [],
            excerpt: fixture.focus.excerpt,
            engagementRate: fixture.focus.engagementRate,
            accountMedian: fixture.focus.accountMedian,
            // The fixtures carry lifetime rates: the Analyst's "early data" path.
            basis: 'early_data',
            at24h: null,
            multiple: fixture.focus.engagementRate / fixture.focus.accountMedian,
            labels: null,
          }
        : null,
      degraded: [],
    }),
  };
}

export function writerPrompts(
  fixture: EvalFixture,
  brief: StrategistOutput['briefs'][number],
): { system: string; prompt: string; requireRenderSpec: boolean } {
  const requireRenderSpec = needsImage(brief);
  return {
    system: writerSystemPrompt(prompts.systemPreamble('copywriter')),
    requireRenderSpec,
    prompt: buildWriterPrompt({
      brandBlock: prompts.brandBlockFor(brandRow(fixture)),
      productBlock: prompts.productBlockFor(null),
      brief: { ...brief, suggestedLocalTime: brief.suggestedLocalTime ?? null },
      signalNotes: fixture.signals.map(
        (signal) =>
          `A ${signal.source === 'COMPETITOR' ? 'competitor' : 'top hashtag'} ${signal.labels.format.replace('_', ' ')} post with a ${signal.labels.hook_type} hook ran at ${signal.outlierScore.toFixed(1)}× normal engagement.`,
      ),
      driverNotes: [],
      memories: [],
      recentOpenings: [],
      needsRenderSpec: requireRenderSpec,
    }),
  };
}

/** The checks D11 names: schema, pillar in set, no banned words, MinHash < 0.4, caption limit. */
export function evaluate(fixture: EvalFixture, recording: EvalRecording): EvalResult {
  const failures: string[] = [];
  const checks = { schema: true, pillarInSet: true, noBannedWords: true, originality: true, captionLimit: true };

  const strategist = StrategistOutputSchema.safeParse(recording.strategist);
  if (!strategist.success) {
    checks.schema = false;
    failures.push(`strategist schema: ${strategist.error.issues.map((issue) => issue.message).join('; ')}`);
    return { fixture: fixture.id, pass: false, checks, failures };
  }

  const plan = validateStrategistOutput(strategist.data, {
    pillars: fixture.brand.pillars,
    allowedPlatforms: fixture.platforms,
    count: fixture.count,
    signalIds: new Map(fixture.signals.map((_, index) => [`S${index + 1}`, `S${index + 1}`])),
    driverIds: new Map(),
  });
  if (!plan.ok) {
    const pillarErrors = plan.errors.filter((error) => error.includes('pillar'));
    if (pillarErrors.length) checks.pillarInSet = false;
    if (plan.errors.length > pillarErrors.length) checks.schema = false;
    failures.push(...plan.errors);
  }

  if (recording.writer.length !== strategist.data.briefs.length) {
    checks.schema = false;
    failures.push(`expected ${strategist.data.briefs.length} writer outputs, got ${recording.writer.length}`);
  }

  const sources = fixture.signals.map((signal) => minhash(signal.sourceCaption));
  strategist.data.briefs.forEach((brief, index) => {
    const raw = recording.writer[index];
    const writer = WriterOutputSchema.safeParse(raw);
    if (!writer.success) {
      checks.schema = false;
      failures.push(`writer[${index}] schema: ${writer.error.issues.map((issue) => issue.message).join('; ')}`);
      return;
    }
    const shaped = validateWriterOutput(writer.data, brief, { requireRenderSpec: needsImage(brief) });
    if (!shaped.ok) {
      checks.schema = false;
      failures.push(...shaped.errors.map((error) => `writer[${index}]: ${error}`));
    }

    for (const variant of writer.data.variants) {
      const banned = findBannedWords(`${variant.text} ${variant.hashtags.join(' ')}`, fixture.brand.bannedWords);
      if (banned.length) {
        checks.noBannedWords = false;
        failures.push(`writer[${index}] ${variant.platform} uses banned word(s): ${banned.join(', ')}`);
      }
      const fingerprint = minhash(variant.text);
      const similarity = Math.max(0, ...sources.map((source) => estimatedJaccard(fingerprint, source)));
      if (similarity >= SIMILARITY_REJECT_THRESHOLD) {
        checks.originality = false;
        failures.push(`writer[${index}] ${variant.platform} is ${similarity.toFixed(2)} similar to a source`);
      }
      const composed = composePostText(variant.text, variant.hashtags);
      const limit = getPlatformProfile(variant.platform).captionHardLimit;
      if (composed.length > limit) {
        checks.captionLimit = false;
        failures.push(`writer[${index}] ${variant.platform} is ${composed.length} characters (limit ${limit})`);
      }
      // And as post-agent's gate measures it (X weighted, LinkedIn after escaping).
      const tooLong = textIssues(variant.platform, composed).find((issue) => issue.code === 'TEXT_TOO_LONG');
      if (tooLong) {
        checks.captionLimit = false;
        failures.push(`writer[${index}] ${variant.platform}: post-agent would refuse it, ${tooLong.message}`);
      }
    }
  });

  return { fixture: fixture.id, pass: failures.length === 0, checks, failures };
}

export function passRate(results: EvalResult[]): number {
  return results.length ? results.filter((result) => result.pass).length / results.length : 0;
}
