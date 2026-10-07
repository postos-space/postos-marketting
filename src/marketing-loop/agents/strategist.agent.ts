import { Injectable, Logger } from '@nestjs/common';
import { ZodError } from 'zod';
import { AiService } from '../../ai/ai.service.js';
import { PromptContextBuilder } from '../../agents/prompt-context.builder.js';
import { ProviderResponseError } from '../../common/errors/app.errors.js';
import { safeErrorMessage } from '../../common/observability/redact.js';
import type { PostosPlatform } from '../../clients/postos/postos-api.types.js';
import { validateStrategistOutput, type ValidatedBrief } from '../briefs.pure.js';
import {
  PUBLISHABLE_FORMATS,
  STRATEGIST_SCHEMA_NAME,
  StrategistOutputSchema,
  type StrategistOutput,
} from '../marketing.schemas.js';
import {
  STRATEGIST_SYSTEM_PROMPT,
  buildStrategistPrompt,
  type RecentBriefLine,
} from '../prompts/strategist.prompt.js';
import { pillarsOf, type MarketingBrand } from '../services/marketing-brand.service.js';
import type { SignalView } from '../services/signal-store.service.js';
import type { RunHandle } from '../services/agent-run.recorder.js';
import type { DriverView, FocusAnalysis } from './performance-analyst.service.js';

/**
 * Strategist (build plan §7.4): one structured LLM call turns Stage 1 into
 * briefs. Output that fails the schema or the brand rules is retried once with
 * the errors; a second failure aborts the job to the dead-letter queue.
 */

/** Not permanent: SQS redelivers the job, and after three it lands in the DLQ. */
export class StrategistOutputError extends Error {
  constructor(readonly errors: string[]) {
    super(`Strategist output invalid after retry: ${errors.join('; ')}`);
    this.name = 'StrategistOutputError';
  }
}

export interface StrategistPlanInput {
  brand: MarketingBrand;
  kind: 'NEXT_POST' | 'BATCH';
  count: number;
  platforms: PostosPlatform[];
  signals: SignalView[];
  drivers: DriverView[];
  memories: string[];
  recentBriefs: RecentBriefLine[];
  focus?: FocusAnalysis | null;
  feedback?: string | null;
  degraded: string[];
}

export interface StrategistPlan {
  output: StrategistOutput;
  briefs: ValidatedBrief[];
}

@Injectable()
export class StrategistAgent {
  private readonly logger = new Logger(StrategistAgent.name);

  constructor(
    private readonly ai: AiService,
    private readonly prompts: PromptContextBuilder,
  ) {}

  async plan(input: StrategistPlanInput, run?: RunHandle): Promise<StrategistPlan> {
    const signalIds = new Map(input.signals.map((signal, index) => [`S${index + 1}`, signal.id]));
    const driverIds = new Map(input.drivers.map((driver, index) => [`D${index + 1}`, driver.id]));
    const platforms = input.platforms
      .map((platform) => ({ platform, formats: PUBLISHABLE_FORMATS[platform] ?? [] }))
      .filter((entry) => entry.formats.length > 0);
    const pillars = pillarsOf(input.brand);

    let previousErrors: string[] | undefined;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const prompt = buildStrategistPrompt({
        kind: input.kind,
        count: input.count,
        brandBlock: this.prompts.brandBlockFor(input.brand),
        pillars,
        platforms,
        memories: input.memories,
        signals: input.signals.map((signal, index) => ({
          shortId: `S${index + 1}`,
          source: signal.source,
          labels: signal.labels,
          outlierScore: signal.outlierScore,
          brandFit: signal.brandFit,
        })),
        drivers: input.drivers.map((driver, index) => ({ shortId: `D${index + 1}`, driver })),
        recentBriefs: input.recentBriefs,
        focus: input.focus,
        feedback: input.feedback,
        degraded: input.degraded,
        previousErrors,
      });

      let output: StrategistOutput;
      try {
        const result = await this.ai.generateObject({
          system: STRATEGIST_SYSTEM_PROMPT,
          prompt,
          schema: StrategistOutputSchema,
          schemaName: STRATEGIST_SCHEMA_NAME,
          purpose: 'marketing.strategist',
        });
        run?.addUsage(result.usage);
        run?.setModel(result.model);
        output = result.object;
      } catch (error) {
        // Schema failures are the model's to fix; transport failures are not.
        if (!(error instanceof ProviderResponseError || error instanceof ZodError)) throw error;
        previousErrors = [safeErrorMessage(error)];
        this.logger.warn(`Strategist attempt ${attempt} returned invalid output: ${previousErrors[0]}`);
        continue;
      }

      const checked = validateStrategistOutput(output, {
        pillars,
        allowedPlatforms: platforms.map((entry) => entry.platform),
        count: input.count,
        signalIds,
        driverIds,
      });
      if (checked.ok) return checked.value;

      previousErrors = checked.errors;
      this.logger.warn(`Strategist attempt ${attempt} broke plan rules: ${checked.errors.join('; ')}`);
    }

    throw new StrategistOutputError(previousErrors ?? ['no valid output']);
  }
}
