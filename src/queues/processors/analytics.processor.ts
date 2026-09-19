import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CreativePerformanceService } from '../../analytics/creative-performance.service.js';
import { safeErrorMessage } from '../../common/observability/redact.js';
import { type PerformanceSyncJobData } from '../job-payloads.js';

/**
 * Ingests performance snapshots asynchronously.
 *
 * This is the seam for platform analytics connectors: a connector's only job is
 * to enqueue normalised metrics here, so adding Instagram or TikTok insights
 * later touches nothing downstream.
 */
@Injectable()
export class AnalyticsProcessor {
  private readonly logger = new Logger(AnalyticsProcessor.name);

  constructor(private readonly performance: CreativePerformanceService) {}

  async handle(data: PerformanceSyncJobData): Promise<unknown> {
    try {
      const record = await this.performance.record({
        contentId: data.contentId,
        creativeId: data.creativeId,
        publicationId: data.publicationId,
        metrics: data.metrics,
        raw: (data.raw ?? {}) as Prisma.InputJsonObject,
      });
      return { performanceId: record.id, score: record.score };
    } catch (error) {
      this.logger.error(
        `Performance sync failed for content ${data.contentId}: ${safeErrorMessage(error)}`,
      );
      throw error;
    }
  }
}
