import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Brand } from '@prisma/client';
import { AiService } from '../../ai/ai.service.js';
import { safeErrorMessage } from '../../common/observability/redact.js';
import { mapWithConcurrency } from '../../common/utils/concurrency.util.js';
import { AppConfig, CONFIG_KEY } from '../../config/configuration.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { isCtaType, isFormat, isHookType, type Format } from '../labels.js';
import { SCOUT_TAGGING_CONCURRENCY } from '../marketing.constants.js';
import { TAGGER_SCHEMA_NAME, TaggerOutputSchema, type TaggerOutput } from '../marketing.schemas.js';
import { TAGGER_SYSTEM_PROMPT, buildTaggerPrompt, type TaggerPromptPost } from '../prompts/tagger.prompt.js';
import type { RunHandle } from '../services/agent-run.recorder.js';
import { pillarsOf } from '../services/marketing-brand.service.js';
import {
  TAG_BATCH_SIZE,
  checkTaggedItem,
  chunk,
  fallbackTags,
  isShortCaption,
  type PostTags,
} from '../tagging.pure.js';

/**
 * Labels posts and scores their relevance to the brand (Scout v2 §4 Step 4):
 * one structured call on AI_TAGGING_MODEL per batch of up to 25 captions,
 * against the shared closed label sets (build plan §7.1) plus the brand's
 * pillars. Used by the Scout for competitor captions and by the Analyst for
 * the brand's own published text.
 *
 * - A caption under 5 words is not sent: relevance 0.5, relevanceUnknown.
 * - An invalid item is retried once in a mini-batch, then becomes
 *   `other` / relevance 0.5.
 * - A failed call is retried once; a second failure throws
 *   TaggingFailedError, and the stage fails per the failure table.
 * - TagCache (brand, media, pillar-set version) is read before tagging and
 *   written after, so daily runs only tag new media. It keeps derived labels
 *   only, never the caption; no embeddings are involved.
 */

export type { PostTags } from '../tagging.pure.js';

export interface TagItem {
  /** Cache key: Meta's media id, or `postos:<variantId>` for the brand's own posts. None: not cached. */
  mediaId?: string | null;
  text: string;
  /** Known from the media itself; it wins over the model's format. */
  format?: Format | null;
}

export type TaggerBrand = Pick<
  Brand,
  'id' | 'name' | 'industry' | 'description' | 'targetAudience' | 'voice' | 'currentPillarSet' | 'pillarSetVersion'
>;

export interface TagOptions {
  /** The stage's AgentRun: token usage and the model that ran. */
  run?: RunHandle;
  /** The stage timeout. */
  signal?: AbortSignal;
}

/** Both attempts of one tagging call failed; the stage that asked fails. */
export class TaggingFailedError extends Error {
  constructor(reason: string) {
    super(`Tagging failed twice: ${reason}`);
    this.name = 'TaggingFailedError';
  }
}

/** Room for 25 answered items. */
const TAG_BATCH_MAX_TOKENS = 4096;

interface Tagged {
  tags: PostTags;
  /** Validated model output (cacheable), as opposed to a fallback. */
  fromModel: boolean;
}

@Injectable()
export class PostTaggerService {
  private readonly logger = new Logger(PostTaggerService.name);
  /** AI_TAGGING_MODEL. */
  readonly model: string;

  constructor(
    private readonly ai: AiService,
    private readonly prisma: PrismaService,
    configService: ConfigService,
  ) {
    this.model = configService.getOrThrow<AppConfig>(CONFIG_KEY).ai.taggingModel;
  }

  /** Tags every item; the result is in item order. */
  async tagMany(brand: TaggerBrand, items: readonly TagItem[], options: TagOptions = {}): Promise<PostTags[]> {
    const pillars = pillarsOf(brand);
    const results = new Array<PostTags | undefined>(items.length);

    const toTag: number[] = [];
    items.forEach((item, index) => {
      if (isShortCaption(item.text)) results[index] = fallbackTags(item.format, true);
      else toTag.push(index);
    });

    const cached = await this.cached(brand, toTag.map((index) => items[index].mediaId));
    const misses: number[] = [];
    for (const index of toTag) {
      const hit = cached.get(items[index].mediaId ?? '');
      if (hit) results[index] = withKnownFormat(hit, items[index].format);
      else misses.push(index);
    }

    const fresh: Array<{ index: number; tagged: Tagged }> = [];
    await mapWithConcurrency(chunk(misses, TAG_BATCH_SIZE), SCOUT_TAGGING_CONCURRENCY, async (batch) => {
      const tagged = await this.tagBatch(brand, pillars, batch.map((index) => items[index]), options);
      batch.forEach((index, position) => {
        results[index] = tagged[position].tags;
        fresh.push({ index, tagged: tagged[position] });
      });
    });
    await this.remember(
      brand,
      fresh.filter(({ index, tagged }) => tagged.fromModel && items[index].mediaId),
      items,
    );

    return results as PostTags[];
  }

  /** One batch: the call (retried once if it fails), then a mini-batch retry of invalid items. */
  private async tagBatch(
    brand: TaggerBrand,
    pillars: string[],
    items: readonly TagItem[],
    options: TagOptions,
  ): Promise<Tagged[]> {
    const out = new Array<Tagged>(items.length);
    const answer = await this.callWithRetry(brand, pillars, postsOf(items), options);

    const invalid: number[] = [];
    items.forEach((item, position) => {
      const check = checkTaggedItem(answer.get(`P${position + 1}`), pillars);
      if (check.ok) out[position] = { tags: withKnownFormat({ ...check.tags, relevanceUnknown: false }, item.format), fromModel: true };
      else invalid.push(position);
    });
    if (!invalid.length) return out;

    this.logger.warn(`Re-tagging ${invalid.length} of ${items.length} item(s) that came back invalid`);
    let retried: Map<string, unknown> | null = null;
    try {
      retried = await this.call(brand, pillars, postsOf(invalid.map((position) => items[position])), options);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      this.logger.warn(`The re-tag call failed; those items fall back to other/0.5: ${safeErrorMessage(error)}`);
    }
    invalid.forEach((position, retryPosition) => {
      const check = retried ? checkTaggedItem(retried.get(`P${retryPosition + 1}`), pillars) : null;
      out[position] = check?.ok
        ? { tags: withKnownFormat({ ...check.tags, relevanceUnknown: false }, items[position].format), fromModel: true }
        : { tags: fallbackTags(items[position].format, false), fromModel: false };
    });
    return out;
  }

  private async callWithRetry(
    brand: TaggerBrand,
    pillars: string[],
    posts: TaggerPromptPost[],
    options: TagOptions,
  ): Promise<Map<string, unknown>> {
    try {
      return await this.call(brand, pillars, posts, options);
    } catch (first) {
      if (options.signal?.aborted) throw first;
      this.logger.warn(`Tagging call failed (${safeErrorMessage(first)}); retrying once`);
      try {
        return await this.call(brand, pillars, posts, options);
      } catch (second) {
        if (options.signal?.aborted) throw second;
        throw new TaggingFailedError(safeErrorMessage(second));
      }
    }
  }

  /** The answered items by id; a repeated id keeps its first answer. */
  private async call(
    brand: TaggerBrand,
    pillars: string[],
    posts: TaggerPromptPost[],
    options: TagOptions,
  ): Promise<Map<string, unknown>> {
    if (options.signal?.aborted) throw new Error('Tagging stopped: the stage timed out');
    const result = await this.ai.generateObject<TaggerOutput>({
      model: this.model,
      system: TAGGER_SYSTEM_PROMPT,
      prompt: buildTaggerPrompt({ brandProfile: brandProfileLine(brand), pillars, posts }),
      schema: TaggerOutputSchema,
      schemaName: TAGGER_SCHEMA_NAME,
      purpose: 'marketing.tagger',
      effort: 'low',
      maxTokens: TAG_BATCH_MAX_TOKENS,
    });
    options.run?.addUsage(result.usage);
    options.run?.setModel(result.model);
    const byId = new Map<string, unknown>();
    for (const item of result.object.items) if (!byId.has(item.id)) byId.set(item.id, item);
    return byId;
  }

  private async cached(
    brand: TaggerBrand,
    mediaIds: ReadonlyArray<string | null | undefined>,
  ): Promise<Map<string, PostTags>> {
    const ids = [...new Set(mediaIds.filter((id): id is string => Boolean(id)))];
    if (!ids.length) return new Map();
    const rows = await this.prisma.tagCache.findMany({
      where: { brandId: brand.id, pillarSetVersion: brand.pillarSetVersion, mediaId: { in: ids } },
    });
    const out = new Map<string, PostTags>();
    for (const row of rows) {
      const labels = row.labels as Record<string, unknown>;
      if (!isFormat(labels.format) || !isHookType(labels.hook_type) || !isCtaType(labels.cta_type)) continue;
      if (typeof labels.topic_pillar !== 'string') continue;
      out.set(row.mediaId, {
        format: labels.format,
        hook_type: labels.hook_type,
        cta_type: labels.cta_type,
        topic_pillar: labels.topic_pillar,
        relevance: row.relevance,
        relevanceUnknown: row.relevanceUnknown,
      });
    }
    return out;
  }

  /** Best-effort: a cache write that fails costs a re-tag tomorrow, never today's run. */
  private async remember(
    brand: TaggerBrand,
    fresh: Array<{ index: number; tagged: Tagged }>,
    items: readonly TagItem[],
  ): Promise<void> {
    if (!fresh.length) return;
    try {
      await this.prisma.tagCache.createMany({
        data: fresh.map(({ index, tagged: { tags } }) => ({
          brandId: brand.id,
          mediaId: items[index].mediaId!,
          pillarSetVersion: brand.pillarSetVersion,
          labels: {
            format: tags.format,
            hook_type: tags.hook_type,
            cta_type: tags.cta_type,
            topic_pillar: tags.topic_pillar,
          },
          relevance: tags.relevance,
          relevanceUnknown: tags.relevanceUnknown,
        })),
        skipDuplicates: true,
      });
    } catch (error) {
      this.logger.warn(`Could not write the tag cache: ${safeErrorMessage(error)}`);
    }
  }
}

function postsOf(items: readonly TagItem[]): TaggerPromptPost[] {
  return items.map((item, position) => ({ id: `P${position + 1}`, text: item.text, format: item.format ?? null }));
}

function withKnownFormat(tags: PostTags, format: Format | null | undefined): PostTags {
  return format ? { ...tags, format } : tags;
}

/** The one-line brand description relevance is judged against. */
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
