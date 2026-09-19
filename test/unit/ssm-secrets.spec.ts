import { GetParametersCommand } from '@aws-sdk/client-ssm';
import { loadSsmSecrets } from '../../src/config/ssm-secrets.js';

describe('loadSsmSecrets', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('copies each parameter into process.env under its last path segment, 10 names per call', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `/postos/marketing-agent/KEY_${i}`);
    process.env.CONFIG_SOURCE = 'ssm';
    process.env.SSM_SECRET_PARAMETERS = names.join(',');

    const calls: string[][] = [];
    const client = {
      send: async (command: GetParametersCommand) => {
        const requested = command.input.Names ?? [];
        calls.push(requested);
        return {
          Parameters: requested
            .filter((name) => !name.endsWith('KEY_11'))
            .map((name) => ({ Name: name, Value: `value-of-${name}` })),
          InvalidParameters: requested.filter((name) => name.endsWith('KEY_11')),
        };
      },
    };

    await loadSsmSecrets(client);

    expect(calls.map((c) => c.length)).toEqual([10, 2]);
    expect(process.env.KEY_0).toBe('value-of-/postos/marketing-agent/KEY_0');
    expect(process.env.KEY_10).toBe('value-of-/postos/marketing-agent/KEY_10');
    expect(process.env.KEY_11).toBeUndefined();
  });

  it('does nothing unless CONFIG_SOURCE=ssm', async () => {
    delete process.env.CONFIG_SOURCE;
    const client = { send: async () => { throw new Error('should not be called'); } };
    await expect(loadSsmSecrets(client as never)).resolves.toBeUndefined();
  });
});
