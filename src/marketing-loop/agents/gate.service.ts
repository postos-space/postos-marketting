import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { PostBrief } from '@prisma/client';
import { ZodError } from 'zod';
import { AiService } from '../../ai/ai.service.js';
import {
  ProviderAuthError,
  ProviderResponseError,
  UpstreamRateLimitError,
  UpstreamTimeoutError,
  UpstreamUnavailableError,
} from '../../common/errors/app.errors.js';
import { safeErrorMessage } from '../../common/observability/redact.js';
import { AppConfig, CONFIG_KEY } from '../../config/configuration.js';
import {
  POSTOS_API,
  PostosValidationError,
  type PostosApi,
} from '../../clients/postos/postos-api.client.js';
import type { PostosPlatform } from '../../clients/postos/postos-api.types.js';
import { buildServiceDraftRequest } from '../briefs.pure.js';
import {
  combineBrandCheck,
  decideGate,
  findBannedWords,
  originalityDecision,
  type BrandCheckVerdict,
  type GateDecision,
  type OriginalityResult,
} from '../gate.pure.js';
import {
  BRAND_CHECK_SCHEMA_NAME,
  BrandCheckOutputSchema,
  type BriefDraft,
  type BriefSpec,
} from '../marketing.schemas.js';
import { minhash } from '../minhash.pure.js';
import {
  BRAND_CHECK_SYSTEM_PROMPT,
  NO_APPROVED_FACTS,
  buildBrandCheckPrompt,
} from '../prompts/brand-check.prompt.js';
import type { RunHandle } from '../services/agent-run.recorder.js';
import { BriefService } from '../services/brief.service.js';
import type { MarketingBrand } from '../services/marketing-brand.service.js';
import { SignalStore } from '../services/signal-store.service.js';

/**
 * The gate (build plan §7.4): post-agent's dry-run validation (platform rules
 * live only there), the brand check on AI_TAGGING_MODEL, and the MinHash
 * originality guard. The decision itself is `decideGate`; this class gathers
 * its inputs.
 */

export interface GateOutcome {
  decision: GateDecision;
  validation: { valid: boolean; summary: string };
  brandCheck: BrandCheckVerdict | 'skipped';
  originality: OriginalityResult;
}

/** Room for a verdict per variant. */
const BRAND_CHECK_MAX_TOKENS = 2048;

/** The model could not give a usable answer: the check is skipped, never passed. */
function isModelUnavailable(error: unknown): boolean {
  return (
    error instanceof UpstreamUnavailableError ||
    error instanceof UpstreamTimeoutError ||
    error instanceof UpstreamRateLimitError ||
    error instanceof ProviderAuthError ||
    error instanceof ProviderResponseError ||
    error instanceof ZodError
  );
}

@Injectable()
export class GateService {
  private readonly logger = new Logger(GateService.name);
  /** AI_TAGGING_MODEL. */
  private readonly model: string;

  constructor(
    @Inject(POSTOS_API) private readonly postos: PostosApi,
    private readonly ai: AiService,
    private readonly signals: SignalStore,
    private readonly briefs: BriefService,
    configService: ConfigService,
  ) {
    this.model = configService.getOrThrow<AppConfig>(CONFIG_KEY).ai.taggingModel;
  }

  async check(input: {
    brand: MarketingBrand;
    brief: Pick<PostBrief, 'id' | 'signalIds' | 'revisionsUsed'>;
    spec: BriefSpec;
    draft: BriefDraft;
    mediaId: string | null;
    accounts: Partial<Record<PostosPlatform, string>>;
    /** The gate's AgentRun: the brand check's tokens and model. */
    run?: RunHandle;
  }): Promise<GateOutcome> {
    const { brand, brief, spec, draft } = input;

    const validation = await this.validate(input);
    const brandCheck = await this.brandCheck(brand, spec, draft, input.run);
    const bannedWordsFound = [
      ...new Set(draft.variants.flatMap((variant) => findBannedWords(variant.text, brand.bannedWords))),
    ];

    const briefSignalFingerprints = await this.signals.fingerprintsFor(brand.id, brief.signalIds);
    const originality = originalityDecision({
      variantFingerprints: draft.variants.map((variant) => minhash(variant.text)),
      briefSignalFingerprints,
      brandSignalFingerprints: briefSignalFingerprints.length
        ? []
        : await this.signals.brandFingerprints(brand.id),
      ownDraftFingerprints: await this.briefs.ownDraftFingerprints(brand.id, brief.id),
    });

    const decision = decideGate({
      validation,
      brandCheck,
      bannedWordsFound,
      originality,
      revisionsUsed: brief.revisionsUsed,
    });
    return { decision, validation, brandCheck, originality };
  }

  private async validate(input: {
    brand: MarketingBrand;
    brief: Pick<PostBrief, 'id'>;
    spec: BriefSpec;
    draft: BriefDraft;
    mediaId: string | null;
    accounts: Partial<Record<PostosPlatform, string>>;
  }): Promise<{ valid: boolean; summary: string }> {
    const request = buildServiceDraftRequest({
      briefId: input.brief.id,
      brief: input.spec,
      draft: input.draft,
      mediaId: input.mediaId,
      accounts: input.accounts,
      // Validation does not depend on these; the real values go with the handoff.
      brandCheck: 'skipped',
      originality: 'unchecked',
    });
    try {
      const result = await this.postos.forBrand(input.brand).validateDraft(request);
      const summary = result.variants
        .filter((variant) => variant.errors.length)
        .map(
          (variant) =>
            `${variant.platform}: ${variant.errors.map((error) => `${error.code} ${error.message}`.trim()).join('; ')}`,
        )
        .join(' | ');
      return { valid: result.valid, summary: summary || (result.valid ? '' : 'rejected') };
    } catch (error) {
      if (error instanceof PostosValidationError) return { valid: false, summary: error.summary() };
      // Any other answer (a refused key, a broken link, an outage) is the write
      // job's gate step to classify and alert on: see WriteJob.gateStep.
      throw error;
    }
  }

  /**
   * One structured call for the whole draft, a verdict per variant; the
   * draft's verdict is the worst of them. Model unavailable (or an answer
   * that misses a variant) → `skipped`, never a silent pass.
   */
  private async brandCheck(
    brand: MarketingBrand,
    spec: BriefSpec,
    draft: BriefDraft,
    run?: RunHandle,
  ): Promise<BrandCheckVerdict | 'skipped'> {
    try {
      const result = await this.ai.generateObject({
        model: this.model,
        system: BRAND_CHECK_SYSTEM_PROMPT,
        prompt: buildBrandCheckPrompt({
          brand: {
            name: brand.name,
            voice: brand.voice,
            audience: brand.targetAudience,
            bannedTopics: brand.bannedTopics,
            bannedWords: brand.bannedWords,
            approvedFacts: NO_APPROVED_FACTS,
          },
          brief: { hook_type: spec.hook_type, cta_type: spec.cta_type, angle: spec.angle },
          variants: draft.variants.map((variant) => ({ platform: variant.platform, text: variant.text })),
        }),
        schema: BrandCheckOutputSchema,
        schemaName: BRAND_CHECK_SCHEMA_NAME,
        purpose: 'marketing.brand_check',
        effort: 'low',
        maxTokens: BRAND_CHECK_MAX_TOKENS,
      });
      run?.addUsage(result.usage);
      run?.setModel(result.model);
      const verdict = combineBrandCheck(
        result.object.variants,
        draft.variants.map((variant) => variant.platform),
      );
      if (verdict) return verdict;
      this.logger.warn('Brand check answered without every variant; continuing with brandCheck: skipped');
      return 'skipped';
    } catch (error) {
      if (isModelUnavailable(error)) {
        this.logger.warn(`Brand check unavailable; continuing with brandCheck: skipped (${safeErrorMessage(error)})`);
        return 'skipped';
      }
      throw error;
    }
  }
}
