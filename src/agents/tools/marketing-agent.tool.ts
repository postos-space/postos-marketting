import { tool } from 'ai';
import { z } from 'zod';
import {
  ContentStatus,
  ContentType,
  Objective,
  Platform,
} from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service.js';
import type { Copy } from '../agent.schemas.js';
import type { OrchestratorAgent } from '../orchestrator/orchestrator.agent.js';

export interface MarketingAgentToolDeps {
  prisma: PrismaService;
  orchestratorAgent: OrchestratorAgent;
}

/**
 * AI Tool wrapping the specialized Marketing Agent pipeline.
 * Generates strategy, copywriting, hashtags, visual layouts, AI imagery, and QA evaluation.
 */
export function createMarketingAgentTool(deps: MarketingAgentToolDeps, defaultBrandId?: string) {
  return tool({
    description:
      'Creates comprehensive, branded social media marketing content including strategy, multi-element copy (hook, headline, body, caption, CTA), hashtags, visual layout composition, AI images/carousels, and QA validation.',
    inputSchema: z.object({
      brandId: z
        .string()
        .uuid()
        .optional()
        .describe('The brand ID for which to generate marketing content'),
      topic: z
        .string()
        .describe('The topic, announcement, product highlight, or core message of the post'),
      platform: z
        .nativeEnum(Platform)
        .describe('Target social platform (e.g. LINKEDIN, INSTAGRAM, X, FACEBOOK, TIKTOK)'),
      contentType: z
        .nativeEnum(ContentType)
        .describe('Type of content: TEXT, IMAGE_POST, CAROUSEL, VIDEO'),
      objective: z
        .nativeEnum(Objective)
        .optional()
        .describe('Marketing objective (e.g. BRAND_AWARENESS, PRODUCT_LAUNCH, ENGAGEMENT, LEAD_GENERATION)'),
      aspectRatio: z
        .string()
        .optional()
        .describe('Target aspect ratio (e.g. 1:1, 4:5, 9:16, 16:9)'),
      productId: z
        .string()
        .uuid()
        .optional()
        .describe('Optional product ID being promoted'),
      campaignId: z
        .string()
        .uuid()
        .optional()
        .describe('Optional campaign ID to associate with this content'),
    }),
    execute: async (input) => {
      const brandId = input.brandId || defaultBrandId;
      if (!brandId) {
        return {
          success: false,
          error: 'brandId is required to generate marketing content.',
        };
      }

      const content = await deps.prisma.content.create({
        data: {
          brandId,
          productId: input.productId ?? null,
          campaignId: input.campaignId ?? null,
          platform: input.platform,
          contentType: input.contentType,
          objective: input.objective ?? Objective.BRAND_AWARENESS,
          topic: input.topic,
          status: ContentStatus.GENERATING,
        },
      });

      const requestId = `agent-tool-${Date.now()}`;

      try {
        await deps.orchestratorAgent.execute({
          contentId: content.id,
          requestId,
          aspectRatio: input.aspectRatio,
        });

        const completedContent = await deps.prisma.content.findUnique({
          where: { id: content.id },
          include: {
            assets: true,
            creatives: true,
          },
        });

        if (!completedContent) {
          return {
            success: false,
            contentId: content.id,
            error: 'Failed to retrieve generated content record.',
          };
        }

        // `copy` is a nullable JSON column holding the copywriter's CopySchema
        // output (ContentMapper reads it the same way). Partial because a row
        // may hold no copy yet; a missing field falls back to '' below.
        const copy = (completedContent.copy ?? {}) as Partial<Copy>;

        return {
          success: true,
          contentId: completedContent.id,
          status: completedContent.status,
          platform: completedContent.platform,
          contentType: completedContent.contentType,
          copy: {
            headline: copy.headline || '',
            hook: copy.hook || '',
            body: copy.body || '',
            caption: copy.caption || '',
            cta: copy.cta || '',
          },
          hashtags: completedContent.hashtags,
          assets: completedContent.assets.map((a) => ({
            id: a.id,
            kind: a.kind,
            url: a.publicUrl || a.storageKey,
          })),
          qa: completedContent.qa,
          summary: `Marketing content generated successfully for ${input.platform} (${input.contentType}). Caption: "${copy.caption || copy.body || copy.headline || ''}"`,
        };
      } catch (err: unknown) {
        return {
          success: false,
          contentId: content.id,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  });
}
