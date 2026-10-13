import { Logger } from '@nestjs/common';
import { AnthropicProvider } from '../../src/ai/providers/anthropic.provider.js';
import {
  BRAND_CHECK_SCHEMA_NAME,
  BrandCheckOutputSchema,
  STRATEGIST_SCHEMA_NAME,
  StrategistOutputSchema,
  TAGGER_SCHEMA_NAME,
  TaggerOutputSchema,
  WRITER_SCHEMA_NAME,
  WriterOutputSchema,
  type StrategistOutput,
  type WriterOutput,
} from '../../src/marketing-loop/marketing.schemas.js';
import {
  evaluate,
  loadFixtures,
  loadRecording,
  passRate,
  saveRecording,
  strategistPrompts,
  writerPrompts,
  type EvalRecording,
  type EvalResult,
} from './eval-harness.js';
import {
  BRAND_CHECK_RECORDING_DIR,
  TAGGER_RECORDING_DIR,
  brandCheckPrompts,
  evaluateBrandCheck,
  evaluateTagger,
  loadBrandCheckFixtures,
  loadBrandCheckRecording,
  loadTaggerFixtures,
  loadTaggerRecording,
  saveRecorded,
  taggerPrompts,
  type ScoutEvalResult,
} from './scout-eval-harness.js';

/**
 * `pnpm eval:live`: re-records every fixture against the real model and
 * compares the pass rate with the recordings it replaces. Run it before any
 * Strategist, Writer, tagger or brand-check prompt change ships (build plan
 * §9, D11; Scout v2 §5).
 *
 * Needs AI_PROVIDER=anthropic and AI_API_KEY (AI_MODEL and AI_TAGGING_MODEL
 * optional). Recordings are overwritten unless EVAL_WRITE=0. This is the only
 * test that calls a real model, and it only runs when EVAL_LIVE=1.
 */

function requireLiveKey(): string {
  if (process.env.AI_PROVIDER !== 'anthropic' || !process.env.AI_API_KEY) {
    throw new Error('eval:live needs AI_PROVIDER=anthropic and AI_API_KEY');
  }
  return process.env.AI_API_KEY;
}

function liveProvider(model: string): AnthropicProvider {
  return new AnthropicProvider({
    apiKey: requireLiveKey(),
    model,
    maxTokens: Number(process.env.AI_MAX_TOKENS ?? 16_000),
    effort: (process.env.AI_EFFORT as 'high') ?? 'high',
    timeoutMs: Number(process.env.AI_TIMEOUT_MS ?? 120_000),
    maxRetries: 2,
  });
}

const scoutPassRate = (results: ScoutEvalResult[]) =>
  results.length ? results.filter((result) => result.pass).length / results.length : 0;

const LIVE = process.env.EVAL_LIVE === '1';

(LIVE ? describe : describe.skip)('pnpm eval:live', () => {
  it(
    're-records every fixture and does not lower the pass rate',
    async () => {
      if (process.env.AI_PROVIDER !== 'anthropic' || !process.env.AI_API_KEY) {
        throw new Error('eval:live needs AI_PROVIDER=anthropic and AI_API_KEY');
      }
      Logger.overrideLogger(['error']);
      const model = process.env.AI_MODEL ?? 'claude-opus-5';
      const provider = new AnthropicProvider({
        apiKey: process.env.AI_API_KEY,
        model,
        maxTokens: Number(process.env.AI_MAX_TOKENS ?? 16_000),
        effort: (process.env.AI_EFFORT as 'high') ?? 'high',
        timeoutMs: Number(process.env.AI_TIMEOUT_MS ?? 120_000),
        maxRetries: 2,
      });

      const before: EvalResult[] = [];
      const after: EvalResult[] = [];
      for (const fixture of loadFixtures()) {
        before.push(evaluate(fixture, loadRecording(fixture.id)));

        let strategist: StrategistOutput;
        const writer: WriterOutput[] = [];
        try {
          const plan = strategistPrompts(fixture);
          strategist = (
            await provider.generateObject({
              ...plan,
              schema: StrategistOutputSchema,
              schemaName: STRATEGIST_SCHEMA_NAME,
              purpose: 'eval.strategist',
            })
          ).object;
          for (const brief of strategist.briefs) {
            const write = writerPrompts(fixture, brief);
            writer.push(
              (
                await provider.generateObject({
                  system: write.system,
                  prompt: write.prompt,
                  schema: WriterOutputSchema,
                  schemaName: WRITER_SCHEMA_NAME,
                  purpose: 'eval.writer',
                })
              ).object,
            );
          }
        } catch (error) {
          after.push({
            fixture: fixture.id,
            pass: false,
            checks: { schema: false, pillarInSet: false, noBannedWords: false, originality: false, captionLimit: false },
            failures: [`model call failed: ${error instanceof Error ? error.message : String(error)}`],
          });
          continue;
        }

        const recording: EvalRecording = {
          fixture: fixture.id,
          recordedWith: { provider: 'anthropic', model, at: new Date().toISOString() },
          strategist,
          writer,
        };
        after.push(evaluate(fixture, recording));
        if (process.env.EVAL_WRITE !== '0') saveRecording(recording);
      }

      const rows = before.map((old, index) => {
        const fresh = after[index];
        return `${old.fixture.padEnd(24)} ${old.pass ? 'pass' : 'FAIL'} → ${fresh.pass ? 'pass' : 'FAIL'}${
          fresh.failures.length ? `  (${fresh.failures.join('; ')})` : ''
        }`;
      });
      console.log(
        [
          `eval:live against ${model}`,
          ...rows,
          `pass rate ${(passRate(before) * 100).toFixed(0)}% → ${(passRate(after) * 100).toFixed(0)}%`,
        ].join('\n'),
      );

      expect(passRate(after)).toBeGreaterThanOrEqual(passRate(before));
    },
    30 * 60_000,
  );
});

(LIVE ? describe : describe.skip)('pnpm eval:live (Scout v2 prompts on AI_TAGGING_MODEL)', () => {
  const taggingModel = process.env.AI_TAGGING_MODEL ?? 'claude-haiku-4-5-20251001';

  it(
    're-records the tagging + relevance fixtures and does not lower the pass rate',
    async () => {
      Logger.overrideLogger(['error']);
      const provider = liveProvider(taggingModel);
      const before: ScoutEvalResult[] = [];
      const after: ScoutEvalResult[] = [];
      for (const fixture of loadTaggerFixtures()) {
        before.push(await evaluateTagger(fixture, loadTaggerRecording(fixture.id)));
        try {
          const { object } = await provider.generateObject({
            ...taggerPrompts(fixture),
            model: taggingModel,
            schema: TaggerOutputSchema,
            schemaName: TAGGER_SCHEMA_NAME,
            purpose: 'eval.tagger',
            effort: 'low',
          });
          const recording = {
            fixture: fixture.id,
            recordedWith: { provider: 'anthropic', model: taggingModel, at: new Date().toISOString() },
            output: object,
          };
          after.push(await evaluateTagger(fixture, recording));
          if (process.env.EVAL_WRITE !== '0') saveRecorded(TAGGER_RECORDING_DIR, recording);
        } catch (error) {
          after.push({
            fixture: fixture.id,
            pass: false,
            checks: {},
            failures: [`model call failed: ${error instanceof Error ? error.message : String(error)}`],
          });
        }
      }
      console.log(
        [
          `tagger eval:live against ${taggingModel}`,
          ...after.map((result) => `${result.fixture.padEnd(28)} ${result.pass ? 'pass' : `FAIL (${result.failures.join('; ')})`}`),
          `pass rate ${(scoutPassRate(before) * 100).toFixed(0)}% → ${(scoutPassRate(after) * 100).toFixed(0)}%`,
        ].join('\n'),
      );
      expect(scoutPassRate(after)).toBeGreaterThanOrEqual(scoutPassRate(before));
    },
    10 * 60_000,
  );

  it(
    're-records the brand-check fixtures and does not lower the pass rate',
    async () => {
      Logger.overrideLogger(['error']);
      const provider = liveProvider(taggingModel);
      const before: ScoutEvalResult[] = [];
      const after: ScoutEvalResult[] = [];
      for (const fixture of loadBrandCheckFixtures()) {
        before.push(evaluateBrandCheck(fixture, loadBrandCheckRecording(fixture.id)));
        try {
          const { object } = await provider.generateObject({
            ...brandCheckPrompts(fixture),
            model: taggingModel,
            schema: BrandCheckOutputSchema,
            schemaName: BRAND_CHECK_SCHEMA_NAME,
            purpose: 'eval.brand_check',
            effort: 'low',
          });
          const recording = {
            fixture: fixture.id,
            recordedWith: { provider: 'anthropic', model: taggingModel, at: new Date().toISOString() },
            output: object,
          };
          after.push(evaluateBrandCheck(fixture, recording));
          if (process.env.EVAL_WRITE !== '0') saveRecorded(BRAND_CHECK_RECORDING_DIR, recording);
        } catch (error) {
          after.push({
            fixture: fixture.id,
            pass: false,
            checks: {},
            failures: [`model call failed: ${error instanceof Error ? error.message : String(error)}`],
          });
        }
      }
      console.log(
        [
          `brand-check eval:live against ${taggingModel}`,
          ...after.map((result) => `${result.fixture.padEnd(36)} ${result.pass ? 'pass' : `FAIL (${result.failures.join('; ')})`}`),
          `pass rate ${(scoutPassRate(before) * 100).toFixed(0)}% → ${(scoutPassRate(after) * 100).toFixed(0)}%`,
        ].join('\n'),
      );
      expect(scoutPassRate(after)).toBeGreaterThanOrEqual(scoutPassRate(before));
    },
    10 * 60_000,
  );
});
