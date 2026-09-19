import { Injectable, Logger } from '@nestjs/common';
import {
  ContentType,
  MemoryKind,
  MemoryLayer,
  Platform,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { MemoryService } from './memory.service.js';

/**
 * Statistical creative memory (§18, §19).
 *
 * Creatives are described by a small set of categorical features. Performance is
 * recorded against those features, never fed back into prompts as rewritten
 * instructions (§18): the orchestrator receives *evidence* ("question hooks
 * outperform on Instagram carousels for this brand, n=7") and the strategy agent
 * decides what to do with it.
 *
 * This is the substrate a contextual bandit would later sit on top of; the MVP
 * only computes descriptive priors.
 */

export interface CreativeFeatures {
  platform: string;
  format: string;
  topic?: string;
  hookType?: string;
  tone?: string;
  ctaType?: string;
  visualStyle?: string;
  postingTime?: string;
  [key: string]: unknown;
}

export interface FeaturePerformance {
  feature: string;
  value: string;
  samples: number;
  avgScore: number;
  avgEngagementRate: number;
}

export interface BrandPriors {
  totalMeasured: number;
  /** Features ranked by average score, only where the sample size is meaningful. */
  strongest: FeaturePerformance[];
  weakest: FeaturePerformance[];
}

/** Below this, a difference is noise; we do not report it as a finding. */
const MIN_SAMPLES_FOR_SIGNAL = 3;

const RANKED_FEATURES = [
  'hookType',
  'ctaType',
  'tone',
  'visualStyle',
  'format',
  'topic',
] as const;

@Injectable()
export class CreativeMemoryService {
  private readonly logger = new Logger(CreativeMemoryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly memory: MemoryService,
  ) {}

  /**
   * Derives the feature vector for a creative. Deliberately rule-based and
   * deterministic — features must mean the same thing across every post, which
   * an LLM classifier would not guarantee.
   */
  extractFeatures(input: {
    platform: Platform;
    contentType: ContentType;
    topic?: string | null;
    hook?: string | null;
    tone?: string | null;
    cta?: string | null;
    visualStyle?: string | null;
    postedAt?: Date | null;
  }): CreativeFeatures {
    return {
      platform: input.platform.toLowerCase(),
      format: input.contentType.toLowerCase(),
      topic: normalizeTopic(input.topic),
      hookType: classifyHook(input.hook),
      tone: normalizeTone(input.tone),
      ctaType: classifyCta(input.cta),
      visualStyle: normalizeStyle(input.visualStyle),
      postingTime: input.postedAt
        ? `${String(input.postedAt.getUTCHours()).padStart(2, '0')}:00`
        : undefined,
    };
  }

  /** Records the feature vector as an episodic + statistical memory pair. */
  async recordCreative(params: {
    brandId: string;
    contentId: string;
    platform: Platform;
    features: CreativeFeatures;
    summary: string;
  }): Promise<void> {
    await this.memory.rememberMany([
      {
        brandId: params.brandId,
        contentId: params.contentId,
        layer: MemoryLayer.EPISODIC,
        kind: MemoryKind.PAST_POST,
        content: params.summary,
        platform: params.platform,
        importance: 0.5,
        metadata: params.features as Prisma.InputJsonValue,
      },
      {
        brandId: params.brandId,
        contentId: params.contentId,
        layer: MemoryLayer.STATISTICAL,
        kind: MemoryKind.CREATIVE_FEATURES,
        content: describeFeatures(params.features),
        platform: params.platform,
        importance: 0.4,
        metadata: params.features as Prisma.InputJsonValue,
      },
    ]);
  }

  /**
   * Descriptive priors from measured performance. Returns empty results rather
   * than speculation when there is not enough data — a new brand gets no
   * fabricated "insights".
   */
  async getBrandPriors(
    brandId: string,
    platform?: Platform,
  ): Promise<BrandPriors> {
    const performances = await this.prisma.creativePerformance.findMany({
      where: { brandId, ...(platform ? { platform } : {}) },
      select: {
        features: true,
        score: true,
        engagementRate: true,
      },
      orderBy: { measuredAt: 'desc' },
      take: 1000,
    });

    if (performances.length < MIN_SAMPLES_FOR_SIGNAL) {
      return { totalMeasured: performances.length, strongest: [], weakest: [] };
    }

    const buckets = new Map<
      string,
      { scores: number[]; engagement: number[]; feature: string; value: string }
    >();

    for (const row of performances) {
      const features = (row.features ?? {}) as Record<string, unknown>;
      for (const feature of RANKED_FEATURES) {
        const value = features[feature];
        if (typeof value !== 'string' || !value) continue;
        const key = `${feature}:${value}`;
        const bucket =
          buckets.get(key) ??
          { scores: [], engagement: [], feature, value };
        bucket.scores.push(row.score ?? 0);
        bucket.engagement.push(row.engagementRate ?? 0);
        buckets.set(key, bucket);
      }
    }

    const ranked: FeaturePerformance[] = [...buckets.values()]
      .filter((bucket) => bucket.scores.length >= MIN_SAMPLES_FOR_SIGNAL)
      .map((bucket) => ({
        feature: bucket.feature,
        value: bucket.value,
        samples: bucket.scores.length,
        avgScore: average(bucket.scores),
        avgEngagementRate: average(bucket.engagement),
      }))
      .sort((a, b) => b.avgScore - a.avgScore);

    return {
      totalMeasured: performances.length,
      strongest: ranked.slice(0, 5),
      weakest: ranked.slice(-3).reverse().filter((entry) => !ranked.slice(0, 5).includes(entry)),
    };
  }

  /**
   * Renders priors as evidence lines for the strategy prompt. Phrased as
   * observations with sample sizes so the agent can weigh them, not as commands.
   */
  formatPriorsForPrompt(priors: BrandPriors): string[] {
    if (!priors.strongest.length) return [];

    const lines = priors.strongest.map(
      (entry) =>
        `${entry.feature} "${entry.value}": avg score ${entry.avgScore.toFixed(
          2,
        )} across ${entry.samples} measured post(s)`,
    );
    const weak = priors.weakest.map(
      (entry) =>
        `${entry.feature} "${entry.value}" has underperformed (avg ${entry.avgScore.toFixed(
          2,
        )}, ${entry.samples} post(s))`,
    );
    return [...lines, ...weak];
  }
}

function average(values: number[]): number {
  if (!values.length) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function describeFeatures(features: CreativeFeatures): string {
  return Object.entries(features)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(', ');
}

function normalizeTopic(topic?: string | null): string | undefined {
  if (!topic?.trim()) return undefined;
  return topic.trim().toLowerCase().slice(0, 60);
}

function normalizeTone(tone?: string | null): string | undefined {
  if (!tone?.trim()) return undefined;
  // Keep the leading descriptor only: "confident, plain-spoken" → "confident".
  return tone.trim().toLowerCase().split(/[,;/]/)[0].trim().slice(0, 40);
}

function normalizeStyle(style?: string | null): string | undefined {
  if (!style?.trim()) return undefined;
  return style.trim().toLowerCase().split(/[,;/]/)[0].trim().slice(0, 40);
}

/** Hook taxonomy — the categorical variable the learning loop cares about. */
function classifyHook(hook?: string | null): string | undefined {
  const text = hook?.trim();
  if (!text) return undefined;
  if (/\?\s*$/.test(text)) return 'question';
  if (/^\d+|\b\d+\s*(ways|reasons|things|tips|steps)\b/i.test(text)) return 'listicle';
  if (/\b(stop|don't|never|avoid|worst|mistake)\b/i.test(text)) return 'warning';
  if (/\b(how|why|what)\b/i.test(text)) return 'curiosity';
  if (/\b(introducing|new|launch|meet)\b/i.test(text)) return 'announcement';
  if (/\b(i|we|our|my)\b/i.test(text)) return 'story';
  return 'statement';
}

function classifyCta(cta?: string | null): string | undefined {
  const text = cta?.trim().toLowerCase();
  if (!text) return undefined;
  if (/\bsave\b/.test(text)) return 'save';
  if (/\bshare|send\b/.test(text)) return 'share';
  if (/\bcomment|tell us|what do you|reply\b/.test(text)) return 'comment';
  if (/\bfollow|subscribe\b/.test(text)) return 'follow';
  if (/\bshop|buy|order|get yours\b/.test(text)) return 'purchase';
  if (/\blink|bio|learn more|see|read|explore|details\b/.test(text)) return 'click';
  if (/\bsign up|register|join|book|demo\b/.test(text)) return 'signup';
  return 'other';
}
