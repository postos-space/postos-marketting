import { Inject, Injectable } from '@nestjs/common';
import {
  DECISION_CLIENT,
  DEFAULT_SCORE_LEVELS,
  normalizeScore,
  type DecisionClient,
  type DecisionQuestion,
} from '../../clients/decision/decision.client.js';
import {
  CTA_TYPE_CRITERIA,
  HOOK_TYPE_CRITERIA,
  OTHER_PILLAR,
  isCtaType,
  isHookType,
  pillarLabels,
  type CtaType,
  type HookType,
} from '../labels.js';

/**
 * Labels a post with Jev against the shared closed lists (build plan §7.1):
 * one call per text, every question batched into it. Used by the Scout for
 * competitor captions and by the Analyst for the brand's own published text.
 */

export interface TagResult {
  hook_type: HookType;
  cta_type: CtaType;
  topic_pillar: string;
  /** 0..1, only when a brand-fit question was asked. */
  brandFit?: number;
  usage?: { inputTokens: number; outputTokens: number };
}

export interface TagOptions {
  pillars: readonly string[];
  /** Ask Jev how well the post fits the brand, described by this sentence. */
  brandProfile?: string;
}

@Injectable()
export class PostTagger {
  constructor(@Inject(DECISION_CLIENT) private readonly decisions: DecisionClient) {}

  async tag(text: string, options: TagOptions): Promise<TagResult> {
    const pillars = pillarLabels(options.pillars);
    const questions: Record<string, DecisionQuestion> = {
      hook_type: {
        type: 'choice',
        instructions: 'How does this social media post open? Pick its hook type.',
        criteria: HOOK_TYPE_CRITERIA,
      },
      cta_type: {
        type: 'choice',
        instructions: 'What does this post ask the reader to do?',
        criteria: CTA_TYPE_CRITERIA,
      },
      topic_pillar: {
        type: 'choice',
        instructions: 'Which of these content pillars is this post about?',
        criteria: Object.fromEntries(
          pillars.map((pillar) => [
            pillar,
            pillar === OTHER_PILLAR ? 'None of the other pillars fits' : null,
          ]),
        ),
      },
    };
    if (options.brandProfile) {
      questions.brand_fit = {
        type: 'score',
        instructions: `How well would a post on this topic, in this style, fit this brand? Brand: ${options.brandProfile}`,
        criteria: DEFAULT_SCORE_LEVELS,
      };
    }

    const result = await this.decisions.decide(text, questions);
    const answers = result.answers as Record<string, { type: string; choice?: string; score?: number }>;

    const hook = answers.hook_type?.choice;
    const cta = answers.cta_type?.choice;
    const pillar = answers.topic_pillar?.choice;
    const canonicalPillar =
      pillars.find((candidate) => candidate.toLowerCase() === pillar?.toLowerCase()) ?? OTHER_PILLAR;

    return {
      hook_type: isHookType(hook) ? hook : 'story',
      cta_type: isCtaType(cta) ? cta : 'none',
      topic_pillar: canonicalPillar,
      ...(options.brandProfile
        ? { brandFit: normalizeScore(answers.brand_fit?.score ?? 0, DEFAULT_SCORE_LEVELS.length) }
        : {}),
      usage: result.usage,
    };
  }
}

/** The one-line brand description Jev scores fit against. */
export function brandProfileLine(brand: {
  name: string;
  industry?: string | null;
  description?: string | null;
  targetAudience?: string | null;
  voice?: string | null;
}): string {
  return [
    brand.name,
    brand.industry && `(${brand.industry})`,
    brand.description && `— ${brand.description}`,
    brand.targetAudience && `Audience: ${brand.targetAudience}.`,
    brand.voice && `Voice: ${brand.voice}.`,
  ]
    .filter(Boolean)
    .join(' ')
    .slice(0, 600);
}
