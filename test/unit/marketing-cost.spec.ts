import { mockWriterFixture } from '../../src/ai/providers/mock-marketing.fixtures.js';
import {
  BRAND_CHECK_SCHEMA_NAME,
  TAGGER_SCHEMA_NAME,
  WRITER_SCHEMA_NAME,
} from '../../src/marketing-loop/marketing.schemas.js';
import { createMarketingHarness, TAGGING_MODEL } from '../support/marketing-harness.js';
import { fakeMedia } from '../support/marketing-fakes.js';

/**
 * Scout v2 §5 "Cost", read off AgentRun tokens the way production records
 * them. FakeAi sizes usage from the real prompts and answers (about 4
 * characters a token), so these numbers move when the prompts do.
 */

/** Claude Haiku 4.5, $ per million tokens (input, output). */
const HAIKU_4_5 = { input: 1, output: 5 };
const dollars = (run: { inputTokens?: number | null; outputTokens?: number | null }) =>
  ((run.inputTokens ?? 0) * HAIKU_4_5.input + (run.outputTokens ?? 0) * HAIKU_4_5.output) / 1_000_000;

const FILLER =
  ' We roasted this batch twice to get the sweetness right, and the notes we took along the way are below: grind, water, ratio and the timer we keep by the kettle.';

describe('cost per run on AI_TAGGING_MODEL', () => {
  it('Scout tagging stays under $0.05 for a full run: 30 competitors, every outlier caption at the 1000-character clip', async () => {
    const h = createMarketingHarness();
    const competitors = Array.from({ length: 30 }, (_, i) => `rival.${i}`);
    const { brand } = h.seedBrand({ competitors, hashtags: [] });
    for (const username of competitors) {
      const media = fakeMedia(25, { prefix: username, now: h.clock.now() }).map((item) => ({
        ...item,
        caption: (item.caption + FILLER.repeat(10)).slice(0, 1200),
      }));
      h.meta.competitors.set(username, { username, followersCount: 8000, media });
    }

    const { scout } = await h.services.stage1.run(await h.services.brands.load(brand.id));

    expect(scout.status).toBe('ok');
    const run = h.db.table('agentRun').find((row) => row.agentType === 'marketing.scout')!;
    expect(run).toMatchObject({ status: 'SUCCEEDED', model: TAGGING_MODEL });
    // 3 outliers per account: 90 captions in 4 batches.
    expect(h.ai.callsFor(TAGGER_SCHEMA_NAME)).toHaveLength(4);
    expect(dollars(run)).toBeGreaterThan(0);
    expect(dollars(run)).toBeLessThan(0.05);
  });

  it('a daily rerun on the same posts costs nothing: the tag cache answers', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand({ competitors: ['rival.roasters'], hashtags: [] });
    await h.services.stage1.run(await h.services.brands.load(brand.id));
    h.clock.advanceHours(24 * 8);

    await h.services.stage1.run(await h.services.brands.load(brand.id));

    const scouts = h.db.table('agentRun').filter((row) => row.agentType === 'marketing.scout');
    expect(scouts).toHaveLength(2);
    expect(scouts[1]).toMatchObject({ status: 'SUCCEEDED', inputTokens: null, outputTokens: null });
  });

  it('the brand check stays under $0.005 per draft, even with three variants near their caption limits', async () => {
    const h = createMarketingHarness({
      accounts: [
        { platform: 'INSTAGRAM', accountName: 'Brand IG' },
        { platform: 'LINKEDIN', accountName: 'Brand LI' },
        { platform: 'X', accountName: 'Brand X' },
      ],
    });
    const { brand } = h.seedBrand({ bannedWords: ['cheap', 'best in the world'] });
    const limits: Record<string, number> = { INSTAGRAM: 2000, LINKEDIN: 2800, X: 270 };
    h.ai.handlers[WRITER_SCHEMA_NAME] = ({ prompt }) => {
      const output = mockWriterFixture(prompt) as { variants: Array<{ platform: string; text: string; hashtags: string[] }> };
      for (const variant of output.variants) {
        variant.text = `${variant.text}${FILLER.repeat(40)}`.slice(0, limits[variant.platform]).trimEnd();
        variant.hashtags = [];
      }
      return output;
    };
    const row = h.db.insert('postBrief', {
      brandId: brand.id,
      kind: 'BATCH',
      status: 'PLANNED',
      brief: {
        pillar: 'brewing tips',
        format: 'text',
        hook_type: 'question',
        cta_type: 'comment',
        angle: 'Why grind size matters more than the beans you buy',
        platforms: ['INSTAGRAM', 'LINKEDIN', 'X'],
        suggestedLocalTime: null,
      },
      platforms: ['INSTAGRAM', 'LINKEDIN', 'X'],
      pillarSetVersion: 1,
    });

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] });

    expect(h.db.table('postBrief').find((candidate) => candidate.id === row.id)?.status).toBe('GATED');
    expect(h.ai.callsFor(BRAND_CHECK_SCHEMA_NAME)).toHaveLength(1);
    const gate = h.db.table('agentRun').find((run) => run.agentType === 'marketing.gate')!;
    expect(gate.model).toBe(TAGGING_MODEL);
    expect(dollars(gate)).toBeGreaterThan(0);
    expect(dollars(gate)).toBeLessThan(0.005);
  });
});
