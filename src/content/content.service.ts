import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  ContentStatus,
  ContentType,
  JobType,
  Objective,
  Platform,
} from '@prisma/client';
import { GeneratedAssetService } from '../assets/generated-asset.service.js';
import {
  AspectRatio,
  isAspectRatio,
  resolveAspectRatio,
} from '../config/image-dimensions.config.js';
import { getPlatformProfile, platformSupports } from '../config/platform.config.js';
import { GenerationJobService, JobStatusView } from '../queues/generation-job.service.js';
import {
  JOB_GENERATE_CONTENT,
  QUEUE_CONTENT_GENERATION,
} from '../queues/queue.constants.js';
import { type ContentGenerationJobData } from '../queues/job-payloads.js';
import {
  QUEUE_PUBLISHER,
  type QueuePublisher,
} from '../queues/queue.publisher.js';
import {
  AssetResponse,
  ContentResponse,
  JobAcceptedResponse,
  JobStatusResponse,
} from './dto/content-response.dto.js';
import { GenerateContentDto, RegenerateContentDto } from './dto/generate-content.dto.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ContentMapper } from './content.mapper.js';

/**
 * Content orchestration entry point.
 *
 * Deliberately thin (§36.1): it validates the request, creates the Content row
 * and the job record, enqueues the work, and maps rows to responses. All the
 * creative logic lives in the agents.
 */
@Injectable()
export class ContentService {
  private readonly logger = new Logger(ContentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: GenerationJobService,
    private readonly assets: GeneratedAssetService,
    private readonly mapper: ContentMapper,
    @Inject(QUEUE_PUBLISHER)
    private readonly queue: QueuePublisher,
  ) {}

  /**
   * Accepts a generation request and returns immediately (§22).
   *
   * The Content row is created up front, so the caller has a stable contentId to
   * poll and the job has somewhere to write partial state.
   */
  async requestGeneration(
    dto: GenerateContentDto,
    requestId: string,
  ): Promise<JobAcceptedResponse> {
    if (!platformSupports(dto.platform, dto.contentType)) {
      const profile = getPlatformProfile(dto.platform);
      throw new BadRequestException(
        `${profile.label} does not support ${dto.contentType.toLowerCase()} content. Supported: ${profile.supportedContentTypes
          .join(', ')
          .toLowerCase()}`,
      );
    }

    await this.assertRelations(dto);

    const aspectRatio = this.resolveRatio(dto.platform, dto.aspectRatio);
    const objective = dto.objective ?? (await this.inferObjective(dto.campaignId));

    const content = await this.prisma.content.create({
      data: {
        brandId: dto.brandId,
        productId: dto.productId ?? null,
        campaignId: dto.campaignId ?? null,
        platform: dto.platform,
        contentType: dto.contentType,
        objective,
        topic: dto.topic ?? null,
        status: ContentStatus.GENERATING,
      },
    });

    return this.enqueue({
      brandId: dto.brandId,
      contentId: content.id,
      requestId,
      aspectRatio,
    });
  }

  /**
   * Re-runs generation for existing content (§23). Reuses the same row so its
   * id, campaign links, and performance history stay intact.
   */
  async requestRegeneration(
    contentId: string,
    dto: RegenerateContentDto,
    requestId: string,
  ): Promise<JobAcceptedResponse> {
    const content = await this.prisma.content.findUnique({
      where: { id: contentId },
      select: {
        id: true,
        brandId: true,
        platform: true,
        contentType: true,
        topic: true,
      },
    });
    if (!content) throw new NotFoundException('Content not found');

    if (dto.topic !== undefined) {
      await this.prisma.content.update({
        where: { id: contentId },
        data: { topic: dto.topic },
      });
    }

    return this.enqueue({
      brandId: content.brandId,
      contentId: content.id,
      requestId,
      aspectRatio: this.resolveRatio(content.platform, dto.aspectRatio),
    });
  }

  private async enqueue(params: {
    brandId: string;
    contentId: string;
    requestId: string;
    aspectRatio: AspectRatio;
  }): Promise<JobAcceptedResponse> {
    const jobRecord = await this.jobs.create({
      brandId: params.brandId,
      contentId: params.contentId,
      type: JobType.CONTENT_GENERATION,
      queue: QUEUE_CONTENT_GENERATION,
      requestId: params.requestId,
      payload: {
        contentId: params.contentId,
        aspectRatio: params.aspectRatio,
      },
    });

    const data: ContentGenerationJobData = {
      jobRecordId: jobRecord.id,
      contentId: params.contentId,
      brandId: params.brandId,
      requestId: params.requestId,
      aspectRatio: params.aspectRatio,
    };

    try {
      // The job row is written before the message, so a send that fails leaves
      // something to mark FAILED. `dedupeId` only bites on a FIFO queue, where
      // it collapses a duplicate send of the same job record.
      const messageId = await this.queue.publish(
        QUEUE_CONTENT_GENERATION,
        JOB_GENERATE_CONTENT,
        data,
        { dedupeId: jobRecord.id },
      );
      await this.jobs.attachMessageId(jobRecord.id, messageId);
    } catch (error) {
      // Queue unreachable: fail the job record rather than leaving it QUEUED forever.
      await this.jobs.markFailed(jobRecord.id, error, false);
      await this.prisma.content.update({
        where: { id: params.contentId },
        data: { status: ContentStatus.FAILED, error: 'Could not enqueue generation job' },
      });
      throw error;
    }

    this.logger.log(
      JSON.stringify({
        event: 'generation.queued',
        requestId: params.requestId,
        jobId: jobRecord.id,
        contentId: params.contentId,
        brandId: params.brandId,
      }),
    );

    return { jobId: jobRecord.id, status: 'queued', contentId: params.contentId };
  }

  async findOne(id: string): Promise<ContentResponse> {
    const content = await this.prisma.content.findUnique({
      where: { id },
      include: {
        creatives: { orderBy: { slideNumber: 'asc' } },
        assets: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!content) throw new NotFoundException('Content not found');

    return this.mapper.toResponse(content);
  }

  async listAssets(contentId: string): Promise<AssetResponse[]> {
    const exists = await this.prisma.content.findUnique({
      where: { id: contentId },
      select: { id: true },
    });
    if (!exists) throw new NotFoundException('Content not found');

    const assets = await this.assets.listForContent(contentId);

    return Promise.all(
      assets.map(async (asset) => ({
        assetId: asset.id,
        kind: asset.kind,
        // Signed, expiring URLs — assets are private by default (§29).
        url: await this.assets.resolveUrl(asset),
        contentType: asset.contentType,
        width: asset.width,
        height: asset.height,
        bytes: asset.bytes,
        createdAt: asset.createdAt,
      })),
    );
  }

  async getJob(jobId: string): Promise<JobStatusResponse> {
    const job: JobStatusView = await this.jobs.findOne(jobId);
    return {
      jobId: job.jobId,
      status: job.status.toLowerCase(),
      contentId: job.contentId,
      attempts: job.attempts,
      durationMs: job.durationMs,
      error: job.error,
      result: job.result ?? undefined,
    };
  }

  async listForBrand(
    brandId: string,
    filters: { platform?: Platform; contentType?: ContentType; limit?: number },
  ): Promise<ContentResponse[]> {
    const contents = await this.prisma.content.findMany({
      where: {
        brandId,
        ...(filters.platform ? { platform: filters.platform } : {}),
        ...(filters.contentType ? { contentType: filters.contentType } : {}),
      },
      include: {
        creatives: { orderBy: { slideNumber: 'asc' } },
        assets: { orderBy: { createdAt: 'asc' } },
      },
      orderBy: { createdAt: 'desc' },
      take: Math.min(filters.limit ?? 20, 100),
    });

    return Promise.all(contents.map((content) => this.mapper.toResponse(content)));
  }

  /** Guards against cross-brand references sneaking in through ids. */
  private async assertRelations(dto: GenerateContentDto): Promise<void> {
    if (dto.productId) {
      const product = await this.prisma.product.findUnique({
        where: { id: dto.productId },
        select: { brandId: true, isActive: true },
      });
      if (!product || product.brandId !== dto.brandId) {
        throw new BadRequestException('Product does not belong to this brand');
      }
    }

    if (dto.campaignId) {
      const campaign = await this.prisma.campaign.findUnique({
        where: { id: dto.campaignId },
        select: { brandId: true },
      });
      if (!campaign || campaign.brandId !== dto.brandId) {
        throw new BadRequestException('Campaign does not belong to this brand');
      }
    }
  }

  private resolveRatio(platform: Platform, requested?: string): AspectRatio {
    const profile = getPlatformProfile(platform);
    if (requested && isAspectRatio(requested)) {
      if (!profile.supportedAspectRatios.includes(requested)) {
        throw new BadRequestException(
          `${profile.label} does not support ${requested}. Supported: ${profile.supportedAspectRatios.join(', ')}`,
        );
      }
      return requested;
    }
    return resolveAspectRatio(
      platform,
      profile.supportedAspectRatios,
      requested,
      profile.defaultAspectRatio,
    );
  }

  private async inferObjective(campaignId?: string): Promise<Objective> {
    if (!campaignId) return Objective.BRAND_AWARENESS;
    const campaign = await this.prisma.campaign.findUnique({
      where: { id: campaignId },
      select: { objective: true },
    });
    return campaign?.objective ?? Objective.BRAND_AWARENESS;
  }
}
