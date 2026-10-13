import {
  brandCheckPrompts,
  evaluateBrandCheck,
  loadBrandCheckFixtures,
  loadBrandCheckRecording,
  type Recorded,
} from './scout-eval-harness.js';

/**
 * Replays the recorded brand-check answers (AI_TAGGING_MODEL) through the
 * gate's verdict logic. Runs in CI with no model; `pnpm eval:live` re-records.
 */

const fixtures = loadBrandCheckFixtures();

describe('brand-check eval (recorded outputs)', () => {
  it('has a fixture for each gate verdict, each with a recording', () => {
    expect(new Set(fixtures.map((fixture) => fixture.expect))).toEqual(new Set(['PASS', 'REVISE', 'REJECT']));
    // And a draft whose variants disagree, so the combining is exercised.
    expect(fixtures.some((fixture) => new Set(fixture.variants.map((variant) => variant.expect)).size > 1)).toBe(true);
    for (const fixture of fixtures) expect(() => loadBrandCheckRecording(fixture.id)).not.toThrow();
  });

  it.each(fixtures.map((fixture) => [fixture.id, fixture] as const))('%s passes every check', (_id, fixture) => {
    const result = evaluateBrandCheck(fixture, loadBrandCheckRecording(fixture.id));
    expect(result.failures).toEqual([]);
    expect(result.pass).toBe(true);
  });

  it.each(fixtures.map((fixture) => [fixture.id, fixture] as const))(
    '%s sends every variant, the banned lists and the brief',
    (_id, fixture) => {
      const { prompt } = brandCheckPrompts(fixture);
      for (const variant of fixture.variants) expect(prompt).toContain(`<variant platform="${variant.platform}">\n${variant.text}\n</variant>`);
      expect(prompt).toContain(`Banned topics: ${fixture.brand.bannedTopics.join(', ')}`);
      expect(prompt).toContain(`Banned words: ${fixture.brand.bannedWords.join(', ')}`);
      expect(prompt).toContain(`Hook type: ${fixture.brief.hook_type} (`);
      expect(prompt).toContain(`Call to action: ${fixture.brief.cta_type} (`);
    },
  );
});

describe('the brand-check eval checks catch what they claim to', () => {
  const fixture = fixtures.find((candidate) => candidate.expect === 'REJECT')!;
  const clone = () =>
    JSON.parse(JSON.stringify(loadBrandCheckRecording(fixture.id))) as Recorded<{
      variants: Array<{ platform: string; verdict: string; reason: string }>;
    }>;

  it('a wrong verdict', () => {
    const recording = clone();
    recording.output.variants[0].verdict = 'PASS';
    const result = evaluateBrandCheck(fixture, recording);
    expect(result.checks.verdicts).toBe(false);
    expect(result.checks.draftVerdict).toBe(false);
  });

  it('a REJECT without a reason', () => {
    const recording = clone();
    recording.output.variants[0].reason = '';
    expect(evaluateBrandCheck(fixture, recording).checks.reasons).toBe(false);
  });

  it('a variant left out (the gate would skip the check)', () => {
    const recording = clone();
    recording.output.variants = [];
    const result = evaluateBrandCheck(fixture, recording);
    expect(result.checks.verdicts).toBe(false);
    expect(result.failures.join(' ')).toContain('would see skipped');
  });

  it('output that breaks the schema', () => {
    const recording = clone();
    recording.output.variants[0].verdict = 'MAYBE';
    expect(evaluateBrandCheck(fixture, recording).checks.schema).toBe(false);
  });
});
