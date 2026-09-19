import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module.js';
import { AnalyticsModule } from '../analytics/analytics.module.js';
import { AssetsModule } from '../assets/assets.module.js';
import { ImageModule } from '../image/image.module.js';
import { MemoryModule } from '../memory/memory.module.js';
import { CarouselAgent } from './carousel/carousel.agent.js';
import { CopywriterAgent } from './copywriter/copywriter.agent.js';
import { HashtagAgent } from './hashtag/hashtag.agent.js';
import { OrchestratorAgent } from './orchestrator/orchestrator.agent.js';
import { PromptContextBuilder } from './prompt-context.builder.js';
import { QualityAgent } from './quality/quality.agent.js';
import { StrategyAgent } from './strategy/strategy.agent.js';
import { VideoPlanAgent } from './video/video-plan.agent.js';
import { VisualAgent } from './visual/visual.agent.js';

/**
 * Agents and the orchestrator. Sub-agents are specialised and never depend on
 * each other — only the orchestrator composes them (§7, §36.2).
 */
@Module({
  imports: [AiModule, MemoryModule, ImageModule, AssetsModule, AnalyticsModule],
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
  ],
  exports: [OrchestratorAgent],
})
export class AgentsModule {}
