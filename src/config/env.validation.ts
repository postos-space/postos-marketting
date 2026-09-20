import { z } from 'zod';

/**
 * Environment contract. Validated once at boot so a misconfigured deployment
 * fails fast instead of at the first generation request.
 */
const booleanish = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

/** Values shipped in `.env.example` and `docker-compose.yml`, plus the obvious neighbours. */
const PLACEHOLDER_SECRET_PATTERN =
  /change[-_\s]?me|^local-development|^dev(elopment)?[-_]?secret|^secret$|^changeit$|^test[-_]?secret/i;

export const envSchema = z
  .object({
    NODE_ENV: z
      .enum(['development', 'test', 'production'])
      .default('development'),
    PORT: z.coerce.number().int().positive().default(3000),

    DATABASE_URL: z.string().min(1),
    // Per-process ceiling. On Lambda this wants to be small: every warm
    // container holds its own pool, so concurrency multiplies it, and a free-tier
    // Postgres (Neon, Supabase) allows only a few dozen connections in total.
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),

    // inline runs jobs in-process (local dev + tests, no broker needed);
    // sqs sends them to Amazon SQS for a separate consumer to pick up.
    QUEUE_DRIVER: z.enum(['inline', 'sqs']).default('inline'),
    AWS_REGION: z.string().default('us-east-1'),
    SQS_CONTENT_GENERATION_URL: z.string().default(''),
    SQS_ANALYTICS_URL: z.string().default(''),
    SQS_PUBLISHING_URL: z.string().default(''),

    CLOUDFLARE_IMAGE_API_URL: z
      .string()
      .url()
      .default('https://postos.krishnamohank974.workers.dev/'),
    CLOUDFLARE_IMAGE_API_KEY: z.string().default(''),
    CLOUDFLARE_IMAGE_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),

    AI_PROVIDER: z.enum(['anthropic', 'google', 'mock']).default('mock'),
    AI_API_KEY: z.string().default(''),
    AI_MODEL: z.string().default('claude-opus-5'),
    AI_MAX_TOKENS: z.coerce.number().int().positive().default(16_000),
    AI_EFFORT: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('high'),
    AI_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
    AI_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
    GOOGLE_GENERATIVE_AI_API_KEY: z.string().default(''),

    AGENT_MAX_STEPS: z.coerce.number().int().positive().default(10),
    AGENT_REQUIRE_CONFIRMATION: booleanish.default(true),

    TOKEN_ENCRYPTION_KEY: z.string().default('k7Q9vB2+zW4sT1mF6yH8pL3xR5uJ0vN4yA2cE7gI1k8='),
    TOKEN_ENCRYPTION_KEY_VERSION: z.coerce.number().int().default(1),

    FAKE_PUBLISHING_PLATFORMS: z.string().default('ALL'),
    LINKEDIN_CLIENT_ID: z.string().default(''),
    LINKEDIN_CLIENT_SECRET: z.string().default(''),
    LINKEDIN_REDIRECT_URI: z.string().default('http://localhost:3000/social/linkedin/callback'),
    LINKEDIN_API_VERSION: z.string().default('202608'),
    LINKEDIN_DEFAULT_VISIBILITY: z.string().default('CONNECTIONS'),

    // 's3' is AWS S3 itself: same API, but a real region and virtual-host URLs.
    STORAGE_DRIVER: z.enum(['r2', 'minio', 's3']).default('minio'),
    R2_ENDPOINT: z.string().min(1),
    // Blank on Lambda, where the function's IAM role signs the requests and no
    // long-lived key exists to leak. Required for R2 and MinIO.
    R2_ACCESS_KEY: z.string().default(''),
    R2_SECRET_KEY: z.string().default(''),
    R2_BUCKET: z.string().min(1),
    R2_REGION: z.string().default('auto'),
    R2_PUBLIC_BASE_URL: z.string().default(''),
    R2_FORCE_PATH_STYLE: booleanish.default(true),
    SIGNED_URL_TTL_SECONDS: z.coerce.number().int().positive().default(3600),

    JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters'),
    JWT_EXPIRES_IN: z.string().default('1d'),

    RATE_LIMIT_TTL_SECONDS: z.coerce.number().int().positive().default(60),
    RATE_LIMIT_LIMIT: z.coerce.number().int().positive().default(120),
    // memory counts in-process; dynamodb shares counters across instances.
    RATE_LIMIT_DRIVER: z.enum(['memory', 'dynamodb']).default('memory'),
    RATE_LIMIT_TABLE: z.string().default(''),

    QA_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(5).default(2),
    IMAGE_GENERATION_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(6).default(3),
    CAROUSEL_MAX_SLIDES: z.coerce.number().int().min(2).max(20).default(8),
    EMBEDDING_DIMENSIONS: z.coerce.number().int().positive().default(1536),
  })
  .superRefine((env, ctx) => {
    if (env.AI_PROVIDER === 'anthropic' && !env.AI_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['AI_API_KEY'],
        message: 'AI_API_KEY is required when AI_PROVIDER=anthropic',
      });
    }
    // Only the content-generation queue has a producer today. The other two are
    // checked lazily by the publisher, so adding a producer surfaces a missing
    // URL at send time rather than blocking boot on config nobody uses yet.
    if (env.QUEUE_DRIVER === 'sqs' && !env.SQS_CONTENT_GENERATION_URL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SQS_CONTENT_GENERATION_URL'],
        message: 'SQS_CONTENT_GENERATION_URL is required when QUEUE_DRIVER=sqs',
      });
    }
    if (env.RATE_LIMIT_DRIVER === 'dynamodb' && !env.RATE_LIMIT_TABLE) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['RATE_LIMIT_TABLE'],
        message: 'RATE_LIMIT_TABLE is required when RATE_LIMIT_DRIVER=dynamodb',
      });
    }
    if (env.NODE_ENV === 'production' && !env.CLOUDFLARE_IMAGE_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['CLOUDFLARE_IMAGE_API_KEY'],
        message: 'CLOUDFLARE_IMAGE_API_KEY is required in production',
      });
    }

    // The 16-character floor above is enough to keep local development moving,
    // but it also accepts every placeholder this repo ships — `.env.example`
    // and the compose default are both long enough to pass. A deployment that
    // inherits one of those signs tokens with a secret that is public, so
    // production gets a real check.
    if (env.NODE_ENV === 'production') {
      if (env.JWT_SECRET.length < 32) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['JWT_SECRET'],
          message:
            'JWT_SECRET must be at least 32 characters in production (use a 256-bit random value)',
        });
      }
      if (PLACEHOLDER_SECRET_PATTERN.test(env.JWT_SECRET)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['JWT_SECRET'],
          message:
            'JWT_SECRET is still a development placeholder; generate a unique secret before deploying',
        });
      }
    }
  });

export type Env = z.infer<typeof envSchema>;

export function validateEnv(raw: Record<string, unknown>): Env {
  const result = envSchema.safeParse(raw);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }
  return result.data;
}
