import { ConflictException } from '@nestjs/common';
import { STRATEGIST_SCHEMA_NAME } from '../../src/marketing-loop/marketing.schemas.js';
import { IllegalPlanTransitionError, nextPlanStatus } from '../../src/marketing-loop/batch-plan.pure.js';
import { applyPlanChanges } from '../../src/marketing-loop/tools/marketing-loop.tools.js';
import { createMarketingHarness, type MarketingHarness } from '../support/marketing-harness.js';

const DAY = 86_400_000;

async function planFor(h: MarketingHarness, count = 3) {
  const { brand, owner, conversation } = h.seedBrand();
  const tools = h.services.tools.create({ brandId: brand.id, userId: owner.id, conversationId: conversation.id });
  await (tools.request_batch as any).execute({ count });
  await h.drain();
  const plan = h.db.table('batchPlan').at(-1)!;
  return { brand, owner, conversation, tools, plan };
}

describe('BatchPlan lifecycle', () => {
  it('only exists when the user asks: the per-post loop never makes one', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    h.postAgent.publishUserPost({ text: 'Post', publishedAt: h.clock.now() });
    h.clock.advanceHours(25);
    await h.run({ type: 'MARKETING_WATCH', brandId: brand.id });
    await h.drain();

    expect(h.db.table('batchPlan')).toHaveLength(0);
    expect(h.postAgent.draftsAwaitingApproval()).toHaveLength(1);
  });

  it('shows the plan in chat with every post id, and writes nothing until approved', async () => {
    const h = createMarketingHarness();
    const { brand, plan } = await planFor(h);

    expect(plan.status).toBe('AWAITING_APPROVAL');
    expect(plan.expiresAt.getTime() - plan.createdAt.getTime()).toBe(7 * DAY);
    const message = h.messages(brand.id).find((entry) => entry.marketing?.kind === 'batch_plan')!;
    for (const brief of plan.plan.briefs) expect(message.text).toContain(brief.id);
    expect(h.db.table('postBrief')).toHaveLength(0);
    expect(h.publisher.ofType('MARKETING_WRITE')).toHaveLength(0);
  });

  it('approve creates PLANNED briefs and one MARKETING_WRITE; a second approve is refused', async () => {
    const h = createMarketingHarness();
    const { brand, plan } = await planFor(h);

    const { briefIds } = await h.services.plans.approve(brand.id);

    expect(briefIds).toEqual(plan.plan.briefs.map((brief: { id: string }) => brief.id));
    expect(h.db.table('postBrief').map((brief) => brief.status)).toEqual(['PLANNED', 'PLANNED', 'PLANNED']);
    expect(h.publisher.ofType('MARKETING_WRITE')).toHaveLength(1);
    expect(plan.status).toBe('APPROVED');
    await expect(h.services.plans.approve(brand.id, plan.id)).rejects.toBeInstanceOf(ConflictException);
  });

  it('edits are re-validated: a valid edit is stored, an invalid one comes back with reasons', async () => {
    const h = createMarketingHarness();
    const { tools, plan } = await planFor(h);
    const [first, second] = plan.plan.briefs;

    const good: any = await (tools.edit_plan as any).execute({
      changes: [{ briefId: first.id, angle: 'A new angle about water temperature' }, { briefId: second.id, remove: true }],
    });
    expect(good).toMatchObject({ success: true, posts: 2 });
    expect(plan.plan.briefs[0].angle).toBe('A new angle about water temperature');

    const bad: any = await (tools.edit_plan as any).execute({
      changes: [{ briefId: first.id, pillar: 'crypto', format: 'text' }],
    });
    expect(bad.success).toBe(false);
    expect(bad.reasons.join(' ')).toMatch(/pillar "crypto" is not in the pillar set/);
    expect(bad.reasons.join(' ')).toMatch(/"text" cannot be published on INSTAGRAM/);
    expect(plan.plan.briefs[0].pillar).not.toBe('crypto');

    const malformed: any = await (tools.edit_plan as any).execute({
      changes: [{ briefId: first.id, angle: '' }],
    });
    expect(malformed.success).toBe(false);
  });

  it('reject re-plans with the feedback, reusing Stage 1 under 24 hours; the third rejection closes it', async () => {
    const h = createMarketingHarness();
    const { brand, tools } = await planFor(h);
    const metaCalls = h.meta.calls.length;

    await (tools.reject_plan as any).execute({ feedback: 'More about origin stories, please' });
    await h.drain();
    const second = h.db.table('batchPlan').at(-1)!;
    expect(h.db.table('batchPlan')[0].status).toBe('REJECTED');
    expect(second).toMatchObject({ status: 'AWAITING_APPROVAL', rejectCount: 1 });
    expect(h.meta.calls.length).toBe(metaCalls); // Stage 1 reused, no new Meta reads
    expect(h.ai.callsFor(STRATEGIST_SCHEMA_NAME).at(-1)!.prompt).toContain('More about origin stories, please');

    await (tools.reject_plan as any).execute({ feedback: 'Still not it' });
    await h.drain();
    const third = h.db.table('batchPlan').at(-1)!;
    expect(third.rejectCount).toBe(2);

    const result: any = await (tools.reject_plan as any).execute({ feedback: 'No' });
    expect(result.closed).toBe(true);
    expect(third.status).toBe('CLOSED');
    expect(h.db.table('batchPlan')).toHaveLength(3);
    expect(h.messages(brand.id).some((message) => message.marketing?.kind === 'batch_plan_closed')).toBe(true);
  });

  it('re-runs Stage 1 when the rejected plan is more than 24 hours old', async () => {
    const h = createMarketingHarness();
    const { tools } = await planFor(h);
    h.clock.advance(DAY + 60_000);
    const stage1Runs = h.db.table('agentRun').filter((run) => run.agentType === 'marketing.scout').length;

    await (tools.reject_plan as any).execute({ feedback: 'Try again' });
    await h.drain();

    expect(h.db.table('agentRun').filter((run) => run.agentType === 'marketing.scout').length).toBe(stage1Runs + 1);
  });

  it('expires after 7 days, and an expired plan cannot be approved', async () => {
    const h = createMarketingHarness();
    const { brand, plan } = await planFor(h);
    h.clock.advance(7 * DAY);

    await expect(h.services.plans.approve(brand.id, plan.id)).rejects.toThrow(/expired/);
    expect(plan.status).toBe('EXPIRED');
  });

  it('a new plan supersedes the open one: one open plan per brand', async () => {
    const h = createMarketingHarness();
    const { tools } = await planFor(h);

    await (tools.request_batch as any).execute({ count: 2 });
    await h.drain();

    expect(h.db.table('batchPlan').map((plan) => plan.status)).toEqual(['SUPERSEDED', 'AWAITING_APPROVAL']);
  });

  it('a redelivered MARKETING_BATCH_PLAN finds its plan instead of making a second one', async () => {
    const h = createMarketingHarness();
    const { brand } = await planFor(h);
    const job = h.publisher.ofType('MARKETING_BATCH_PLAN')[0].payload;

    await h.run(job);

    expect(h.db.table('batchPlan')).toHaveLength(1);
    expect(h.messages(brand.id).filter((message) => message.marketing?.kind === 'batch_plan')).toHaveLength(1);
  });

  it('per-post image choice: set before approval, carried onto the brief, which then waits for the file', async () => {
    const h = createMarketingHarness();
    const { brand, tools, plan } = await planFor(h, 2);
    const [own] = plan.plan.briefs;

    const set: any = await (tools.set_image_source as any).execute({ briefId: own.id, imageSource: 'USER_UPLOAD' });
    expect(set.success).toBe(true);
    expect(plan.plan.briefs[0].imageSource).toBe('USER_UPLOAD');

    await h.services.plans.approve(brand.id);
    await h.drain();

    const briefs = h.db.table('postBrief');
    expect(briefs.find((brief) => brief.id === own.id)).toMatchObject({ imageSource: 'USER_UPLOAD', status: 'AWAITING_IMAGE' });
    expect(briefs.find((brief) => brief.id !== own.id)?.status).toBe('HANDED_OFF');
    // The report waits for the user's image.
    expect(h.messages(brand.id).some((message) => message.marketing?.kind === 'delivery_report')).toBe(false);
  });

  it('the plan state machine only moves out of AWAITING_APPROVAL', () => {
    expect(nextPlanStatus('AWAITING_APPROVAL', 'REJECT', 0)).toBe('REJECTED');
    expect(nextPlanStatus('AWAITING_APPROVAL', 'REJECT', 2)).toBe('CLOSED');
    expect(nextPlanStatus('AWAITING_APPROVAL', 'SUPERSEDE')).toBe('SUPERSEDED');
    expect(() => nextPlanStatus('APPROVED', 'REJECT')).toThrow(IllegalPlanTransitionError);
    expect(() => nextPlanStatus('EXPIRED', 'APPROVE')).toThrow(IllegalPlanTransitionError);
  });

  it('applyPlanChanges refuses ids that are not in the plan', () => {
    expect(() =>
      applyPlanChanges({ rationale: '', pillarMix: [], formatMix: [], briefs: [] }, [
        { briefId: '00000000-0000-4000-8000-000000000000', remove: true },
      ]),
    ).toThrow(/No post with id/);
  });
});
