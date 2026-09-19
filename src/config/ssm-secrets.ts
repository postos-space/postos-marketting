import { GetParametersCommand, SSMClient } from '@aws-sdk/client-ssm';

/**
 * Copies secrets from SSM Parameter Store into `process.env` before the app boots.
 *
 * postos-infra deploys with `CONFIG_SOURCE=ssm` and a comma-separated list of
 * parameter names in `SSM_SECRET_PARAMETERS`; `/postos/marketing-agent/JWT_SECRET`
 * becomes `JWT_SECRET`. Values never sit in Lambda environment variables, which are
 * plaintext to anyone who can describe the function.
 *
 * Must run before `AppModule` is imported: `ConfigModule.forRoot` validates the
 * environment when the module is evaluated, not when the app is created.
 *
 * A missing parameter is logged, not thrown — env validation already knows which
 * values are required in production and says so by name.
 */
export async function loadSsmSecrets(
  client: Pick<SSMClient, 'send'> = new SSMClient({}),
): Promise<void> {
  if (process.env.CONFIG_SOURCE !== 'ssm') return;

  const names = (process.env.SSM_SECRET_PARAMETERS ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);

  // GetParameters accepts at most 10 names per call.
  for (let i = 0; i < names.length; i += 10) {
    const { Parameters = [], InvalidParameters = [] } = await client.send(
      new GetParametersCommand({ Names: names.slice(i, i + 10), WithDecryption: true }),
    );

    for (const { Name, Value } of Parameters) {
      if (Name && Value !== undefined) {
        process.env[Name.slice(Name.lastIndexOf('/') + 1)] = Value;
      }
    }

    if (InvalidParameters.length > 0) {
      console.warn(`SSM parameters not found: ${InvalidParameters.join(', ')}`);
    }
  }
}
