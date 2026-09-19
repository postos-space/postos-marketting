import { S3CompatibleStorage } from '../../src/storage/s3-compatible.storage.js';
import { validateEnv } from '../../src/config/env.validation.js';

const BASE_ENV = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://user:pass@host:5432/db',
  JWT_SECRET: 'a'.repeat(48),
  CLOUDFLARE_IMAGE_API_KEY: 'key',
  QUEUE_DRIVER: 'sqs',
  SQS_CONTENT_GENERATION_URL: 'https://sqs.us-east-1.amazonaws.com/1/q',
  R2_ENDPOINT: 'https://s3.us-east-1.amazonaws.com',
  R2_BUCKET: 'postos-assets',
};

describe('s3 storage driver', () => {
  it('validates on Lambda, where the IAM role signs requests and the keys are blank', () => {
    const env = validateEnv({ ...BASE_ENV, STORAGE_DRIVER: 's3', R2_REGION: 'us-east-1' });

    expect(env.STORAGE_DRIVER).toBe('s3');
    expect(env.R2_ACCESS_KEY).toBe('');
  });

  it('signs with explicit keys when they are set, and without them otherwise', async () => {
    const options = {
      name: 's3',
      endpoint: 'https://s3.us-east-1.amazonaws.com',
      region: 'us-east-1',
      bucket: 'postos-assets',
      forcePathStyle: false,
      publicBaseUrl: '',
      signedUrlTtlSeconds: 3600,
    };

    const withKeys = new S3CompatibleStorage({
      ...options,
      accessKey: 'AKIAEXAMPLE',
      secretKey: 'secret',
    }) as unknown as { client: { config: { credentials: () => Promise<unknown> } } };
    await expect(withKeys.client.config.credentials()).resolves.toMatchObject({
      accessKeyId: 'AKIAEXAMPLE',
    });

    // No credentials configured: the SDK resolves them itself, so this must not
    // be a fixed empty-string key — that would fail to sign every request.
    const withRole = new S3CompatibleStorage({
      ...options,
      accessKey: '',
      secretKey: '',
    }) as unknown as { client: { config: { credentials: () => Promise<{ accessKeyId: string }> } } };
    // Resolution may fail outright where no role or profile exists; what matters
    // is that it is never the blank key.
    const resolved = await withRole.client.config.credentials().catch(() => null);
    expect(resolved?.accessKeyId ?? 'unresolved').not.toBe('');
  });
});
