import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { AiService } from '../../src/ai/ai.service.js';
import { PromptContextBuilder } from '../../src/agents/prompt-context.builder.js';
import { AnalyticsService } from '../../src/analytics/analytics.service.js';
import { CreativePerformanceService } from '../../src/analytics/creative-performance.service.js';
import { GeneratedAssetService } from '../../src/assets/generated-asset.service.js';
import { HashtagBudgetService, MetaCallThrottle } from '../../src/clients/meta/meta-budget.service.js';
import type { PostosApi } from '../../src/clients/postos/postos-api.client.js';
import { FakeClock } from '../../src/common/clock/clock.js';
import { ImageGenerationService } from '../../src/image/image-generation.service.js';
import { ImageRendererService } from '../../src/image/image-renderer.service.js';
import { LayoutComposerService } from '../../src/image/layout-composer.service.js';
import { GateService } from '../../src/marketing-loop/agents/gate.service.js';
import { HandoffService } from '../../src/marketing-loop/agents/handoff.service.js';
import { PerformanceAnalystService } from '../../src/marketing-loop/agents/performance-analyst.service.js';
import { PostTaggerService } from '../../src/marketing-loop/agents/post-tagger.service.js';
import { StrategistAgent } from '../../src/marketing-loop/agents/strategist.agent.js';
import { TrendScoutService } from '../../src/marketing-loop/agents/trend-scout.service.js';
import { WriterAgent } from '../../src/marketing-loop/agents/writer.agent.js';
import { BriefImageUploadService } from '../../src/marketing-loop/image/brief-image-upload.service.js';
import { MarketingImageService } from '../../src/marketing-loop/image/marketing-image.service.js';
import { BatchPlanJob } from '../../src/marketing-loop/jobs/batch-plan.job.js';
import { RefreshJob, RetentionJob, TokenCheckJob } from '../../src/marketing-loop/jobs/maintenance.jobs.js';
import { MarketingProcessor } from '../../src/marketing-loop/jobs/marketing.processor.js';
import { NextPostJob } from '../../src/marketing-loop/jobs/next-post.job.js';
import { WatchJob } from '../../src/marketing-loop/jobs/watch.job.js';
import { WriteJob } from '../../src/marketing-loop/jobs/write.job.js';
import type { MarketingJob } from '../../src/marketing-loop/marketing.schemas.js';
import { AgentRunRecorder } from '../../src/marketing-loop/services/agent-run.recorder.js';
import { AlertService } from '../../src/marketing-loop/services/alert.service.js';
import { BatchPlanService } from '../../src/marketing-loop/services/batch-plan.service.js';
import { BriefService } from '../../src/marketing-loop/services/brief.service.js';
import { MarketingBrandService } from '../../src/marketing-loop/services/marketing-brand.service.js';
import { MarketingChatService } from '../../src/marketing-loop/services/marketing-chat.service.js';
import { MarketingQueue } from '../../src/marketing-loop/services/marketing-queue.js';
import { PlanningContextService } from '../../src/marketing-loop/services/planning-context.service.js';
import { PostosAnalyticsReader } from '../../src/marketing-loop/services/postos-analytics.reader.js';
import { PostosMediaService } from '../../src/marketing-loop/services/postos-media.service.js';
import { SignalStore } from '../../src/marketing-loop/services/signal-store.service.js';
import { SuggestedCompetitorService } from '../../src/marketing-loop/services/suggested-competitor.service.js';
import { SystemStateService } from '../../src/marketing-loop/services/system-state.service.js';
import { Stage1Runner } from '../../src/marketing-loop/stage1.runner.js';
import { MarketingLoopTools } from '../../src/marketing-loop/tools/marketing-loop.tools.js';
import { MemoryService } from '../../src/memory/memory.service.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { QUEUE_MARKETING } from '../../src/queues/queue.constants.js';
import { StorageService } from '../../src/storage/storage.service.js';
import { FakePrisma } from './fake-prisma.js';
import { FakePostAgent, fakePostosApi } from './fake-post-agent.js';
import {
  FakeAi,
  FakeImageProvider,
  FakeMeta,
  FakeStorageProvider,
  RecordingPublisher,
  fakeMedia,
} from './marketing-fakes.js';

/**
 * The real marketing-loop services, wired by hand onto fakes: an in-memory
 * Prisma, a fake post-agent, fake Meta and LLM (tagging and the brand check
 * included), in-memory storage and a clock that only moves when the test says so.
 */

export const LINK = {
  // post-agent's formats: uuid(7) ids, and pk_ + 43 base64url characters for the key.
  workspaceId: '0199b3c4-1111-7111-8111-111111111111',
  clientId: '0199b3c4-2222-7222-8222-222222222222',
  apiKey: 'pk_harness_test_key_00000000000000000000000000',
};

/** The harness's AI_TAGGING_MODEL; the Strategist and Writer run FakeAi's own model. */
export const TAGGING_MODEL = 'claude-haiku-4-5-20251001';

export function testConfig() {
  return {
    nodeEnv: 'test',
    ai: { model: 'fake-model', taggingModel: TAGGING_MODEL },
    imageProvider: { url: 'https://images.test/', apiKey: 'k', timeoutMs: 1000, maxAttempts: 1 },
    storage: { signedUrlTtlSeconds: 900 },
    generation: { qaMaxAttempts: 1, carouselMaxSlides: 8, embeddingDimensions: 1536 },
    marketing: {
      postos: { baseUrl: 'http://post-agent.test', apiKeySource: 'env', apiKeySsmPrefix: '/x', apiKey: LINK.apiKey },
      meta: { graphVersion: 'v24.0', houseIgUserId: '1789', pageAccessToken: 't', hourlyCallBudget: 180 },
    },
  };
}

export interface HarnessOptions {
  start?: string;
  postos?: PostosApi;
  accounts?: ConstructorParameters<typeof FakePostAgent>[2];
}

export function createMarketingHarness(options: HarnessOptions = {}) {
  Logger.overrideLogger(false);
  const clock = new FakeClock(options.start ?? '2026-10-05T09:00:00.000Z');
  const db = new FakePrisma(clock);
  const prisma = db as unknown as PrismaService;
  const config = testConfig();
  const configService = { getOrThrow: () => config, get: () => config } as unknown as ConfigService;

  const publisher = new RecordingPublisher(clock);
  const queue = MarketingQueue.using(publisher);
  const postAgent = new FakePostAgent(clock, LINK, options.accounts);
  const postos = options.postos ?? fakePostosApi(postAgent);
  const meta = new FakeMeta();
  const fakeAi = new FakeAi();
  const ai = fakeAi as unknown as AiService;
  const storageProvider = new FakeStorageProvider();
  const storage = new StorageService(storageProvider, configService);
  const imageProvider = new FakeImageProvider();

  const imageGeneration = new ImageGenerationService(imageProvider, configService);
  const renderer = new ImageRendererService(storage);
  const composer = new LayoutComposerService();
  const assets = new GeneratedAssetService(prisma, storage);
  const analyticsService = new AnalyticsService(prisma);
  const creativePerformance = new CreativePerformanceService(prisma);
  const memory = new MemoryService(prisma, ai);
  const prompts = new PromptContextBuilder();

  const chat = new MarketingChatService(prisma);
  const recorder = new AgentRunRecorder(prisma, chat, clock);
  const alerts = new AlertService(analyticsService);
  const state = new SystemStateService(prisma);
  const throttle = new MetaCallThrottle(prisma, clock, configService);
  const hashtagBudget = new HashtagBudgetService(prisma, clock);
  const brands = new MarketingBrandService(prisma, meta, throttle, clock);
  const signals = new SignalStore(prisma, clock);
  const reader = new PostosAnalyticsReader(postos);
  const briefs = new BriefService(prisma, queue, clock);
  const plans = new BatchPlanService(prisma, queue, chat, clock);
  const images = new MarketingImageService(imageGeneration, composer, renderer, assets, storage);
  const media = new PostosMediaService(postos, images, briefs);
  const context = new PlanningContextService(memory, prisma);
  const tagger = new PostTaggerService(ai, prisma, configService);
  const suggestions = new SuggestedCompetitorService(prisma, meta, throttle, chat, clock);
  const scout = new TrendScoutService(meta, hashtagBudget, throttle, tagger, signals, state, clock, suggestions);
  const analyst = new PerformanceAnalystService(reader, tagger, memory, creativePerformance, prisma, clock);
  const strategist = new StrategistAgent(ai, prompts);
  const writer = new WriterAgent(ai, prompts);
  const gate = new GateService(postos, ai, signals, briefs, configService);
  const handoff = new HandoffService(postos, brands, briefs, plans, media, reader, chat, queue, alerts, recorder, clock);
  const stage1 = new Stage1Runner(scout, analyst, signals, recorder);
  const watch = new WatchJob(brands, reader, briefs, queue, prisma, postos, clock, alerts);
  const nextPost = new NextPostJob(prisma, brands, stage1, strategist, context, reader, briefs, recorder, chat, alerts, queue, clock);
  const batchPlan = new BatchPlanJob(prisma, brands, stage1, strategist, context, reader, signals, briefs, plans, recorder, chat, clock);
  const write = new WriteJob(prisma, brands, briefs, plans, writer, gate, images, media, signals, context, reader, recorder, chat, alerts, clock);
  const refresh = new RefreshJob(brands, scout, analyst, recorder, state, alerts, queue);
  const tokenCheck = new TokenCheckJob(meta, state, alerts, clock);
  const retention = new RetentionJob(signals, plans, prisma, clock);
  const processor = new MarketingProcessor(watch, nextPost, batchPlan, write, handoff, refresh, tokenCheck, retention, queue, clock);
  const uploads = new BriefImageUploadService(prisma, storage, plans);
  const tools = new MarketingLoopTools(plans, queue, suggestions);

  /** A linked brand with an owner, pillars, competitors and seed hashtags. */
  function seedBrand(seed: {
    pillars?: string[];
    competitors?: string[];
    hashtags?: string[];
    /** Hashtag Search is off by default (Scout v2); on runs the v1 path. */
    hashtagSearchEnabled?: boolean;
    linked?: boolean;
    bannedWords?: string[];
  } = {}) {
    const owner = db.insert('user', { email: `${randomUUID()}@test.dev`, passwordHash: 'x', name: 'Owner' });
    const brand = db.insert('brand', {
      ownerId: owner.id,
      name: 'Northwind Coffee',
      slug: `northwind-${randomUUID().slice(0, 8)}`,
      description: 'Small-batch coffee roaster',
      targetAudience: 'home baristas',
      voice: 'warm, practical',
      bannedWords: seed.bannedWords ?? [],
      postosWorkspaceId: seed.linked === false ? null : LINK.workspaceId,
      postosClientId: seed.linked === false ? null : LINK.clientId,
      currentPillarSet: seed.pillars ?? ['brewing tips', 'behind the scenes', 'origin stories'],
      pillarSetVersion: 1,
      hashtagSearchEnabled: seed.hashtagSearchEnabled ?? false,
    });
    for (const username of seed.competitors ?? ['rival.roasters']) {
      db.insert('competitorHandle', { brandId: brand.id, username, followersCount: 5000, validatedAt: clock.now() });
      meta.competitors.set(username, {
        username,
        followersCount: 5000,
        media: fakeMedia(25, { prefix: username, now: clock.now() }),
      });
    }
    for (const tag of seed.hashtags ?? ['homebrew']) {
      db.insert('seedHashtag', { brandId: brand.id, tag });
      meta.hashtags.set(tag, { id: `h-${tag}`, media: fakeMedia(30, { prefix: `#${tag}`, now: clock.now() }) });
    }
    const conversation = db.insert('conversation', { brandId: brand.id, userId: owner.id, title: 'Chat' });
    return { brand, owner, conversation };
  }

  /** One job through the processor, the way the SQS consumer would deliver it. */
  function run(job: MarketingJob, attempt = 1, maxAttempts = 3) {
    return processor.handle(job, attempt, maxAttempts);
  }

  /**
   * Delivers queued marketing jobs that are due on the fake clock until none
   * are left (or `limit` jobs ran). Failures are collected, not thrown.
   */
  async function drain(limit = 50): Promise<{ ran: string[]; errors: unknown[] }> {
    const ran: string[] = [];
    const errors: unknown[] = [];
    for (let i = 0; i < limit; i++) {
      const job = publisher.takeNextDue();
      if (!job) break;
      if (job.queue !== QUEUE_MARKETING) continue;
      ran.push(job.payload.type);
      try {
        await processor.handle(job.payload, 1, 3);
      } catch (error) {
        errors.push(error);
      }
    }
    return { ran, errors };
  }

  function messages(brandId?: string) {
    return db
      .table('message')
      .filter((message) =>
        brandId
          ? db.table('conversation').some((c) => c.id === message.conversationId && c.brandId === brandId)
          : true,
      )
      .map((message) => message.content as { text: string; marketing?: { kind: string } & Record<string, unknown> });
  }

  return {
    clock,
    db,
    prisma,
    configService,
    publisher,
    queue,
    postAgent,
    postos,
    meta,
    ai: fakeAi,
    storage,
    storageProvider,
    imageProvider,
    services: {
      chat, recorder, alerts, state, throttle, hashtagBudget, brands, signals, reader, briefs, plans, images,
      media, context, tagger, scout, analyst, strategist, writer, gate, handoff, stage1, uploads, tools, suggestions,
    },
    jobs: { watch, nextPost, batchPlan, write, refresh, tokenCheck, retention, processor },
    seedBrand,
    run,
    drain,
    messages,
  };
}

export type MarketingHarness = ReturnType<typeof createMarketingHarness>;
