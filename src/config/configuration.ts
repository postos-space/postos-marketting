import {
  QUEUE_ANALYTICS,
  QUEUE_CONTENT_GENERATION,
  QUEUE_IMAGE_GENERATION,
  QUEUE_IMAGE_RENDERING,
  QUEUE_MARKETING,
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
    /** Post tagging and the gate's brand check; everything else uses `model`. */
    taggingModel: string;
    maxTokens: number;
    effort: Env['AI_EFFORT'];
    timeoutMs: number;
    maxRetries: number;
    googleApiKey: string;
  };
  agent: {
    maxSteps: number;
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
  postImage: {
    /** The key post-agent sends; blank turns the endpoint off. */
    serviceApiKey: string;
    browserExecutablePath: string;
    navigationTimeoutMs: number;
  };
  marketing: {
    postos: {
      baseUrl: string;
      apiKeySource: Env['POSTOS_API_KEY_SOURCE'];
      apiKeySsmPrefix: string;
      /** Local development only; see POSTOS_API_KEY_SOURCE. */
      apiKey: string;
    };
    meta: {
      graphVersion: string;
      houseIgUserId: string;
      pageAccessToken: string;
      hourlyCallBudget: number;
    };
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
          [QUEUE_MARKETING]: env.SQS_MARKETING_URL || env.SQS_CONTENT_GENERATION_URL,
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
        taggingModel: env.AI_TAGGING_MODEL,
        maxTokens: env.AI_MAX_TOKENS,
        effort: env.AI_EFFORT,
        timeoutMs: env.AI_TIMEOUT_MS,
        maxRetries: env.AI_MAX_RETRIES,
        googleApiKey: env.GOOGLE_GENERATIVE_AI_API_KEY,
      },
      agent: {
        maxSteps: env.AGENT_MAX_STEPS,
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
      postImage: {
        serviceApiKey: env.POST_IMAGE_SERVICE_API_KEY,
        browserExecutablePath: env.BROWSER_EXECUTABLE_PATH,
        navigationTimeoutMs: env.BROWSER_NAVIGATION_TIMEOUT_MS,
      },
      marketing: {
        postos: {
          baseUrl: env.POSTOS_API_BASE_URL,
          apiKeySource: env.POSTOS_API_KEY_SOURCE,
          apiKeySsmPrefix: env.POSTOS_API_KEY_SSM_PREFIX,
          apiKey: env.POSTOS_API_KEY,
        },
        meta: {
          graphVersion: env.META_GRAPH_VERSION,
          houseIgUserId: env.META_HOUSE_IG_USER_ID,
          pageAccessToken: env.META_PAGE_ACCESS_TOKEN,
          hourlyCallBudget: env.META_HOURLY_CALL_BUDGET,
        },
      },
    },
  };
}
