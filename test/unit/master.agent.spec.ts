import { jest } from '@jest/globals';

// The model is never called: `generateText` is replaced so a turn can run
// offline and the test can see exactly which tools the model would be offered.
const generateText = jest.fn(async (_options: unknown) => ({ text: 'Done.', steps: [] }));
jest.unstable_mockModule('ai', () => ({
  generateText,
  isStepCount: (count: number) => ({ stepCount: count }),
  tool: <T>(definition: T) => definition,
}));
jest.unstable_mockModule('@ai-sdk/anthropic', () => ({
  createAnthropic: () => (modelId: string) => ({ modelId }),
}));

const { MasterAgent } = await import('../../src/agents/master/master.agent.js');
const { MASTER_AGENT_SYSTEM_PROMPT } = await import('../../src/agents/master/master.prompt.js');

describe('MasterAgent and Master Prompt', () => {
  it('defines comprehensive system prompt with marketing_agent and post_agent guidelines', () => {
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain('marketing_agent');
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain('post_agent');
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain('list_connected_accounts');
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain('get_platform_rules');
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain('create_post_draft');
  });

  it('no longer offers publishing or scheduling (post-agent is the only publisher)', () => {
    expect(MASTER_AGENT_SYSTEM_PROMPT).not.toContain('publish_post');
    expect(MASTER_AGENT_SYSTEM_PROMPT).not.toContain('publish_marketing_content');
    expect(MASTER_AGENT_SYSTEM_PROMPT).not.toMatch(/schedule_post|publish immediately|publish live/i);
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain('You cannot publish or schedule posts');
  });

  function buildAgent() {
    const prisma: any = {
      message: {
        create: jest.fn(async (args: unknown) => args),
        findMany: jest.fn(async () => []),
      },
      agentRun: {
        create: jest.fn(async () => ({ id: 'run-1' })),
        update: jest.fn(async (args: unknown) => args),
      },
      content: { findFirst: jest.fn(async () => null) },
      post: { findFirst: jest.fn(async () => null) },
    };
    const configService: any = {
      getOrThrow: jest.fn().mockReturnValue({
        ai: { provider: 'mock', model: 'test-model' },
        agent: { maxSteps: 6 },
      }),
    };
    const marketingLoopTools: any = {
      create: jest.fn().mockReturnValue({
        request_batch: {},
        approve_plan: {},
        edit_plan: {},
        reject_plan: {},
        approve_suggestion: {},
        dismiss_suggestion: {},
        set_image_source: {},
      }),
    };

    const agent = new MasterAgent(
      prisma,
      {} as any, // orchestrator
      {} as any, // social accounts
      {} as any, // platform spec
      {} as any, // drafts
      configService,
      marketingLoopTools,
    );
    return { agent, prisma };
  }

  it('instantiates MasterAgent with required dependencies', () => {
    expect(buildAgent().agent).toBeDefined();
  });

  it('offers the model no tool that publishes or schedules', async () => {
    generateText.mockClear();
    const { agent } = buildAgent();

    const output = await agent.run({
      brandId: 'brand-1',
      userId: 'user-1',
      conversationId: 'conversation-1',
      message: 'Publish my latest post now',
    });

    expect(output.reply).toBe('Done.');
    expect(generateText).toHaveBeenCalledTimes(1);
    const options = generateText.mock.calls[0][0] as {
      system: string;
      tools: Record<string, { inputSchema?: { safeParse(value: unknown): { success: boolean } } }>;
    };
    expect(options.system).toBe(MASTER_AGENT_SYSTEM_PROMPT);
    expect(Object.keys(options.tools).sort()).toEqual([
      'approve_plan',
      'approve_suggestion',
      'dismiss_suggestion',
      'edit_plan',
      'marketing_agent',
      'post_agent',
      'reject_plan',
      'request_batch',
      'set_image_source',
    ]);
    expect(Object.keys(options.tools).filter((name) => /publish|schedule/i.test(name))).toEqual([]);

    const postAgentSchema = options.tools.post_agent.inputSchema!;
    expect(postAgentSchema.safeParse({ action: 'create_post_draft' }).success).toBe(true);
    expect(postAgentSchema.safeParse({ action: 'publish_post' }).success).toBe(false);
    expect(postAgentSchema.safeParse({ action: 'publish_marketing_content' }).success).toBe(false);
  });
});
