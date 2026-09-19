import { Injectable } from '@nestjs/common';
import { AiService } from '../../ai/ai.service.js';
import {
  Copy,
  HASHTAGS_SCHEMA_NAME,
  HashtagsSchema,
  Strategy,
} from '../agent.schemas.js';
import { AgentResult, GenerationContext } from '../agent.types.js';
import { PromptContextBuilder } from '../prompt-context.builder.js';

/**
 * HashtagAgent (§11).
 *
 * Strategy is platform-specific and count is capped by the platform profile —
 * more tags is not better, and on LinkedIn/Threads/X it is actively worse. The
 * agent's output is normalised and clamped here rather than trusted verbatim.
 */
@Injectable()
export class HashtagAgent {
  readonly name = 'HashtagAgent';

  constructor(
    private readonly ai: AiService,
    private readonly prompts: PromptContextBuilder,
  ) {}

  async run(
    context: GenerationContext,
    strategy: Strategy,
    copy: Copy,
  ): Promise<AgentResult<string[]>> {
    const [minTags, maxTags] = context.platformProfile.hashtagRange;

    // Some platforms are best served by none at all; skip the model entirely.
    if (maxTags === 0) {
      return {
        output: [],
        meta: {
          agent: this.name,
          provider: 'none',
          model: 'rule-based',
          latencyMs: 0,
        },
      };
    }

    const system = [
      this.prompts.systemPreamble('hashtag strategist'),
      '',
      'Hashtag rules:',
      `- Produce between ${minTags} and ${maxTags} hashtags for ${context.platformProfile.label}. Never exceed ${maxTags}.`,
      '- Mix reach tiers: a few broad tags, several mid-sized niche tags, and brand/product-specific tags.',
      '- Every tag must be plausibly used by real accounts. No invented compound words.',
      '- No banned words or topics. No hashtags that imply unsupported claims (e.g. #1, #best, #guaranteed).',
      '- Lowercase unless the tag is a proper noun or an established camel-case tag.',
    ].join('\n');

    const prompt = [
      this.prompts.brandBlock(context),
      '',
      this.prompts.productBlock(context),
      '',
      this.prompts.platformBlock(context),
      '',
      '## Post',
      `Topic: ${context.topic}`,
      `Angle: ${strategy.angle}`,
      `Audience: ${strategy.audience}`,
      `Caption: ${copy.caption}`,
      '',
      '## Deliverable',
      `Return the hashtag set, each starting with "#".`,
    ].join('\n');

    const result = await this.ai.generateObject({
      system,
      prompt,
      schema: HashtagsSchema,
      schemaName: HASHTAGS_SCHEMA_NAME,
      purpose: 'hashtags',
    });

    return {
      output: this.normalize(
        result.object.hashtags,
        maxTags,
        context.campaign?.hashtags ?? [],
      ),
      meta: {
        agent: this.name,
        provider: result.provider,
        model: result.model,
        latencyMs: result.latencyMs,
      },
    };
  }

  /**
   * Campaign hashtags are prepended because they are a deliberate brand
   * decision; model suggestions fill the remaining slots.
   */
  private normalize(
    generated: string[],
    maxTags: number,
    campaignTags: string[],
  ): string[] {
    const seen = new Set<string>();
    const output: string[] = [];

    for (const raw of [...campaignTags, ...generated]) {
      const tag = this.clean(raw);
      if (!tag) continue;
      const key = tag.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      output.push(tag);
      if (output.length >= maxTags) break;
    }

    return output;
  }

  private clean(raw: string): string | null {
    const stripped = String(raw ?? '')
      .trim()
      .replace(/^#+/, '')
      // Hashtags cannot contain punctuation or whitespace on any platform.
      .replace(/[^\p{L}\p{N}_]/gu, '');
    if (stripped.length < 2 || stripped.length > 60) return null;
    return `#${stripped}`;
  }
}
