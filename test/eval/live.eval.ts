import { Logger } from '@nestjs/common';
import { AnthropicProvider } from '../../src/ai/providers/anthropic.provider.js';
import {
  STRATEGIST_SCHEMA_NAME,
  StrategistOutputSchema,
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

/**
 * `pnpm eval:live`: re-records every fixture against the real model and
 * compares the pass rate with the recordings it replaces. Run it before any
 * Strategist or Writer prompt change ships (build plan §9, D11).
 *
 * Needs AI_PROVIDER=anthropic and AI_API_KEY (AI_MODEL optional). Recordings
 * are overwritten unless EVAL_WRITE=0. This is the only test that calls a
 * real model, and it only runs when EVAL_LIVE=1.
 */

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
