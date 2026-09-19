import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Campaign, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { CreateCampaignDto, UpdateCampaignDto } from './dto/campaign.dto.js';

@Injectable()
export class CampaignsService {
  constructor(private readonly prisma: PrismaService) {}

  async create(dto: CreateCampaignDto): Promise<Campaign> {
    this.assertDateOrder(dto.startDate, dto.endDate);

    return this.prisma.campaign.create({
      data: {
        brandId: dto.brandId,
        name: dto.name,
        description: dto.description ?? null,
        objective: dto.objective ?? 'BRAND_AWARENESS',
        platforms: dto.platforms ?? [],
        audience: dto.audience ?? null,
        keyMessage: dto.keyMessage ?? null,
        hashtags: normalizeHashtags(dto.hashtags ?? []),
        startDate: dto.startDate ?? null,
        endDate: dto.endDate ?? null,
        isActive: dto.isActive ?? true,
      },
    });
  }

  async findOne(id: string): Promise<Campaign> {
    const campaign = await this.prisma.campaign.findUnique({ where: { id } });
    if (!campaign) throw new NotFoundException('Campaign not found');
    return campaign;
  }

  async listForBrand(brandId: string): Promise<Campaign[]> {
    return this.prisma.campaign.findMany({
      where: { brandId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async update(id: string, dto: UpdateCampaignDto): Promise<Campaign> {
    const existing = await this.findOne(id);
    this.assertDateOrder(
      dto.startDate ?? existing.startDate ?? undefined,
      dto.endDate ?? existing.endDate ?? undefined,
    );

    const data: Prisma.CampaignUpdateInput = {};
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.description !== undefined) data.description = dto.description;
    if (dto.objective !== undefined) data.objective = dto.objective;
    if (dto.platforms !== undefined) data.platforms = dto.platforms;
    if (dto.audience !== undefined) data.audience = dto.audience;
    if (dto.keyMessage !== undefined) data.keyMessage = dto.keyMessage;
    if (dto.hashtags !== undefined) data.hashtags = normalizeHashtags(dto.hashtags);
    if (dto.startDate !== undefined) data.startDate = dto.startDate;
    if (dto.endDate !== undefined) data.endDate = dto.endDate;
    if (dto.isActive !== undefined) data.isActive = dto.isActive;

    return this.prisma.campaign.update({ where: { id }, data });
  }

  private assertDateOrder(start?: Date, end?: Date): void {
    if (start && end && end.getTime() < start.getTime()) {
      throw new BadRequestException('endDate cannot be before startDate');
    }
  }
}

/** Stored with a leading '#' so downstream consumers need no special-casing. */
function normalizeHashtags(hashtags: string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const raw of hashtags) {
    const cleaned = raw.trim().replace(/^#+/, '').replace(/[^\p{L}\p{N}_]/gu, '');
    if (cleaned.length < 2) continue;
    const tag = `#${cleaned}`;
    if (seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    output.push(tag);
  }
  return output;
}
