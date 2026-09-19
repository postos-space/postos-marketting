import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { BrandRole, Campaign } from '@prisma/client';
import { BrandResource, RequireBrandRole } from '../auth/decorators/brand-roles.decorator.js';
import { BrandAccessGuard } from '../auth/guards/brand-access.guard.js';
import { CampaignsService } from './campaigns.service.js';
import { CreateCampaignDto, UpdateCampaignDto } from './dto/campaign.dto.js';

@Controller('campaigns')
@UseGuards(BrandAccessGuard)
@BrandResource('campaign')
export class CampaignsController {
  constructor(private readonly campaigns: CampaignsService) {}

  @Post()
  @RequireBrandRole(BrandRole.EDITOR)
  create(@Body() dto: CreateCampaignDto): Promise<Campaign> {
    return this.campaigns.create(dto);
  }

  @Get()
  list(@Query('brandId', ParseUUIDPipe) brandId: string): Promise<Campaign[]> {
    return this.campaigns.listForBrand(brandId);
  }

  @Get(':id')
  findOne(@Param('id', ParseUUIDPipe) id: string): Promise<Campaign> {
    return this.campaigns.findOne(id);
  }

  @Patch(':id')
  @RequireBrandRole(BrandRole.EDITOR)
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCampaignDto,
  ): Promise<Campaign> {
    return this.campaigns.update(id, dto);
  }
}
