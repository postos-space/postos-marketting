import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  MessageRole,
  Platform,
  PostStatus,
  SocialAccountStatus,
  ValidationStatus,
  VariantStatus,
  type Prisma,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service.js';
import { ContentValidatorService } from '../../social/platform-spec/content-validator.service.js';
import { AppConfig, CONFIG_KEY } from '../../config/configuration.js';
import type { FakePublishOutcome } from '../../publishing/publishing.types.js';
import type { ValidationError } from '../../social/platform-spec/platform-spec.types.js';

export interface DraftVariantInput {
  platform: Platform;
  text: string;
  socialAccountId?: string;
}

export interface CreateDraftOptions {
  brandId: string;
  createdById: string;
  conversationId?: string;
  contentId?: string;
  variants: DraftVariantInput[];
  fakeOutcome?: FakePublishOutcome;
}

export interface DraftResultVariant {
  platform: Platform;
  accountName: string;
  text: string;
  validationStatus: string;
  errors: ValidationError[];
}

export interface CreateDraftResult {
  postId?: string;
  postStatus?: PostStatus;
  variants?: DraftResultVariant[];
  error?: string;
}

export interface CheckPublishEligibilityOptions {
  brandId: string;
  conversationId?: string;
  postId: string;
  requireConfirmation: boolean;
}

export interface CheckPublishEligibilityResult {
  eligible: boolean;
  error?: string;
}

@Injectable()
export class DraftsService {
  private readonly config: AppConfig;

  constructor(
    private readonly prisma: PrismaService,
    private readonly contentValidator: ContentValidatorService,
    configService: ConfigService,
  ) {
    this.config = configService.getOrThrow<AppConfig>(CONFIG_KEY);
  }

  /**
   * Creates a post draft with platform-specific variants.
   * Deterministically validates content against platform constraints.
   */
  async createDraft(options: CreateDraftOptions): Promise<CreateDraftResult> {
    const {
      brandId,
      createdById,
      conversationId,
      contentId,
      variants,
      fakeOutcome,
    } = options;

    const resolvedAccounts: Array<{ id: string; accountName: string }> = [];

    // 1. Resolve active account for each variant
    for (const variant of variants) {
      const accounts = await this.prisma.socialAccount.findMany({
        where: {
          brandId,
          platform: variant.platform,
          isActive: true,
          status: SocialAccountStatus.ACTIVE,
        },
      });

      if (accounts.length === 0) {
        return {
          error: `No active account connected for platform ${variant.platform}.`,
        };
      }

      if (variant.socialAccountId) {
        const found = accounts.find((a) => a.id === variant.socialAccountId);
        if (!found) {
          return {
            error: `Social account ${variant.socialAccountId} not found or not active for platform ${variant.platform}.`,
          };
        }
        resolvedAccounts.push({
          id: found.id,
          accountName: found.accountName || found.handle,
        });
      } else {
        if (accounts.length > 1) {
          const list = accounts
            .map((a) => `"${a.accountName || a.handle}" (${a.id})`)
            .join(', ');
          return {
            error: `Multiple active accounts exist for ${variant.platform}: ${list}. Please specify socialAccountId.`,
          };
        }
        resolvedAccounts.push({
          id: accounts[0].id,
          accountName: accounts[0].accountName || accounts[0].handle,
        });
      }
    }

    // 2. Validate each variant content
    const validationResults = variants.map((v) =>
      this.contentValidator.validate(v.platform, { text: v.text }),
    );

    const allPass = validationResults.every((r) => r.status === 'PASSED');
    const postStatus = allPass ? PostStatus.AWAITING_APPROVAL : PostStatus.DRAFT;

    // 3. Atomically cancel earlier active drafts in this conversation and create the new draft
    return await this.prisma.$transaction(async (tx) => {
      if (conversationId) {
        const earlierPosts = await tx.post.findMany({
          where: {
            conversationId,
            status: { in: [PostStatus.DRAFT, PostStatus.AWAITING_APPROVAL] },
          },
          select: { id: true },
        });

        const earlierPostIds = earlierPosts.map((p) => p.id);
        if (earlierPostIds.length > 0) {
          await tx.postVariant.updateMany({
            where: { postId: { in: earlierPostIds } },
            data: { status: VariantStatus.CANCELLED },
          });

          await tx.post.updateMany({
            where: { id: { in: earlierPostIds } },
            data: { status: PostStatus.CANCELLED },
          });
        }
      }

      // Create Post
      const post = await tx.post.create({
        data: {
          brandId,
          createdById,
          conversationId: conversationId ?? null,
          contentId: contentId ?? null,
          status: postStatus,
        },
      });

      // Create PostVariants
      const resultVariants: DraftResultVariant[] = [];

      for (let i = 0; i < variants.length; i++) {
        const v = variants[i];
        const acc = resolvedAccounts[i];
        const val = validationResults[i];

        const contentObj: Record<string, unknown> = { text: v.text };
        if (this.config.nodeEnv === 'development' && fakeOutcome) {
          contentObj._fake = { outcome: fakeOutcome };
        }

        await tx.postVariant.create({
          data: {
            postId: post.id,
            socialAccountId: acc.id,
            platform: v.platform,
            content: contentObj as Prisma.InputJsonValue,
            status: VariantStatus.DRAFT,
            validationStatus:
              val.status === 'PASSED'
                ? ValidationStatus.PASSED
                : ValidationStatus.FAILED,
            validationErrors:
              val.errors.length > 0 ? (val.errors as any) : undefined,
          },
        });

        resultVariants.push({
          platform: v.platform,
          accountName: acc.accountName,
          text: v.text,
          validationStatus: val.status,
          errors: val.errors,
        });
      }

      return {
        postId: post.id,
        postStatus: post.status,
        variants: resultVariants,
      };
    });
  }

  /**
   * Evaluates whether a post draft is eligible for immediate publication.
   */
  async checkPublishEligibility(
    options: CheckPublishEligibilityOptions,
  ): Promise<CheckPublishEligibilityResult> {
    const { brandId, conversationId, postId, requireConfirmation } = options;

    const post = await this.prisma.post.findUnique({
      where: { id: postId },
      include: {
        variants: true,
      },
    });

    if (!post || post.brandId !== brandId) {
      return {
        eligible: false,
        error: `Post ${postId} does not exist for this brand.`,
      };
    }

    if (conversationId && post.conversationId !== conversationId) {
      return {
        eligible: false,
        error: `Post ${postId} does not belong to this conversation.`,
      };
    }

    if (
      post.status !== PostStatus.DRAFT &&
      post.status !== PostStatus.AWAITING_APPROVAL
    ) {
      return {
        eligible: false,
        error: `Post ${postId} is in status ${post.status} and cannot be published.`,
      };
    }

    const allPassed = post.variants.every(
      (v) => v.validationStatus === ValidationStatus.PASSED,
    );
    if (!allPassed) {
      return {
        eligible: false,
        error:
          'One or more variants have validation errors and cannot be published.',
      };
    }

    if (requireConfirmation && conversationId) {
      const messages = await this.prisma.message.findMany({
        where: { conversationId },
        orderBy: { createdAt: 'desc' },
        take: 5,
      });

      const userMessages = messages.filter((m) => m.role === MessageRole.USER);
      if (userMessages.length === 0) {
        return {
          eligible: false,
          error:
            'Confirmation required: Please confirm you want to publish this post.',
        };
      }

      const latestUserContent = userMessages[0].content as any;
      const latestText = (
        typeof latestUserContent === 'string'
          ? latestUserContent
          : latestUserContent?.text || JSON.stringify(latestUserContent)
      ).toLowerCase();

      const confirmationWords = [
        'yes',
        'confirm',
        'publish',
        'approve',
        'go ahead',
        'post it',
        'send it',
        'do it',
      ];
      const hasConfirmed = confirmationWords.some((w) => latestText.includes(w));

      if (!hasConfirmed) {
        return {
          eligible: false,
          error:
            'Confirmation required: User has not explicitly confirmed publication.',
        };
      }
    }

    return {
      eligible: true,
    };
  }
}
