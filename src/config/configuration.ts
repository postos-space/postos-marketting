import {
  QUEUE_ANALYTICS,
  QUEUE_CONTENT_GENERATION,
  QUEUE_IMAGE_GENERATION,
  QUEUE_IMAGE_RENDERING,
  QUEUE_PUBLISHING,
  type QueueName,
} from '../queues/queue.constants.js';
import { Env } from './env.validation.js';

/**
 * Single typed view of configuration. Modules inject `AppConfig` sections
 * rather than reading raw env vars, so provider swaps stay local.
 */
export interface AppConfig {
  nodeEnv: Env['NODE_ENV'];
  port: number;
  database: { url: string; poolMax: number };
  queue: {
    driver: Env['QUEUE_DRIVER'];
    region: string;
    urls: Record<QueueName, string>;
  };
  imageProvider: {
    url: string;
    apiKey: string;
    timeoutMs: number;
    maxAttempts: number;
  };
  ai: {
    provider: Env['AI_PROVIDER'];
    apiKey: string;
    model: string;
    maxTokens: number;
    effort: Env['AI_EFFORT'];
    timeoutMs: number;
    maxRetries: number;
    googleApiKey: string;
  };
  agent: {
    maxSteps: number;
    requireConfirmation: boolean;
  };
  crypto: {
    tokenEncryptionKey: string;
    tokenEncryptionKeyVersion: number;
  };
  publishing: {
    fakePublishingPlatforms: string;
    linkedin: {
      clientId: string;
      clientSecret: string;
      redirectUri: string;
      apiVersion: string;
      defaultVisibility: string;
    };
  };
  storage: {
    driver: Env['STORAGE_DRIVER'];
    endpoint: string;
    accessKey: string;
    secretKey: string;
    bucket: string;
    region: string;
    publicBaseUrl: string;
    forcePathStyle: boolean;
    signedUrlTtlSeconds: number;
  };
  auth: { jwtSecret: string; jwtExpiresIn: string };
  rateLimit: {
    ttlSeconds: number;
    limit: number;
    driver: Env['RATE_LIMIT_DRIVER'];
    tableName: string;
  };
  generation: {
    qaMaxAttempts: number;
    carouselMaxSlides: number;
    embeddingDimensions: number;
  };
}

export const CONFIG_KEY = 'postos';

export function buildConfig(env: Env): { [CONFIG_KEY]: AppConfig } {
  return {
    [CONFIG_KEY]: {
      nodeEnv: env.NODE_ENV,
      port: env.PORT,
      database: { url: env.DATABASE_URL, poolMax: env.DATABASE_POOL_MAX },
      queue: {
        driver: env.QUEUE_DRIVER,
        region: env.AWS_REGION,
        urls: {
          [QUEUE_CONTENT_GENERATION]: env.SQS_CONTENT_GENERATION_URL,
          [QUEUE_ANALYTICS]: env.SQS_ANALYTICS_URL,
          [QUEUE_PUBLISHING]: env.SQS_PUBLISHING_URL,
          // Declared in §22 but not yet wired: the orchestrator calls image
          // generation and rendering inline rather than through a queue.
          [QUEUE_IMAGE_GENERATION]: '',
          [QUEUE_IMAGE_RENDERING]: '',
        },
      },
      imageProvider: {
        url: env.CLOUDFLARE_IMAGE_API_URL,
        apiKey: env.CLOUDFLARE_IMAGE_API_KEY,
        timeoutMs: env.CLOUDFLARE_IMAGE_TIMEOUT_MS,
        maxAttempts: env.IMAGE_GENERATION_MAX_ATTEMPTS,
      },
      ai: {
        provider: env.AI_PROVIDER,
        apiKey: env.AI_API_KEY,
        model: env.AI_MODEL,
        maxTokens: env.AI_MAX_TOKENS,
        effort: env.AI_EFFORT,
        timeoutMs: env.AI_TIMEOUT_MS,
        maxRetries: env.AI_MAX_RETRIES,
        googleApiKey: env.GOOGLE_GENERATIVE_AI_API_KEY,
      },
      agent: {
        maxSteps: env.AGENT_MAX_STEPS,
        requireConfirmation: env.AGENT_REQUIRE_CONFIRMATION,
      },
      crypto: {
        tokenEncryptionKey: env.TOKEN_ENCRYPTION_KEY,
        tokenEncryptionKeyVersion: env.TOKEN_ENCRYPTION_KEY_VERSION,
      },
      publishing: {
        fakePublishingPlatforms: env.FAKE_PUBLISHING_PLATFORMS,
        linkedin: {
          clientId: env.LINKEDIN_CLIENT_ID,
          clientSecret: env.LINKEDIN_CLIENT_SECRET,
          redirectUri: env.LINKEDIN_REDIRECT_URI,
          apiVersion: env.LINKEDIN_API_VERSION,
          defaultVisibility: env.LINKEDIN_DEFAULT_VISIBILITY,
        },
      },
      storage: {
        driver: env.STORAGE_DRIVER,
        endpoint: env.R2_ENDPOINT,
        accessKey: env.R2_ACCESS_KEY,
        secretKey: env.R2_SECRET_KEY,
        bucket: env.R2_BUCKET,
        region: env.R2_REGION,
        publicBaseUrl: env.R2_PUBLIC_BASE_URL,
        forcePathStyle: env.R2_FORCE_PATH_STYLE,
        signedUrlTtlSeconds: env.SIGNED_URL_TTL_SECONDS,
      },
      auth: { jwtSecret: env.JWT_SECRET, jwtExpiresIn: env.JWT_EXPIRES_IN },
      rateLimit: {
        ttlSeconds: env.RATE_LIMIT_TTL_SECONDS,
        limit: env.RATE_LIMIT_LIMIT,
        driver: env.RATE_LIMIT_DRIVER,
        tableName: env.RATE_LIMIT_TABLE,
      },
      generation: {
        qaMaxAttempts: env.QA_MAX_ATTEMPTS,
        carouselMaxSlides: env.CAROUSEL_MAX_SLIDES,
        embeddingDimensions: env.EMBEDDING_DIMENSIONS,
      },
    },
  };
}
