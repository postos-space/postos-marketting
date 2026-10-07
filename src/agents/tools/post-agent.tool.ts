import { tool } from 'ai';
import { z } from 'zod';
import { Platform } from '@prisma/client';
import type { SocialAccountsService } from '../../social/social-accounts.service.js';
import type { PlatformSpecService } from '../../social/platform-spec/platform-spec.service.js';
import type { DraftsService } from './drafts.service.js';

export interface PostAgentToolDeps {
  socialAccountsService: SocialAccountsService;
  platformSpecService: PlatformSpecService;
  draftsService: DraftsService;
}

export interface PostAgentToolContext {
  brandId: string;
  userId: string;
  conversationId?: string;
}

/**
 * The actions `post_agent` offers. None of them publishes or schedules:
 * post-agent is the only system that publishes (docs/BUILD_PLAN.md §8, §11.4).
 */
export const POST_AGENT_ACTIONS = [
  'list_connected_accounts',
  'get_platform_rules',
  'create_post_draft',
] as const;

/**
 * AI tool for connected accounts, platform rules and validated drafts.
 * It only reads and drafts; it cannot publish or schedule anything.
 */
export function createPostAgentTool(
  deps: PostAgentToolDeps,
  context: PostAgentToolContext,
) {
  return tool({
    description:
      'Lists the connected social accounts, checks platform rules and character limits, and saves validated post drafts in this conversation for review. It cannot publish or schedule posts: publishing happens only in PostOS, after the user approves a draft there.',
    inputSchema: z.object({
      action: z
        .enum(POST_AGENT_ACTIONS)
        .describe('The read or draft action to execute'),
      platform: z
        .nativeEnum(Platform)
        .optional()
        .describe('Social media platform (required for get_platform_rules)'),
      variants: z
        .array(
          z.object({
            platform: z.nativeEnum(Platform),
            text: z.string().describe('Exact post copy for this platform'),
            socialAccountId: z
              .string()
              .uuid()
              .optional()
              .describe('Optional account ID if multiple accounts exist for this platform'),
          }),
        )
        .optional()
        .describe('List of platform variants to draft (required for create_post_draft)'),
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

        default: {
          // Reached only if a caller bypasses the schema (e.g. a retired publish action).
          const action: unknown = (input as { action?: unknown }).action;
          return { success: false, error: `Unknown action: ${String(action)}` };
        }
      }
    },
  });
}
