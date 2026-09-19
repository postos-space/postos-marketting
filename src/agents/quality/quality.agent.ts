import { Injectable } from '@nestjs/common';
import { AiService } from '../../ai/ai.service.js';
import { LayoutBox } from '../../image/layout-composer.service.js';
import {
  Copy,
  QA_SCHEMA_NAME,
  QaFinding,
  QaResult,
  QaResultSchema,
  Strategy,
} from '../agent.schemas.js';
import { AgentResult, GenerationContext } from '../agent.types.js';
import { PromptContextBuilder } from '../prompt-context.builder.js';

export interface QaSubject {
  strategy: Strategy;
  copy: Copy;
  hashtags: string[];
  /** Present for image posts and carousels. */
  image?: {
    width: number;
    height: number;
    expectedWidth: number;
    expectedHeight: number;
    boxes: LayoutBox[];
    hasLogo: boolean;
    bytes: number;
  };
  slideCount?: number;
}

/**
 * QualityAgent (§17).
 *
 * Two complementary passes:
 *
 *  - Deterministic checks catch everything that is decidable — lengths, hashtag
 *    counts, banned words, dimensions, geometric overlap, missing logo, numeric
 *    claims absent from the approved facts. These are reliable and free, and an
 *    LLM should never be asked to count characters.
 *  - The model pass judges what rules cannot: voice fit, clarity, whether the
 *    hook actually hooks, whether a claim is subtly unsupported.
 *
 * A critical finding from either pass fails the attempt.
 */
@Injectable()
export class QualityAgent {
  readonly name = 'QualityAgent';

  constructor(
    private readonly ai: AiService,
    private readonly prompts: PromptContextBuilder,
  ) {}

  async run(
    context: GenerationContext,
    subject: QaSubject,
  ): Promise<AgentResult<QaResult>> {
    const deterministic = this.runRuleChecks(context, subject);

    let modelResult: QaResult = { passed: true, issues: [], warnings: [] };
    let meta = {
      agent: this.name,
      provider: 'rule-based',
      model: 'deterministic',
      latencyMs: 0,
    };

    try {
      const result = await this.runModelReview(context, subject);
      modelResult = result.output;
      meta = result.meta;
    } catch {
      // A review failure must not block a generation that passed every hard
      // rule; it is recorded as a warning instead.
      deterministic.warnings.push({
        severity: 'warning',
        category: 'other',
        message: 'Editorial review pass was unavailable; only rule checks ran.',
      });
    }

    const issues = [...deterministic.issues, ...modelResult.issues];
    const warnings = [...deterministic.warnings, ...modelResult.warnings];

    return {
      output: { passed: issues.length === 0, issues, warnings },
      meta,
    };
  }

  /** Everything decidable without a model. */
  runRuleChecks(context: GenerationContext, subject: QaSubject): QaResult {
    const issues: QaFinding[] = [];
    const warnings: QaFinding[] = [];
    const profile = context.platformProfile;
    const { copy, hashtags } = subject;

    // ── Platform: caption length ──────────────────────────────────────────
    const captionLength = copy.caption.length;
    if (captionLength > profile.captionHardLimit) {
      issues.push({
        severity: 'critical',
        category: 'platform',
        field: 'caption',
        message: `Caption is ${captionLength} characters, over the ${profile.label} limit of ${profile.captionHardLimit}.`,
      });
    } else {
      const [minTarget, maxTarget] = profile.captionTargetChars;
      if (captionLength > maxTarget) {
        warnings.push({
          severity: 'warning',
          category: 'platform',
          field: 'caption',
          message: `Caption is ${captionLength} characters; ${profile.label} performs better under ${maxTarget}.`,
        });
      } else if (captionLength < minTarget) {
        warnings.push({
          severity: 'warning',
          category: 'platform',
          field: 'caption',
          message: `Caption is only ${captionLength} characters; under ${minTarget} tends to read as thin on ${profile.label}.`,
        });
      }
    }

    // ── Platform: hashtags ────────────────────────────────────────────────
    const [minTags, maxTags] = profile.hashtagRange;
    if (hashtags.length > maxTags) {
      issues.push({
        severity: 'critical',
        category: 'platform',
        field: 'hashtags',
        message: `${hashtags.length} hashtags exceeds the ${maxTags} appropriate for ${profile.label}.`,
      });
    } else if (hashtags.length < minTags) {
      warnings.push({
        severity: 'warning',
        category: 'platform',
        field: 'hashtags',
        message: `${hashtags.length} hashtags is below the ${minTags}–${maxTags} range for ${profile.label}.`,
      });
    }
    const malformed = hashtags.filter((tag) => !/^#[\p{L}\p{N}_]+$/u.test(tag));
    if (malformed.length) {
      issues.push({
        severity: 'critical',
        category: 'platform',
        field: 'hashtags',
        message: `Malformed hashtags: ${malformed.join(', ')}.`,
      });
    }

    // Hashtags inside the caption double up with the hashtag field.
    if (/(^|\s)#[\p{L}\p{N}_]+/u.test(copy.caption)) {
      warnings.push({
        severity: 'warning',
        category: 'copy',
        field: 'caption',
        message: 'Caption contains inline hashtags; hashtags are appended separately.',
      });
    }

    // ── Brand: banned words and topics ────────────────────────────────────
    const haystack = [
      copy.hook,
      copy.headline,
      copy.subtitle ?? '',
      copy.body,
      copy.caption,
      copy.cta,
      hashtags.join(' '),
    ]
      .join('\n')
      .toLowerCase();

    for (const word of context.brand.bannedWords) {
      const term = word.trim().toLowerCase();
      if (!term) continue;
      if (containsTerm(haystack, term)) {
        issues.push({
          severity: 'critical',
          category: 'brand',
          message: `Copy uses the forbidden term "${word}".`,
        });
      }
    }
    for (const topic of context.brand.bannedTopics) {
      const term = topic.trim().toLowerCase();
      if (!term) continue;
      if (containsTerm(haystack, term)) {
        issues.push({
          severity: 'critical',
          category: 'brand',
          message: `Copy touches the forbidden topic "${topic}".`,
        });
      }
    }

    // ── Claims: numbers and prices must trace to approved facts ───────────
    issues.push(...this.checkUnsupportedClaims(context, copy));

    // ── Copy: structural sanity ───────────────────────────────────────────
    if (copy.headline.length > 60) {
      warnings.push({
        severity: 'warning',
        category: 'image',
        field: 'headline',
        message: `Headline is ${copy.headline.length} characters; it will render small on the image.`,
      });
    }
    if (/\b(as an ai|language model|i cannot|i'm unable)\b/i.test(haystack)) {
      issues.push({
        severity: 'critical',
        category: 'copy',
        message: 'Copy contains assistant meta-commentary.',
      });
    }
    if (/(lorem ipsum|\[insert|\{\{|placeholder|TODO)/i.test(haystack)) {
      issues.push({
        severity: 'critical',
        category: 'copy',
        message: 'Copy contains placeholder text.',
      });
    }
    if (profile.emojiPolicy === 'none' && containsEmoji(copy.caption)) {
      issues.push({
        severity: 'critical',
        category: 'platform',
        field: 'caption',
        message: `${profile.label} copy should not use emoji.`,
      });
    }

    // ── Image: dimensions, overlap, safe area, logo ───────────────────────
    if (subject.image) {
      const image = subject.image;

      if (
        image.width !== image.expectedWidth ||
        image.height !== image.expectedHeight
      ) {
        issues.push({
          severity: 'critical',
          category: 'image',
          message: `Rendered image is ${image.width}x${image.height}, expected ${image.expectedWidth}x${image.expectedHeight}.`,
        });
      }

      for (const overlap of findOverlaps(image.boxes)) {
        issues.push({
          severity: 'critical',
          category: 'image',
          message: `Layout elements "${overlap.a}" and "${overlap.b}" overlap by ${overlap.pixels}px vertically.`,
        });
      }

      for (const box of image.boxes) {
        if (box.y < 0 || box.y + box.height > image.height) {
          issues.push({
            severity: 'critical',
            category: 'image',
            message: `Element "${box.id}" falls outside the canvas.`,
          });
        }
      }

      if (!image.hasLogo) {
        warnings.push({
          severity: 'warning',
          category: 'brand',
          message: 'No brand logo was placed on the image.',
        });
      }

      if (image.bytes < 8 * 1024) {
        issues.push({
          severity: 'critical',
          category: 'image',
          message: `Rendered image is only ${image.bytes} bytes, which suggests a failed render.`,
        });
      }
    }

    if (subject.slideCount !== undefined && subject.slideCount < 2) {
      issues.push({
        severity: 'critical',
        category: 'platform',
        message: `A carousel needs at least 2 slides; got ${subject.slideCount}.`,
      });
    }

    return { passed: issues.length === 0, issues, warnings };
  }

  /**
   * Flags numeric and price claims that do not appear in the approved facts.
   *
   * Conservative by design: only figures that look like claims (percentages,
   * currency, "N hours/years/x") are checked, and anything already present in
   * the product data passes. Over-flagging here would block valid copy.
   */
  private checkUnsupportedClaims(
    context: GenerationContext,
    copy: Copy,
  ): QaFinding[] {
    const findings: QaFinding[] = [];
    const text = [copy.headline, copy.subtitle ?? '', copy.body, copy.caption].join(' ');

    const approved = this.approvedFactText(context);

    const currencyClaims = text.match(/(?:[$€£¥]\s?\d[\d,.]*|\b\d[\d,.]*\s?(?:usd|eur|gbp|inr)\b)/gi) ?? [];
    const percentClaims = text.match(/\b\d{1,3}(?:\.\d+)?\s?%/g) ?? [];
    const quantityClaims =
      text.match(
        /\b\d[\d,.]*\s?(?:hours?|hrs?|minutes?|days?|weeks?|months?|years?|x|times|customers?|users?|reviews?|stars?)\b/gi,
      ) ?? [];

    const hasPrice = context.product?.price !== null && context.product?.price !== undefined;

    for (const claim of currencyClaims) {
      if (!hasPrice || !approved.includes(digitsOf(claim))) {
        findings.push({
          severity: 'critical',
          category: 'claims',
          message: `Copy states the price or monetary figure "${claim.trim()}", which is not in the approved product facts.`,
        });
      }
    }

    for (const claim of [...percentClaims, ...quantityClaims]) {
      if (!approved.includes(digitsOf(claim))) {
        findings.push({
          severity: 'critical',
          category: 'claims',
          message: `Copy states "${claim.trim()}", which is not supported by the approved product facts.`,
        });
      }
    }

    // Superlatives and guarantees need explicit backing.
    const superlatives =
      text.match(
        /\b(?:the\s+)?(?:best|#1|number one|world'?s\s+\w+est|guaranteed|clinically proven|award-winning|certified)\b/gi,
      ) ?? [];
    for (const claim of superlatives) {
      const supported = context.product?.proofPoints.some((point) =>
        point.toLowerCase().includes(claim.toLowerCase().replace(/^the\s+/, '')),
      );
      if (!supported) {
        findings.push({
          severity: 'critical',
          category: 'claims',
          message: `Copy makes the unsupported claim "${claim.trim()}"; no matching verified proof point exists.`,
        });
      }
    }

    return dedupeFindings(findings);
  }

  private approvedFactText(context: GenerationContext): string {
    const product = context.product;
    if (!product) return '';
    const specs = Object.entries((product.specs ?? {}) as Record<string, unknown>)
      .map(([key, value]) => `${key} ${String(value)}`)
      .join(' ');
    return [
      product.name,
      product.tagline ?? '',
      product.description ?? '',
      product.features.join(' '),
      product.benefits.join(' '),
      product.proofPoints.join(' '),
      specs,
      product.price?.toString() ?? '',
      product.priceNote ?? '',
      context.campaign?.keyMessage ?? '',
      context.campaign?.description ?? '',
    ]
      .join(' ')
      .toLowerCase();
  }

  /** The judgement pass: voice, clarity, and subtler claim problems. */
  private async runModelReview(
    context: GenerationContext,
    subject: QaSubject,
  ): Promise<AgentResult<QaResult>> {
    const system = [
      'You are a senior brand editor reviewing a social post before it is published.',
      '',
      'Report only real problems. An empty issues list is the correct answer for good work — do not invent findings to seem thorough.',
      '',
      'Use severity "critical" only for things that must block publication:',
      '- a claim not supported by the approved facts',
      '- a breach of a mandatory brand guideline, forbidden word, or forbidden topic',
      '- copy that is off-brand voice to the point of being wrong for this brand',
      '- copy that is incoherent, contradictory, or does not match the stated strategy',
      '',
      'Use "warning" for things worth improving: a weak hook, a vague CTA, clumsy phrasing, a wrong-register word choice.',
      '',
      'Do not comment on character counts, hashtag counts, or image dimensions — those are checked separately.',
    ].join('\n');

    const prompt = [
      this.prompts.brandBlock(context),
      '',
      this.prompts.productBlock(context),
      '',
      this.prompts.platformBlock(context),
      '',
      '## Intended strategy',
      `Angle: ${subject.strategy.angle}`,
      `Key message: ${subject.strategy.keyMessage}`,
      `Tone: ${subject.strategy.tone}`,
      `Audience: ${subject.strategy.audience}`,
      '',
      '## Copy under review',
      `Hook: ${subject.copy.hook}`,
      `Headline: ${subject.copy.headline}`,
      subject.copy.subtitle ? `Subtitle: ${subject.copy.subtitle}` : '',
      `Body: ${subject.copy.body}`,
      `Caption: ${subject.copy.caption}`,
      `CTA: ${subject.copy.cta}`,
      `Hashtags: ${subject.hashtags.join(' ') || '(none)'}`,
      '',
      '## Deliverable',
      'Your review verdict.',
    ]
      .filter(Boolean)
      .join('\n');

    const result = await this.ai.generateObject({
      system,
      prompt,
      schema: QaResultSchema,
      schemaName: QA_SCHEMA_NAME,
      purpose: 'qa',
      // Review is a judgement task, not a creative one; it does not need the
      // full effort budget.
      effort: 'medium',
    });

    return {
      output: {
        // `passed` is computed from findings, never taken from the model — a
        // model that says "passed: true" while listing critical issues would
        // otherwise wave work through.
        passed: result.object.issues.length === 0,
        issues: result.object.issues,
        warnings: result.object.warnings,
      },
      meta: {
        agent: this.name,
        provider: result.provider,
        model: result.model,
        latencyMs: result.latencyMs,
      },
    };
  }
}

/** Word-boundary containment, so "premium" does not match "premiums". */
function containsTerm(haystack: string, term: string): boolean {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}([^\\p{L}\\p{N}]|$)`, 'iu').test(
    haystack,
  );
}

function containsEmoji(text: string): boolean {
  return /\p{Extended_Pictographic}/u.test(text);
}

function digitsOf(value: string): string {
  return value.replace(/[^\d]/g, '');
}

/**
 * Vertical overlap between laid-out text blocks. Boxes share the same content
 * column, so a vertical intersection means the text will collide.
 */
function findOverlaps(
  boxes: LayoutBox[],
): Array<{ a: string; b: string; pixels: number }> {
  const overlaps: Array<{ a: string; b: string; pixels: number }> = [];
  const sorted = [...boxes]
    .filter((box) => box.kind !== 'logo')
    .sort((a, b) => a.y - b.y);

  for (let i = 0; i < sorted.length - 1; i++) {
    const current = sorted[i];
    const next = sorted[i + 1];
    const overlap = current.y + current.height - next.y;
    // A couple of pixels of rounding slack is not a collision.
    if (overlap > 2) {
      overlaps.push({ a: current.id, b: next.id, pixels: Math.round(overlap) });
    }
  }
  return overlaps;
}

function dedupeFindings(findings: QaFinding[]): QaFinding[] {
  const seen = new Set<string>();
  return findings.filter((finding) => {
    if (seen.has(finding.message)) return false;
    seen.add(finding.message);
    return true;
  });
}
