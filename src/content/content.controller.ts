import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { BrandRole, ContentType, Platform } from '@prisma/client';
import { RateLimit } from '../common/rate-limit/rate-limit.decorator.js';
import { type FastifyRequest } from 'fastify';
import {
  BrandResource,
  RequireBrandRole,
} from '../auth/decorators/brand-roles.decorator.js';
import { BrandAccessGuard } from '../auth/guards/brand-access.guard.js';
import { PublishingService } from '../publishing/publishing.service.js';
import { ContentService } from './content.service.js';
import {
  AssetResponse,
  ContentResponse,
  JobAcceptedResponse,
  JobStatusResponse,
} from './dto/content-response.dto.js';
import { GenerateContentDto, RegenerateContentDto } from './dto/generate-content.dto.js';
import { PublishContentDto } from './dto/publish-content.dto.js';

@Controller('content')
export class ContentController {
  constructor(
    private readonly content: ContentService,
    private readonly publishing: PublishingService,
  ) {}

  /**
   * Kicks off generation and returns a job handle (§22). Rate-limited more
   * tightly than reads because each call costs real money upstream.
   */
  @Post('generate')
  @UseGuards(BrandAccessGuard)
  @RequireBrandRole(BrandRole.EDITOR)
  @RateLimit({ limit: 20, windowSeconds: 60 })
  generate(
    @Body() dto: GenerateContentDto,
    @Req() request: FastifyRequest & { requestId?: string },
  ): Promise<JobAcceptedResponse> {
    return this.content.requestGeneration(dto, request.requestId ?? 'unknown');
  }

  /**
   * Declared before `:id` so "jobs" is never parsed as a content id — route
   * order matters in Fastify.
   */
  @Get('jobs/:jobId')
  @UseGuards(BrandAccessGuard)
  @BrandResource('job')
  getJob(@Param('jobId', ParseUUIDPipe) jobId: string): Promise<JobStatusResponse> {
    return this.content.getJob(jobId);
  }

  @Get()
  @UseGuards(BrandAccessGuard)
  list(
    @Query('brandId', ParseUUIDPipe) brandId: string,
    @Query('platform') platform?: Platform,
    @Query('contentType') contentType?: ContentType,
    @Query('limit') limit?: string,
  ): Promise<ContentResponse[]> {
    return this.content.listForBrand(brandId, {
      platform,
      contentType,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get(':id')
  @UseGuards(BrandAccessGuard)
  @BrandResource('content')
  findOne(@Param('id', ParseUUIDPipe) id: string): Promise<ContentResponse> {
    return this.content.findOne(id);
  }

  @Get(':id/assets')
  @UseGuards(BrandAccessGuard)
  @BrandResource('content')
  listAssets(@Param('id', ParseUUIDPipe) id: string): Promise<AssetResponse[]> {
    return this.content.listAssets(id);
  }

  @Post(':id/regenerate')
  @UseGuards(BrandAccessGuard)
  @BrandResource('content')
  @RequireBrandRole(BrandRole.EDITOR)
  @RateLimit({ limit: 20, windowSeconds: 60 })
  regenerate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RegenerateContentDto,
    @Req() request: FastifyRequest & { requestId?: string },
  ): Promise<JobAcceptedResponse> {
    return this.content.requestRegeneration(id, dto, request.requestId ?? 'unknown');
  }

  /**
   * Creates the publication intent. Delivery to the platform APIs is not
   * implemented yet, so this schedules rather than posts (§23, §38).
   */
  @Post(':id/publish')
  @UseGuards(BrandAccessGuard)
  @BrandResource('content')
  @RequireBrandRole(BrandRole.ADMIN)
  publish(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PublishContentDto,
  ) {
    return this.publishing.schedule({
      contentId: id,
      socialAccountId: dto.socialAccountId,
      scheduledAt: dto.scheduledAt,
    });
  }
}
