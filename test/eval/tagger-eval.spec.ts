import { CTA_TYPES, FORMATS, HOOK_TYPES } from '../../src/marketing-loop/labels.js';
import {
  evaluateTagger,
  loadTaggerFixtures,
  loadTaggerRecording,
  taggerPrompts,
  type Recorded,
} from './scout-eval-harness.js';

/**
 * Replays the recorded tagging + relevance answers (AI_TAGGING_MODEL) through
 * PostTaggerService. Runs in CI with no model; `pnpm eval:live` re-records.
 */

const fixtures = loadTaggerFixtures();
const posts = fixtures.flatMap((fixture) => fixture.posts);

describe('tagger eval (recorded outputs)', () => {
  it('covers every label value of every dimension, each brand pillar and "other"', () => {
    const seen = (label: 'format' | 'hook_type' | 'cta_type') => new Set(posts.map((post) => post.expect[label]));
    for (const value of FORMATS) expect(seen('format')).toContain(value);
    for (const value of HOOK_TYPES) expect(seen('hook_type')).toContain(value);
    for (const value of CTA_TYPES) expect(seen('cta_type')).toContain(value);
    for (const fixture of fixtures) {
      const pillars = new Set(fixture.posts.map((post) => post.expect.topic_pillar));
      for (const pillar of [...fixture.brand.pillars, 'other']) expect(pillars).toContain(pillar);
    }
  });

  it('has at least 2 on-topic, 2 off-topic and 1 short caption, each fixture with a recording', () => {
    const count = (band: string) => posts.filter((post) => post.expect.relevance === band).length;
    expect(count('on_topic')).toBeGreaterThanOrEqual(2);
    expect(count('off_topic')).toBeGreaterThanOrEqual(2);
    expect(count('short')).toBeGreaterThanOrEqual(1);
    for (const fixture of fixtures) expect(() => loadTaggerRecording(fixture.id)).not.toThrow();
  });

  it.each(fixtures.map((fixture) => [fixture.id, fixture] as const))('%s passes every check', async (_id, fixture) => {
    const result = await evaluateTagger(fixture, loadTaggerRecording(fixture.id));
    expect(result.failures).toEqual([]);
    expect(result.pass).toBe(true);
  });

  it.each(fixtures.map((fixture) => [fixture.id, fixture] as const))(
    '%s sends every caption but the short ones, and the brand pillars',
    (_id, fixture) => {
      const { prompt } = taggerPrompts(fixture);
      for (const post of fixture.posts) {
        if (post.expect.relevance === 'short') expect(prompt).not.toContain(post.text);
        else expect(prompt).toContain(post.text);
      }
      for (const pillar of fixture.brand.pillars) expect(prompt).toContain(`- ${pillar}\n`);
    },
  );
});

describe('the tagger eval checks catch what they claim to', () => {
  const fixture = fixtures[0];
  const clone = () => JSON.parse(JSON.stringify(loadTaggerRecording(fixture.id))) as Recorded<{ items: Array<Record<string, unknown>> }>;

  it('a wrong label', async () => {
    const recording = clone();
    recording.output.items[0].hook_type = 'offer';
    expect((await evaluateTagger(fixture, recording)).checks.labels).toBe(false);
  });

  it('an off-topic post scored as relevant', async () => {
    const recording = clone();
    const offTopic = recording.output.items.find((item) => item.topic_pillar === 'other')!;
    offTopic.relevance = 0.7;
    expect((await evaluateTagger(fixture, recording)).checks.relevance).toBe(false);
  });

  it('an item that is invalid (a pillar the brand does not have)', async () => {
    const recording = clone();
    recording.output.items[1].topic_pillar = 'celebrity gossip';
    expect((await evaluateTagger(fixture, recording)).checks.schema).toBe(false);
  });

  it('output that breaks the schema', async () => {
    const recording = clone();
    recording.output.items[0].format = 'podcast';
    expect((await evaluateTagger(fixture, recording)).checks.schema).toBe(false);
  });
});
