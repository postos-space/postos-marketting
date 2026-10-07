import { Injectable, Logger } from '@nestjs/common';
import { AiService } from '../../ai/ai.service.js';
import { PromptContextBuilder } from '../../agents/prompt-context.builder.js';
import { safeErrorMessage } from '../../common/observability/redact.js';
import { getPlatformProfile } from '../../config/platform.config.js';
import { normalizeHashtags, validateWriterOutput } from '../briefs.pure.js';
import {
  WRITER_SCHEMA_NAME,
  WriterOutputSchema,
  type BriefDraft,
  type BriefSpec,
} from '../marketing.schemas.js';
import { buildWriterPrompt, writerSystemPrompt } from '../prompts/writer.prompt.js';
import type { MarketingBrand } from '../services/marketing-brand.service.js';
import type { SignalView } from '../services/signal-store.service.js';
import type { RunHandle } from '../services/agent-run.recorder.js';
import { describeDriver, type DriverView } from './performance-analyst.service.js';

/**
 * Writer (build plan §7.4): one structured call per brief returns every
 * platform variant with its hashtags, plus the render spec when the post needs
 * an image. A failure is retried once; the second failure drops the brief.
 */

export class WriterFailedError extends Error {
  constructor(reason: string) {
    super(`Writer failed twice: ${reason}`);
    this.name = 'WriterFailedError';
  }
}

export interface WriterInput {
  brand: MarketingBrand;
  brief: BriefSpec;
  signals: SignalView[];
  drivers: DriverView[];
  memories: string[];
  recentOpenings: string[];
  requireRenderSpec: boolean;
  revision?: { reason: string; previous: BriefDraft | null } | null;
}

@Injectable()
export class WriterAgent {
  private readonly logger = new Logger(WriterAgent.name);

  constructor(
    private readonly ai: AiService,
    private readonly prompts: PromptContextBuilder,
  ) {}

  async write(input: WriterInput, run?: RunHandle): Promise<BriefDraft> {
    const system = writerSystemPrompt(this.prompts.systemPreamble('copywriter'));
    // Briefs carry no product, so the block states that no product claims are allowed.
    const productBlock = this.prompts.productBlockFor(null);

    let previousErrors: string[] | undefined;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const prompt = buildWriterPrompt({
        brandBlock: this.prompts.brandBlockFor(input.brand),
        productBlock,
        brief: input.brief,
        signalNotes: input.signals.map(describeSignal),
        driverNotes: input.drivers.map(describeDriverNote),
        memories: input.memories,
        recentOpenings: input.recentOpenings,
        needsRenderSpec: input.requireRenderSpec,
        revision: input.revision,
        previousErrors,
      });

      try {
        const result = await this.ai.generateObject({
          system,
          prompt,
          schema: WriterOutputSchema,
          schemaName: WRITER_SCHEMA_NAME,
          purpose: 'marketing.writer',
        });
        run?.addUsage(result.usage);
        run?.setModel(result.model);

        const checked = validateWriterOutput(result.object, input.brief, {
          requireRenderSpec: input.requireRenderSpec,
        });
        if (!checked.ok) {
          previousErrors = checked.errors;
          this.logger.warn(`Writer attempt ${attempt} broke the brief: ${checked.errors.join('; ')}`);
          continue;
        }

        return {
          variants: checked.value.variants.map((variant) => ({
            platform: variant.platform,
            text: variant.text.trim(),
            hashtags: normalizeHashtags(
              variant.hashtags,
              getPlatformProfile(variant.platform).hashtagRange[1],
            ),
          })),
          renderSpec: input.requireRenderSpec ? checked.value.renderSpec : null,
          model: result.model,
        };
      } catch (error) {
        previousErrors = [safeErrorMessage(error)];
        this.logger.warn(`Writer attempt ${attempt} failed: ${previousErrors[0]}`);
      }
    }

    throw new WriterFailedError((previousErrors ?? ['no output']).join('; '));
  }
}

/** LLM-free: labels and scores only, never a caption, handle or link. */
export function describeSignal(signal: SignalView): string {
  const { labels } = signal;
  return `${signal.source === 'COMPETITOR' ? 'A competitor' : 'A top hashtag'} ${labels.format.replace('_', ' ')} post with a ${labels.hook_type.replace('_', '-')} hook and a "${labels.cta_type}" call to action on the "${labels.topic_pillar}" pillar ran at ${signal.outlierScore.toFixed(1)}× normal engagement.`;
}

function describeDriverNote(driver: DriverView): string {
  return driver.source === 'own'
    ? `This brand's own data: ${describeDriver(driver.feature, driver.value)} perform at ${(driver.lift ?? 0).toFixed(2)}× its median (n=${driver.n}).`
    : `In the market: ${describeDriver(driver.feature, driver.value)} appear in ${driver.n} of the top posts.`;
}
