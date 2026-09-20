import { jest } from '@jest/globals';
import { Platform, PostStatus, ValidationStatus, VariantStatus } from '@prisma/client';
import { createMarketingAgentTool } from '../../src/agents/tools/marketing-agent.tool.js';
import { createPostAgentTool } from '../../src/agents/tools/post-agent.tool.js';

describe('Agent Tools: Marketing Agent and Post Agent', () => {
  const brandId = '00000000-0000-0000-0000-000000000001';
  const userId = '00000000-0000-0000-0000-000000000002';
  const conversationId = '00000000-0000-0000-0000-000000000003';

  describe('marketing_agent tool', () => {
    it('creates marketing content via orchestrator agent and returns structured result', async () => {
      const mockPrisma: any = {
        content: {
          create: (jest.fn() as any).mockResolvedValue({ id: 'content-123' }),
          findUnique: (jest.fn() as any).mockResolvedValue({
            id: 'content-123',
            status: 'COMPLETED',
            platform: Platform.LINKEDIN,
            contentType: 'IMAGE_POST',
            copy: {
              headline: 'AI Breakthrough',
              caption: 'Check out our new AI feature!',
            },
            hashtags: ['AI', 'Tech'],
            assets: [
              {
                id: 'asset-1',
                kind: 'RENDERED_IMAGE',
                publicUrl: 'https://storage.local/asset-1.png',
              },
            ],
            qa: { passed: true, score: 92 },
          }),
        },
      };

      const mockOrchestrator: any = {
        execute: (jest.fn() as any).mockResolvedValue({ contentId: 'content-123', attempts: 1 }),
      };

      const tool = createMarketingAgentTool(
        { prisma: mockPrisma, orchestratorAgent: mockOrchestrator },
        brandId,
      );

      expect(tool.description).toContain('branded social media marketing content');

      const result: any = await (tool as any).execute({
        brandId,
        topic: 'New feature announcement',
        platform: Platform.LINKEDIN,
        contentType: 'IMAGE_POST',
      });

      expect(result.success).toBe(true);
      expect(result.contentId).toBe('content-123');
      expect(result.copy.headline).toBe('AI Breakthrough');
      expect(result.assets).toHaveLength(1);
      expect(mockOrchestrator.execute).toHaveBeenCalled();
    });
  });

  describe('post_agent tool', () => {
    it('dispatches list_connected_accounts', async () => {
      const mockSocialAccountsService: any = {
        listConnectedAccounts: (jest.fn() as any).mockResolvedValue([
          {
            socialAccountId: 'acc-1',
            platform: Platform.LINKEDIN,
            accountName: 'Company LinkedIn',
            status: 'ACTIVE',
          },
        ]),
      };

      const tool = createPostAgentTool(
        {
          socialAccountsService: mockSocialAccountsService,
          platformSpecService: {} as any,
          draftsService: {} as any,
          publishingService: {} as any,
          prisma: {} as any,
        },
        { brandId, userId, conversationId },
      );

      const result: any = await (tool as any).execute({
        action: 'list_connected_accounts',
      });

      expect(result.success).toBe(true);
      expect(result.accountsCount).toBe(1);
      expect(result.accounts[0].accountName).toBe('Company LinkedIn');
    });

    it('dispatches get_platform_rules', async () => {
      const mockSpecService: any = {
        getSpec: (jest.fn() as any).mockReturnValue({
          enabled: true,
          hardConstraints: { text: { maxLength: 3000 } },
          recommendations: {},
        }),
      };

      const tool = createPostAgentTool(
        {
          socialAccountsService: {} as any,
          platformSpecService: mockSpecService,
          draftsService: {} as any,
          publishingService: {} as any,
          prisma: {} as any,
        },
        { brandId, userId, conversationId },
      );

      const result: any = await (tool as any).execute({
        action: 'get_platform_rules',
        platform: Platform.LINKEDIN,
      });

      expect(result.success).toBe(true);
      expect(result.hardConstraints.text.maxLength).toBe(3000);
    });

    it('dispatches create_post_draft', async () => {
      const mockDraftsService: any = {
        createDraft: (jest.fn() as any).mockResolvedValue({
          postId: 'post-1',
          postStatus: PostStatus.AWAITING_APPROVAL,
          variants: [
            {
              platform: Platform.LINKEDIN,
              text: 'Ready to post!',
              validationStatus: 'PASSED',
            },
          ],
        }),
      };

      const tool = createPostAgentTool(
        {
          socialAccountsService: {} as any,
          platformSpecService: {} as any,
          draftsService: mockDraftsService,
          publishingService: {} as any,
          prisma: {} as any,
        },
        { brandId, userId, conversationId },
      );

      const result: any = await (tool as any).execute({
        action: 'create_post_draft',
        variants: [{ platform: Platform.LINKEDIN, text: 'Ready to post!' }],
      });

      expect(result.success).toBe(true);
      expect(result.postId).toBe('post-1');
      expect(mockDraftsService.createDraft).toHaveBeenCalledWith(
        expect.objectContaining({
          brandId,
          createdById: userId,
          conversationId,
        }),
      );
    });

    it('dispatches publish_post', async () => {
      const mockDraftsService: any = {
        checkPublishEligibility: (jest.fn() as any).mockResolvedValue({ eligible: true }),
      };
      const mockPublishingService: any = {
        publishPostNow: (jest.fn() as any).mockResolvedValue({
          postId: 'post-1',
          postStatus: PostStatus.PUBLISHED,
          published: [
            {
              platform: Platform.LINKEDIN,
              accountName: 'Company',
              externalPostId: 'li-123',
            },
          ],
          failed: [],
          needsReview: [],
        }),
      };

      const tool = createPostAgentTool(
        {
          socialAccountsService: {} as any,
          platformSpecService: {} as any,
          draftsService: mockDraftsService,
          publishingService: mockPublishingService,
          prisma: {} as any,
        },
        { brandId, userId, conversationId, requireConfirmation: false },
      );

      const result: any = await (tool as any).execute({
        action: 'publish_post',
        postId: '00000000-0000-0000-0000-000000000099',
      });

      expect(result.success).toBe(true);
      expect(result.outcome.published[0].externalPostId).toBe('li-123');
    });

    it('bridges marketing content to publish via publish_marketing_content', async () => {
      const mockPrisma: any = {
        content: {
          findUnique: (jest.fn() as any).mockResolvedValue({
            id: 'content-999',
            brandId,
            platform: Platform.LINKEDIN,
            copy: { caption: 'Launch announcement!' },
            hashtags: ['launch', 'news'],
          }),
        },
      };

      const mockDraftsService: any = {
        createDraft: (jest.fn() as any).mockResolvedValue({ postId: 'post-999' }),
      };

      const mockPublishingService: any = {
        publishPostNow: (jest.fn() as any).mockResolvedValue({
          postId: 'post-999',
          postStatus: PostStatus.PUBLISHED,
          published: [{ platform: Platform.LINKEDIN, externalPostId: 'ext-999' }],
          failed: [],
          needsReview: [],
        }),
      };

      const tool = createPostAgentTool(
        {
          socialAccountsService: {} as any,
          platformSpecService: {} as any,
          draftsService: mockDraftsService,
          publishingService: mockPublishingService,
          prisma: mockPrisma,
        },
        { brandId, userId, conversationId },
      );

      const result: any = await (tool as any).execute({
        action: 'publish_marketing_content',
        contentId: '00000000-0000-0000-0000-000000000999',
      });

      expect(result.success).toBe(true);
      expect(result.postId).toBe('post-999');
      expect(mockDraftsService.createDraft).toHaveBeenCalledWith(
        expect.objectContaining({
          variants: [
            expect.objectContaining({
              text: 'Launch announcement!\n\n#launch #news',
            }),
          ],
        }),
      );
    });
  });
});
