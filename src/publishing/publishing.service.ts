import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  NotImplementedException,
} from '@nestjs/common';
import {
  ContentStatus,
  Platform,
  Publication,
  PublicationStatus,
} from '@prisma/client';
import { safeErrorMessage } from '../common/observability/redact.js';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * Social publishing (§23, §38).
 *
 * The domain model, state machine, and queue path are complete; the per-platform
 * API calls are not, because each needs its own OAuth app and review process.
 * A platform is enabled by adding one entry to `PLATFORM_PUBLISHERS` — nothing
 * else in the system changes.
 *
 * `schedule()` therefore works today and `deliver()` fails explicitly rather
 * than pretending to have published something.
 */

export interface PlatformPublisher {
  readonly platform: Platform;
  publish(input: {
    caption: string;
    hashtags: string[];
    assetKeys: string[];
    accessToken: string;
    externalAccountId: string | null;
  }): Promise<{ externalPostId: string; permalink?: string }>;
}

const PLATFORM_PUBLISHERS = new Map<Platform, PlatformPublisher>();

export function registerPlatformPublisher(publisher: PlatformPublisher): void {
  PLATFORM_PUBLISHERS.set(publisher.platform, publisher);
}

@Injectable()
export class PublishingService {
  private readonly logger = new Logger(PublishingService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Creates the publication intent. Only completed content may be scheduled —
   * publishing a draft or a failed generation would put unreviewed copy live.
   */
  async schedule(input: {
    contentId: string;
    socialAccountId?: string;
    scheduledAt?: Date;
  }): Promise<Publication> {
    const content = await this.prisma.content.findUnique({
      where: { id: input.contentId },
      select: { id: true, brandId: true, platform: true, status: true },
    });
    if (!content) throw new NotFoundException('Content not found');

    if (
      content.status !== ContentStatus.COMPLETED &&
      content.status !== ContentStatus.APPROVED
    ) {
      throw new BadRequestException(
        `Content must be completed or approved before publishing (currently ${content.status})`,
      );
    }

    let account: { id: string; platform: Platform } | null;
    if (input.socialAccountId) {
      // Named explicitly, so "not found" is a client error. Falling back to
      // `null` here would accept the request, ignore the account the caller
      // asked for, and only surface the problem later in the worker as a
      // misleading "no connected account".
      account = await this.prisma.socialAccount.findFirst({
        where: {
          id: input.socialAccountId,
          brandId: content.brandId,
          isActive: true,
        },
        select: { id: true, platform: true },
      });
      if (!account) {
        throw new NotFoundException(
          'No active social account with that id exists for this brand',
        );
      }
    } else {
      // Omitted, so fall back to the brand's active account for the platform.
      account = await this.prisma.socialAccount.findFirst({
        where: {
          brandId: content.brandId,
          platform: content.platform,
          isActive: true,
        },
        select: { id: true, platform: true },
      });
    }

    if (account && account.platform !== content.platform) {
      throw new BadRequestException(
        `Social account is for ${account.platform}, but the content targets ${content.platform}`,
      );
    }

    return this.prisma.publication.create({
      data: {
        contentId: content.id,
        socialAccountId: account?.id ?? null,
        platform: content.platform,
        status: input.scheduledAt
          ? PublicationStatus.SCHEDULED
          : PublicationStatus.PENDING,
        scheduledAt: input.scheduledAt ?? null,
      },
    });
  }

  /** Called by the publishing worker. */
  async deliver(publicationId: string, requestId: string): Promise<Publication> {
    const publication = await this.prisma.publication.findUnique({
      where: { id: publicationId },
      include: {
        socialAccount: true,
        content: {
          include: {
            assets: { where: { kind: { in: ['RENDERED_IMAGE', 'CAROUSEL_SLIDE'] } } },
          },
        },
      },
    });
    if (!publication) throw new NotFoundException('Publication not found');

    const publisher = PLATFORM_PUBLISHERS.get(publication.platform);
    if (!publisher) {
      const message = `Publishing to ${publication.platform} is not implemented yet`;
      await this.prisma.publication.update({
        where: { id: publicationId },
        data: { status: PublicationStatus.FAILED, error: message },
      });
      throw new NotImplementedException(message);
    }

    if (!publication.socialAccount?.accessToken) {
      const message = `No connected ${publication.platform} account with a valid token`;
      await this.prisma.publication.update({
        where: { id: publicationId },
        data: { status: PublicationStatus.FAILED, error: message },
      });
      throw new BadRequestException(message);
    }

    await this.prisma.publication.update({
      where: { id: publicationId },
      data: { status: PublicationStatus.PUBLISHING, error: null },
    });

    try {
      const copy = (publication.content.copy ?? {}) as { caption?: string };
      const result = await publisher.publish({
        caption: copy.caption ?? '',
        hashtags: publication.content.hashtags,
        assetKeys: publication.content.assets.map((asset) => asset.storageKey),
        accessToken: publication.socialAccount.accessToken,
        externalAccountId: publication.socialAccount.externalId,
      });

      const [updated] = await this.prisma.$transaction([
        this.prisma.publication.update({
          where: { id: publicationId },
          data: {
            status: PublicationStatus.PUBLISHED,
            externalPostId: result.externalPostId,
            permalink: result.permalink ?? null,
            publishedAt: new Date(),
            error: null,
          },
        }),
        this.prisma.content.update({
          where: { id: publication.contentId },
          data: { status: ContentStatus.PUBLISHED },
        }),
      ]);

      this.logger.log(
        JSON.stringify({
          event: 'publication.published',
          requestId,
          publicationId,
          platform: publication.platform,
          externalPostId: result.externalPostId,
        }),
      );

      return updated;
    } catch (error) {
      await this.prisma.publication.update({
        where: { id: publicationId },
        data: {
          status: PublicationStatus.FAILED,
          error: safeErrorMessage(error),
        },
      });
      throw error;
    }
  }
}
