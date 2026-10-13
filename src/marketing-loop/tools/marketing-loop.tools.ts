import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { tool } from 'ai';
import { z } from 'zod';
import { safeErrorMessage } from '../../common/observability/redact.js';
import { CTA_TYPES, FORMATS, HOOK_TYPES } from '../labels.js';
import {
  BatchPlanDocSchema,
  MAX_BATCH_POSTS,
  PlatformSchema,
  type BatchPlanDoc,
} from '../marketing.schemas.js';
import { BatchPlanService, IMAGE_PLATFORM_NAMES, USER_IMAGE_RULES } from '../services/batch-plan.service.js';
import { MarketingQueue } from '../services/marketing-queue.js';
import { SuggestedCompetitorService } from '../services/suggested-competitor.service.js';

/**
 * Master-agent tools for the marketing loop (build plan §7.5): request a batch,
 * then approve, edit or reject its plan, and choose, for each post that carries
 * an image, between a generated one and the user's own; and (Scout v2) add or
 * dismiss the accounts competitors keep tagging. None of them publishes anything —
 * approved plans become drafts in post-agent, which a human approves again.
 */

export interface MarketingToolContext {
  brandId: string;
  userId: string;
  conversationId: string;
}

const briefChange = z.object({
  briefId: z.string().uuid().describe('The post id shown in the plan'),
  remove: z.boolean().optional().describe('Drop this post from the plan'),
  pillar: z.string().max(80).optional(),
  format: z.enum(FORMATS).optional(),
  hook_type: z.enum(HOOK_TYPES).optional(),
  cta_type: z.enum(CTA_TYPES).optional(),
  angle: z.string().max(400).optional(),
  platforms: z.array(PlatformSchema).min(1).max(5).optional(),
  suggestedLocalTime: z
    .string()
    .nullable()
    .optional()
    .describe('Client-local YYYY-MM-DDTHH:mm, or null to let PostOS propose a time'),
});

/** Applies tool-sized edits to a plan document; the result is re-validated by the service. */
export function applyPlanChanges(doc: BatchPlanDoc, changes: Array<z.infer<typeof briefChange>>): unknown {
  const byId = new Map(changes.map((change) => [change.briefId, change]));
  const unknown = changes.filter((change) => !doc.briefs.some((brief) => brief.id === change.briefId));
  if (unknown.length) {
    throw new Error(`No post with id ${unknown.map((change) => change.briefId).join(', ')} in this plan`);
  }
  return {
    ...doc,
    briefs: doc.briefs.flatMap((brief) => {
      const change = byId.get(brief.id);
      if (!change) return [brief];
      if (change.remove) return [];
      const { briefId: _id, remove: _remove, ...fields } = change;
      return [{ ...brief, ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) }];
    }),
  };
}

@Injectable()
export class MarketingLoopTools {
  constructor(
    private readonly plans: BatchPlanService,
    private readonly queue: MarketingQueue,
    private readonly suggestions: SuggestedCompetitorService,
  ) {}

  create(context: MarketingToolContext) {
    const { brandId, userId, conversationId } = context;
    const failure = (error: unknown) => ({ success: false, error: safeErrorMessage(error) });

    return {
      request_batch: tool({
        description:
          'Plan N new posts for this brand from its performance and current market research. Use when the user asks for more posts or answers "yes" to "create more?". Produces a plan for the user to approve; nothing is written or published yet.',
        inputSchema: z.object({
          count: z.number().int().min(1).max(MAX_BATCH_POSTS).describe('How many posts to plan'),
        }),
        execute: async ({ count }) => {
          try {
            await this.queue.enqueue({
              type: 'MARKETING_BATCH_PLAN',
              brandId,
              requestKey: randomUUID(),
              count,
              conversationId,
              requestedById: userId,
              rejectCount: 0,
            });
            return {
              success: true,
              message: `Planning ${count} post${count === 1 ? '' : 's'}. The plan will appear in this conversation for approval.`,
            };
          } catch (error) {
            return failure(error);
          }
        },
      }),

      approve_plan: tool({
        description:
          'Approve the plan waiting for approval, so its posts are written and sent to PostOS as drafts for the user to approve there. Only after the user clearly approves.',
        inputSchema: z.object({ planId: z.string().uuid().optional() }),
        execute: async ({ planId }) => {
          try {
            const { briefIds } = await this.plans.approve(brandId, planId);
            return {
              success: true,
              posts: briefIds.length,
              message: 'Writing the posts now. I will report how many reached PostOS.',
            };
          } catch (error) {
            return failure(error);
          }
        },
      }),

      edit_plan: tool({
        description:
          'Change posts in the plan waiting for approval: their pillar, format, hook, call to action, angle, platforms or time, or remove a post. The edited plan is re-validated; invalid edits come back with the reason.',
        inputSchema: z.object({
          planId: z.string().uuid().optional(),
          changes: z.array(briefChange).min(1).max(MAX_BATCH_POSTS),
        }),
        execute: async ({ planId, changes }) => {
          try {
            const plan = planId ? await this.plans.get(brandId, planId) : await this.plans.open(brandId);
            if (!plan) return { success: false, error: 'There is no plan waiting for approval' };
            const edited = applyPlanChanges(BatchPlanDocSchema.parse(plan.plan), changes);
            const result = await this.plans.edit(brandId, plan.id, edited);
            return result.ok
              ? { success: true, posts: BatchPlanDocSchema.parse(result.plan.plan).briefs.length }
              : { success: false, error: 'The edit was not applied', reasons: result.errors };
          } catch (error) {
            return failure(error);
          }
        },
      }),

      reject_plan: tool({
        description:
          'Reject the plan waiting for approval with the user’s feedback; a new plan is made from it. After the third rejection the plan is closed instead.',
        inputSchema: z.object({
          planId: z.string().uuid().optional(),
          feedback: z.string().min(1).max(2000),
        }),
        execute: async ({ planId, feedback }) => {
          try {
            const result = await this.plans.reject(brandId, planId, feedback);
            return result.status === 'CLOSED'
              ? { success: true, closed: true, message: 'Plan closed after three rejections.' }
              : { success: true, message: 'Re-planning with that feedback.' };
          } catch (error) {
            return failure(error);
          }
        },
      }),

      approve_suggestion: tool({
        description:
          'Add a suggested account (one your competitors keep tagging, shown in chat) as a tracked competitor; the next market research reads it. Only after the user says yes to that account. Refused when the brand already tracks 30 accounts, with the reason.',
        inputSchema: z.object({
          username: z.string().min(1).max(31).describe('The suggested Instagram username, with or without "@"'),
        }),
        execute: async ({ username }) => {
          try {
            const result = await this.suggestions.approve(brandId, username);
            return {
              success: true,
              message:
                result.status === 'already_tracked'
                  ? `@${result.username} is already a tracked competitor.`
                  : `Added @${result.username}. The next market research includes it.`,
            };
          } catch (error) {
            return failure(error);
          }
        },
      }),

      dismiss_suggestion: tool({
        description:
          'Dismiss a suggested account the user does not want to track; it is never suggested again.',
        inputSchema: z.object({
          username: z.string().min(1).max(31).describe('The suggested Instagram username, with or without "@"'),
        }),
        execute: async ({ username }) => {
          try {
            const { username: handle } = await this.suggestions.dismiss(brandId, username);
            return { success: true, message: `Dismissed @${handle}; I won't suggest it again.` };
          } catch (error) {
            return failure(error);
          }
        },
      }),

      set_image_source: tool({
        description:
          `Choose the image for one post that carries an image: GENERATE (the default) or USER_UPLOAD when the user will upload their own JPEG for it. ` +
          `Only ${IMAGE_PLATFORM_NAMES} posts carry an image; a post planned only for other platforms goes out as text and is refused, with the reason.`,
        inputSchema: z.object({
          briefId: z.string().uuid(),
          imageSource: z.enum(['GENERATE', 'USER_UPLOAD']),
        }),
        execute: async ({ briefId, imageSource }) => {
          try {
            // Refuses a post that goes out as text, naming it and its platforms.
            await this.plans.setImageSource(brandId, briefId, imageSource);
            return {
              success: true,
              message:
                imageSource === 'USER_UPLOAD'
                  ? `That post will wait for the user’s image (${USER_IMAGE_RULES}).`
                  : 'That post will get a generated image.',
            };
          } catch (error) {
            return failure(error);
          }
        },
      }),
    };
  }
}
