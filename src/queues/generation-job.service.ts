import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { GenerationJob, JobStatus, JobType, Prisma } from '@prisma/client';
import { safeErrorMessage } from '../common/observability/redact.js';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * The durable record of background work.
 *
 * SQS owns execution; this table owns history. Keeping our own row means job
 * status survives message deletion and queue expiry, which matters because
 * clients poll `GET /content/jobs/:jobId` for results — and because SQS offers
 * no way to query a message once it has been consumed.
 */
export interface JobStatusView {
  jobId: string;
  status: JobStatus;
  type: JobType;
  contentId: string | null;
  attempts: number;
  maxAttempts: number;
  durationMs: number | null;
  error: string | null;
  result: unknown;
  createdAt: Date;
  completedAt: Date | null;
}

@Injectable()
export class GenerationJobService {
  private readonly logger = new Logger(GenerationJobService.name);

  constructor(private readonly prisma: PrismaService) {}

  async create(input: {
    brandId: string;
    contentId?: string;
    type: JobType;
    queue: string;
    requestId: string;
    payload: Prisma.InputJsonValue;
    maxAttempts?: number;
  }): Promise<GenerationJob> {
    return this.prisma.generationJob.create({
      data: {
        brandId: input.brandId,
        contentId: input.contentId ?? null,
        type: input.type,
        queue: input.queue,
        requestId: input.requestId,
        input: input.payload,
        maxAttempts: input.maxAttempts ?? 3,
        status: JobStatus.QUEUED,
      },
    });
  }

  async attachMessageId(id: string, messageId: string): Promise<void> {
    await this.prisma.generationJob.update({
      where: { id },
      data: { messageId },
    });
  }

  async markRunning(id: string, attempt: number): Promise<void> {
    await this.prisma.generationJob.update({
      where: { id },
      data: {
        status: JobStatus.RUNNING,
        attempts: attempt,
        startedAt: new Date(),
      },
    });
  }

  async markCompleted(
    id: string,
    result: Prisma.InputJsonValue,
    contentId?: string,
  ): Promise<void> {
    const job = await this.prisma.generationJob.findUnique({
      where: { id },
      select: { startedAt: true, createdAt: true },
    });
    const startedAt = job?.startedAt ?? job?.createdAt ?? new Date();

    await this.prisma.generationJob.update({
      where: { id },
      data: {
        status: JobStatus.COMPLETED,
        result,
        error: null,
        completedAt: new Date(),
        durationMs: Date.now() - startedAt.getTime(),
        ...(contentId ? { contentId } : {}),
      },
    });
  }

  /**
   * `willRetry` distinguishes an attempt that failed from a job that is done:
   * a job with retries left stays QUEUED so clients keep polling.
   */
  async markFailed(id: string, error: unknown, willRetry: boolean): Promise<void> {
    const job = await this.prisma.generationJob.findUnique({
      where: { id },
      select: { startedAt: true, createdAt: true },
    });
    const startedAt = job?.startedAt ?? job?.createdAt ?? new Date();

    await this.prisma.generationJob.update({
      where: { id },
      data: {
        status: willRetry ? JobStatus.QUEUED : JobStatus.FAILED,
        error: safeErrorMessage(error),
        ...(willRetry
          ? {}
          : { completedAt: new Date(), durationMs: Date.now() - startedAt.getTime() }),
      },
    });
  }

  async findOne(id: string): Promise<JobStatusView> {
    const job = await this.prisma.generationJob.findUnique({ where: { id } });
    if (!job) throw new NotFoundException('Job not found');

    return {
      jobId: job.id,
      status: job.status,
      type: job.type,
      contentId: job.contentId,
      attempts: job.attempts,
      maxAttempts: job.maxAttempts,
      durationMs: job.durationMs,
      error: job.error,
      result: job.result,
      createdAt: job.createdAt,
      completedAt: job.completedAt,
    };
  }
}
