import { jest } from '@jest/globals';
import { Platform, PostStatus, SocialAccountStatus, ValidationStatus } from '@prisma/client';
import { DraftsService } from '../../src/agents/tools/drafts.service.js';

describe('DraftsService', () => {
  const brandId = '00000000-0000-0000-0000-000000000001';
  const userId = '00000000-0000-0000-0000-000000000002';
  const conversationId = '00000000-0000-0000-0000-000000000003';

  let mockPrisma: any;
  let mockValidator: any;
  let mockConfigService: any;
  let draftsService: DraftsService;

  beforeEach(() => {
    mockPrisma = {
      socialAccount: {
        findMany: jest.fn<any>(),
      },
      post: {
        findUnique: jest.fn<any>(),
      },
      message: {
        findMany: jest.fn<any>(),
      },
      $transaction: jest.fn<any>((callback: any) => callback(mockPrisma)),
    };

    mockValidator = {
      validate: jest.fn<any>().mockReturnValue({ status: 'PASSED', errors: [] }),
    };

    mockConfigService = {
      getOrThrow: jest.fn<any>().mockReturnValue({
        nodeEnv: 'development',
        agent: { requireConfirmation: true },
      }),
    };

    draftsService = new DraftsService(mockPrisma, mockValidator, mockConfigService);
  });

  it('fails if no active social account is found for a platform', async () => {
    mockPrisma.socialAccount.findMany.mockResolvedValue([]);

    const result = await draftsService.createDraft({
      brandId,
      createdById: userId,
      variants: [{ platform: Platform.LINKEDIN, text: 'Hello' }],
    });

    expect(result.error).toContain('No active account connected for platform LINKEDIN');
  });

  it('creates draft and variants when accounts and validation pass', async () => {
    mockPrisma.socialAccount.findMany.mockResolvedValue([
      { id: 'acc-1', accountName: 'Brand LinkedIn', handle: 'brand_li' },
    ]);
    mockPrisma.post = {
      findMany: (jest.fn() as any).mockResolvedValue([]),
      create: (jest.fn() as any).mockResolvedValue({ id: 'post-new', status: PostStatus.AWAITING_APPROVAL }),
    };
    mockPrisma.postVariant = {
      updateMany: (jest.fn() as any).mockResolvedValue({ count: 0 }),
      create: (jest.fn() as any).mockResolvedValue({ id: 'var-new' }),
    };

    const result = await draftsService.createDraft({
      brandId,
      createdById: userId,
      conversationId,
      variants: [{ platform: Platform.LINKEDIN, text: 'Valid post text' }],
    });

    expect(result.postId).toBe('post-new');
    expect(result.variants).toHaveLength(1);
    expect(result.variants![0].platform).toBe(Platform.LINKEDIN);
  });

  it('checks publish eligibility requiring explicit user confirmation', async () => {
    mockPrisma.post.findUnique.mockResolvedValue({
      id: 'post-1',
      brandId,
      conversationId,
      status: PostStatus.AWAITING_APPROVAL,
      variants: [{ validationStatus: ValidationStatus.PASSED }],
    });

    // Without user confirmation message:
    mockPrisma.message.findMany.mockResolvedValue([
      { role: 'USER', content: { text: 'Tell me a joke' } },
    ]);

    const unconfirmed = await draftsService.checkPublishEligibility({
      brandId,
      conversationId,
      postId: 'post-1',
      requireConfirmation: true,
    });
    expect(unconfirmed.eligible).toBe(false);
    expect(unconfirmed.error).toContain('User has not explicitly confirmed publication');

    // With explicit confirmation message:
    mockPrisma.message.findMany.mockResolvedValue([
      { role: 'USER', content: { text: 'Yes, please publish it now' } },
    ]);

    const confirmed = await draftsService.checkPublishEligibility({
      brandId,
      conversationId,
      postId: 'post-1',
      requireConfirmation: true,
    });
    expect(confirmed.eligible).toBe(true);
  });
});
