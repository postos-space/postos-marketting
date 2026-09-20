import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  AttemptStatus,
  ContentStatus,
  Platform,
  PostStatus,
  Publication,
  PublicationStatus,
  SocialAccountStatus,
  ValidationStatus,
  VariantStatus,
} from '@prisma/client';
import { safeErrorMessage } from '../common/observability/redact.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CryptoService } from '../common/crypto/crypto.service.js';
import { PublisherRegistry } from './publisher.registry.js';
import { FakePublisher } from './publishers/fake.publisher.js';
import { PublishError } from './publish.error.js';
import { stripFake } from './strip-fake.helper.js';
import { computePostStatus } from './compute-post-status.pure.js';
import type { PublishContext, PublishRequest, PublishSuccess } from './publishing.types.js';

export interface PublishNowResult {
  postId: string;
  postStatus: PostStatus;
  published: Array<{
    platform: Platform;
    accountName: string;
    externalPostId?: string;
    url?: string;
  }>;
  failed: Array<{
    platform: Platform;
    accountName: string;
    reason: string;
  }>;
  needsReview: Array<{
    platform: Platform;
    accountName: string;
    reason: string;
  }>;
}

@Injectable()
export class PublishingService {
  private readonly logger = new Logger(PublishingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cryptoService: CryptoService,
    private readonly publisherRegistry: PublisherRegistry,
  ) {}

  /**
   * Recomputes and updates the post status from its variants.
   */
  private async recomputeAndSavePostStatus(
    postId: string,
    currentStatus?: PostStatus,
  ): Promise<PostStatus> {
    const variants = await this.prisma.postVariant.findMany({
      where: { postId },
      select: { status: true },
    });

    const newStatus = computePostStatus(
      variants.map((v) => v.status),
      currentStatus,
    );

    await this.prisma.post.update({
      where: { id: postId },
      data: {
        status: newStatus,
        publishedAt: newStatus === PostStatus.PUBLISHED ? new Date() : undefined,
      },
    });

    return newStatus;
  }

  /**
   * Publishes a single variant deterministically.
   */
  async publishVariant(variantId: string, expectedStatus: VariantStatus) {
    const updateResult = await this.prisma.postVariant.updateMany({
      where: {
        id: variantId,
        status: expectedStatus,
      },
      data: {
        status: VariantStatus.PUBLISHING,
      },
    });

    if (updateResult.count === 0) {
      const current = await this.prisma.postVariant.findUnique({
        where: { id: variantId },
        include: { socialAccount: true },
      });
      if (!current) {
        throw new NotFoundException(`PostVariant not found: ${variantId}`);
      }
      return current;
    }

    const variant = await this.prisma.postVariant.findUnique({
      where: { id: variantId },
      include: {
        socialAccount: true,
        post: true,
      },
    });

    if (!variant) {
      throw new NotFoundException(`PostVariant not found: ${variantId}`);
    }

    const accountName = variant.socialAccount.accountName || variant.socialAccount.handle;

    if (variant.socialAccount.status !== SocialAccountStatus.ACTIVE) {
      const reason = `Social account ${accountName} is not ACTIVE (status: ${variant.socialAccount.status})`;
      const updated = await this.prisma.postVariant.update({
        where: { id: variantId },
        data: {
          status: VariantStatus.FAILED,
          validationErrors: { reason },
        },
        include: { socialAccount: true },
      });
      await this.recomputeAndSavePostStatus(variant.postId, variant.post.status);
      return updated;
    }

    const rawToken = variant.socialAccount.accessTokenEnc
      ? this.cryptoService.decrypt(variant.socialAccount.accessTokenEnc)
      : variant.socialAccount.accessToken;

    if (!rawToken) {
      const reason = `Social account ${accountName} has no access token`;
      const updated = await this.prisma.postVariant.update({
        where: { id: variantId },
        data: {
          status: VariantStatus.FAILED,
          validationErrors: { reason },
        },
        include: { socialAccount: true },
      });
      await this.recomputeAndSavePostStatus(variant.postId, variant.post.status);
      return updated;
    }

    const publisher = this.publisherRegistry.get(variant.platform);
    const isFake = publisher instanceof FakePublisher;
    const contentToSend = isFake
      ? (variant.content as Record<string, unknown>)
      : stripFake(variant.content as Record<string, unknown>);

    const publishRequest: PublishRequest = {
      variantId: variant.id,
      account: {
        externalAccountId: variant.socialAccount.externalId || variant.socialAccount.handle,
        accountType: variant.socialAccount.accountType || 'PERSON',
        accessToken: rawToken,
        tokenExpiresAt: variant.socialAccount.tokenExpiresAt,
      },
      content: contentToSend,
      media: [],
    };

    const firstAttemptNum = variant.attemptCount + 1;

    const runAttempt = async (attemptNum: number) => {
      let requestSentAt: Date | null = null;
      const attemptRecord = await this.prisma.publishAttempt.create({
        data: {
          postVariantId: variantId,
          attemptNumber: attemptNum,
          status: AttemptStatus.STARTED,
        },
      });

      await this.prisma.postVariant.update({
        where: { id: variantId },
        data: { attemptCount: attemptNum },
      });

      const ctx: PublishContext = {
        markRequestSent: async () => {
          requestSentAt = new Date();
          await this.prisma.publishAttempt.update({
            where: { id: attemptRecord.id },
            data: { requestSentAt },
          });
        },
      };

      try {
        const result = await publisher.publish(publishRequest, ctx);
        return { success: true as const, result, attemptId: attemptRecord.id, requestSentAt };
      } catch (err) {
        return { success: false as const, error: err, attemptId: attemptRecord.id, requestSentAt };
      }
    };

    const attempt1 = await runAttempt(firstAttemptNum);

    if (attempt1.success && attempt1.result) {
      await this.prisma.publishAttempt.update({
        where: { id: attempt1.attemptId },
        data: {
          status: AttemptStatus.SUCCEEDED,
          finishedAt: new Date(),
        },
      });

      const updated = await this.prisma.postVariant.update({
        where: { id: variantId },
        data: {
          status: VariantStatus.PUBLISHED,
          externalPostId: attempt1.result.externalPostId,
          externalPostUrl: attempt1.result.externalPostUrl,
          publishedAt: new Date(),
        },
        include: { socialAccount: true },
      });

      await this.recomputeAndSavePostStatus(variant.postId, variant.post.status);
      return updated;
    }

    const err = attempt1.error;
    const errorMsg = err instanceof Error ? err.message : String(err);

    // If network error after request was sent -> NEEDS_REVIEW
    if (!(err instanceof PublishError) && attempt1.requestSentAt !== null) {
      await this.prisma.publishAttempt.update({
        where: { id: attempt1.attemptId },
        data: {
          status: AttemptStatus.UNKNOWN,
          errorMessage: errorMsg,
          finishedAt: new Date(),
        },
      });

      const updated = await this.prisma.postVariant.update({
        where: { id: variantId },
        data: {
          status: VariantStatus.NEEDS_REVIEW,
          validationErrors: { reason: errorMsg },
        },
        include: { socialAccount: true },
      });

      await this.recomputeAndSavePostStatus(variant.postId, variant.post.status);
      return updated;
    }

    // Otherwise mark FAILED
    const errorCode = err instanceof PublishError ? err.code : 'PUBLISH_FAILED';
    await this.prisma.publishAttempt.update({
      where: { id: attempt1.attemptId },
      data: {
        status: AttemptStatus.FAILED_PERMANENT,
        errorCode,
        errorMessage: errorMsg,
        finishedAt: new Date(),
      },
    });

    const updated = await this.prisma.postVariant.update({
      where: { id: variantId },
      data: {
        status: VariantStatus.FAILED,
        validationErrors: { reason: errorMsg },
      },
      include: { socialAccount: true },
    });

    await this.recomputeAndSavePostStatus(variant.postId, variant.post.status);
    return updated;
  }

  /**
   * Publishes all variants of a post immediately.
   */
  async publishPostNow(brandId: string, postId: string): Promise<PublishNowResult> {
    const post = await this.prisma.post.findUnique({
      where: { id: postId },
      include: {
        variants: {
          include: {
            socialAccount: true,
          },
        },
      },
    });

    if (!post || post.brandId !== brandId) {
      throw new NotFoundException(`Post ${postId} not found for this brand`);
    }

    await Promise.allSettled(
      post.variants.map((v) => this.publishVariant(v.id, VariantStatus.DRAFT)),
    );

    const updatedPost = await this.prisma.post.findUnique({
      where: { id: postId },
      include: {
        variants: {
          include: {
            socialAccount: true,
          },
        },
      },
    });

    const published: PublishNowResult['published'] = [];
    const failed: PublishNowResult['failed'] = [];
    const needsReview: PublishNowResult['needsReview'] = [];

    for (const variant of updatedPost?.variants ?? []) {
      const accountName = variant.socialAccount.accountName || variant.socialAccount.handle;
      if (variant.status === VariantStatus.PUBLISHED) {
        published.push({
          platform: variant.platform,
          accountName,
          externalPostId: variant.externalPostId ?? undefined,
          url: variant.externalPostUrl ?? undefined,
        });
      } else if (variant.status === VariantStatus.NEEDS_REVIEW) {
        needsReview.push({
          platform: variant.platform,
          accountName,
          reason: 'Publishing status unknown after sending. Needs manual review.',
        });
      } else if (variant.status === VariantStatus.FAILED) {
        const errObj = variant.validationErrors as Record<string, unknown> | null;
        failed.push({
          platform: variant.platform,
          accountName,
          reason: typeof errObj?.reason === 'string' ? errObj.reason : 'Publishing failed',
        });
      }
    }

    return {
      postId,
      postStatus: updatedPost?.status ?? post.status,
      published,
      failed,
      needsReview,
    };
  }

  /**
   * Legacy schedule method: creates a Publication row for Content.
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

  /**
   * Legacy deliver method: delivers a Publication.
   */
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

    const publisher = this.publisherRegistry.get(publication.platform);

    const token = publication.socialAccount?.accessTokenEnc
      ? this.cryptoService.decrypt(publication.socialAccount.accessTokenEnc)
      : publication.socialAccount?.accessToken;

    if (!token) {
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
      const rawText = copy.caption || publication.content.topic || '';

      const ctx: PublishContext = {
        markRequestSent: async () => {},
      };

      const result = await publisher.publish(
        {
          variantId: publication.id,
          account: {
            externalAccountId: publication.socialAccount?.externalId || 'unknown',
            accountType: publication.socialAccount?.accountType || 'PERSON',
            accessToken: token,
            tokenExpiresAt: publication.socialAccount?.tokenExpiresAt,
          },
          content: { text: rawText },
          media: [],
        },
        ctx,
      );

      const [updated] = await this.prisma.$transaction([
        this.prisma.publication.update({
          where: { id: publicationId },
          data: {
            status: PublicationStatus.PUBLISHED,
            externalPostId: result.externalPostId,
            permalink: result.externalPostUrl ?? null,
            publishedAt: new Date(),
            error: null,
          },
        }),
        this.prisma.content.update({
          where: { id: publication.contentId },
          data: { status: ContentStatus.PUBLISHED },
        }),
      ]);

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
