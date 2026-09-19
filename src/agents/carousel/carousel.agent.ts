import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AiService } from '../../ai/ai.service.js';
import { AppConfig, CONFIG_KEY } from '../../config/configuration.js';
import {
  CAROUSEL_DESIGN_SCHEMA_NAME,
  CAROUSEL_SLIDES_SCHEMA_NAME,
  CarouselDesignSystem,
  CarouselDesignSystemSchema,
  CarouselSlide,
  CarouselSlidesSchema,
  Copy,
  Strategy,
} from '../agent.schemas.js';
import { AgentResult, GenerationContext } from '../agent.types.js';
import { PromptContextBuilder } from '../prompt-context.builder.js';
import { hardenImagePrompt } from '../visual/visual.agent.js';

export interface CarouselPlan {
  design: CarouselDesignSystem;
  slides: CarouselSlide[];
}

/**
 * CarouselAgent (§16).
 *
 * Two passes, in this order for a reason: the shared design system is decided
 * first and then handed to the slide pass, so slides cannot each invent their own
 * palette and layout. Generating slides independently is what makes AI carousels
 * look like a stack of unrelated posts.
 */
@Injectable()
export class CarouselAgent {
  readonly name = 'CarouselAgent';
  private readonly config: AppConfig;

  constructor(
    private readonly ai: AiService,
    private readonly prompts: PromptContextBuilder,
    configService: ConfigService,
  ) {
    this.config = configService.getOrThrow<AppConfig>(CONFIG_KEY);
  }

  async run(
    context: GenerationContext,
    strategy: Strategy,
    copy: Copy,
  ): Promise<AgentResult<CarouselPlan>> {
    const maxSlides = this.config.generation.carouselMaxSlides;

    const designResult = await this.ai.generateObject({
      system: [
        this.prompts.systemPreamble('art director'),
        '',
        'You are defining ONE design system that every slide in this carousel will share.',
        'It must be specific enough that two different slides rendered from it look like the same deck.',
        'Colours must come from the brand palette.',
      ].join('\n'),
      prompt: [
        this.prompts.brandBlock(context),
        '',
        this.prompts.platformBlock(context),
        '',
        '## Post',
        `Topic: ${context.topic}`,
        `Angle: ${strategy.angle}`,
        `Key message: ${strategy.keyMessage}`,
        `Visual direction: ${strategy.visualDirection}`,
        '',
        '## Deliverable',
        'The shared design system for the whole carousel.',
      ].join('\n'),
      schema: CarouselDesignSystemSchema,
      schemaName: CAROUSEL_DESIGN_SCHEMA_NAME,
      purpose: 'carousel-design',
    });

    const design = designResult.object;

    const slidesResult = await this.ai.generateObject({
      system: [
        this.prompts.systemPreamble('carousel writer and art director'),
        '',
        'Every slide must obey the shared design system given below — same palette, same layout logic, same background treatment.',
        'Each slide has one job. Do not repeat the same point twice.',
        'A carousel needs narrative momentum: each slide should make the next one worth swiping to.',
        '',
        'Slide visualPrompt rules (same as single images):',
        '- Describe the scene only. No text, letters, numbers, or logos in the generated image.',
        '- Leave empty space where the slide headline and body will be rendered.',
        '- Keep the subject and treatment consistent across slides.',
      ].join('\n'),
      prompt: [
        this.prompts.fullBrief(context),
        '',
        '## Shared design system (binding for every slide)',
        `Theme: ${design.theme}`,
        `Visual style: ${design.visualStyle}`,
        `Palette: ${design.colorPalette.join(', ')}`,
        `Layout system: ${design.layoutSystem}`,
        `Background style: ${design.backgroundStyle}`,
        `Typography: headline weight ${design.typography.headlineWeight}, ${design.typography.headlineCase} case; body weight ${design.typography.bodyWeight}`,
        '',
        '## Approved strategy and copy',
        `Angle: ${strategy.angle}`,
        `Key message: ${strategy.keyMessage}`,
        `Hook: ${copy.hook}`,
        `CTA: ${copy.cta}`,
        '',
        '## Deliverable',
        `Between 3 and ${maxSlides} slides, numbered from 1.`,
        'Slide 1 is the hook. The final slide carries the CTA.',
        'Give each slide a one-word purpose (hook, problem, insight, proof, solution, cta, …).',
        'Headlines are short enough to render large: about 2–6 words.',
        'Body text is at most two short sentences.',
      ].join('\n'),
      schema: CarouselSlidesSchema,
      schemaName: CAROUSEL_SLIDES_SCHEMA_NAME,
      purpose: 'carousel-slides',
    });

    const slides = this.normalizeSlides(
      slidesResult.object.slides,
      maxSlides,
      copy,
    );

    return {
      output: { design, slides },
      meta: {
        agent: this.name,
        provider: slidesResult.provider,
        model: slidesResult.model,
        latencyMs: designResult.latencyMs + slidesResult.latencyMs,
      },
    };
  }

  /**
   * Renumbers sequentially, enforces the slide cap, and guarantees the last
   * slide carries the approved CTA.
   */
  private normalizeSlides(
    slides: CarouselSlide[],
    maxSlides: number,
    copy: Copy,
  ): CarouselSlide[] {
    const normalized = slides
      .slice(0, maxSlides)
      .map((slide, index) => ({
        ...slide,
        number: index + 1,
        visualPrompt: hardenImagePrompt(slide.visualPrompt),
      }));

    if (normalized.length) {
      const last = normalized[normalized.length - 1];
      last.cta = copy.cta;
    }

    return normalized;
  }
}
