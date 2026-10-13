import { randomUUID } from 'node:crypto';
import { createMarketingHarness } from '../support/marketing-harness.js';

/**
 * The two flows the build plan's acceptance names (§11.2, §11.3), run
 * in-process on fakes: a published post becomes exactly one next-post draft
 * 24 hours later, and a batch of 3 becomes 3 drafts with no duplicates on
 * retry. The cross-repo version of these runs in test/e2e against post-agent.
 */

describe('per-post loop', () => {
  it('turns a published post into one AWAITING_APPROVAL draft with an image 24h later, then asks "create more?"', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    h.postAgent.publishUserPost({
      text: 'Three brewing tips we wish we knew sooner. Which one do you use?',
      publishedAt: h.clock.now(),
    });

    // Too early: the hourly watch skips a post under 24 hours old.
    await h.run({ type: 'MARKETING_WATCH' });
    await h.drain();
    expect(h.postAgent.draftsAwaitingApproval()).toHaveLength(0);

    h.clock.advanceHours(25);
    await h.run({ type: 'MARKETING_WATCH' });
    const { errors } = await h.drain();
    expect(errors).toEqual([]);

    const drafts = h.postAgent.draftsAwaitingApproval();
    expect(drafts).toHaveLength(1);
    const [draft] = drafts;
    expect(draft.source).toBe('MARKETING_AGENT');
    expect(draft.variants[0].platform).toBe('INSTAGRAM');
    expect(draft.variants[0].mediaIds).toHaveLength(1);
    expect(h.postAgent.media.get(draft.variants[0].mediaIds[0])?.status).toBe('READY');
    expect(draft.brandCheck).toBe('passed');
    expect(draft.originality).toBe('checked');

    const brief = h.db.table('postBrief').find((row) => row.id === draft.idempotencyKey)!;
    expect(brief.status).toBe('HANDED_OFF');
    expect(brief.kind).toBe('NEXT_POST');
    expect(draft.externalRef).toBe(brief.id);

    const asks = h.messages(brand.id).filter((message) => message.marketing?.kind === 'next_post_ready');
    expect(asks).toHaveLength(1);
    expect(asks[0].text).toContain('Want me to create and schedule more? How many?');

    // A second watch an hour later creates nothing new: the post is analysed,
    // and the next post is still waiting for approval.
    h.clock.advanceHours(1);
    await h.run({ type: 'MARKETING_WATCH' });
    await h.drain();
    expect(h.postAgent.draftsAwaitingApproval()).toHaveLength(1);

    // Every stage left an AgentRun behind.
    const agentTypes = new Set(h.db.table('agentRun').map((run) => run.agentType));
    for (const type of ['marketing.scout', 'marketing.analyst', 'marketing.strategist', 'marketing.writer', 'marketing.gate']) {
      expect(agentTypes.has(type)).toBe(true);
    }
  });
});

describe('per-post loop on Instagram and LinkedIn', () => {
  it('a cross-posted post becomes one draft for both, with the image on the Instagram variant only', async () => {
    const h = createMarketingHarness({
      accounts: [
        { platform: 'INSTAGRAM', accountName: 'Brand IG' },
        { platform: 'LINKEDIN', accountName: 'Brand LI' },
      ],
    });
    h.seedBrand();
    const linkedin = h.postAgent.accounts.find((account) => account.platform === 'LINKEDIN')!;
    const post = h.postAgent.publishUserPost({ text: 'Three brewing tips. Which one do you use?', publishedAt: h.clock.now() });
    post.variants.push({ ...post.variants[0], variantId: randomUUID(), platform: 'LINKEDIN', socialAccountId: linkedin.id });

    h.clock.advanceHours(25);
    await h.run({ type: 'MARKETING_WATCH' });
    const { errors } = await h.drain();
    expect(errors).toEqual([]);

    const drafts = h.postAgent.draftsAwaitingApproval();
    expect(drafts).toHaveLength(1);
    // LinkedIn takes no media in post-agent (MEDIA_NOT_SUPPORTED), so it goes out as text.
    expect(Object.fromEntries(drafts[0].variants.map((variant) => [variant.platform, variant.mediaIds.length]))).toEqual({
      INSTAGRAM: 1,
      LINKEDIN: 0,
    });
    const brief = h.db.table('postBrief').find((row) => row.id === drafts[0].idempotencyKey)!;
    expect(brief).toMatchObject({ status: 'HANDED_OFF', revisionsUsed: 0 });
  });
});

describe('batch on request', () => {
  it('plans 3 posts, writes them on approval, and a retried message creates no duplicates', async () => {
    const h = createMarketingHarness();
    const { brand, owner, conversation } = h.seedBrand();
    const tools = h.services.tools.create({ brandId: brand.id, userId: owner.id, conversationId: conversation.id });

    const requested: any = await (tools.request_batch as any).execute({ count: 3 });
    expect(requested.success).toBe(true);
    await h.drain();

    const plan = h.db.table('batchPlan')[0];
    expect(plan.status).toBe('AWAITING_APPROVAL');
    expect(plan.plan.briefs).toHaveLength(3);
    expect(h.messages(brand.id).some((message) => message.marketing?.kind === 'batch_plan')).toBe(true);
    // Nothing is written before approval.
    expect(h.db.table('postBrief')).toHaveLength(0);

    const approved: any = await (tools.approve_plan as any).execute({});
    expect(approved.success).toBe(true);
    const { errors } = await h.drain();
    expect(errors).toEqual([]);

    expect(h.postAgent.draftsAwaitingApproval()).toHaveLength(3);
    const report = h.messages(brand.id).find((message) => message.marketing?.kind === 'delivery_report');
    expect(report?.text).toContain('Delivered 3 of 3');

    // SQS redelivers every message once more: nothing new appears.
    for (const job of [...h.publisher.published]) {
      if (job.payload?.type === 'MARKETING_BATCH_PLAN' || job.payload?.type === 'MARKETING_WRITE' || job.payload?.type === 'MARKETING_HANDOFF') {
        await h.run(job.payload);
      }
    }
    await h.drain();
    expect(h.postAgent.draftsAwaitingApproval()).toHaveLength(3);
    expect(h.db.table('batchPlan')).toHaveLength(1);
    expect(h.db.table('postBrief')).toHaveLength(3);
    expect(h.messages(brand.id).filter((message) => message.marketing?.kind === 'delivery_report')).toHaveLength(1);
  });
});
