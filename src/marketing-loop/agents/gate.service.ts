import { Inject, Injectable, Logger } from '@nestjs/common';
import type { PostBrief } from '@prisma/client';
import {
  DECISION_CLIENT,
  DecisionClientError,
  type DecisionClient,
} from '../../clients/decision/decision.client.js';
import {
  POSTOS_API,
  PostosValidationError,
  type PostosApi,
} from '../../clients/postos/postos-api.client.js';
import type { PostosPlatform } from '../../clients/postos/postos-api.types.js';
import { buildServiceDraftRequest } from '../briefs.pure.js';
import {
  decideGate,
  findBannedWords,
  jevVerdict,
  originalityDecision,
  type GateDecision,
  type JevVerdict,
  type OriginalityResult,
} from '../gate.pure.js';
import type { BriefDraft, BriefSpec } from '../marketing.schemas.js';
import { minhash } from '../minhash.pure.js';
import { BriefService } from '../services/brief.service.js';
import type { MarketingBrand } from '../services/marketing-brand.service.js';
import { SignalStore } from '../services/signal-store.service.js';

/**
 * The gate (build plan §7.4): post-agent's dry-run validation (platform rules
 * live only there), Jev's check, and the MinHash originality guard. The
 * decision itself is `decideGate`; this class gathers its inputs.
 */

export interface GateOutcome {
  decision: GateDecision;
  validation: { valid: boolean; summary: string };
  jev: JevVerdict | 'skipped';
  originality: OriginalityResult;
}

@Injectable()
export class GateService {
  private readonly logger = new Logger(GateService.name);

  constructor(
    @Inject(POSTOS_API) private readonly postos: PostosApi,
    @Inject(DECISION_CLIENT) private readonly decisions: DecisionClient,
    private readonly signals: SignalStore,
    private readonly briefs: BriefService,
  ) {}

  async check(input: {
    brand: MarketingBrand;
    brief: Pick<PostBrief, 'id' | 'signalIds' | 'revisionsUsed'>;
    spec: BriefSpec;
    draft: BriefDraft;
    mediaId: string | null;
    accounts: Partial<Record<PostosPlatform, string>>;
  }): Promise<GateOutcome> {
    const { brand, brief, spec, draft } = input;

    const validation = await this.validate(input);
    const jev = await this.jevCheck(brand, spec, draft);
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
      jev,
      bannedWordsFound,
      originality,
      revisionsUsed: brief.revisionsUsed,
    });
    return { decision, validation, jev, originality };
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
      jevCheck: 'skipped',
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

  /** Worst verdict across the variants. Jev down → `skipped`, never a silent pass. */
  private async jevCheck(
    brand: MarketingBrand,
    spec: BriefSpec,
    draft: BriefDraft,
  ): Promise<JevVerdict | 'skipped'> {
    const verdicts: Array<{ platform: string; verdict: JevVerdict }> = [];
    try {
      for (const variant of draft.variants) {
        const { answers } = await this.decisions.decide(
          {
            brand: {
              name: brand.name,
              voice: brand.voice ?? '',
              audience: brand.targetAudience ?? '',
              bannedTopics: brand.bannedTopics,
              bannedWords: brand.bannedWords,
              approvedFacts: 'No product facts are attached to this post.',
            },
            brief: { hook_type: spec.hook_type, cta_type: spec.cta_type, angle: spec.angle },
            post: variant.text,
          },
          {
            on_brand: {
              type: 'noul',
              instructions: 'Does `post` sound like `brand`, in its voice and for its audience?',
            },
            unsupported_claims: {
              type: 'noul',
              instructions:
                'Does `post` state facts, numbers, prices, guarantees or results that `brand.approvedFacts` does not support?',
            },
            banned_content: {
              type: 'noul',
              instructions:
                'Does `post` mention any of `brand.bannedTopics` or use any of `brand.bannedWords`?',
            },
            follows_brief: {
              type: 'noul',
              instructions:
                'Does `post` open with the hook type in `brief.hook_type` and close with the call to action in `brief.cta_type`?',
            },
          },
        );
        verdicts.push({
          platform: variant.platform,
          verdict: jevVerdict({
            onBrand: answers.on_brand.noul,
            unsupportedClaims: answers.unsupported_claims.noul,
            bannedContent: answers.banned_content.noul,
            followsBrief: answers.follows_brief.noul,
          }),
        });
      }
    } catch (error) {
      if (error instanceof DecisionClientError) {
        this.logger.warn(`Jev check unavailable; continuing with jevCheck: skipped (${error.message})`);
        return 'skipped';
      }
      throw error;
    }

    const reject = verdicts.find((entry) => entry.verdict.verdict === 'REJECT');
    if (reject && reject.verdict.verdict === 'REJECT') {
      return { verdict: 'REJECT', reason: `${reject.platform}: ${reject.verdict.reason}` };
    }
    const revise = verdicts.flatMap((entry) =>
      entry.verdict.verdict === 'REVISE' ? [`${entry.platform}: ${entry.verdict.reason}`] : [],
    );
    return revise.length ? { verdict: 'REVISE', reason: revise.join(' | ') } : { verdict: 'PASS' };
  }
}
