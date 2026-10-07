import { Injectable } from '@nestjs/common';
import { MemoryKind } from '@prisma/client';
import type { PostosAnalyticsAccount, PostosPlatform } from '../../clients/postos/postos-api.types.js';
import { MemoryService } from '../../memory/memory.service.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { PUBLISHABLE_FORMATS } from '../marketing.schemas.js';
import { pillarsOf, type MarketingBrand } from './marketing-brand.service.js';
import { isPostosPlatform } from './postos-analytics.reader.js';

/** The brand context the Strategist and Writer share. */
@Injectable()
export class PlanningContextService {
  constructor(
    private readonly memory: MemoryService,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * Guardrails and relevant memories; plus the stored performance insights
   * when the Analyst failed this run and they are all the own-data there is.
   */
  async memories(brand: MarketingBrand, options: { includeInsights?: boolean } = {}): Promise<string[]> {
    const recalled = await this.memory.recall({
      brandId: brand.id,
      query: [brand.name, ...pillarsOf(brand), 'social media post'].join(' '),
      limit: 12,
    });
    const lines = recalled.map((memory) => memory.content);

    if (options.includeInsights) {
      const insights = await this.prisma.memory.findMany({
        where: { brandId: brand.id, kind: MemoryKind.PERFORMANCE_INSIGHT },
        orderBy: { createdAt: 'desc' },
        take: 12,
        select: { content: true },
      });
      lines.push(...insights.map((insight) => insight.content));
    }
    return [...new Set(lines)];
  }

  /**
   * Connected platforms post-agent can publish to, in a stable order. post-agent
   * drafts only to ACTIVE accounts, so a platform whose accounts all need a
   * reconnect (status NEEDS_RECONNECT) is left out.
   */
  static publishablePlatforms(accounts: readonly PostosAnalyticsAccount[]): PostosPlatform[] {
    const platforms = new Set<PostosPlatform>();
    for (const account of accounts) {
      if (account.status !== 'ACTIVE') continue;
      if (isPostosPlatform(account.platform) && PUBLISHABLE_FORMATS[account.platform]?.length) {
        platforms.add(account.platform);
      }
    }
    return [...platforms].sort();
  }
}
