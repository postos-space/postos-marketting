import {
  evaluate,
  loadFixtures,
  loadRecording,
  passRate,
  strategistPrompts,
  writerPrompts,
  type EvalRecording,
} from './eval-harness.js';

/**
 * Replays the recorded Strategist and Writer outputs for every fixture
 * through the eval checks. Runs in CI with no model; `pnpm eval:live`
 * refreshes the recordings.
 */

const fixtures = loadFixtures();

describe('prompt eval (recorded outputs)', () => {
  it('has the ten fixtures the build plan asks for, each with a recording', () => {
    expect(fixtures).toHaveLength(10);
    for (const fixture of fixtures) expect(() => loadRecording(fixture.id)).not.toThrow();
  });

  it.each(fixtures.map((fixture) => [fixture.id, fixture] as const))('%s passes every check', (_id, fixture) => {
    const result = evaluate(fixture, loadRecording(fixture.id));
    expect(result.failures).toEqual([]);
    expect(result.pass).toBe(true);
  });

  it('replays at a 100% pass rate', () => {
    expect(passRate(fixtures.map((fixture) => evaluate(fixture, loadRecording(fixture.id))))).toBe(1);
  });

  it.each(fixtures.map((fixture) => [fixture.id, fixture] as const))(
    '%s builds prompts that never contain a source caption',
    (_id, fixture) => {
      const recording = loadRecording(fixture.id);
      const prompts = [
        strategistPrompts(fixture).prompt,
        ...recording.strategist.briefs.map((brief) => writerPrompts(fixture, brief).prompt),
      ];
      for (const prompt of prompts) {
        for (const signal of fixture.signals) expect(prompt).not.toContain(signal.sourceCaption.slice(0, 30));
      }
    },
  );
});

describe('the eval checks catch what they claim to', () => {
  const fixture = fixtures[0];
  const clone = (): EvalRecording => JSON.parse(JSON.stringify(loadRecording(fixture.id))) as EvalRecording;

  it('a pillar outside the set', () => {
    const recording = clone();
    recording.strategist.briefs[0].pillar = 'celebrity gossip';
    expect(evaluate(fixture, recording).checks.pillarInSet).toBe(false);
  });

  it('a banned word', () => {
    const recording = clone();
    recording.writer[0].variants[0].text += ' Honestly the best coffee in the world.';
    expect(evaluate(fixture, recording).checks.noBannedWords).toBe(false);
  });

  it('a near-copy of a source caption (MinHash ≥ 0.4)', () => {
    const recording = clone();
    recording.writer[0].variants[0].text = fixture.signals[0].sourceCaption;
    expect(evaluate(fixture, recording).checks.originality).toBe(false);
  });

  it('a caption over the platform limit', () => {
    const recording = clone();
    recording.writer[0].variants[0].text = 'word '.repeat(500);
    expect(evaluate(fixture, recording).checks.captionLimit).toBe(false);
  });

  it('output that breaks the schema', () => {
    const recording = clone();
    (recording.strategist.briefs[0] as { format: string }).format = 'podcast';
    expect(evaluate(fixture, recording).checks.schema).toBe(false);
    const missing = clone();
    missing.writer = [];
    expect(evaluate(fixture, missing).checks.schema).toBe(false);
  });
});
