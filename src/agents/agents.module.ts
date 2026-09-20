import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module.js';
import { AnalyticsModule } from '../analytics/analytics.module.js';
import { AssetsModule } from '../assets/assets.module.js';
import { ImageModule } from '../image/image.module.js';
import { MemoryModule } from '../memory/memory.module.js';
import { SocialModule } from '../social/social.module.js';
import { PublishingModule } from '../publishing/publishing.module.js';
import { CarouselAgent } from './carousel/carousel.agent.js';
import { CopywriterAgent } from './copywriter/copywriter.agent.js';
import { HashtagAgent } from './hashtag/hashtag.agent.js';
import { OrchestratorAgent } from './orchestrator/orchestrator.agent.js';
import { PromptContextBuilder } from './prompt-context.builder.js';
import { QualityAgent } from './quality/quality.agent.js';
import { StrategyAgent } from './strategy/strategy.agent.js';
import { VideoPlanAgent } from './video/video-plan.agent.js';
import { VisualAgent } from './visual/visual.agent.js';
import { DraftsService } from './tools/drafts.service.js';
import { PublisherAgent } from './publisher/publisher.agent.js';
import { MasterAgent } from './master/master.agent.js';

/**
 * Specialized agents, orchestrators, tools, and the top-level Master Agent.
 */
@Module({
  imports: [
    AiModule,
    MemoryModule,
    ImageModule,
    AssetsModule,
    AnalyticsModule,
    SocialModule,
    PublishingModule,
  ],
  providers: [
    PromptContextBuilder,
    StrategyAgent,
    CopywriterAgent,
    HashtagAgent,
    VisualAgent,
    CarouselAgent,
    VideoPlanAgent,
    QualityAgent,
    OrchestratorAgent,
    DraftsService,
    PublisherAgent,
    MasterAgent,
  ],
  exports: [
    OrchestratorAgent,
    DraftsService,
    PublisherAgent,
    MasterAgent,
  ],
})
export class AgentsModule {}
