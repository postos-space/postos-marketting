import { tool } from 'ai';
import { z } from 'zod';
import { Platform } from '@prisma/client';
import type { SocialAccountsService } from '../../social/social-accounts.service.js';
import type { PlatformSpecService } from '../../social/platform-spec/platform-spec.service.js';
import type { DraftsService } from './drafts.service.js';
import type { PublishingService } from '../../publishing/publishing.service.js';
import type { PrismaService } from '../../prisma/prisma.service.js';

export interface PostAgentToolDeps {
  socialAccountsService: SocialAccountsService;
  platformSpecService: PlatformSpecService;
  draftsService: DraftsService;
  publishingService: PublishingService;
  prisma: PrismaService;
}

export interface PostAgentToolContext {
  brandId: string;
  userId: string;
  conversationId?: string;
  requireConfirmation?: boolean;
}

/**
 * AI Tool wrapping the Post / Publishing Agent.
 * Manages connected accounts, platform specs, draft creation with validation, and post publishing.
 */
export function createPostAgentTool(
  deps: PostAgentToolDeps,
  context: PostAgentToolContext,
) {
  return tool({
    description:
      'Manages social media accounts, checks platform rules and character limits, creates post drafts with platform validation, and publishes or schedules approved posts to social channels (e.g. LinkedIn, Instagram, X).',
    inputSchema: z.object({
      action: z
        .enum([
          'list_connected_accounts',
          'get_platform_rules',
          'create_post_draft',
          'publish_post',
          'publish_marketing_content',
        ])
        .describe('The social media posting action to execute'),
      platform: z
        .nativeEnum(Platform)
        .optional()
        .describe('Social media platform (required for get_platform_rules)'),
      variants: z
        .array(
          z.object({
            platform: z.nativeEnum(Platform),
            text: z.string().describe('Exact post copy to publish on this platform'),
            socialAccountId: z
              .string()
              .uuid()
              .optional()
              .describe('Optional account ID if multiple accounts exist for this platform'),
          }),
        )
        .optional()
        .describe('List of platform variants to draft (required for create_post_draft)'),
      postId: z
        .string()
        .uuid()
        .optional()
        .describe('The ID of an approved post draft to publish (required for publish_post)'),
      contentId: z
        .string()
        .uuid()
        .optional()
        .describe('The ID of generated marketing content to publish directly (required for publish_marketing_content)'),
      socialAccountId: z
        .string()
        .uuid()
        .optional()
        .describe('Optional social account ID when publishing marketing content directly'),
    }),
    execute: async (input) => {
      const { brandId, userId, conversationId } = context;

      switch (input.action) {
        case 'list_connected_accounts': {
          const accounts = await deps.socialAccountsService.listConnectedAccounts(brandId);
          return {
            success: true,
            accountsCount: accounts.length,
            accounts,
          };
        }

        case 'get_platform_rules': {
          if (!input.platform) {
            return { success: false, error: 'platform is required for get_platform_rules' };
          }
          const spec = deps.platformSpecService.getSpec(input.platform);
          return {
            success: true,
            platform: input.platform,
            enabled: spec.enabled,
            hardConstraints: spec.hardConstraints,
            recommendations: spec.recommendations,
          };
        }

        case 'create_post_draft': {
          if (!input.variants || input.variants.length === 0) {
            return {
              success: false,
              error: 'At least one variant is required for create_post_draft',
            };
          }

          const draftResult = await deps.draftsService.createDraft({
            brandId,
            createdById: userId,
            conversationId,
            variants: input.variants,
          });

          return {
            success: !draftResult.error,
            ...draftResult,
          };
        }

        case 'publish_post': {
          if (!input.postId) {
            return { success: false, error: 'postId is required for publish_post' };
          }

          const eligibility = await deps.draftsService.checkPublishEligibility({
            brandId,
            conversationId,
            postId: input.postId,
            requireConfirmation: context.requireConfirmation ?? false,
          });

          if (!eligibility.eligible) {
            return {
              success: false,
              error: eligibility.error,
            };
          }

          const outcome = await deps.publishingService.publishPostNow(brandId, input.postId);
          return {
            success: outcome.published.length > 0,
            outcome,
          };
        }

        case 'publish_marketing_content': {
          if (!input.contentId) {
            return {
              success: false,
              error: 'contentId is required for publish_marketing_content',
            };
          }

          const content = await deps.prisma.content.findUnique({
            where: { id: input.contentId },
            include: { assets: true },
          });

          if (!content || content.brandId !== brandId) {
            return { success: false, error: 'Marketing content not found for this brand' };
          }

          const copy = (content.copy ?? {}) as Record<string, any>;
          const caption = copy.caption || copy.body || copy.headline || content.topic || '';
          const hashtagsStr = content.hashtags && content.hashtags.length > 0
            ? '\n\n' + content.hashtags.map((h) => (h.startsWith('#') ? h : `#${h}`)).join(' ')
            : '';
          const fullText = `${caption}${hashtagsStr}`.trim();

          // Create draft for the content
          const draftResult = await deps.draftsService.createDraft({
            brandId,
            createdById: userId,
            conversationId,
            contentId: content.id,
            variants: [
              {
                platform: content.platform,
                text: fullText,
                socialAccountId: input.socialAccountId,
              },
            ],
          });

          if (draftResult.error || !draftResult.postId) {
            return {
              success: false,
              error: draftResult.error || 'Failed to create post draft from marketing content',
              draftResult,
            };
          }

          // Publish immediately
          const outcome = await deps.publishingService.publishPostNow(brandId, draftResult.postId);
          return {
            success: outcome.published.length > 0,
            postId: draftResult.postId,
            outcome,
          };
        }

        default:
          return { success: false, error: `Unknown action: ${(input as any).action}` };
      }
    },
  });
}
