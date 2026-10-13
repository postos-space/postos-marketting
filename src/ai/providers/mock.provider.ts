import { Injectable } from '@nestjs/common';
import {
  CAROUSEL_DESIGN_SCHEMA_NAME,
  CAROUSEL_SLIDES_SCHEMA_NAME,
  COPY_SCHEMA_NAME,
  HASHTAGS_SCHEMA_NAME,
  QA_SCHEMA_NAME,
  STRATEGY_SCHEMA_NAME,
  VIDEO_PLAN_SCHEMA_NAME,
  VISUAL_SCHEMA_NAME,
} from '../../agents/agent.schemas.js';
import { ProviderResponseError } from '../../common/errors/app.errors.js';
import {
  BRAND_CHECK_SCHEMA_NAME,
  STRATEGIST_SCHEMA_NAME,
  TAGGER_SCHEMA_NAME,
  WRITER_SCHEMA_NAME,
} from '../../marketing-loop/marketing.schemas.js';
import {
  mockBrandCheckFixture,
  mockStrategistFixture,
  mockTaggerFixture,
  mockWriterFixture,
} from './mock-marketing.fixtures.js';
import { POST_DESIGN_SCHEMA_NAME } from '../../post-image/post-image.schemas.js';
import {
  AIProvider,
  GenerateObjectInput,
  GenerateObjectResult,
  GenerateTextInput,
  GenerateTextResult,
} from '../interfaces/ai-provider.interface.js';

/**
 * Deterministic offline provider. It lets `docker compose up` and the test
 * suite exercise the full orchestration path — including QA and rendering —
 * with no API key and no network.
 *
 * Fixtures are validated against the caller's schema before being returned, so
 * a schema change surfaces here as a loud failure rather than drifting silently.
 */
@Injectable()
export class MockAIProvider implements AIProvider {
  readonly name = 'mock';
  readonly model = 'mock-deterministic-v1';

  async generateText(input: GenerateTextInput): Promise<GenerateTextResult> {
    return {
      text: `[mock:${input.purpose ?? 'text'}] ${input.prompt.slice(0, 160)}`,
      model: this.model,
      provider: this.name,
      latencyMs: 1,
    };
  }

  async generateObject<T>(
    input: GenerateObjectInput<T>,
  ): Promise<GenerateObjectResult<T>> {
    const fixture = this.fixtureFor(input.schemaName, input.prompt);
    const parsed = input.schema.safeParse(fixture);

    if (!parsed.success) {
      throw new ProviderResponseError(
        this.name,
        `fixture for "${input.schemaName}" no longer satisfies its schema: ${parsed.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; ')}`,
      );
    }

    return {
      object: parsed.data,
      model: this.model,
      provider: this.name,
      latencyMs: 1,
      raw: JSON.stringify(fixture),
    };
  }

  /**
   * Pulls the topic out of the prompt purely so mock output looks coherent in
   * local demos; the mock never reasons about it.
   */
  private topicFrom(prompt: string): string {
    const match = prompt.match(/^\s*Topic:\s*(.+)$/im);
    return match?.[1]?.trim().slice(0, 80) || 'the featured product';
  }

  private fixtureFor(schemaName: string, prompt: string): unknown {
    const topic = this.topicFrom(prompt);

    switch (schemaName) {
      case POST_DESIGN_SCHEMA_NAME:
        return mockPostDesignFixture(prompt);

      case STRATEGY_SCHEMA_NAME:
        return {
          angle: `Lead with the single most concrete benefit of ${topic}.`,
          hook: `The part of ${topic} nobody mentions`,
          keyMessage: `${topic}, explained in one line.`,
          tone: 'confident, plain-spoken',
          audience: 'Existing followers plus in-market buyers researching options',
          cta: 'See the details',
          visualDirection:
            'Clean product-forward scene, generous negative space for typography',
        };

      case COPY_SCHEMA_NAME:
        return {
          hook: `The part of ${topic} nobody mentions`,
          headline: 'BUILT FOR THE DETAILS',
          subtitle: 'Designed around how you actually use it',
          body: `Here is what changes when you switch to ${topic}. No inflated claims — just the specifics that matter day to day.`,
          caption: `The part of ${topic} nobody mentions.\n\nWe designed around the details people actually notice. Tell us which one matters most to you.`,
          cta: 'See the details',
        };

      case HASHTAGS_SCHEMA_NAME:
        return {
          hashtags: [
            '#design',
            '#product',
            '#everydaycarry',
            '#madewell',
            '#newrelease',
            '#craft',
          ],
        };

      case VISUAL_SCHEMA_NAME:
        return {
          concept: `Hero shot of ${topic} on a calm, tactile surface`,
          style: 'editorial product photography, minimal, high clarity',
          composition: 'Subject slightly off-centre, clear upper third for text',
          subject: topic,
          background: 'Soft gradient backdrop with a subtle surface shadow',
          lighting: 'Large soft key from upper left, gentle rim separation',
          camera: '50mm equivalent, f/4, eye-level',
          colorPalette: ['#111111', '#F5F3EF', '#FF4D2E'],
          aspectRatio: '4:5',
          imagePrompt: `Editorial product photograph of ${topic} on a matte stone surface, soft directional studio lighting from the upper left, gentle gradient backdrop, generous empty space in the upper third, no text, no lettering, no watermarks, photorealistic, sharp focus`,
          textElements: [
            { type: 'headline', text: 'BUILT FOR THE DETAILS', placement: 'top' },
            {
              type: 'subtitle',
              text: 'Designed around how you actually use it',
              placement: 'top',
            },
            { type: 'cta', text: 'See the details', placement: 'bottom' },
          ],
        };

      case CAROUSEL_DESIGN_SCHEMA_NAME:
        return {
          theme: `A three-beat explainer about ${topic}`,
          visualStyle: 'Consistent matte studio surfaces with one accent colour',
          colorPalette: ['#111111', '#F5F3EF', '#FF4D2E'],
          typography: { headlineWeight: 800, headlineCase: 'upper', bodyWeight: 400 },
          layoutSystem: 'Headline in the upper third, body beneath, wide margins',
          backgroundStyle: 'Soft vertical gradient, identical treatment on every slide',
        };

      case CAROUSEL_SLIDES_SCHEMA_NAME:
        return {
          slides: [
            {
              number: 1,
              purpose: 'hook',
              headline: 'MOST PEOPLE GET THIS WRONG',
              body: `A quick look at ${topic}.`,
              visualPrompt: `Editorial photograph of ${topic} on a matte surface, soft studio light, empty upper third, no text`,
            },
            {
              number: 2,
              purpose: 'problem',
              headline: 'THE USUAL TRADE-OFF',
              body: 'You normally give something up to get the thing you wanted.',
              visualPrompt:
                'Two contrasting objects side by side on a matte surface, soft studio light, no text',
            },
            {
              number: 3,
              purpose: 'solution',
              headline: 'A BETTER DEFAULT',
              body: 'Designed so the trade-off stops being your problem.',
              visualPrompt: `Close detail of ${topic} showing its build quality, soft studio light, no text`,
              cta: 'See the details',
            },
          ],
        };

      case VIDEO_PLAN_SCHEMA_NAME:
        return {
          title: `${topic}: what actually matters`,
          premise: `A short, concrete walkthrough of ${topic} without the marketing gloss.`,
          durationSeconds: 30,
          hook: 'Stop scrolling — this takes nine seconds to explain.',
          scenes: [
            {
              number: 1,
              durationSeconds: 3,
              shot: 'Tight handheld push-in on the product',
              onScreenText: 'THE DETAIL',
              voiceover: 'Here is the part nobody mentions.',
            },
            {
              number: 2,
              durationSeconds: 12,
              shot: 'Overhead demo of the product in use',
              onScreenText: 'IN PRACTICE',
              voiceover: 'This is what it changes in normal use.',
              bRoll: 'Hands adjusting the product',
            },
            {
              number: 3,
              durationSeconds: 15,
              shot: 'Slow orbit, product centred',
              onScreenText: 'SEE THE DETAILS',
              voiceover: 'If that matters to you, take a closer look.',
            },
          ],
          soundDirection: 'Understated percussive bed, no voice filters',
          thumbnailConcept: 'Product centred, one bold word, high contrast',
          cta: 'See the details',
        };

      case QA_SCHEMA_NAME:
        // The mock always passes; deterministic QA rules run separately and are
        // what the tests actually assert against.
        return { passed: true, issues: [], warnings: [] };

      case STRATEGIST_SCHEMA_NAME:
        return mockStrategistFixture(prompt);

      case WRITER_SCHEMA_NAME:
        return mockWriterFixture(prompt);

      case TAGGER_SCHEMA_NAME:
        return mockTaggerFixture(prompt);

      case BRAND_CHECK_SCHEMA_NAME:
        return mockBrandCheckFixture(prompt);

      default:
        throw new ProviderResponseError(
          this.name,
          `no fixture registered for schema "${schemaName}"`,
        );
    }
  }
}

/** A design that uses whatever screenshots the prompt lists, so local demos render a real mockup. */
function mockPostDesignFixture(prompt: string): unknown {
  const shots = [...prompt.matchAll(/^S(\d+): (desktop|mobile),/gm)].map((match) => ({
    index: Number(match[1]),
    kind: match[2],
  }));
  const desktop = shots.find((shot) => shot.kind === 'desktop');
  const mobile = shots.find((shot) => shot.kind === 'mobile');
  const layout = desktop && mobile ? 'browser_and_phone' : desktop ? 'browser_hero' : mobile ? 'phone_hero' : 'statement';
  return {
    layout,
    screenshots: [desktop, mobile].filter(Boolean).map((shot) => shot!.index),
    eyebrow: 'JUST SHIPPED',
    headline: 'Built fast. Built to last.',
    subtext: 'A look at our latest launch',
    cta: 'Link in bio',
    palette: { background: '#111111', backgroundEnd: '#2B2B33', text: '#FFFFFF', accent: '#FF4D2E' },
    rationale: 'Mock design: a device mockup with a short benefit headline, the format launch posts commonly use.',
  };
}
