import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConfigService } from '@nestjs/config';
import type { AiService } from '../../src/ai/ai.service.js';
import {
  PostTaggerService,
  brandProfileLine,
  type TaggerBrand,
} from '../../src/marketing-loop/agents/post-tagger.service.js';
import { combineBrandCheck } from '../../src/marketing-loop/gate.pure.js';
import type { CtaType, Format, HookType } from '../../src/marketing-loop/labels.js';
import {
  BrandCheckOutputSchema,
  TAGGER_SCHEMA_NAME,
  TaggerOutputSchema,
  type BrandCheckOutput,
  type TaggerOutput,
} from '../../src/marketing-loop/marketing.schemas.js';
import {
  BRAND_CHECK_SYSTEM_PROMPT,
  NO_APPROVED_FACTS,
  buildBrandCheckPrompt,
} from '../../src/marketing-loop/prompts/brand-check.prompt.js';
import { TAGGER_SYSTEM_PROMPT, buildTaggerPrompt } from '../../src/marketing-loop/prompts/tagger.prompt.js';
import { passesRelevance } from '../../src/marketing-loop/ranking.pure.js';
import { isShortCaption } from '../../src/marketing-loop/tagging.pure.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';

/**
 * The Scout v2 prompt evals (docs/SCOUT_V2_BUILD_PLAN.md §5 "Eval"): the
 * tagging + relevance prompt (and, below, the brand-check prompt). Fixtures
 * are synthetic posts with the labels a good answer gives; recordings are the
 * model's answers, replayed in CI through the real services. `pnpm eval:live`
 * re-records them against AI_TAGGING_MODEL.
 */

const ROOT = dirname(fileURLToPath(import.meta.url));
export const TAGGER_FIXTURE_DIR = join(ROOT, 'tagger', 'fixtures');
export const TAGGER_RECORDING_DIR = join(ROOT, 'tagger', 'recordings');

export type RelevanceBand = 'on_topic' | 'off_topic' | 'short';

export interface TaggerEvalFixture {
  id: string;
  brand: {
    name: string;
    industry?: string;
    description?: string;
    targetAudience?: string;
    voice?: string;
    pillars: string[];
  };
  posts: Array<{
    id: string;
    knownFormat?: Format | null;
    text: string;
    expect: {
      format?: string;
      hook_type?: string;
      cta_type?: string;
      topic_pillar?: string;
      relevance: RelevanceBand;
    };
  }>;
}

export interface Recorded<T> {
  fixture: string;
  recordedWith: { provider: string; model: string; at: string; note?: string };
  output: T;
}

export interface ScoutEvalResult {
  fixture: string;
  pass: boolean;
  checks: Record<string, boolean>;
  failures: string[];
}

export function loadJsonDir<T>(dir: string): T[] {
  return readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .sort()
    .map((file) => JSON.parse(readFileSync(join(dir, file), 'utf8')) as T);
}

export function loadRecorded<T>(dir: string, id: string): Recorded<T> {
  return JSON.parse(readFileSync(join(dir, `${id}.json`), 'utf8')) as Recorded<T>;
}

export function saveRecorded<T>(dir: string, recording: Recorded<T>): void {
  writeFileSync(join(dir, `${recording.fixture}.json`), `${JSON.stringify(recording, null, 2)}\n`);
}

export const loadTaggerFixtures = () => loadJsonDir<TaggerEvalFixture>(TAGGER_FIXTURE_DIR);
export const loadTaggerRecording = (id: string) => loadRecorded<TaggerOutput>(TAGGER_RECORDING_DIR, id);

export function taggerBrand(fixture: TaggerEvalFixture): TaggerBrand {
  return {
    id: '00000000-0000-4000-8000-000000000000',
    name: fixture.brand.name,
    industry: fixture.brand.industry ?? null,
    description: fixture.brand.description ?? null,
    targetAudience: fixture.brand.targetAudience ?? null,
    voice: fixture.brand.voice ?? null,
    currentPillarSet: fixture.brand.pillars,
    pillarSetVersion: 1,
  };
}

/** The one call PostTaggerService makes for the fixture: what `eval:live` sends. */
export function taggerPrompts(fixture: TaggerEvalFixture): { system: string; prompt: string } {
  const sent = fixture.posts.filter((post) => !isShortCaption(post.text));
  return {
    system: TAGGER_SYSTEM_PROMPT,
    prompt: buildTaggerPrompt({
      brandProfile: brandProfileLine(taggerBrand(fixture)),
      pillars: fixture.brand.pillars,
      posts: sent.map((post, index) => ({ id: `P${index + 1}`, text: post.text, format: post.knownFormat ?? null })),
    }),
  };
}

/** Offline stand-ins: the AI answers with the recording, the cache is empty, the config names the model. */
function replayTagger(output: unknown) {
  const prompts: string[] = [];
  const ai = {
    generateObject: async (input: { schemaName: string; prompt: string; schema: typeof TaggerOutputSchema }) => {
      if (input.schemaName !== TAGGER_SCHEMA_NAME) throw new Error(`unexpected schema ${input.schemaName}`);
      prompts.push(input.prompt);
      return { object: input.schema.parse(output), model: 'replay', provider: 'replay', latencyMs: 0 };
    },
  } as unknown as AiService;
  const prisma = {
    tagCache: { findMany: async () => [], createMany: async () => ({ count: 0 }) },
  } as unknown as PrismaService;
  const config = { getOrThrow: () => ({ ai: { taggingModel: 'replay' } }) } as unknown as ConfigService;
  return { tagger: new PostTaggerService(ai, prisma, config), prompts };
}

/**
 * Replays one recording through PostTaggerService and checks every post:
 * the schema and per-item validity (nothing fell back to other/0.5), each
 * label, and the relevance band — on-topic posts survive the relevance filter
 * at 0.6 or more, off-topic ones are dropped by it, and short captions are
 * never sent and come back 0.5 / unknown.
 */
export async function evaluateTagger(
  fixture: TaggerEvalFixture,
  recording: Recorded<unknown>,
): Promise<ScoutEvalResult> {
  const failures: string[] = [];
  const checks = { schema: true, labels: true, relevance: true, shortNotSent: true };

  const parsed = TaggerOutputSchema.safeParse(recording.output);
  if (!parsed.success) {
    checks.schema = false;
    failures.push(`schema: ${parsed.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`).join('; ')}`);
    return { fixture: fixture.id, pass: false, checks, failures };
  }

  const { tagger, prompts } = replayTagger(recording.output);
  let tags;
  try {
    tags = await tagger.tagMany(
      taggerBrand(fixture),
      fixture.posts.map((post) => ({ text: post.text, format: post.knownFormat ?? null })),
    );
  } catch (error) {
    checks.schema = false;
    failures.push(`tagging failed: ${error instanceof Error ? error.message : String(error)}`);
    return { fixture: fixture.id, pass: false, checks, failures };
  }
  if (prompts.length !== 1) {
    // A second call is the mini-batch retry: some recorded item was invalid.
    checks.schema = false;
    failures.push(`expected one tagging call, made ${prompts.length} (an answered item was invalid)`);
  }

  fixture.posts.forEach((post, index) => {
    const got = tags[index];
    for (const label of ['format', 'hook_type', 'cta_type', 'topic_pillar'] as const) {
      const want = post.expect[label];
      if (want !== undefined && got[label] !== want) {
        checks.labels = false;
        failures.push(`${post.id} ${label}: expected ${want}, got ${got[label]}`);
      }
    }
    const kept = passesRelevance({ topicPillar: got.topic_pillar, relevance: got.relevance });
    switch (post.expect.relevance) {
      case 'on_topic':
        if (got.relevance < 0.6 || !kept || got.relevanceUnknown) {
          checks.relevance = false;
          failures.push(`${post.id} is on topic but scored ${got.relevance} (${got.topic_pillar})`);
        }
        break;
      case 'off_topic':
        if (got.relevance >= 0.3 || kept) {
          checks.relevance = false;
          failures.push(`${post.id} is off topic but scored ${got.relevance} (${got.topic_pillar}) and would be kept`);
        }
        break;
      case 'short':
        if (!got.relevanceUnknown || got.relevance !== 0.5 || prompts.some((prompt) => prompt.includes(post.text))) {
          checks.shortNotSent = false;
          failures.push(`${post.id} is a short caption but was sent or scored`);
        }
        break;
    }
  });

  return { fixture: fixture.id, pass: failures.length === 0, checks, failures };
}

// ── The brand-check prompt (Scout v2 §4 Step 5) ─────────────────────────────

export const BRAND_CHECK_FIXTURE_DIR = join(ROOT, 'brand-check', 'fixtures');
export const BRAND_CHECK_RECORDING_DIR = join(ROOT, 'brand-check', 'recordings');

type Verdict = 'PASS' | 'REVISE' | 'REJECT';

export interface BrandCheckEvalFixture {
  id: string;
  brand: { name: string; voice?: string; audience?: string; bannedTopics: string[]; bannedWords: string[] };
  brief: { hook_type: HookType; cta_type: CtaType; angle: string };
  variants: Array<{ platform: string; text: string; expect: Verdict }>;
  /** The draft's verdict: the worst of its variants. */
  expect: Verdict;
}

export const loadBrandCheckFixtures = () => loadJsonDir<BrandCheckEvalFixture>(BRAND_CHECK_FIXTURE_DIR);
export const loadBrandCheckRecording = (id: string) => loadRecorded<BrandCheckOutput>(BRAND_CHECK_RECORDING_DIR, id);

/** The one call GateService makes for the draft: what `eval:live` sends. */
export function brandCheckPrompts(fixture: BrandCheckEvalFixture): { system: string; prompt: string } {
  return {
    system: BRAND_CHECK_SYSTEM_PROMPT,
    prompt: buildBrandCheckPrompt({
      brand: {
        name: fixture.brand.name,
        voice: fixture.brand.voice ?? null,
        audience: fixture.brand.audience ?? null,
        bannedTopics: fixture.brand.bannedTopics,
        bannedWords: fixture.brand.bannedWords,
        approvedFacts: NO_APPROVED_FACTS,
      },
      brief: fixture.brief,
      variants: fixture.variants.map((variant) => ({ platform: variant.platform, text: variant.text })),
    }),
  };
}

/**
 * Replays one recording: the schema, every variant's verdict, a reason for
 * every REVISE and REJECT, and the draft's verdict as the gate combines it.
 */
export function evaluateBrandCheck(fixture: BrandCheckEvalFixture, recording: Recorded<unknown>): ScoutEvalResult {
  const failures: string[] = [];
  const checks = { schema: true, verdicts: true, reasons: true, draftVerdict: true };

  const parsed = BrandCheckOutputSchema.safeParse(recording.output);
  if (!parsed.success) {
    checks.schema = false;
    failures.push(`schema: ${parsed.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`).join('; ')}`);
    return { fixture: fixture.id, pass: false, checks, failures };
  }

  for (const variant of fixture.variants) {
    const got = parsed.data.variants.find((entry) => entry.platform.toUpperCase() === variant.platform);
    if (!got) {
      checks.verdicts = false;
      failures.push(`${variant.platform}: no verdict`);
      continue;
    }
    if (got.verdict !== variant.expect) {
      checks.verdicts = false;
      failures.push(`${variant.platform}: expected ${variant.expect}, got ${got.verdict} (${got.reason})`);
    }
    if (got.verdict !== 'PASS' && !got.reason.trim()) {
      checks.reasons = false;
      failures.push(`${variant.platform}: ${got.verdict} without a reason`);
    }
  }

  const combined = combineBrandCheck(parsed.data.variants, fixture.variants.map((variant) => variant.platform));
  if (combined?.verdict !== fixture.expect) {
    checks.draftVerdict = false;
    failures.push(`draft: expected ${fixture.expect}, the gate would see ${combined?.verdict ?? 'skipped'}`);
  }

  return { fixture: fixture.id, pass: failures.length === 0, checks, failures };
}
