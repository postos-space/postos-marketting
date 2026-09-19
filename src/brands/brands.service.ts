import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Brand, BrandGuideline, Prisma } from '@prisma/client';
import { MemoryService } from '../memory/memory.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import {
  CreateBrandDto,
  CreateBrandGuidelineDto,
  UpdateBrandDto,
} from './dto/brand.dto.js';

export type BrandWithGuidelines = Brand & { guidelines: BrandGuideline[] };

/**
 * Brand CRUD.
 *
 * Identity fields feed the semantic memory layer, so any change to them
 * re-syncs that layer — otherwise the agents would keep writing in a voice the
 * brand has since abandoned.
 */
@Injectable()
export class BrandsService {
  private readonly logger = new Logger(BrandsService.name);

  /** Fields whose change invalidates derived semantic memory. */
  private static readonly MEMORY_FIELDS: Array<keyof UpdateBrandDto> = [
    'voice',
    'tone',
    'targetAudience',
    'valueProps',
    'bannedWords',
    'bannedTopics',
    'primaryColor',
    'secondaryColor',
    'accentColor',
    'fontFamily',
  ];

  constructor(
    private readonly prisma: PrismaService,
    private readonly memory: MemoryService,
  ) {}

  async create(ownerId: string, dto: CreateBrandDto): Promise<BrandWithGuidelines> {
    const slug = await this.uniqueSlug(dto.slug ?? slugify(dto.name));

    const brand = await this.prisma.brand.create({
      data: {
        ownerId,
        name: dto.name,
        slug,
        website: dto.website ?? null,
        industry: dto.industry ?? null,
        description: dto.description ?? null,
        voice: dto.voice ?? null,
        tone: dto.tone ?? null,
        targetAudience: dto.targetAudience ?? null,
        valueProps: dto.valueProps ?? [],
        keywords: dto.keywords ?? [],
        bannedWords: dto.bannedWords ?? [],
        bannedTopics: dto.bannedTopics ?? [],
        logoUrl: dto.logoUrl ?? null,
        // Attached by a follow-up PATCH; see UpdateBrandDto.logoAssetKey.
        logoAssetKey: null,
        ...(dto.primaryColor ? { primaryColor: dto.primaryColor } : {}),
        ...(dto.secondaryColor ? { secondaryColor: dto.secondaryColor } : {}),
        ...(dto.accentColor ? { accentColor: dto.accentColor } : {}),
        ...(dto.fontFamily ? { fontFamily: dto.fontFamily } : {}),
      },
      include: { guidelines: true },
    });

    await this.memory.syncBrandSemanticMemory(brand.id);
    return brand;
  }

  async findOne(id: string): Promise<BrandWithGuidelines> {
    const brand = await this.prisma.brand.findUnique({
      where: { id },
      include: { guidelines: { orderBy: { priority: 'desc' } } },
    });
    if (!brand) throw new NotFoundException('Brand not found');
    return brand;
  }

  async listForUser(userId: string): Promise<Brand[]> {
    return this.prisma.brand.findMany({
      where: {
        OR: [{ ownerId: userId }, { members: { some: { userId } } }],
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async update(id: string, dto: UpdateBrandDto): Promise<BrandWithGuidelines> {
    await this.findOne(id);

    const data: Prisma.BrandUpdateInput = {};
    // Explicit field mapping: spreading the DTO would let an unexpected key
    // through to Prisma.
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.slug !== undefined) data.slug = await this.uniqueSlug(dto.slug, id);
    if (dto.website !== undefined) data.website = dto.website;
    if (dto.industry !== undefined) data.industry = dto.industry;
    if (dto.description !== undefined) data.description = dto.description;
    if (dto.voice !== undefined) data.voice = dto.voice;
    if (dto.tone !== undefined) data.tone = dto.tone;
    if (dto.targetAudience !== undefined) data.targetAudience = dto.targetAudience;
    if (dto.valueProps !== undefined) data.valueProps = dto.valueProps;
    if (dto.keywords !== undefined) data.keywords = dto.keywords;
    if (dto.bannedWords !== undefined) data.bannedWords = dto.bannedWords;
    if (dto.bannedTopics !== undefined) data.bannedTopics = dto.bannedTopics;
    if (dto.logoUrl !== undefined) data.logoUrl = dto.logoUrl;
    if (dto.logoAssetKey !== undefined) {
      // The renderer downloads this key with the application's own bucket
      // credentials, so an unconstrained value would let a caller read any
      // object in the bucket. Keys must live under the brand's own prefix.
      if (dto.logoAssetKey !== null && dto.logoAssetKey !== '') {
        if (!StorageService.isKeyOwnedByBrand(dto.logoAssetKey, id)) {
          throw new BadRequestException(
            `logoAssetKey must be an object belonging to this brand (expected prefix "${StorageService.brandPrefix(id)}")`,
          );
        }
        data.logoAssetKey = dto.logoAssetKey;
      } else {
        data.logoAssetKey = null;
      }
    }
    if (dto.primaryColor !== undefined) data.primaryColor = dto.primaryColor;
    if (dto.secondaryColor !== undefined) data.secondaryColor = dto.secondaryColor;
    if (dto.accentColor !== undefined) data.accentColor = dto.accentColor;
    if (dto.fontFamily !== undefined) data.fontFamily = dto.fontFamily;

    const brand = await this.prisma.brand.update({
      where: { id },
      data,
      include: { guidelines: { orderBy: { priority: 'desc' } } },
    });

    if (BrandsService.MEMORY_FIELDS.some((field) => dto[field] !== undefined)) {
      await this.memory.syncBrandSemanticMemory(id);
    }

    return brand;
  }

  async addGuideline(
    brandId: string,
    dto: CreateBrandGuidelineDto,
  ): Promise<BrandGuideline> {
    await this.findOne(brandId);
    const guideline = await this.prisma.brandGuideline.create({
      data: {
        brandId,
        category: dto.category,
        title: dto.title,
        body: dto.body,
        required: dto.required ?? false,
        priority: dto.required ? 100 : 0,
      },
    });
    await this.memory.syncBrandSemanticMemory(brandId);
    return guideline;
  }

  /**
   * Appends a numeric suffix on collision rather than failing, so brands with
   * the same name can coexist across accounts.
   */
  private async uniqueSlug(base: string, excludeId?: string): Promise<string> {
    const root = slugify(base) || 'brand';
    for (let suffix = 0; suffix < 50; suffix++) {
      const candidate = suffix === 0 ? root : `${root}-${suffix + 1}`;
      const existing = await this.prisma.brand.findUnique({
        where: { slug: candidate },
        select: { id: true },
      });
      if (!existing || existing.id === excludeId) return candidate;
    }
    return `${root}-${Date.now().toString(36)}`;
  }
}

export function slugify(value: string): string {
  return value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}
