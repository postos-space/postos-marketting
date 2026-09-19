import { Injectable } from '@nestjs/common';
import { Platform } from '@prisma/client';
import { AiService } from '../../ai/ai.service.js';
import {
  Copy,
  Strategy,
  VIDEO_PLAN_SCHEMA_NAME,
  VideoPlan,
  VideoPlanSchema,
} from '../agent.schemas.js';
import { AgentResult, GenerationContext } from '../agent.types.js';
import { PromptContextBuilder } from '../prompt-context.builder.js';

/**
 * VideoPlanAgent (§6, §28).
 *
 * The MVP produces a structured creative plan — shot list, on-screen text,
 * voiceover, thumbnail concept — not a rendered video. When a video model is
 * added later it consumes this plan; nothing else has to change.
 */
@Injectable()
export class VideoPlanAgent {
  readonly name = 'VideoPlanAgent';

  constructor(
    private readonly ai: AiService,
    private readonly prompts: PromptContextBuilder,
  ) {}

  async run(
    context: GenerationContext,
    strategy: Strategy,
    copy: Copy,
  ): Promise<AgentResult<VideoPlan>> {
    const isShortForm =
      context.platform === Platform.TIKTOK ||
      context.platform === Platform.INSTAGRAM ||
      context.platform === Platform.THREADS;

    const system = [
      this.prompts.systemPreamble('video creative director'),
      '',
      isShortForm
        ? 'This is short-form vertical video. The first second decides whether anyone sees the second one — open on the payoff or the problem, never on a logo or a greeting.'
        : 'This is longer-form video. Title and thumbnail carry discovery; structure carries retention.',
      '',
      '- Voiceover must sound spoken, not written.',
      '- On-screen text is short and readable at arm’s length.',
      '- Only show and say what the approved facts support.',
      '- Scene durations must add up to roughly the total duration.',
    ].join('\n');

    const prompt = [
      this.prompts.fullBrief(context),
      '',
      '## Approved strategy and copy',
      `Angle: ${strategy.angle}`,
      `Key message: ${strategy.keyMessage}`,
      `Hook: ${copy.hook}`,
      `CTA: ${copy.cta}`,
      '',
      '## Deliverable',
      isShortForm
        ? 'A 15–45 second vertical video plan.'
        : 'A 60–300 second video plan with a searchable title.',
      'Include the shot list, on-screen text, voiceover, sound direction, and a thumbnail concept.',
    ].join('\n');

    const result = await this.ai.generateObject({
      system,
      prompt,
      schema: VideoPlanSchema,
      schemaName: VIDEO_PLAN_SCHEMA_NAME,
      purpose: 'video-plan',
    });

    return {
      output: result.object,
      meta: {
        agent: this.name,
        provider: result.provider,
        model: result.model,
        latencyMs: result.latencyMs,
      },
    };
  }
}
