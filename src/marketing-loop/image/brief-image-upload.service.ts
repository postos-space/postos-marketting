import { randomUUID } from 'node:crypto';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { BatchPlanStatus, PostBriefStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service.js';
import { StorageService } from '../../storage/storage.service.js';
import { BatchPlanDocSchema, INSTAGRAM_MAX_JPEG_BYTES } from '../marketing.schemas.js';
import { BatchPlanService, USER_IMAGE_RULES, assertTakesImage } from '../services/batch-plan.service.js';
import { briefSpecOf } from '../services/brief.service.js';
import { ImagePreparationError, assertInstagramJpeg } from './marketing-image.service.js';

/**
 * "I'll upload my own image" (build plan §7.4, D7). The browser PUTs the JPEG
 * straight to storage with a presigned URL; completing the upload checks it
 * (JPEG, under 8 MB, Instagram's 4:5 to 1.91:1) and attaches it to the brief,
 * which resumes if it was waiting in AWAITING_IMAGE.
 *
 * Only a post that carries an image (one with an Instagram variant) takes an
 * upload: both steps answer 409 for a post that goes out as text, naming it
 * and its platforms.
 */

const UPLOAD_URL_TTL_SECONDS = 15 * 60;

@Injectable()
export class BriefImageUploadService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly plans: BatchPlanService,
  ) {}

  async createUpload(brandId: string, briefId: string) {
    await this.assertUploadable(brandId, briefId);
    const key = `${this.prefix(brandId, briefId)}${randomUUID()}.jpg`;
    return {
      briefId,
      key,
      uploadUrl: await this.storage.getSignedUploadUrl(key, 'image/jpeg', UPLOAD_URL_TTL_SECONDS),
      method: 'PUT' as const,
      headers: { 'Content-Type': 'image/jpeg' },
      maxBytes: INSTAGRAM_MAX_JPEG_BYTES,
      expiresInSeconds: UPLOAD_URL_TTL_SECONDS,
    };
  }

  async complete(brandId: string, briefId: string, key: string) {
    // The key comes back from the client, so it must name this brief's own prefix.
    if (!key.startsWith(this.prefix(brandId, briefId)) || key.includes('..')) {
      throw new BadRequestException('That upload key does not belong to this post');
    }
    await this.assertUploadable(brandId, briefId);
    if (!(await this.storage.exists(key))) {
      throw new BadRequestException('Nothing was uploaded to that key yet');
    }

    const { body } = await this.storage.download(key);
    try {
      await assertInstagramJpeg(body);
    } catch (error) {
      await this.storage.delete(key).catch(() => undefined);
      throw new BadRequestException(
        error instanceof ImagePreparationError
          ? `Upload rejected: ${error.message}. Use ${USER_IMAGE_RULES}.`
          : 'Upload rejected',
      );
    }

    const attachedTo = await this.plans.attachUserImage(brandId, briefId, key);
    return { briefId, imageKey: key, attachedTo };
  }

  private prefix(brandId: string, briefId: string): string {
    return `${StorageService.brandPrefix(brandId)}uploads/briefs/${briefId}/`;
  }

  /**
   * A written brief keeps its image; only unwritten briefs and open plan
   * entries take one, and only if they carry an image at all.
   */
  private async assertUploadable(brandId: string, briefId: string): Promise<void> {
    const brief = await this.prisma.postBrief.findFirst({
      where: { id: briefId, brandId },
      select: { id: true, status: true, brief: true },
    });
    if (brief) {
      if (brief.status !== PostBriefStatus.PLANNED && brief.status !== PostBriefStatus.AWAITING_IMAGE) {
        throw new BadRequestException('That post has already been written');
      }
      assertTakesImage({ id: brief.id, ...briefSpecOf(brief) });
      return;
    }
    const plan = await this.prisma.batchPlan.findFirst({
      where: { brandId, status: BatchPlanStatus.AWAITING_APPROVAL },
      orderBy: { createdAt: 'desc' },
      select: { plan: true },
    });
    const doc = plan ? BatchPlanDocSchema.safeParse(plan.plan) : null;
    const entry = doc?.success ? doc.data.briefs.find((candidate) => candidate.id === briefId) : undefined;
    if (!entry) throw new NotFoundException('Post not found');
    assertTakesImage(entry);
  }
}
