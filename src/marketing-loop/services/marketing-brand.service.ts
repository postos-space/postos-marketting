import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type Brand, type BrandGuideline } from '@prisma/client';
import { CLOCK, type Clock } from '../../common/clock/clock.js';
import {
  META_GRAPH_CLIENT,
  MetaAccountNotFoundError,
  normalizeUsername,
  type MetaGraphApi,
} from '../../clients/meta/meta-graph.client.js';
import { MetaCallThrottle } from '../../clients/meta/meta-budget.service.js';
import { normalizeHashtag } from '../budget.pure.js';
import { MAX_COMPETITOR_HANDLES, MAX_SEED_HASHTAGS } from '../marketing.constants.js';
import { PrismaService } from '../../prisma/prisma.service.js';

/**
 * Per-brand marketing-loop settings: the post-agent link, the pillar set, the
 * competitors the Scout reads, and the seed hashtags.
 */

export type MarketingBrand = Brand & {
  guidelines: BrandGuideline[];
  competitorHandles: Array<{ id: string; username: string; followersCount: number | null }>;
  seedHashtags: Array<{ id: string; tag: string }>;
};

export function pillarsOf(brand: Pick<Brand, 'currentPillarSet'>): string[] {
  const raw = brand.currentPillarSet;
  if (!Array.isArray(raw)) return [];
  return raw.filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
}

export function isLinked(
  brand: Pick<Brand, 'postosWorkspaceId' | 'postosClientId'>,
): boolean {
  return Boolean(brand.postosWorkspaceId && brand.postosClientId);
}

export class CompetitorRefusedError extends BadRequestException {
  constructor(username: string, reason: string) {
    super({
      statusCode: 400,
      error: 'Competitor Refused',
      message: `@${username} cannot be added: ${reason}`,
      code: 'COMPETITOR_REFUSED',
    });
  }
}

@Injectable()
export class MarketingBrandService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(META_GRAPH_CLIENT) private readonly meta: MetaGraphApi,
    private readonly throttle: MetaCallThrottle,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async load(brandId: string): Promise<MarketingBrand> {
    const brand = await this.prisma.brand.findUnique({
      where: { id: brandId },
      include: {
        guidelines: { orderBy: { priority: 'desc' } },
        competitorHandles: {
          select: { id: true, username: true, followersCount: true },
          orderBy: { createdAt: 'asc' },
        },
        seedHashtags: { select: { id: true, tag: true }, orderBy: { createdAt: 'asc' } },
      },
    });
    if (!brand) throw new NotFoundException('Brand not found');
    return brand;
  }

  /** Brands the loop runs for: linked to a post-agent client and given pillars. */
  async linkedBrandIds(): Promise<string[]> {
    const rows = await this.prisma.brand.findMany({
      where: { postosWorkspaceId: { not: null }, postosClientId: { not: null } },
      select: { id: true, currentPillarSet: true },
      orderBy: { createdAt: 'asc' },
    });
    return rows.filter((row) => pillarsOf(row).length > 0).map((row) => row.id);
  }

  async settings(brandId: string) {
    const brand = await this.load(brandId);
    return {
      brandId: brand.id,
      postosWorkspaceId: brand.postosWorkspaceId,
      postosClientId: brand.postosClientId,
      linked: isLinked(brand),
      pillars: pillarsOf(brand),
      pillarSetVersion: brand.pillarSetVersion,
      competitors: brand.competitorHandles,
      seedHashtags: brand.seedHashtags,
      hashtagSearchEnabled: brand.hashtagSearchEnabled,
    };
  }

  /**
   * Links the brand, sets its pillars and/or turns Hashtag Search on or off. A
   * changed pillar set bumps the version: lift is never compared across
   * versions, and the Analyst re-tags the brand's history under the new set on
   * its next run.
   */
  async update(
    brandId: string,
    input: {
      postosWorkspaceId?: string | null;
      postosClientId?: string | null;
      pillars?: string[];
      hashtagSearchEnabled?: boolean;
    },
  ) {
    const brand = await this.load(brandId);
    const data: Prisma.BrandUpdateInput = {};

    if (input.postosWorkspaceId !== undefined) data.postosWorkspaceId = input.postosWorkspaceId || null;
    if (input.postosClientId !== undefined) data.postosClientId = input.postosClientId || null;
    if (input.hashtagSearchEnabled !== undefined) data.hashtagSearchEnabled = input.hashtagSearchEnabled;

    if (input.pillars !== undefined) {
      const next = dedupe(input.pillars.map((pillar) => pillar.trim()).filter(Boolean));
      if (next.some((pillar) => pillar.toLowerCase() === 'other')) {
        throw new BadRequestException('"other" is added automatically; leave it out of the pillar set');
      }
      const current = pillarsOf(brand);
      const changed =
        next.length !== current.length || next.some((pillar, index) => pillar !== current[index]);
      if (changed) {
        data.currentPillarSet = next;
        data.pillarSetVersion = { increment: 1 };
      }
    }

    await this.prisma.brand.update({ where: { id: brandId }, data });
    return this.settings(brandId);
  }

  /**
   * One Business Discovery call validates the handle. Personal and unknown
   * accounts are refused: the Scout could never read them.
   */
  async addCompetitor(brandId: string, rawUsername: string) {
    const username = normalizeUsername(rawUsername);
    if (!/^[a-z0-9._]{1,30}$/.test(username)) {
      throw new CompetitorRefusedError(username, 'not a valid Instagram username');
    }
    const brand = await this.load(brandId);
    if (brand.competitorHandles.some((handle) => handle.username === username)) {
      throw new ConflictException(`@${username} is already a competitor for this brand`);
    }
    if (brand.competitorHandles.length >= MAX_COMPETITOR_HANDLES) {
      throw new BadRequestException(`A brand can track at most ${MAX_COMPETITOR_HANDLES} competitors`);
    }

    const slot = await this.throttle.reserve(1, `validate-competitor:${brandId}`);
    if (!slot.ok) {
      throw new ConflictException(
        `Instagram's hourly limit is used up; try again after ${slot.notBefore.toISOString()}`,
      );
    }

    let followersCount: number | null;
    try {
      followersCount = (await this.meta.businessDiscovery(username, 1)).followersCount;
    } catch (error) {
      if (error instanceof MetaAccountNotFoundError) {
        throw new CompetitorRefusedError(
          username,
          'it was not found, or it is a personal account (only business and creator accounts can be read)',
        );
      }
      throw error;
    }

    return this.prisma.competitorHandle.create({
      data: { brandId, username, followersCount, validatedAt: this.clock.now() },
      select: { id: true, username: true, followersCount: true, validatedAt: true },
    });
  }

  /** Deleting the handle cascades to its TrendSignals at once (Meta Platform Data). */
  async removeCompetitor(brandId: string, competitorId: string): Promise<void> {
    const { count } = await this.prisma.competitorHandle.deleteMany({
      where: { id: competitorId, brandId },
    });
    if (!count) throw new NotFoundException('Competitor not found');
  }

  async addSeedHashtag(brandId: string, rawTag: string) {
    const tag = normalizeHashtag(rawTag);
    if (!/^[\p{L}\p{N}_]{2,60}$/u.test(tag)) {
      throw new BadRequestException('A hashtag is 2–60 letters, digits or underscores');
    }
    const brand = await this.load(brandId);
    if (brand.seedHashtags.some((seed) => seed.tag === tag)) {
      throw new ConflictException(`#${tag} is already a seed hashtag for this brand`);
    }
    if (brand.seedHashtags.length >= MAX_SEED_HASHTAGS) {
      throw new BadRequestException(
        `A brand has at most ${MAX_SEED_HASHTAGS} seed hashtags (the house account can query 30 a week)`,
      );
    }
    return this.prisma.seedHashtag.create({
      data: { brandId, tag },
      select: { id: true, tag: true },
    });
  }

  async removeSeedHashtag(brandId: string, hashtagId: string): Promise<void> {
    const { count } = await this.prisma.seedHashtag.deleteMany({
      where: { id: hashtagId, brandId },
    });
    if (!count) throw new NotFoundException('Seed hashtag not found');
  }
}

function dedupe(values: string[]): string[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = value.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
