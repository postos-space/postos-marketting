import { jest } from '@jest/globals';
import { MasterAgent } from '../../src/agents/master/master.agent.js';
import { MASTER_AGENT_SYSTEM_PROMPT } from '../../src/agents/master/master.prompt.js';

describe('MasterAgent and Master Prompt', () => {
  it('defines comprehensive system prompt with marketing_agent and post_agent guidelines', () => {
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain('marketing_agent');
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain('post_agent');
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain('list_connected_accounts');
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain('get_platform_rules');
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain('create_post_draft');
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain('publish_post');
    expect(MASTER_AGENT_SYSTEM_PROMPT).toContain('publish_marketing_content');
  });

  it('instantiates MasterAgent with required dependencies', () => {
    const mockPrisma: any = {};
    const mockOrchestrator: any = {};
    const mockSocialAccounts: any = {};
    const mockPlatformSpec: any = {};
    const mockDrafts: any = {};
    const mockPublishing: any = {};
    const mockConfigService: any = {
      getOrThrow: jest.fn().mockReturnValue({
        ai: { provider: 'mock', model: 'test-model' },
        agent: { maxSteps: 6, requireConfirmation: true },
      }),
    };

    const agent = new MasterAgent(
      mockPrisma,
      mockOrchestrator,
      mockSocialAccounts,
      mockPlatformSpec,
      mockDrafts,
      mockPublishing,
      mockConfigService,
    );

    expect(agent).toBeDefined();
  });
});
