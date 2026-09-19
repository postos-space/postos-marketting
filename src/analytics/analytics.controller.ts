import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { BrandRole, CreativePerformance, Platform, Prisma } from '@prisma/client';
import {
  BrandResource,
  RequireBrandRole,
} from '../auth/decorators/brand-roles.decorator.js';
import { BrandAccessGuard } from '../auth/guards/brand-access.guard.js';
import { CreativeMemoryService } from '../memory/creative-memory.service.js';
import { AnalyticsService, BrandAnalyticsSummary } from './analytics.service.js';
import { CreativePerformanceService } from './creative-performance.service.js';
import { RecordPerformanceDto } from './dto/analytics.dto.js';

@Controller('analytics')
@UseGuards(BrandAccessGuard)
export class AnalyticsController {
  constructor(
    private readonly analytics: AnalyticsService,
    private readonly performance: CreativePerformanceService,
    private readonly creativeMemory: CreativeMemoryService,
  ) {}

  @Get(':brandId')
  getBrandAnalytics(
    @Param('brandId', ParseUUIDPipe) brandId: string,
  ): Promise<BrandAnalyticsSummary> {
    return this.analytics.getBrandSummary(brandId);
  }

  /**
   * The learned priors for a brand — what has actually worked, with sample
   * sizes. This is the same evidence the strategy agent receives.
   */
  @Get(':brandId/priors')
  async getPriors(
    @Param('brandId', ParseUUIDPipe) brandId: string,
    @Query('platform') platform?: Platform,
  ) {
    const priors = await this.creativeMemory.getBrandPriors(brandId, platform);
    return { ...priors, promptLines: this.creativeMemory.formatPriorsForPrompt(priors) };
  }

  /**
   * Ingests a performance snapshot. Open to callers with EDITOR rights so a
   * platform connector or a scheduled sync can post measurements.
   */
  @Post('performance')
  @BrandResource('content')
  @RequireBrandRole(BrandRole.EDITOR)
  record(@Body() dto: RecordPerformanceDto): Promise<CreativePerformance> {
    return this.performance.record({
      contentId: dto.contentId,
      creativeId: dto.creativeId,
      publicationId: dto.publicationId,
      platform: dto.platform,
      metrics: dto.metrics,
      raw: (dto.raw ?? {}) as Prisma.InputJsonObject,
    });
  }
}
