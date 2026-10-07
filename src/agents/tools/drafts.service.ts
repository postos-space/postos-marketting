import { Injectable } from '@nestjs/common';
import {
  Platform,
  PostStatus,
  SocialAccountStatus,
  ValidationStatus,
  VariantStatus,
  type Prisma,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service.js';
import { ContentValidatorService } from '../../social/platform-spec/content-validator.service.js';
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

/**
 * Validated post drafts for the master agent's `create_post_draft` action.
 *
 * Drafts only: nothing in marketing-agent publishes or schedules a post.
 * post-agent is the only system that publishes (docs/BUILD_PLAN.md §8, §11.4).
 */
@Injectable()
export class DraftsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly contentValidator: ContentValidatorService,
  ) {}

  /**
   * Creates a post draft with platform-specific variants.
   * Deterministically validates content against platform constraints.
   */
  async createDraft(options: CreateDraftOptions): Promise<CreateDraftResult> {
    const { brandId, createdById, conversationId, contentId, variants } = options;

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
        // Never load the stored platform tokens: drafting needs none of them.
        select: { id: true, accountName: true, handle: true },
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

        await tx.postVariant.create({
          data: {
            postId: post.id,
            socialAccountId: acc.id,
            platform: v.platform,
            content: { text: v.text },
            status: VariantStatus.DRAFT,
            validationStatus:
              val.status === 'PASSED'
                ? ValidationStatus.PASSED
                : ValidationStatus.FAILED,
            validationErrors:
              val.errors.length > 0
                ? (val.errors as unknown as Prisma.InputJsonValue)
                : undefined,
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
}
