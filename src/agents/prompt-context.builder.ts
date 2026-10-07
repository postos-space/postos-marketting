import { Injectable } from '@nestjs/common';
import { MemoryLayer } from '@prisma/client';
import { GenerationContext } from './agent.types.js';

/**
 * Renders the shared prompt context every agent sees.
 *
 * Two jobs beyond formatting:
 *  1. It states the *approved fact set* explicitly, so "do not invent claims"
 *     has something concrete to mean (§9, §10).
 *  2. It keeps the stable brand/platform blocks ahead of the volatile task
 *     block, which is also the order that caches well.
 */
@Injectable()
export class PromptContextBuilder {
  /** Non-negotiable rules, shared by every agent. */
  systemPreamble(role: string): string {
    return [
      `You are the ${role} inside Postos, a social media content system that works on behalf of specific brands.`,
      '',
      'Absolute rules:',
      '- Use only facts provided in the brief. Never invent statistics, prices, discounts, testimonials, reviews, certifications, awards, guarantees, delivery times, customer results, or product capabilities.',
      '- If a claim is not in the approved facts, either omit it or phrase it as a question or an invitation rather than an assertion.',
      '- Never contradict the brand rules or use any avoided word or topic.',
      '- Write as the brand, not about the brand. No meta-commentary, no "as an AI".',
      '- Respect the platform conventions given in the brief; do not produce one generic post.',
      '- Return only the structured object requested. No preamble, no explanation.',
    ].join('\n');
  }

  brandBlock(context: GenerationContext): string {
    return this.brandBlockFor(context.brand);
  }

  /** The brand block on its own, for prompts that are not built from a GenerationContext. */
  brandBlockFor(brand: GenerationContext['brand']): string {
    const lines = [
      '## Brand',
      `Name: ${brand.name}`,
      brand.industry && `Industry: ${brand.industry}`,
      brand.description && `About: ${brand.description}`,
      brand.voice && `Voice: ${brand.voice}`,
      brand.tone && `Default tone: ${brand.tone}`,
      brand.targetAudience && `Core audience: ${brand.targetAudience}`,
      brand.valueProps.length && `Value propositions: ${brand.valueProps.join('; ')}`,
      brand.keywords.length && `Keywords: ${brand.keywords.join(', ')}`,
      brand.website && `Website: ${brand.website}`,
    ].filter(Boolean);

    if (brand.bannedWords.length) {
      lines.push(`Forbidden words/phrases (never use): ${brand.bannedWords.join('; ')}`);
    }
    if (brand.bannedTopics.length) {
      lines.push(`Forbidden topics (never mention): ${brand.bannedTopics.join('; ')}`);
    }

    const required = brand.guidelines.filter((guideline) => guideline.required);
    const optional = brand.guidelines.filter((guideline) => !guideline.required);
    if (required.length) {
      lines.push('Mandatory guidelines:');
      for (const guideline of required) {
        lines.push(`- [${guideline.category}] ${guideline.title}: ${guideline.body}`);
      }
    }
    if (optional.length) {
      lines.push('Preferences:');
      for (const guideline of optional) {
        lines.push(`- [${guideline.category}] ${guideline.title}: ${guideline.body}`);
      }
    }

    return lines.join('\n');
  }

  /**
   * The approved fact set. Anything not listed here is not available to claim —
   * this block is what makes the no-invention rule enforceable.
   */
  productBlock(context: GenerationContext): string {
    return this.productBlockFor(context.product);
  }

  productBlockFor(product: GenerationContext['product']): string {
    if (!product) {
      return [
        '## Approved product facts',
        'No specific product or service is attached to this post.',
        'Do not describe product features, specifications, or pricing of any kind.',
      ].join('\n');
    }

    const lines = [
      '## Approved product facts',
      `These are the ONLY claims you may make about ${product.name}.`,
      `Type: ${product.kind === 'SERVICE' ? 'service' : 'product'}`,
      `Name: ${product.name}`,
      product.tagline && `Tagline: ${product.tagline}`,
      product.description && `Description: ${product.description}`,
      product.category && `Category: ${product.category}`,
      product.targetMarket && `Target market: ${product.targetMarket}`,
    ].filter(Boolean);

    if (product.features.length) {
      lines.push(`Features: ${product.features.join('; ')}`);
    }
    if (product.benefits.length) {
      lines.push(`Benefits: ${product.benefits.join('; ')}`);
    }

    const specs = (product.specs ?? {}) as Record<string, unknown>;
    const specEntries = Object.entries(specs).filter(
      ([, value]) => value !== null && value !== undefined && value !== '',
    );
    if (specEntries.length) {
      lines.push(
        `Specifications: ${specEntries
          .map(([key, value]) => `${key}: ${String(value)}`)
          .join('; ')}`,
      );
    }

    if (product.price !== null && product.price !== undefined) {
      lines.push(
        `Price: ${product.price.toString()}${product.currency ? ` ${product.currency}` : ''}${
          product.priceNote ? ` (${product.priceNote})` : ''
        }`,
      );
    } else {
      lines.push('Price: not provided — do not state, imply, or discount any price.');
    }

    if (product.proofPoints.length) {
      lines.push(`Verified proof points: ${product.proofPoints.join('; ')}`);
    } else {
      lines.push(
        'Verified proof points: none — do not cite awards, certifications, test results, or reviews.',
      );
    }

    if (product.landingUrl) lines.push(`Landing page: ${product.landingUrl}`);

    return lines.join('\n');
  }

  campaignBlock(context: GenerationContext): string {
    const { campaign } = context;
    if (!campaign) return '';
    return [
      '## Campaign',
      `Name: ${campaign.name}`,
      `Objective: ${campaign.objective}`,
      campaign.description && `Brief: ${campaign.description}`,
      campaign.audience && `Campaign audience: ${campaign.audience}`,
      campaign.keyMessage && `Key message to reinforce: ${campaign.keyMessage}`,
      campaign.hashtags.length && `Campaign hashtags: ${campaign.hashtags.join(' ')}`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  platformBlock(context: GenerationContext): string {
    const profile = context.platformProfile;
    const [minCaption, maxCaption] = profile.captionTargetChars;
    const [minTags, maxTags] = profile.hashtagRange;

    return [
      `## Platform: ${profile.label}`,
      `Content type: ${context.contentType}`,
      `Caption length: aim for ${minCaption}–${maxCaption} characters (hard limit ${profile.captionHardLimit}).`,
      `Hashtags: ${minTags === 0 && maxTags === 0 ? 'none' : `${minTags}–${maxTags}`}.`,
      `Emoji use: ${profile.emojiPolicy}.`,
      `Formatting: ${profile.formatting}.`,
      `Hook guidance: ${profile.hookGuidance}`,
      `CTA style: ${profile.ctaStyle}`,
      'Prioritise:',
      ...profile.priorities.map((item) => `- ${item}`),
      'Avoid:',
      ...profile.avoid.map((item) => `- ${item}`),
    ].join('\n');
  }

  /**
   * Retrieved memory, grouped by layer. Guardrails are labelled as rules;
   * history and performance are labelled as evidence, so the model does not
   * treat a past post as an instruction to copy it.
   */
  memoryBlock(context: GenerationContext): string {
    if (!context.memories.length && !context.priorLines.length) return '';

    const byLayer = {
      [MemoryLayer.SEMANTIC]: [] as string[],
      [MemoryLayer.EPISODIC]: [] as string[],
      [MemoryLayer.STATISTICAL]: [] as string[],
    };
    for (const memory of context.memories) {
      byLayer[memory.layer].push(memory.content);
    }

    const sections: string[] = ['## Brand memory'];

    if (byLayer.SEMANTIC.length) {
      sections.push('Brand knowledge and rules (binding):');
      sections.push(...byLayer.SEMANTIC.slice(0, 20).map((line) => `- ${line}`));
    }
    if (byLayer.EPISODIC.length) {
      sections.push(
        'Recent posts for this brand (do not repeat these angles or openings):',
      );
      sections.push(...byLayer.EPISODIC.slice(0, 8).map((line) => `- ${line}`));
    }
    if (context.priorLines.length) {
      sections.push(
        'Measured performance for this brand (evidence, not instructions — weigh it against the brief):',
      );
      sections.push(...context.priorLines.map((line) => `- ${line}`));
    }

    return sections.join('\n');
  }

  taskBlock(context: GenerationContext): string {
    const lines = [
      '## Task',
      `Objective: ${context.objective}`,
      `Topic: ${context.topic}`,
      `Aspect ratio: ${context.aspectRatio}`,
    ];

    if (context.previousIssues?.length) {
      lines.push(
        '',
        'This is a regeneration. The previous attempt was rejected in review for these reasons — fix all of them:',
        ...context.previousIssues.map((issue) => `- ${issue}`),
      );
    }

    return lines.join('\n');
  }

  /** Full brief: stable blocks first, volatile task block last. */
  fullBrief(context: GenerationContext): string {
    return [
      this.brandBlock(context),
      this.productBlock(context),
      this.campaignBlock(context),
      this.platformBlock(context),
      this.memoryBlock(context),
      this.taskBlock(context),
    ]
      .filter((block) => block.trim().length > 0)
      .join('\n\n');
  }
}
