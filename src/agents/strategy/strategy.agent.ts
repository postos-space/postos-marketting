import { Injectable } from '@nestjs/common';
import { AiService } from '../../ai/ai.service.js';
import { STRATEGY_SCHEMA_NAME, Strategy, StrategySchema } from '../agent.schemas.js';
import { AgentResult, GenerationContext } from '../agent.types.js';
import { PromptContextBuilder } from '../prompt-context.builder.js';

/**
 * StrategyAgent (§9) — decides *what* to say before anything decides *how*.
 *
 * It produces the angle, audience, hook, key message, tone, CTA, and visual
 * direction. It writes no final copy: keeping strategy and craft separate is
 * what stops the copywriter from optimising a sentence while drifting off-brief.
 */
@Injectable()
export class StrategyAgent {
  readonly name = 'StrategyAgent';

  constructor(
    private readonly ai: AiService,
    private readonly prompts: PromptContextBuilder,
  ) {}

  async run(context: GenerationContext): Promise<AgentResult<Strategy>> {
    const system = [
      this.prompts.systemPreamble('content strategist'),
      '',
      'Your job is the strategy only — not the finished copy.',
      'Choose one specific angle rather than covering everything.',
      'The hook is a direction for the opening line, not the final wording.',
      'The visual direction describes what should be *shown*, not text to place on the image.',
    ].join('\n');

    const prompt = [
      this.prompts.fullBrief(context),
      '',
      '## Deliverable',
      'Decide the strategy for this single post:',
      '- angle: the specific take, narrow enough to exclude other posts',
      '- hook: the direction of the opening line',
      '- keyMessage: the one thing the reader should remember',
      '- tone: how it should sound, within the brand voice',
      '- audience: who specifically this post is for',
      '- cta: the single action to ask for, in this platform’s style',
      '- visualDirection: what the image should depict',
    ].join('\n');

    const result = await this.ai.generateObject({
      system,
      prompt,
      schema: StrategySchema,
      schemaName: STRATEGY_SCHEMA_NAME,
      purpose: 'strategy',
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
