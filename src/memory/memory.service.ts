import { Injectable, Logger } from '@nestjs/common';
import { MemoryKind, MemoryLayer, Platform, Prisma } from '@prisma/client';
import { AiService } from '../ai/ai.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * Brand memory (§18) across three layers:
 *
 *  - SEMANTIC     — durable brand facts (voice, rules, audience, avoid-lists)
 *  - EPISODIC     — what was actually posted before
 *  - STATISTICAL  — structured creative features, later joined to performance
 *
 * Retrieval is deliberately hybrid: vector similarity finds topically relevant
 * memories, and rule-based selection guarantees hard constraints (brand rules,
 * banned words) are always injected regardless of similarity score. A purely
 * vector-based memory would silently drop a guardrail whenever the topic drifted.
 */

export interface RememberInput {
  brandId: string;
  layer: MemoryLayer;
  kind: MemoryKind;
  content: string;
  metadata?: Prisma.InputJsonValue;
  importance?: number;
  platform?: Platform | null;
  tags?: string[];
  contentId?: string | null;
  expiresAt?: Date | null;
}

export interface RecallInput {
  brandId: string;
  query: string;
  layers?: MemoryLayer[];
  platform?: Platform;
  limit?: number;
  /** Cosine distance ceiling; lower is stricter. */
  maxDistance?: number;
}

export interface RecalledMemory {
  id: string;
  layer: MemoryLayer;
  kind: MemoryKind;
  content: string;
  metadata: unknown;
  importance: number;
  distance: number | null;
  createdAt: Date;
}

/** Kinds that must always be present in a generation prompt. */
const ALWAYS_INCLUDE_KINDS: MemoryKind[] = [
  MemoryKind.BRAND_RULE,
  MemoryKind.AVOID_WORD,
  MemoryKind.AVOID_TOPIC,
];

@Injectable()
export class MemoryService {
  private readonly logger = new Logger(MemoryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ai: AiService,
  ) {}

  /**
   * Writes a memory and its embedding. The embedding needs raw SQL because
   * Prisma Client cannot bind `Unsupported("vector")` columns.
   */
  async remember(input: RememberInput): Promise<string> {
    const memory = await this.prisma.memory.create({
      data: {
        brandId: input.brandId,
        contentId: input.contentId ?? null,
        layer: input.layer,
        kind: input.kind,
        content: input.content,
        metadata: input.metadata ?? {},
        importance: input.importance ?? 0.5,
        platform: input.platform ?? null,
        tags: input.tags ?? [],
        expiresAt: input.expiresAt ?? null,
      },
      select: { id: true },
    });

    await this.writeEmbedding(memory.id, input.content);
    return memory.id;
  }

  async rememberMany(inputs: RememberInput[]): Promise<string[]> {
    const ids: string[] = [];
    for (const input of inputs) {
      ids.push(await this.remember(input));
    }
    return ids;
  }

  private async writeEmbedding(memoryId: string, text: string): Promise<void> {
    try {
      const vector = await this.ai.embed(text);
      if (vector.length !== this.ai.embeddingDimensions) {
        throw new Error(
          `embedding dimension mismatch: got ${vector.length}, expected ${this.ai.embeddingDimensions}`,
        );
      }
      // pgvector accepts the literal '[1,2,3]' form.
      const literal = `[${vector.map((value) => value.toFixed(6)).join(',')}]`;
      await this.prisma.$executeRaw`
        UPDATE "memories"
        SET "embedding" = ${literal}::vector
        WHERE "id" = ${memoryId}::uuid
      `;
    } catch (error) {
      // A memory without an embedding is still usable via rule-based recall,
      // so this degrades rather than failing the write.
      this.logger.warn(
        `Could not store embedding for memory ${memoryId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Hybrid recall: vector neighbours plus always-on guardrails, de-duplicated
   * and ranked so guardrails and high-importance memories come first.
   */
  async recall(input: RecallInput): Promise<RecalledMemory[]> {
    const limit = Math.min(Math.max(input.limit ?? 12, 1), 50);
    const layers = input.layers ?? [
      MemoryLayer.SEMANTIC,
      MemoryLayer.EPISODIC,
      MemoryLayer.STATISTICAL,
    ];

    const [similar, mandatory] = await Promise.all([
      this.recallSimilar({ ...input, layers, limit }),
      this.recallMandatory(input.brandId),
    ]);

    const merged = new Map<string, RecalledMemory>();
    for (const memory of [...mandatory, ...similar]) {
      if (!merged.has(memory.id)) merged.set(memory.id, memory);
    }

    const results = [...merged.values()].sort((a, b) => {
      const aMandatory = ALWAYS_INCLUDE_KINDS.includes(a.kind) ? 1 : 0;
      const bMandatory = ALWAYS_INCLUDE_KINDS.includes(b.kind) ? 1 : 0;
      if (aMandatory !== bMandatory) return bMandatory - aMandatory;
      if (a.importance !== b.importance) return b.importance - a.importance;
      return (a.distance ?? 1) - (b.distance ?? 1);
    });

    const selected = results.slice(0, limit + mandatory.length);
    void this.touch(selected.map((memory) => memory.id));
    return selected;
  }

  private async recallSimilar(
    input: RecallInput & { layers: MemoryLayer[]; limit: number },
  ): Promise<RecalledMemory[]> {
    if (!input.query?.trim()) return [];

    let literal: string;
    try {
      const vector = await this.ai.embed(input.query);
      literal = `[${vector.map((value) => value.toFixed(6)).join(',')}]`;
    } catch (error) {
      this.logger.warn(
        `Vector recall unavailable, falling back to recency: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return this.recallRecent(input.brandId, input.layers, input.limit);
    }

    const maxDistance = input.maxDistance ?? 0.85;
    const platformFilter = input.platform
      ? Prisma.sql`AND ("platform" IS NULL OR "platform" = ${input.platform}::"Platform")`
      : Prisma.empty;

    try {
      const rows = await this.prisma.$queryRaw<
        Array<{
          id: string;
          layer: MemoryLayer;
          kind: MemoryKind;
          content: string;
          metadata: unknown;
          importance: number;
          distance: number;
          createdAt: Date;
        }>
      >(Prisma.sql`
        SELECT "id", "layer", "kind", "content", "metadata", "importance",
               "createdAt", ("embedding" <=> ${literal}::vector) AS "distance"
        FROM "memories"
        WHERE "brandId" = ${input.brandId}::uuid
          AND "embedding" IS NOT NULL
          AND "layer" = ANY(${input.layers}::"MemoryLayer"[])
          AND ("expiresAt" IS NULL OR "expiresAt" > NOW())
          ${platformFilter}
          AND ("embedding" <=> ${literal}::vector) <= ${maxDistance}
        ORDER BY "distance" ASC
        LIMIT ${input.limit}
      `);

      return rows.map((row) => ({ ...row, distance: Number(row.distance) }));
    } catch (error) {
      this.logger.warn(
        `Vector query failed, falling back to recency: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return this.recallRecent(input.brandId, input.layers, input.limit);
    }
  }

  /** Guardrails are returned regardless of similarity to the current topic. */
  private async recallMandatory(brandId: string): Promise<RecalledMemory[]> {
    const rows = await this.prisma.memory.findMany({
      where: {
        brandId,
        kind: { in: ALWAYS_INCLUDE_KINDS },
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
      orderBy: [{ importance: 'desc' }, { createdAt: 'desc' }],
      take: 30,
      select: {
        id: true,
        layer: true,
        kind: true,
        content: true,
        metadata: true,
        importance: true,
        createdAt: true,
      },
    });
    return rows.map((row) => ({ ...row, distance: null }));
  }

  private async recallRecent(
    brandId: string,
    layers: MemoryLayer[],
    limit: number,
  ): Promise<RecalledMemory[]> {
    const rows = await this.prisma.memory.findMany({
      where: {
        brandId,
        layer: { in: layers },
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
      orderBy: [{ importance: 'desc' }, { createdAt: 'desc' }],
      take: limit,
      select: {
        id: true,
        layer: true,
        kind: true,
        content: true,
        metadata: true,
        importance: true,
        createdAt: true,
      },
    });
    return rows.map((row) => ({ ...row, distance: null }));
  }

  private async touch(ids: string[]): Promise<void> {
    if (!ids.length) return;
    try {
      await this.prisma.memory.updateMany({
        where: { id: { in: ids } },
        data: { lastUsedAt: new Date() },
      });
    } catch (error) {
      this.logger.debug(
        `Could not update lastUsedAt: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Seeds the semantic layer from the brand record and its guidelines. Called
   * when a brand is created or its identity fields change, so retrieval always
   * has something to work with before any post exists.
   */
  async syncBrandSemanticMemory(brandId: string): Promise<number> {
    const brand = await this.prisma.brand.findUnique({
      where: { id: brandId },
      include: { guidelines: true },
    });
    if (!brand) return 0;

    // Rebuild rather than diff: these rows are derived data, and stale voice
    // memories are worse than a brief gap.
    await this.prisma.memory.deleteMany({
      where: {
        brandId,
        layer: MemoryLayer.SEMANTIC,
        kind: { not: MemoryKind.PRODUCT_FACT },
      },
    });

    const entries: RememberInput[] = [];
    const add = (
      kind: MemoryKind,
      content: string | null | undefined,
      importance = 0.6,
    ) => {
      if (content && content.trim()) {
        entries.push({
          brandId,
          layer: MemoryLayer.SEMANTIC,
          kind,
          content: content.trim(),
          importance,
        });
      }
    };

    add(MemoryKind.BRAND_VOICE, brand.voice, 0.9);
    add(MemoryKind.TONE, brand.tone, 0.8);
    add(MemoryKind.AUDIENCE, brand.targetAudience, 0.8);
    add(
      MemoryKind.VISUAL_IDENTITY,
      [
        brand.primaryColor && `primary ${brand.primaryColor}`,
        brand.secondaryColor && `secondary ${brand.secondaryColor}`,
        brand.accentColor && `accent ${brand.accentColor}`,
        brand.fontFamily && `typeface ${brand.fontFamily}`,
      ]
        .filter(Boolean)
        .join(', '),
      0.7,
    );
    for (const prop of brand.valueProps) {
      add(MemoryKind.CONTENT_PREFERENCE, `Value proposition: ${prop}`, 0.7);
    }
    for (const word of brand.bannedWords) {
      add(MemoryKind.AVOID_WORD, `Never use the word or phrase "${word}".`, 1);
    }
    for (const topic of brand.bannedTopics) {
      add(MemoryKind.AVOID_TOPIC, `Never post about: ${topic}.`, 1);
    }
    for (const guideline of brand.guidelines) {
      entries.push({
        brandId,
        layer: MemoryLayer.SEMANTIC,
        kind: guideline.required ? MemoryKind.BRAND_RULE : MemoryKind.CONTENT_PREFERENCE,
        content: `${guideline.category} — ${guideline.title}: ${guideline.body}`,
        importance: guideline.required ? 1 : 0.65,
        metadata: { guidelineId: guideline.id, required: guideline.required },
      });
    }

    await this.rememberMany(entries);
    this.logger.log(`Synced ${entries.length} semantic memories for brand ${brandId}`);
    return entries.length;
  }
}
