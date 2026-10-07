import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { BrandRole } from '@prisma/client';
import { ResolvedBrandId } from '../auth/decorators/current-user.decorator.js';
import { RequireBrandRole } from '../auth/decorators/brand-roles.decorator.js';
import { BrandAccessGuard } from '../auth/guards/brand-access.guard.js';
import {
  AddCompetitorDto,
  AddSeedHashtagDto,
  CompleteBriefImageDto,
  UpdateMarketingSettingsDto,
} from './dto/marketing.dto.js';
import { BriefImageUploadService } from './image/brief-image-upload.service.js';
import { BatchPlanService } from './services/batch-plan.service.js';
import { MarketingBrandService } from './services/marketing-brand.service.js';

/**
 * Brand-level marketing-loop settings and the user-image upload. Everything
 * else in the loop happens in jobs and in the master-agent chat.
 */
@Controller('brands/:brandId/marketing')
@UseGuards(BrandAccessGuard)
export class MarketingController {
  constructor(
    private readonly brands: MarketingBrandService,
    private readonly plans: BatchPlanService,
    private readonly uploads: BriefImageUploadService,
  ) {}

  @Get()
  @RequireBrandRole(BrandRole.VIEWER)
  settings(@ResolvedBrandId() brandId: string) {
    return this.brands.settings(brandId);
  }

  /** Link to a post-agent client and/or set the pillars. */
  @Patch()
  @RequireBrandRole(BrandRole.ADMIN)
  update(@ResolvedBrandId() brandId: string, @Body() dto: UpdateMarketingSettingsDto) {
    return this.brands.update(brandId, dto);
  }

  /** Validated with one Business Discovery call; personal accounts are refused. */
  @Post('competitors')
  @RequireBrandRole(BrandRole.ADMIN)
  addCompetitor(@ResolvedBrandId() brandId: string, @Body() dto: AddCompetitorDto) {
    return this.brands.addCompetitor(brandId, dto.username);
  }

  /** Removes the competitor and, at once, every signal read from it. */
  @Delete('competitors/:competitorId')
  @RequireBrandRole(BrandRole.ADMIN)
  @HttpCode(204)
  async removeCompetitor(
    @ResolvedBrandId() brandId: string,
    @Param('competitorId', ParseUUIDPipe) competitorId: string,
  ): Promise<void> {
    await this.brands.removeCompetitor(brandId, competitorId);
  }

  @Post('hashtags')
  @RequireBrandRole(BrandRole.ADMIN)
  addHashtag(@ResolvedBrandId() brandId: string, @Body() dto: AddSeedHashtagDto) {
    return this.brands.addSeedHashtag(brandId, dto.tag);
  }

  @Delete('hashtags/:hashtagId')
  @RequireBrandRole(BrandRole.ADMIN)
  @HttpCode(204)
  async removeHashtag(
    @ResolvedBrandId() brandId: string,
    @Param('hashtagId', ParseUUIDPipe) hashtagId: string,
  ): Promise<void> {
    await this.brands.removeSeedHashtag(brandId, hashtagId);
  }

  /** The plan waiting for approval, if any. */
  @Get('plan')
  @RequireBrandRole(BrandRole.VIEWER)
  async plan(@ResolvedBrandId() brandId: string) {
    return (await this.plans.open(brandId)) ?? { plan: null };
  }

  /**
   * A presigned PUT for the user's own JPEG for one post. Only a post that
   * carries an image (one with an Instagram version) takes one: 409 otherwise,
   * naming the post and its platforms.
   */
  @Post('briefs/:briefId/image-upload')
  @RequireBrandRole(BrandRole.EDITOR)
  createImageUpload(
    @ResolvedBrandId() brandId: string,
    @Param('briefId', ParseUUIDPipe) briefId: string,
  ) {
    return this.uploads.createUpload(brandId, briefId);
  }

  /**
   * Checks the upload (JPEG, under 8 MB, Instagram's aspect ratio) and attaches
   * it to the post; 409, like the presign, for a post that goes out as text.
   */
  @Post('briefs/:briefId/image-upload/complete')
  @RequireBrandRole(BrandRole.EDITOR)
  completeImageUpload(
    @ResolvedBrandId() brandId: string,
    @Param('briefId', ParseUUIDPipe) briefId: string,
    @Body() dto: CompleteBriefImageDto,
  ) {
    return this.uploads.complete(brandId, briefId, dto.key);
  }
}
