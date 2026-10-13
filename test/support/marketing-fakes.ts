import sharp from 'sharp';
import type { z } from 'zod';
import {
  MetaAccountNotFoundError,
  type BusinessDiscoveryResult,
  type MetaGraphApi,
  type MetaMedia,
  type TokenDebugInfo,
} from '../../src/clients/meta/meta-graph.client.js';
import type { Clock } from '../../src/common/clock/clock.js';
import {
  mockBrandCheckFixture,
  mockStrategistFixture,
  mockTaggerFixture,
  mockWriterFixture,
} from '../../src/ai/providers/mock-marketing.fixtures.js';
import {
  BRAND_CHECK_SCHEMA_NAME,
  STRATEGIST_SCHEMA_NAME,
  TAGGER_SCHEMA_NAME,
  WRITER_SCHEMA_NAME,
} from '../../src/marketing-loop/marketing.schemas.js';
import type { QueuePublisher, PublishOptions } from '../../src/queues/queue.publisher.js';
import type { QueueName } from '../../src/queues/queue.constants.js';
import type {
  DownloadResult,
  StorageProvider,
  UploadInput,
  UploadResult,
} from '../../src/storage/storage.interface.js';
import type {
  GenerateImageInput,
  GeneratedImage,
  ImageGenerationProvider,
} from '../../src/image/interfaces/image-provider.interface.js';

/** Fakes for Meta, the LLM, storage, the image model and the queue. No network. */

// ── Meta ───────────────────────────────────────────────────────────────────

const CAPTION_WORDS = [
  'launch', 'morning', 'ritual', 'kitchen', 'garden', 'workflow', 'budget', 'travel', 'studio', 'coffee',
  'design', 'habit', 'weekend', 'customer', 'founder', 'pricing', 'shipping', 'season', 'recipe', 'mistake',
];

/**
 * Posts that went viral in a default `fakeMedia` set: six times the likes of
 * their neighbours, so the Scout's age-fair score (≥ 2× the account's mature
 * median) finds them — two young posts (2 and 5 days old) and one mature one.
 */
export const DEFAULT_VIRAL = [1, 4, 9] as const;

/** Distinct captions, so fingerprints do not collide by accident. Post `index` is `index + 1` days old. */
export function fakeMedia(
  count: number,
  options: {
    prefix: string;
    now: Date;
    likes?: (index: number) => number | null;
    mediaType?: string;
    /** Indices with 6× likes (default DEFAULT_VIRAL; [] for a flat account). Ignored when `likes` is given. */
    viral?: readonly number[];
    /** @handles appended to a post's caption, by index. */
    mentions?: Record<number, string[]>;
  },
): MetaMedia[] {
  const viral = new Set(options.viral ?? DEFAULT_VIRAL);
  return Array.from({ length: count }, (_, index) => {
    const words = Array.from({ length: 12 }, (_, w) => CAPTION_WORDS[(index * 7 + w * 3 + options.prefix.length) % CAPTION_WORDS.length]);
    const mentions = options.mentions?.[index]?.map((handle) => `@${handle}`).join(' ');
    const mediaType = options.mediaType ?? (index % 3 === 0 ? 'CAROUSEL_ALBUM' : 'IMAGE');
    const likes = 100 + index * 10;
    return {
      id: `${options.prefix}-${index}`,
      caption: `${options.prefix} story ${index}: ${words.join(' ')} — what would you change?${mentions ? ` With ${mentions}` : ''}`,
      likeCount: options.likes ? options.likes(index) : viral.has(index) ? likes * 6 : likes,
      commentsCount: 5 + index,
      viewCount: null,
      timestamp: new Date(options.now.getTime() - (index + 1) * 86_400_000),
      mediaType,
      mediaProductType: mediaType === 'VIDEO' ? 'REELS' : 'FEED',
      permalink: `https://instagram.com/p/${options.prefix}-${index}`,
    };
  });
}

export class FakeMeta implements MetaGraphApi {
  readonly competitors = new Map<string, BusinessDiscoveryResult>();
  readonly hashtags = new Map<string, { id: string; media: MetaMedia[] }>();
  readonly calls: string[] = [];
  token: TokenDebugInfo = { isValid: true, expiresAt: null, dataAccessExpiresAt: null, scopes: [], error: null };
  failWith: Error | null = null;

  async businessDiscovery(username: string): Promise<BusinessDiscoveryResult> {
    this.calls.push(`bd:${username}`);
    if (this.failWith) throw this.failWith;
    const found = this.competitors.get(username);
    if (!found) throw new MetaAccountNotFoundError(username);
    return found;
  }

  async searchHashtag(tag: string): Promise<string> {
    this.calls.push(`search:${tag}`);
    if (this.failWith) throw this.failWith;
    const found = this.hashtags.get(tag);
    if (!found) throw new Error(`no hashtag ${tag}`);
    return found.id;
  }

  async hashtagTopMedia(hashtagId: string): Promise<MetaMedia[]> {
    this.calls.push(`top:${hashtagId}`);
    if (this.failWith) throw this.failWith;
    return [...this.hashtags.values()].find((entry) => entry.id === hashtagId)?.media ?? [];
  }

  async debugToken(): Promise<TokenDebugInfo> {
    this.calls.push('debug_token');
    if (this.failWith) throw this.failWith;
    return this.token;
  }
}

// ── LLM ────────────────────────────────────────────────────────────────────

type Handler = (input: { prompt: string; system?: string; model?: string }) => unknown;

/** Roughly what a Claude tokenizer counts for English text: about 4 characters a token. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Stands in for AiService: generateObject answers from per-schema handlers.
 * Like a real provider it reports the model the call asked for (else its own),
 * and token usage sized from the prompt and the answer, so cost checks read
 * meaningful numbers off AgentRun.
 */
export class FakeAi {
  readonly providerName = 'fake';
  readonly model = 'fake-model';
  readonly embeddingDimensions = 1536;
  readonly calls: Array<{ schemaName: string; prompt: string; system?: string; model?: string }> = [];
  readonly handlers: Record<string, Handler> = {
    [STRATEGIST_SCHEMA_NAME]: ({ prompt }) => mockStrategistFixture(prompt),
    [WRITER_SCHEMA_NAME]: ({ prompt }) => mockWriterFixture(prompt),
    [TAGGER_SCHEMA_NAME]: ({ prompt }) => mockTaggerFixture(prompt),
    [BRAND_CHECK_SCHEMA_NAME]: ({ prompt }) => mockBrandCheckFixture(prompt),
  };

  async generateObject<T>(input: {
    schema: z.ZodType<T>;
    schemaName: string;
    prompt: string;
    system?: string;
    model?: string;
  }) {
    this.calls.push({ schemaName: input.schemaName, prompt: input.prompt, system: input.system, model: input.model });
    const handler = this.handlers[input.schemaName];
    if (!handler) throw new Error(`FakeAi: no handler for ${input.schemaName}`);
    const output = handler(input);
    if (output instanceof Error) throw output;
    return {
      object: input.schema.parse(output),
      model: input.model ?? this.model,
      provider: 'fake',
      latencyMs: 1,
      usage: {
        inputTokens: estimateTokens(`${input.system ?? ''}${input.prompt}`),
        outputTokens: estimateTokens(JSON.stringify(output)),
      },
    };
  }

  async generateText(input: { prompt: string }) {
    return { text: input.prompt.slice(0, 20), model: this.model, provider: 'fake', latencyMs: 1 };
  }

  async embed(): Promise<number[]> {
    return new Array<number>(this.embeddingDimensions).fill(0);
  }

  async embedMany(texts: string[]): Promise<number[][]> {
    return texts.map(() => new Array<number>(this.embeddingDimensions).fill(0));
  }

  callsFor(schemaName: string) {
    return this.calls.filter((call) => call.schemaName === schemaName);
  }
}

// ── Storage and images ─────────────────────────────────────────────────────

export class FakeStorageProvider implements StorageProvider {
  readonly name = 'fake';
  readonly bucket = 'fake-bucket';
  readonly objects = new Map<string, { body: Buffer; contentType: string }>();

  async upload(input: UploadInput): Promise<UploadResult> {
    this.objects.set(input.key, { body: input.body, contentType: input.contentType });
    return { key: input.key, bucket: this.bucket, bytes: input.body.length, contentType: input.contentType };
  }

  async download(key: string): Promise<DownloadResult> {
    const object = this.objects.get(key);
    if (!object) throw Object.assign(new Error(`NoSuchKey ${key}`), { name: 'NoSuchKey' });
    return { body: object.body, contentType: object.contentType, bytes: object.body.length };
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }

  async exists(key: string): Promise<boolean> {
    return this.objects.has(key);
  }

  async getSignedUrl(key: string): Promise<string> {
    return `https://storage.test/${key}?signed=get`;
  }

  async getSignedUploadUrl(key: string, contentType: string): Promise<string> {
    return `https://storage.test/${key}?signed=put&type=${encodeURIComponent(contentType)}`;
  }

  async ensureBucket(): Promise<void> {}
}

export async function solidJpeg(width = 1024, height = 1536, color = '#5a7d9a'): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: color } }).jpeg({ quality: 80 }).toBuffer();
}

export class FakeImageProvider implements ImageGenerationProvider {
  readonly name = 'fake-image';
  readonly calls: GenerateImageInput[] = [];
  failWith: Error | null = null;

  async generateImage(input: GenerateImageInput): Promise<GeneratedImage> {
    this.calls.push(input);
    if (this.failWith) throw this.failWith;
    const [width, height] = input.size.split('x').map(Number);
    const buffer = await solidJpeg(width, height);
    return {
      buffer,
      contentType: 'image/jpeg',
      width,
      height,
      bytes: buffer.length,
      checksum: 'fake',
      provider: this.name,
      latencyMs: 1,
    };
  }
}

// ── Queue ──────────────────────────────────────────────────────────────────

export interface QueuedJob {
  queue: QueueName;
  jobName: string;
  payload: any;
  options?: PublishOptions;
  availableAt: number;
}

/** Records every publish; `availableAt` honours the requested delay on the fake clock. */
export class RecordingPublisher implements QueuePublisher {
  readonly published: QueuedJob[] = [];
  private pending: QueuedJob[] = [];

  constructor(private readonly clock: Clock) {}

  async publish(queue: QueueName, jobName: string, payload: unknown, options?: PublishOptions): Promise<string> {
    const job: QueuedJob = {
      queue,
      jobName,
      payload,
      options,
      availableAt: this.clock.now().getTime() + (options?.delaySeconds ?? 0) * 1000,
    };
    this.published.push(job);
    this.pending.push(job);
    return `msg-${this.published.length}`;
  }

  /** Removes and returns the oldest job that is due on the fake clock. */
  takeNextDue(): QueuedJob | undefined {
    const now = this.clock.now().getTime();
    const index = this.pending.findIndex((job) => job.availableAt <= now);
    if (index < 0) return undefined;
    return this.pending.splice(index, 1)[0];
  }

  /** Removes and returns the jobs that are due on the fake clock, oldest first. */
  takeDue(): QueuedJob[] {
    const now = this.clock.now().getTime();
    const due = this.pending.filter((job) => job.availableAt <= now);
    this.pending = this.pending.filter((job) => job.availableAt > now);
    return due;
  }

  pendingJobs(): QueuedJob[] {
    return [...this.pending];
  }

  ofType(type: string): QueuedJob[] {
    return this.published.filter((job) => job.payload?.type === type);
  }

  clear(): void {
    this.published.length = 0;
    this.pending = [];
  }
}
