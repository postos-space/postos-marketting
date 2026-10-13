import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { FakeClock, CLOCK } from '../../src/common/clock/clock.js';
import { META_GRAPH_CLIENT } from '../../src/clients/meta/meta-graph.client.js';
import { IMAGE_GENERATION_PROVIDER } from '../../src/image/interfaces/image-provider.interface.js';
import { MarketingBrandService } from '../../src/marketing-loop/services/marketing-brand.service.js';
import { MarketingLoopTools } from '../../src/marketing-loop/tools/marketing-loop.tools.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { JobDispatcher } from '../../src/queues/job-dispatcher.js';
import { QUEUE_PUBLISHER } from '../../src/queues/queue.publisher.js';
import { STORAGE_PROVIDER } from '../../src/storage/storage.interface.js';
import { zonedWeekdayTime } from '../support/fake-post-agent.js';
import { postingWindowSlots } from '../support/post-agent-rules.js';
import { connectPostAgent, startFakeDriver, type DraftView, type PostAgentDriver } from '../support/post-agent-driver.js';
import {
  FakeImageProvider,
  FakeMeta,
  FakeStorageProvider,
  RecordingPublisher,
  fakeMedia,
} from '../support/marketing-fakes.js';

/**
 * Marketing-loop E2E (build plan §9 "Cross-repo E2E", §11.2–11.3): the whole
 * Nest app on a real Postgres, the production PostosApiClient talking HTTP to
 * a post-agent, and fake Meta and LLM (AI_PROVIDER=mock, which also answers
 * the tagger and the brand check). The clock is simulated.
 *
 * By default post-agent is the contract fake in test/support. Set
 * E2E_POSTOS_CONTROL_URL to run the same flows against the real post-agent
 * started with its marketing E2E harness. Both sides' commands, the readiness
 * line and the /shutdown call: deploy/README.md, "Cross-repo E2E".
 *
 * E2E_DATABASE_URL is this repo's own disposable e2e database (its tables are
 * truncated below), never post-agent's DATABASE_URL.
 *
 *   docker compose up -d postgres
 *   E2E_DATABASE_URL=postgresql://postos:postos@localhost:5432/postos_e2e pnpm test:e2e
 */

const DATABASE_URL = process.env.E2E_DATABASE_URL;
const ROOT = join(import.meta.dirname, '../..');
const CONTROL_URL = process.env.E2E_POSTOS_CONTROL_URL;

if (!DATABASE_URL) {
  throw new Error('Set E2E_DATABASE_URL to a disposable Postgres database (its name must contain "e2e")');
}
if (!/e2e/i.test(new URL(DATABASE_URL).pathname)) {
  throw new Error(`Refusing to run: ${new URL(DATABASE_URL).pathname} does not look like an e2e database`);
}

describe('marketing loop E2E (Postgres + post-agent over HTTP)', () => {
  // A real post-agent checks proposed times against its own clock, so start from now.
  const clock = new FakeClock(CONTROL_URL ? new Date() : '2026-10-05T09:00:00.000Z');
  const publisher = new RecordingPublisher(clock);
  const meta = new FakeMeta();
  const images = new FakeImageProvider();
  let postAgent: PostAgentDriver;
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let dispatcher: JobDispatcher;

  beforeAll(async () => {
    const prismaCli = (args: string[]) =>
      execFileSync(join(ROOT, 'node_modules/.bin/prisma'), args, {
        cwd: ROOT,
        env: { ...process.env, DATABASE_URL },
        stdio: 'pipe',
      });
    prismaCli(['migrate', 'deploy']);
    // schema.prisma declares models (conversations, messages, agent_runs, posts…)
    // that no migration creates; sync them into this disposable database only.
    prismaCli(['db', 'push']);

    postAgent = CONTROL_URL ? await connectPostAgent(CONTROL_URL) : await startFakeDriver(clock);

    Object.assign(process.env, {
      NODE_ENV: 'test',
      DATABASE_URL,
      DATABASE_POOL_MAX: '4',
      QUEUE_DRIVER: 'inline',
      AI_PROVIDER: 'mock',
      STORAGE_DRIVER: 'minio',
      R2_ENDPOINT: 'http://storage.invalid',
      R2_BUCKET: 'e2e',
      JWT_SECRET: 'e2e-only-secret-value-not-for-prod',
      POSTOS_API_BASE_URL: postAgent.baseUrl,
      POSTOS_API_KEY_SOURCE: 'env',
      POSTOS_API_KEY: postAgent.link.apiKey,
    });
    Logger.overrideLogger(['error']);

    // Imported only now: ConfigModule validates the environment on import.
    const { AppModule } = await import('../../src/app.module.js');
    moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CLOCK).useValue(clock)
      .overrideProvider(QUEUE_PUBLISHER).useValue(publisher)
      .overrideProvider(META_GRAPH_CLIENT).useValue(meta)
      .overrideProvider(IMAGE_GENERATION_PROVIDER).useValue(images)
      .overrideProvider(STORAGE_PROVIDER).useValue(new FakeStorageProvider())
      .compile();
    await moduleRef.init();

    prisma = moduleRef.get(PrismaService);
    dispatcher = moduleRef.get(JobDispatcher);
    await prisma.$executeRawUnsafe(`
      TRUNCATE TABLE "handoff_outbox", "post_briefs", "batch_plans", "analyzed_posts", "trend_signals",
        "competitor_media_snapshots", "suggested_competitors", "own_post_snapshots", "tag_cache",
        "competitor_handles", "seed_hashtags", "hashtag_budget_uses", "meta_call_reservations",
        "marketing_system_state", "agent_runs", "messages", "conversations", "memories",
        "creative_performances", "generated_assets", "contents", "analytics_events", "brands", "users"
      CASCADE`);
  }, 120_000);

  afterAll(async () => {
    await moduleRef?.close();
    await postAgent?.close();
  });

  /** Delivers due queued jobs through the real dispatcher, like the SQS consumer. */
  async function drain(limit = 60): Promise<unknown[]> {
    const errors: unknown[] = [];
    for (let i = 0; i < limit; i++) {
      const job = publisher.takeNextDue();
      if (!job) break;
      try {
        await dispatcher.dispatch(job.queue, job.payload, 1, 3);
      } catch (error) {
        errors.push(error);
      }
    }
    return errors;
  }

  async function seedBrand() {
    const owner = await prisma.user.create({
      data: { email: `${randomUUID()}@e2e.test`, passwordHash: 'x', name: 'Owner' },
    });
    const brand = await prisma.brand.create({
      data: {
        ownerId: owner.id,
        name: 'Northwind Coffee',
        slug: `northwind-${randomUUID().slice(0, 8)}`,
        description: 'Small-batch coffee roaster',
        targetAudience: 'home baristas',
        postosWorkspaceId: postAgent.link.workspaceId,
        postosClientId: postAgent.link.clientId,
        currentPillarSet: ['brewing tips', 'origin stories', 'behind the roastery'],
      },
    });
    await prisma.competitorHandle.create({
      data: { brandId: brand.id, username: 'rival.roasters', validatedAt: clock.now() },
    });
    await prisma.seedHashtag.create({ data: { brandId: brand.id, tag: 'homebrew' } });
    meta.competitors.set('rival.roasters', {
      username: 'rival.roasters',
      followersCount: 5000,
      media: fakeMedia(25, { prefix: 'rival.roasters', now: clock.now() }),
    });
    meta.hashtags.set('homebrew', { id: 'h-homebrew', media: fakeMedia(30, { prefix: '#homebrew', now: clock.now() }) });
    const conversation = await prisma.conversation.create({
      data: { brandId: brand.id, userId: owner.id, title: 'Chat' },
    });
    return { owner, brand, conversation };
  }

  const marketingMessages = (conversationId: string, kind: string) =>
    prisma.message.findMany({
      where: { conversationId, content: { path: ['marketing', 'kind'], equals: kind } },
    });

  /**
   * The draft carries a proposed time inside the posting windows of every platform it goes to, in
   * the client's timezone. The mock Strategist gives no time, so the loop sent proposeSchedule and
   * post-agent picked the slot. A real post-agent picks it from its own clock, not the simulated
   * one, so this checks the window, not the date.
   */
  function expectProposedTime(draft: DraftView): void {
    expect(draft.scheduledAt).toEqual(expect.any(String));
    const local = zonedWeekdayTime(new Date(draft.scheduledAt!), postAgent.timezone);
    for (const { platform } of draft.variants) expect(postingWindowSlots(platform)).toContain(local);
  }

  it('a published post → (clock +24h) → exactly one AWAITING_APPROVAL draft with an image, and "create more?"', async () => {
    const { brand, conversation } = await seedBrand();
    await postAgent.publishUserPost({ text: 'Three brewing tips we wish we knew sooner. Which one do you use?', publishedAt: clock.now() });

    // Too early: 23 hours on, by the publishedAt post-agent reports, the hourly watch leaves the post alone.
    clock.advanceHours(23);
    await dispatcher.dispatch('marketing', { type: 'MARKETING_WATCH' }, 1, 3);
    expect(await drain()).toEqual([]);
    expect(await prisma.analyzedPost.count({ where: { brandId: brand.id } })).toBe(0);
    expect(await postAgent.draftsAwaitingApproval()).toHaveLength(0);

    clock.advanceHours(2);
    await dispatcher.dispatch('marketing', { type: 'MARKETING_WATCH' }, 1, 3);
    expect(await drain()).toEqual([]);

    const drafts = await postAgent.draftsAwaitingApproval();
    expect(drafts).toHaveLength(1);
    // Scout v2: the gate's brand check reached post-agent under its new name.
    expect(drafts[0].brandCheck).toBe('passed');
    expect(drafts[0].variants[0].mediaIds).toHaveLength(1);
    expect(await postAgent.mediaStatus(drafts[0].variants[0].mediaIds[0])).toBe('READY');
    // BUILD_PLAN §11.2: one next-post draft with an image and a proposed time.
    expectProposedTime(drafts[0]);

    const brief = await prisma.postBrief.findUniqueOrThrow({ where: { id: drafts[0].idempotencyKey! } });
    expect(brief).toMatchObject({ brandId: brand.id, status: 'HANDED_OFF', kind: 'NEXT_POST' });
    const outbox = await prisma.handoffOutbox.findUniqueOrThrow({ where: { briefId: brief.id } });
    expect(outbox.sentAt).not.toBeNull();
    const asks = await marketingMessages(conversation.id, 'next_post_ready');
    expect(asks).toHaveLength(1);
    expect((asks[0].content as { text?: string }).text).toContain('Want me to create and schedule more? How many?');

    // Scout v2: the published post's 24-hour value, recorded by the watch before the next post.
    const ownAt24h = await prisma.ownPostSnapshot.findMany({ where: { brandId: brand.id } });
    expect(ownAt24h).toHaveLength(1);
    expect(ownAt24h[0]).toMatchObject({ mediaFamily: 'IMAGE', ageHours: 25 });
    expect(ownAt24h[0].engagement).toBeGreaterThan(0);

    // A second hourly watch creates nothing new while the draft waits for approval.
    clock.advanceHours(1);
    await dispatcher.dispatch('marketing', { type: 'MARKETING_WATCH' }, 1, 3);
    expect(await drain()).toEqual([]);
    expect(await postAgent.draftsAwaitingApproval()).toHaveLength(1);
    expect(await prisma.ownPostSnapshot.count({ where: { brandId: brand.id } })).toBe(1);

    // The user approves it and it goes out; a week later the refresh measures it.
    await postAgent.approveAndPublish(drafts[0].postId, clock.now());
    clock.advanceHours(24 * 7);
    await dispatcher.dispatch('marketing', { type: 'MARKETING_REFRESH', brandId: brand.id }, 1, 3);
    expect(await drain()).toEqual([]);
    const measured = await prisma.creativePerformance.findMany({ where: { contentId: brief.contentId! } });
    expect(measured).toHaveLength(1);
    expect(await prisma.memory.count({ where: { brandId: brand.id, kind: 'PERFORMANCE_INSIGHT' } })).toBeGreaterThan(0);
    expect(await postAgent.draftsAwaitingApproval()).toHaveLength(0);

    const runs = await prisma.agentRun.findMany({
      where: { brandId: brand.id },
      select: { agentType: true, status: true, error: true },
    });
    expect(new Set(runs.map((run) => run.agentType))).toEqual(
      new Set([
        'marketing.scout',
        'marketing.analyst',
        'marketing.strategist',
        'marketing.writer',
        'marketing.gate',
        'marketing.handoff',
        'marketing.feedback',
      ]),
    );
    // A failed Analyst or Scout still lets the loop draft (degraded), so the agent types alone would not show it.
    expect(runs.filter((run) => run.status !== 'SUCCEEDED')).toEqual([]);
    // Scout v2, hashtags off by default: competitor posts at 2× or more of their account's mature
    // median only (fakeMedia's three viral posts), each tagged once (tag cache), no Hashtag Search.
    const signals = await prisma.trendSignal.findMany({ where: { brandId: brand.id } });
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((signal) => signal.source === 'COMPETITOR' && signal.outlierScore >= 2)).toBe(true);
    expect(signals.every((signal) => signal.relevance !== null)).toBe(true);
    expect(meta.calls.some((call) => call.startsWith('search:') || call.startsWith('top:'))).toBe(false);
    expect(await prisma.tagCache.count({ where: { brandId: brand.id } })).toBeGreaterThan(0);

    // One snapshot per fetched competitor media per fresh Scout run (next post, weekly refresh);
    // removing the competitor deletes its snapshots and signals at once (database cascade).
    const handle = await prisma.competitorHandle.findFirstOrThrow({ where: { brandId: brand.id } });
    expect(await prisma.competitorMediaSnapshot.count({ where: { competitorHandleId: handle.id } })).toBe(50);
    await moduleRef.get(MarketingBrandService).removeCompetitor(brand.id, handle.id);
    expect(await prisma.competitorMediaSnapshot.count({ where: { brandId: brand.id } })).toBe(0);
    expect(await prisma.trendSignal.count({ where: { brandId: brand.id } })).toBe(0);
  }, 120_000);

  it('a batch of 3 → plan approved → 3 drafts; retrying every SQS message creates no duplicates', async () => {
    const { owner, brand, conversation } = await seedBrand();
    const earlier = await postAgent.draftsAwaitingApproval();
    const before = earlier.length;
    const tools = moduleRef.get(MarketingLoopTools).create({
      brandId: brand.id,
      userId: owner.id,
      conversationId: conversation.id,
    });

    await (tools.request_batch as any).execute({ count: 3 });
    expect(await drain()).toEqual([]);
    const plan = await prisma.batchPlan.findFirstOrThrow({ where: { brandId: brand.id } });
    expect(plan.status).toBe('AWAITING_APPROVAL');
    expect(await marketingMessages(conversation.id, 'batch_plan')).toHaveLength(1);

    const approved: any = await (tools.approve_plan as any).execute({});
    expect(approved.success).toBe(true);
    expect(await drain()).toEqual([]);
    expect((await postAgent.draftsAwaitingApproval()).length - before).toBe(3);

    for (const job of publisher.published.filter((entry) => entry.payload?.brandId === brand.id)) {
      await dispatcher.dispatch(job.queue, job.payload, 2, 3);
    }
    expect(await drain()).toEqual([]);

    expect((await postAgent.draftsAwaitingApproval()).length - before).toBe(3);
    expect(await prisma.batchPlan.count({ where: { brandId: brand.id } })).toBe(1);
    expect(await prisma.postBrief.count({ where: { brandId: brand.id } })).toBe(3);
    const reports = await marketingMessages(conversation.id, 'delivery_report');
    expect(reports).toHaveLength(1);
    expect(reports[0].content).toMatchObject({
      text: expect.stringContaining('Delivered 3 of 3 posts to PostOS for your approval.'),
      marketing: { planId: plan.id, delivered: 3, total: 3 },
    });

    // Each brief is HANDED_OFF to its own new draft, which carries the brief id as idempotency key and external ref.
    const briefs = await prisma.postBrief.findMany({ where: { brandId: brand.id }, orderBy: { id: 'asc' } });
    expect(briefs.map((brief) => brief.status)).toEqual(['HANDED_OFF', 'HANDED_OFF', 'HANDED_OFF']);
    const earlierIds = new Set(earlier.map((draft) => draft.postId));
    const byKey = (a: { key: string | null }, b: { key: string | null }) => String(a.key).localeCompare(String(b.key));
    const drafts = (await postAgent.draftsAwaitingApproval()).filter((draft) => !earlierIds.has(draft.postId));
    expect(
      drafts.map((draft) => ({ key: draft.idempotencyKey, ref: draft.externalRef, postId: draft.postId })).sort(byKey),
    ).toEqual(briefs.map((brief) => ({ key: brief.id, ref: brief.id, postId: brief.postosPostId })).sort(byKey));
    // Each batch draft has a proposed time too (no Strategist time: post-agent proposes one),
    // and carries the gate's brand check on the wire.
    for (const draft of drafts) expectProposedTime(draft);
    expect(drafts.map((draft) => draft.brandCheck)).toEqual(['passed', 'passed', 'passed']);

    // The crash the idempotency key is for: post-agent stored the draft, then the worker died before
    // the brief was marked HANDED_OFF, so SQS redelivers its MARKETING_HANDOFF and this time the retry
    // reaches post-agent. Put one brief back where that crash leaves it in this disposable database
    // (GATED, no post id; its image upload and outbox stamp came before the POST), then redeliver.
    const [crashed] = briefs;
    await prisma.postBrief.update({
      where: { id: crashed.id },
      data: { status: 'GATED', postosPostId: null, handedOffAt: null },
    });
    const redelivered = publisher.published.find(
      (entry) => entry.payload?.type === 'MARKETING_HANDOFF' && entry.payload.briefId === crashed.id,
    )!;
    await expect(dispatcher.dispatch(redelivered.queue, redelivered.payload, 2, 3)).resolves.toBe('handed_off');
    expect(await drain()).toEqual([]);

    // post-agent answered 200 with the post the key already stored (created: false): no new post.
    const handoffs = await prisma.agentRun.findMany({
      where: { brandId: brand.id, agentType: 'marketing.handoff', input: { path: ['briefId'], equals: crashed.id } },
      select: { input: true, output: true },
    });
    expect(
      handoffs
        .map((run) => ({
          attempt: (run.input as { attempt?: number }).attempt,
          created: (run.output as { created?: boolean } | null)?.created,
          postId: (run.output as { postId?: string } | null)?.postId,
        }))
        .sort((a, b) => (a.attempt ?? 0) - (b.attempt ?? 0)),
    ).toEqual([
      { attempt: 1, created: true, postId: crashed.postosPostId },
      { attempt: 2, created: false, postId: crashed.postosPostId },
    ]);
    expect(await prisma.postBrief.findUniqueOrThrow({ where: { id: crashed.id } })).toMatchObject({
      status: 'HANDED_OFF',
      postosPostId: crashed.postosPostId,
    });
    expect((await postAgent.draftsAwaitingApproval()).length - before).toBe(3);
    expect(await marketingMessages(conversation.id, 'delivery_report')).toHaveLength(1);

    const runs = await prisma.agentRun.findMany({
      where: { brandId: brand.id },
      select: { agentType: true, status: true, error: true },
    });
    expect(new Set(runs.map((run) => run.agentType))).toEqual(
      new Set([
        'marketing.scout',
        'marketing.analyst',
        'marketing.strategist',
        'marketing.writer',
        'marketing.gate',
        'marketing.handoff',
      ]),
    );
    expect(runs.filter((run) => run.status !== 'SUCCEEDED')).toEqual([]);
  }, 120_000);
});
