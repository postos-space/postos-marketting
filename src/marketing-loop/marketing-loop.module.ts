import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module.js';
import { AnalyticsModule } from '../analytics/analytics.module.js';
import { AssetsModule } from '../assets/assets.module.js';
import { PromptContextBuilder } from '../agents/prompt-context.builder.js';
import { ClientsModule } from '../clients/clients.module.js';
import { ImageModule } from '../image/image.module.js';
import { MemoryModule } from '../memory/memory.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { GateService } from './agents/gate.service.js';
import { HandoffService } from './agents/handoff.service.js';
import { PerformanceAnalystService } from './agents/performance-analyst.service.js';
import { PostTaggerService } from './agents/post-tagger.service.js';
import { StrategistAgent } from './agents/strategist.agent.js';
import { TrendScoutService } from './agents/trend-scout.service.js';
import { WriterAgent } from './agents/writer.agent.js';
import { BriefImageUploadService } from './image/brief-image-upload.service.js';
import { MarketingImageService } from './image/marketing-image.service.js';
import { BatchPlanJob } from './jobs/batch-plan.job.js';
import { RefreshJob, RetentionJob, TokenCheckJob } from './jobs/maintenance.jobs.js';
import { MarketingProcessor } from './jobs/marketing.processor.js';
import { NextPostJob } from './jobs/next-post.job.js';
import { WatchJob } from './jobs/watch.job.js';
import { WriteJob } from './jobs/write.job.js';
import { MarketingController } from './marketing.controller.js';
import { AgentRunRecorder } from './services/agent-run.recorder.js';
import { AlertService } from './services/alert.service.js';
import { BatchPlanService } from './services/batch-plan.service.js';
import { BriefService } from './services/brief.service.js';
import { MarketingBrandService } from './services/marketing-brand.service.js';
import { MarketingChatService } from './services/marketing-chat.service.js';
import { MarketingQueue } from './services/marketing-queue.js';
import { PlanningContextService } from './services/planning-context.service.js';
import { PostosAnalyticsReader } from './services/postos-analytics.reader.js';
import { PostosMediaService } from './services/postos-media.service.js';
import { SignalStore } from './services/signal-store.service.js';
import { SuggestedCompetitorService } from './services/suggested-competitor.service.js';
import { SystemStateService } from './services/system-state.service.js';
import { Stage1Runner } from './stage1.runner.js';
import { MarketingLoopTools } from './tools/marketing-loop.tools.js';

/**
 * The marketing loop: Scout ∥ Analyst → Strategist → Writers → gate → handoff
 * to post-agent, plus the weekly refresh and daily checks. See
 * docs/BUILD_PLAN.md. Jobs arrive through QueuesModule's dispatcher on the
 * `marketing` queue; the chat tools are exported for the master agent.
 */
@Module({
  imports: [
    AiModule,
    AnalyticsModule,
    AssetsModule,
    ClientsModule,
    ImageModule,
    MemoryModule,
    StorageModule,
  ],
  controllers: [MarketingController],
  providers: [
    PromptContextBuilder,
    MarketingQueue,
    MarketingChatService,
    AgentRunRecorder,
    AlertService,
    SystemStateService,
    MarketingBrandService,
    SignalStore,
    SuggestedCompetitorService,
    PostosAnalyticsReader,
    PostosMediaService,
    PlanningContextService,
    BriefService,
    BatchPlanService,
    PostTaggerService,
    TrendScoutService,
    PerformanceAnalystService,
    StrategistAgent,
    WriterAgent,
    GateService,
    HandoffService,
    MarketingImageService,
    BriefImageUploadService,
    Stage1Runner,
    WatchJob,
    NextPostJob,
    BatchPlanJob,
    WriteJob,
    RefreshJob,
    TokenCheckJob,
    RetentionJob,
    MarketingProcessor,
    MarketingLoopTools,
  ],
  exports: [MarketingProcessor, MarketingLoopTools, MarketingQueue, BatchPlanService, SignalStore, AgentRunRecorder],
})
export class MarketingLoopModule {}
