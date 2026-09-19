import { Injectable } from '@nestjs/common';
import { AiService } from '../../ai/ai.service.js';
import { COPY_SCHEMA_NAME, Copy, CopySchema, Strategy } from '../agent.schemas.js';
import { AgentResult, GenerationContext } from '../agent.types.js';
import { PromptContextBuilder } from '../prompt-context.builder.js';

/**
 * CopywriterAgent (§10) — executes the approved strategy as finished copy.
 *
 * It receives the strategy as a constraint rather than a suggestion, so the
 * final post cannot quietly drift to a different angle than the one QA and the
 * visual agent are working from.
 */
@Injectable()
export class CopywriterAgent {
  readonly name = 'CopywriterAgent';

  constructor(
    private readonly ai: AiService,
    private readonly prompts: PromptContextBuilder,
  ) {}

  async run(
    context: GenerationContext,
    strategy: Strategy,
  ): Promise<AgentResult<Copy>> {
    const profile = context.platformProfile;
    const [minCaption, maxCaption] = profile.captionTargetChars;

    const system = [
      this.prompts.systemPreamble('copywriter'),
      '',
      'Craft rules:',
      '- Write in the brand voice, for this platform, to this audience.',
      '- The headline is for on-image rendering: short, concrete, no more than about 6 words.',
      '- The caption is the full post text as a reader will see it.',
      '- Cut every sentence that does not earn its place. No filler openers ("In today’s world…").',
      '- Do not use hashtags anywhere; hashtags are produced separately.',
      '- Do not describe the image. Write the words that go with it.',
    ].join('\n');

    const prompt = [
      this.prompts.fullBrief(context),
      '',
      '## Approved strategy (follow it exactly)',
      `Angle: ${strategy.angle}`,
      `Hook direction: ${strategy.hook}`,
      `Key message: ${strategy.keyMessage}`,
      `Tone: ${strategy.tone}`,
      `Audience: ${strategy.audience}`,
      `CTA: ${strategy.cta}`,
      '',
      '## Deliverable',
      'Write the copy:',
      '- hook: the actual first line of the post',
      '- headline: short on-image headline (about 2–6 words)',
      `- subtitle: optional supporting line for the image (max ~10 words)`,
      '- body: the main text, following the platform’s formatting conventions',
      `- caption: the complete post as published, ${minCaption}–${maxCaption} characters, without hashtags`,
      '- cta: the closing call to action',
    ].join('\n');

    const result = await this.ai.generateObject({
      system,
      prompt,
      schema: CopySchema,
      schemaName: COPY_SCHEMA_NAME,
      purpose: 'copy',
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
