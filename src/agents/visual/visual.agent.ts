import { Injectable } from '@nestjs/common';
import { AiService } from '../../ai/ai.service.js';
import {
  Copy,
  Strategy,
  VISUAL_SCHEMA_NAME,
  VisualSpec,
  VisualSpecSchema,
} from '../agent.schemas.js';
import { AgentResult, GenerationContext } from '../agent.types.js';
import { PromptContextBuilder } from '../prompt-context.builder.js';

/**
 * VisualAgent (§12) — produces the visual specification.
 *
 * The critical split: `imagePrompt` describes only the *scene* for the image
 * model, while `textElements` carry the exact strings the Sharp + SVG renderer
 * will draw. The image model is never asked to render marketing copy, because
 * diffusion typography is unreliable and unverifiable (§4, §36.9).
 *
 * `textElements` are also overwritten from the approved copy after generation —
 * the renderer must draw the copywriter's words, not a paraphrase.
 */
@Injectable()
export class VisualAgent {
  readonly name = 'VisualAgent';

  constructor(
    private readonly ai: AiService,
    private readonly prompts: PromptContextBuilder,
  ) {}

  async run(
    context: GenerationContext,
    strategy: Strategy,
    copy: Copy,
  ): Promise<AgentResult<VisualSpec>> {
    const system = [
      this.prompts.systemPreamble('art director'),
      '',
      'How images are produced here:',
      '- An image model generates the scene only: product, environment, lighting, composition, style.',
      '- All text is rendered afterwards, programmatically, from exact strings.',
      '',
      'Therefore:',
      '- imagePrompt must describe a photograph or illustration with NO text, letters, numbers, logos, watermarks, or UI in it. Say so explicitly in the prompt.',
      '- imagePrompt must leave deliberate empty space where text will be placed.',
      '- Never ask the image model to write words.',
      '- Only depict the product as described in the approved facts. Do not invent variants, colours, or accessories.',
      '- textElements carry the exact copy to render, with a placement zone for each.',
    ].join('\n');

    const prompt = [
      this.prompts.fullBrief(context),
      '',
      '## Approved strategy',
      `Angle: ${strategy.angle}`,
      `Key message: ${strategy.keyMessage}`,
      `Visual direction: ${strategy.visualDirection}`,
      '',
      '## Approved copy (use these strings verbatim in textElements)',
      `Headline: ${copy.headline}`,
      copy.subtitle ? `Subtitle: ${copy.subtitle}` : 'Subtitle: (none)',
      `CTA: ${copy.cta}`,
      '',
      '## Deliverable',
      `A visual specification at aspect ratio ${context.aspectRatio}.`,
      'textElements should normally be: one headline, an optional subtitle, and one cta.',
      'Use a specs element only when the approved facts contain concrete specifications worth listing.',
      'Place text where the imagePrompt leaves empty space.',
    ].join('\n');

    const result = await this.ai.generateObject({
      system,
      prompt,
      schema: VisualSpecSchema,
      schemaName: VISUAL_SCHEMA_NAME,
      purpose: 'visual',
    });

    return {
      output: this.reconcile(result.object, context, copy),
      meta: {
        agent: this.name,
        provider: result.provider,
        model: result.model,
        latencyMs: result.latencyMs,
      },
    };
  }

  /**
   * Forces the spec back into agreement with the rest of the system:
   * the aspect ratio comes from platform config, the rendered strings come from
   * the approved copy, and the image prompt is hardened against text artefacts.
   */
  private reconcile(
    spec: VisualSpec,
    context: GenerationContext,
    copy: Copy,
  ): VisualSpec {
    const elements: VisualSpec['textElements'] = [];

    const headline = spec.textElements.find((element) => element.type === 'headline');
    elements.push({
      type: 'headline',
      text: copy.headline,
      placement: headline?.placement ?? 'top',
    });

    const subtitleText = copy.subtitle?.trim();
    if (subtitleText) {
      const subtitle = spec.textElements.find((element) => element.type === 'subtitle');
      elements.push({
        type: 'subtitle',
        text: subtitleText,
        placement: subtitle?.placement ?? 'top',
      });
    }

    // Keep a specs list only if the agent supplied real items.
    const specs = spec.textElements.find(
      (element) => element.type === 'specs' && (element.items?.length ?? 0) > 0,
    );
    if (specs) {
      elements.push({
        type: 'specs',
        text: specs.text || '',
        placement: specs.placement === 'top' ? 'center' : specs.placement,
        items: specs.items,
      });
    }

    const cta = spec.textElements.find((element) => element.type === 'cta');
    elements.push({
      type: 'cta',
      text: copy.cta,
      placement: cta?.placement ?? 'bottom',
    });

    return {
      ...spec,
      aspectRatio: context.aspectRatio,
      imagePrompt: hardenImagePrompt(spec.imagePrompt),
      textElements: elements,
    };
  }
}

/**
 * Appends explicit negative guidance. Diffusion models frequently hallucinate
 * signage and gibberish lettering; saying so plainly measurably reduces it, and
 * any text that does slip through would collide with our rendered layer.
 */
export function hardenImagePrompt(prompt: string): string {
  const base = prompt.trim().replace(/\s+/g, ' ');
  const guardrails =
    'no text, no words, no letters, no numbers, no logos, no watermarks, no captions, no signage';
  return base.toLowerCase().includes('no text') ? base : `${base}, ${guardrails}`;
}
