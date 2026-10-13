import { mockBrandCheckFixture } from '../../src/ai/providers/mock-marketing.fixtures.js';
import { ProviderResponseError, UpstreamTimeoutError } from '../../src/common/errors/app.errors.js';
import { BRAND_CHECK_SCHEMA_NAME } from '../../src/marketing-loop/marketing.schemas.js';
import { BRAND_CHECK_SYSTEM_PROMPT } from '../../src/marketing-loop/prompts/brand-check.prompt.js';
import { createMarketingHarness, TAGGING_MODEL, type MarketingHarness } from '../support/marketing-harness.js';

/** Scout v2 §4 Step 5: the gate's brand check on AI_TAGGING_MODEL. */

const SPEC = {
  pillar: 'brewing tips',
  format: 'single_image',
  hook_type: 'question',
  cta_type: 'comment',
  angle: 'Why grind size matters more than the beans you buy',
  platforms: ['INSTAGRAM', 'LINKEDIN'],
  suggestedLocalTime: null,
};

function setup() {
  const h = createMarketingHarness({
    accounts: [
      { platform: 'INSTAGRAM', accountName: 'Brand IG' },
      { platform: 'LINKEDIN', accountName: 'Brand LI' },
    ],
  });
  const { brand } = h.seedBrand({ bannedWords: ['cheap'] });
  h.db.table('brand').find((row) => row.id === brand.id)!.bannedTopics = ['politics'];
  const row = h.db.insert('postBrief', {
    brandId: brand.id,
    kind: 'BATCH',
    status: 'PLANNED',
    brief: SPEC,
    platforms: ['INSTAGRAM', 'LINKEDIN'],
    pillarSetVersion: 1,
  });
  const write = () => h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] });
  const brief = () => h.db.table('postBrief').find((candidate) => candidate.id === row.id)!;
  return { h, brand, write, brief };
}

/** Every variant gets `verdict`, except where `only` names the one platform that does. */
function answer(verdict: 'PASS' | 'REVISE' | 'REJECT', reason: string, only?: string) {
  return ({ prompt }: { prompt: string }) => ({
    variants: (mockBrandCheckFixture(prompt) as { variants: Array<{ platform: string }> }).variants.map((variant) =>
      !only || variant.platform === only
        ? { platform: variant.platform, verdict, reason }
        : { platform: variant.platform, verdict: 'PASS', reason: '' },
    ),
  });
}

const checks = (h: MarketingHarness) => h.ai.callsFor(BRAND_CHECK_SCHEMA_NAME);

describe('the brand check', () => {
  it('PASS: one structured call per draft on AI_TAGGING_MODEL, every variant in it; the brief is GATED as passed', async () => {
    const { h, write, brief } = setup();

    await write();

    expect(brief()).toMatchObject({ status: 'GATED', brandCheck: 'PASSED' });
    expect(checks(h)).toHaveLength(1);
    const [call] = checks(h);
    expect(call.model).toBe(TAGGING_MODEL);
    expect(call.system).toBe(BRAND_CHECK_SYSTEM_PROMPT);
    expect(call.prompt).toContain('<variant platform="INSTAGRAM">');
    expect(call.prompt).toContain('<variant platform="LINKEDIN">');
    expect(call.prompt).toContain('Banned topics: politics');
    expect(call.prompt).toContain('Banned words: cheap');
    expect(call.prompt).toContain('Hook type: question (Opens with a question addressed to the reader)');
    expect(call.prompt).toContain('Approved facts: No product facts are attached to this post.');
    // The gate's AgentRun names the model and carries its tokens.
    const gateRun = h.db.table('agentRun').find((run) => run.agentType === 'marketing.gate')!;
    expect(gateRun).toMatchObject({ status: 'SUCCEEDED', model: TAGGING_MODEL });
    expect(gateRun.inputTokens).toBeGreaterThan(0);
    expect(gateRun.output).toMatchObject({ brandCheck: 'PASS' });
  });

  it('REVISE: the reason, by platform, goes to the Writer for the one revision', async () => {
    const { h, write, brief } = setup();
    let call = 0;
    h.ai.handlers[BRAND_CHECK_SCHEMA_NAME] = (input) =>
      ++call === 1 ? answer('REVISE', 'soften the "twice as fast" claim', 'LINKEDIN')(input) : mockBrandCheckFixture(input.prompt);

    await write();

    expect(brief()).toMatchObject({ status: 'GATED', revisionsUsed: 1, brandCheck: 'PASSED' });
    const rewrite = h.ai.callsFor('postos_marketing_writer')[1];
    expect(rewrite.prompt).toContain('brand check: LINKEDIN: soften the "twice as fast" claim');
  });

  it('REJECT: the draft is dropped with no revision', async () => {
    const { h, write, brief } = setup();
    h.ai.handlers[BRAND_CHECK_SCHEMA_NAME] = answer('REJECT', 'takes a side on an election', 'INSTAGRAM');

    await write();

    expect(brief()).toMatchObject({ status: 'DROPPED', revisionsUsed: 0 });
    expect(brief().dropReason).toBe('Brand check rejected: INSTAGRAM: takes a side on an election');
    expect(h.ai.callsFor('postos_marketing_writer')).toHaveLength(1);
  });

  it('skipped, never passed, when the model is unavailable or its answer is unusable', async () => {
    for (const failure of [
      () => new UpstreamTimeoutError('anthropic'),
      () => new ProviderResponseError('anthropic', 'structured output did not match schema'),
      // An answer that leaves out a variant is no check at all.
      ({ prompt }: { prompt: string }) => ({
        variants: (mockBrandCheckFixture(prompt) as { variants: unknown[] }).variants.slice(0, 1),
      }),
    ]) {
      const { h, write, brief } = setup();
      h.ai.handlers[BRAND_CHECK_SCHEMA_NAME] = failure;

      await write();
      expect(brief()).toMatchObject({ status: 'GATED', brandCheck: 'SKIPPED' });

      await h.drain();
      const [draft] = h.postAgent.draftsAwaitingApproval();
      expect(draft.brandCheck).toBe('skipped');
    }
  });
});
