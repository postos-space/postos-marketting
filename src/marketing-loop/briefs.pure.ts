import { type PostosPlatform, type ServiceDraftRequest } from '../clients/postos/postos-api.types.js';
import { pillarLabels } from './labels.js';
import {
  IMAGE_PLATFORMS,
  IMAGE_REQUIRED_PLATFORMS,
  PUBLISHABLE_FORMATS,
  type BatchPlanDoc,
  type BriefDraft,
  type BriefSpec,
  type StrategistOutput,
  type WriterOutput,
} from './marketing.schemas.js';

/**
 * Brand-aware checks on model output, and the shaping of a gated brief into
 * post-agent's draft request. Pure, so the rules are tested without a model.
 */

export interface ValidatedBrief extends BriefSpec {
  signalIds: string[];
  driverIds: string[];
}

export interface StrategistConstraints {
  /** The brand's current pillar set (without "other"). */
  pillars: readonly string[];
  /** Connected platforms the brief may target. */
  allowedPlatforms: readonly PostosPlatform[];
  /** Exactly this many briefs. */
  count: number;
  /** Prompt short ids → real ids (S1 → TrendSignal id, D1 → driver id). */
  signalIds: ReadonlyMap<string, string>;
  driverIds: ReadonlyMap<string, string>;
}

export type Validation<T> = { ok: true; value: T } | { ok: false; errors: string[] };

export function isPublishable(format: string, platform: PostosPlatform): boolean {
  return (PUBLISHABLE_FORMATS[platform] ?? []).includes(format as never);
}

export function validateStrategistOutput(
  output: StrategistOutput,
  constraints: StrategistConstraints,
): Validation<{ briefs: ValidatedBrief[]; output: StrategistOutput }> {
  const errors: string[] = [];
  const canonical = new Map(constraints.pillars.map((pillar) => [pillar.toLowerCase(), pillar]));
  const allowed = new Set(constraints.allowedPlatforms);

  if (output.briefs.length !== constraints.count) {
    errors.push(`expected exactly ${constraints.count} brief(s), got ${output.briefs.length}`);
  }

  const briefs: ValidatedBrief[] = output.briefs.map((brief, index) => {
    const where = `briefs[${index}]`;
    const pillar = canonical.get(brief.pillar.trim().toLowerCase());
    if (!pillar) {
      errors.push(`${where}.pillar "${brief.pillar}" is not one of: ${constraints.pillars.join(', ')}`);
    }

    const platforms = [...new Set(brief.platforms)];
    for (const platform of platforms) {
      if (!allowed.has(platform)) {
        errors.push(`${where}.platforms: ${platform} is not connected (use ${[...allowed].join(', ')})`);
      } else if (!isPublishable(brief.format, platform)) {
        errors.push(
          `${where}.format "${brief.format}" cannot be published on ${platform} (allowed: ${(PUBLISHABLE_FORMATS[platform] ?? []).join(', ') || 'none'})`,
        );
      }
    }

    const time = brief.suggestedLocalTime?.trim();
    const suggestedLocalTime = time && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(time) ? time : null;

    return {
      pillar: pillar ?? brief.pillar,
      format: brief.format,
      hook_type: brief.hook_type,
      cta_type: brief.cta_type,
      angle: brief.angle,
      platforms,
      suggestedLocalTime,
      // Citations of ids the prompt never offered are dropped, not trusted.
      signalIds: unique(brief.basedOnSignals.map((id) => constraints.signalIds.get(id.trim()))),
      driverIds: unique(brief.basedOnDrivers.map((id) => constraints.driverIds.get(id.trim()))),
    };
  });

  for (const [index, entry] of output.pillarMix.entries()) {
    if (!canonical.has(entry.pillar.trim().toLowerCase())) {
      errors.push(`pillarMix[${index}].pillar "${entry.pillar}" is not in the pillar set`);
    }
  }

  return errors.length ? { ok: false, errors } : { ok: true, value: { briefs, output } };
}

/** Rules an edited plan must still satisfy; the zod schema has already passed. */
export function validatePlanDoc(
  doc: BatchPlanDoc,
  constraints: { pillars: readonly string[]; allowedPlatforms: readonly PostosPlatform[] },
): string[] {
  const errors: string[] = [];
  const pillars = new Set(constraints.pillars.map((pillar) => pillar.toLowerCase()));
  const allowed = new Set(constraints.allowedPlatforms);
  const ids = new Set<string>();

  doc.briefs.forEach((brief, index) => {
    const where = `briefs[${index}]`;
    if (ids.has(brief.id)) errors.push(`${where}.id is used twice`);
    ids.add(brief.id);
    if (!pillars.has(brief.pillar.toLowerCase())) {
      errors.push(`${where}.pillar "${brief.pillar}" is not in the pillar set`);
    }
    for (const platform of new Set(brief.platforms)) {
      if (!allowed.has(platform)) errors.push(`${where}: ${platform} is not connected`);
      else if (!isPublishable(brief.format, platform)) {
        errors.push(`${where}: "${brief.format}" cannot be published on ${platform}`);
      }
    }
  });
  return errors;
}

/**
 * The brief gets an image (rendered or uploaded) only when one of its variants
 * will carry it; a `single_image` brief for Facebook alone is a text post.
 */
export function needsImage(brief: Pick<BriefSpec, 'format' | 'platforms'>): boolean {
  return brief.platforms.some((platform) => variantTakesImage(brief, platform));
}

/**
 * The variant carries the brief's image: the platform requires one, or the
 * post is an image post on a platform post-agent takes media for.
 */
export function variantTakesImage(
  brief: Pick<BriefSpec, 'format'>,
  platform: PostosPlatform,
): boolean {
  return (
    IMAGE_REQUIRED_PLATFORMS.includes(platform) ||
    (brief.format === 'single_image' && IMAGE_PLATFORMS.includes(platform))
  );
}

/** Lowercase-insensitive de-duplication, `#` prefixed, capped at `max`. */
export function normalizeHashtags(tags: readonly string[], max: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const stripped = String(raw ?? '')
      .trim()
      .replace(/^#+/, '')
      .replace(/[^\p{L}\p{N}_]/gu, '');
    if (stripped.length < 2 || stripped.length > 60) continue;
    const key = stripped.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(`#${stripped}`);
    if (out.length >= max) break;
  }
  return out;
}

/** The text post-agent stores and publishes: copy, blank line, hashtags. */
export function composePostText(text: string, hashtags: readonly string[]): string {
  const body = text.trim();
  return hashtags.length ? `${body}\n\n${hashtags.join(' ')}` : body;
}

export function validateWriterOutput(
  output: WriterOutput,
  brief: Pick<BriefSpec, 'format' | 'platforms'>,
  options: { requireRenderSpec: boolean },
): Validation<WriterOutput> {
  const errors: string[] = [];
  const wanted = new Set(brief.platforms);
  const seen = new Set<string>();

  for (const variant of output.variants) {
    if (!wanted.has(variant.platform)) {
      errors.push(`variant for ${variant.platform}, which this brief does not target`);
    }
    if (seen.has(variant.platform)) errors.push(`two variants for ${variant.platform}`);
    seen.add(variant.platform);
  }
  for (const platform of wanted) {
    if (!seen.has(platform)) errors.push(`missing the ${platform} variant`);
  }
  if (options.requireRenderSpec && !output.renderSpec) {
    errors.push('renderSpec is required: this brief needs an image');
  }

  return errors.length ? { ok: false, errors } : { ok: true, value: output };
}

export interface DraftRequestInput {
  briefId: string;
  brief: Pick<BriefSpec, 'format' | 'platforms' | 'suggestedLocalTime'>;
  draft: BriefDraft;
  mediaId: string | null;
  /** post-agent social account per platform, when known. */
  accounts: Partial<Record<PostosPlatform, string>>;
  brandCheck: 'passed' | 'skipped';
  originality: 'checked' | 'unchecked';
}

/**
 * The body of post-agent's `POST posts/drafts` and of its dry run (the same
 * body). With a Strategist time the draft carries it as `scheduleAt`; without
 * one (next-post and batch briefs alike) it asks post-agent to propose the time
 * (`proposeSchedule: true`), which picks the earliest slot every variant's
 * platform shares, or none, and the approver picks the time.
 */
export function buildServiceDraftRequest(input: DraftRequestInput): ServiceDraftRequest {
  return {
    idempotencyKey: input.briefId,
    externalRef: input.briefId,
    source: 'MARKETING_AGENT',
    variants: input.draft.variants.map((variant) => ({
      platform: variant.platform,
      ...(input.accounts[variant.platform]
        ? { socialAccountId: input.accounts[variant.platform] }
        : {}),
      text: composePostText(variant.text, variant.hashtags),
      mediaIds:
        input.mediaId && variantTakesImage(input.brief, variant.platform) ? [input.mediaId] : [],
    })),
    ...(input.brief.suggestedLocalTime
      ? { scheduleAt: input.brief.suggestedLocalTime }
      : { proposeSchedule: true }),
    brandCheck: input.brandCheck,
    originality: input.originality,
  };
}

/** Pillar labels the tagger tags against: the brand's pillars plus "other". */
export function topicLabels(pillars: readonly string[]): string[] {
  return pillarLabels(pillars);
}

function unique(values: Array<string | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}

export interface AttributionEntry {
  id: string;
  kind: 'driver' | 'signal';
  source: 'own' | 'competitor';
  feature?: string;
  value?: string;
  n?: number;
  lift?: number | null;
  avgOutlier?: number;
}

/**
 * `PostBrief.attribution`: every driver and signal the brief was built from,
 * tagged own/competitor. Drivers carry their numbers so the Writer and later
 * analysis need not recompute them.
 */
export function buildAttribution(
  signalIds: readonly string[],
  driverIds: readonly string[],
  drivers: ReadonlyArray<{
    id: string;
    feature: string;
    value: string;
    n: number;
    lift?: number | null;
    avgOutlier?: number;
  }> = [],
): AttributionEntry[] {
  const known = new Map(drivers.map((driver) => [driver.id, driver]));
  return [
    ...driverIds.map((id): AttributionEntry => {
      const driver = known.get(id);
      return {
        id,
        kind: 'driver',
        source: id.startsWith('own:') ? 'own' : 'competitor',
        ...(driver
          ? {
              feature: driver.feature,
              value: driver.value,
              n: driver.n,
              lift: driver.lift ?? null,
              ...(driver.avgOutlier !== undefined ? { avgOutlier: driver.avgOutlier } : {}),
            }
          : {}),
      };
    }),
    ...signalIds.map((id): AttributionEntry => ({ id, kind: 'signal', source: 'competitor' })),
  ];
}

/** The drivers recorded on a brief, for the Writer's "why this brief" notes. */
export function driversFromAttribution(attribution: unknown): Array<{
  id: string;
  source: 'own' | 'competitor';
  feature: string;
  value: string;
  n: number;
  lift?: number | null;
  avgOutlier?: number;
}> {
  if (!Array.isArray(attribution)) return [];
  return (attribution as AttributionEntry[]).flatMap((entry) =>
    entry?.kind === 'driver' && entry.feature && entry.value
      ? [
          {
            id: entry.id,
            source: entry.source,
            feature: entry.feature,
            value: entry.value,
            n: entry.n ?? 0,
            lift: entry.lift ?? null,
            avgOutlier: entry.avgOutlier,
          },
        ]
      : [],
  );
}
