import sharp from 'sharp';
import type { z } from 'zod';
import {
  DecisionUnavailableError,
  type DecisionAnswer,
  type DecisionClient,
  type DecisionQuestion,
  type DecisionResult,
  type DecisionState,
} from '../../src/clients/decision/decision.client.js';
import {
  MetaAccountNotFoundError,
  type BusinessDiscoveryResult,
  type MetaGraphApi,
  type MetaMedia,
  type TokenDebugInfo,
} from '../../src/clients/meta/meta-graph.client.js';
import type { Clock } from '../../src/common/clock/clock.js';
import {
  mockStrategistFixture,
  mockWriterFixture,
} from '../../src/ai/providers/mock-marketing.fixtures.js';
import {
  STRATEGIST_SCHEMA_NAME,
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

/** Fakes for Jev, Meta, the LLM, storage, the image model and the queue. No network. */

// ── Jev ────────────────────────────────────────────────────────────────────

export class FakeJev implements DecisionClient {
  readonly name = 'fake-jev';
  down = false;
  readonly calls: Array<{ state: DecisionState; questions: Record<string, DecisionQuestion> }> = [];
  /** Per-question override; return undefined to use the default. */
  override?: (key: string, question: DecisionQuestion, state: DecisionState) => DecisionAnswer | undefined;

  async decide<Q extends Record<string, DecisionQuestion>>(state: DecisionState, questions: Q): Promise<DecisionResult<Q>> {
    if (this.down) throw new DecisionUnavailableError('fake Jev is down');
    this.calls.push({ state, questions });
    const text = typeof state === 'string' ? state : JSON.stringify(state);
    const answers: Record<string, DecisionAnswer> = {};
    for (const [key, question] of Object.entries(questions)) {
      answers[key] = this.override?.(key, question, state) ?? defaultAnswer(key, question, text);
    }
    return { answers: answers as DecisionResult<Q>['answers'], model: 'fake-jev-1', usage: { inputTokens: 40, outputTokens: 4 } };
  }

  async classify(text: string, labels: readonly string[] | Record<string, string | null>) {
    const criteria: Record<string, string | null> = {};
    if (Array.isArray(labels)) for (const label of labels as readonly string[]) criteria[label] = null;
    else Object.assign(criteria, labels);
    const { answers } = await this.decide(text, {
      label: { type: 'choice' as const, instructions: '', criteria },
    });
    return { label: answers.label.choice, probability: 0.9 };
  }

  async score(text: string, question: string) {
    const { answers } = await this.decide(text, {
      score: { type: 'score', instructions: question, criteria: ['a', 'b', 'c', 'd', 'e'] },
    });
    return answers.score.score / 4;
  }
}

function defaultAnswer(key: string, question: DecisionQuestion, text: string): DecisionAnswer {
  if (question.type === 'choice') {
    const options = Object.keys(question.criteria);
    const lower = text.toLowerCase();
    let choice = options[0];
    if (key === 'hook_type') choice = /\?/.test(text) ? 'question' : /\d/.test(text) ? 'stat' : 'story';
    if (key === 'cta_type') choice = /tell us|comment|reply/.test(lower) ? 'comment' : /save/.test(lower) ? 'save' : 'none';
    if (key === 'topic_pillar') {
      choice = options.find((option) => option !== 'other' && lower.includes(option.toLowerCase())) ?? 'other';
    }
    if (!options.includes(choice)) choice = options[0];
    return { type: 'choice', choice, probabilities: { [choice]: 0.9 }, confidence: 0.8 };
  }
  if (question.type === 'score') {
    return { type: 'score', score: 3, probabilities: {}, confidence: 0.8 };
  }
  const yes: Record<string, number> = { on_brand: 0.9, unsupported_claims: 0.05, banned_content: 0.02, follows_brief: 0.9 };
  return { type: 'noul', noul: yes[key] ?? 0.5 };
}

// ── Meta ───────────────────────────────────────────────────────────────────

const CAPTION_WORDS = [
  'launch', 'morning', 'ritual', 'kitchen', 'garden', 'workflow', 'budget', 'travel', 'studio', 'coffee',
  'design', 'habit', 'weekend', 'customer', 'founder', 'pricing', 'shipping', 'season', 'recipe', 'mistake',
];

/** Distinct captions, so fingerprints do not collide by accident. */
export function fakeMedia(
  count: number,
  options: { prefix: string; now: Date; likes?: (index: number) => number | null; mediaType?: string },
): MetaMedia[] {
  return Array.from({ length: count }, (_, index) => {
    const words = Array.from({ length: 12 }, (_, w) => CAPTION_WORDS[(index * 7 + w * 3 + options.prefix.length) % CAPTION_WORDS.length]);
    return {
      id: `${options.prefix}-${index}`,
      caption: `${options.prefix} story ${index}: ${words.join(' ')} — what would you change?`,
      likeCount: options.likes ? options.likes(index) : 100 + index * 10,
      commentsCount: 5 + index,
      timestamp: new Date(options.now.getTime() - (index + 1) * 86_400_000),
      mediaType: options.mediaType ?? (index % 3 === 0 ? 'CAROUSEL_ALBUM' : 'IMAGE'),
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

type Handler = (input: { prompt: string; system?: string }) => unknown;

/** Stands in for AiService: generateObject answers from per-schema handlers. */
export class FakeAi {
  readonly providerName = 'fake';
  readonly model = 'fake-model';
  readonly embeddingDimensions = 1536;
  readonly calls: Array<{ schemaName: string; prompt: string }> = [];
  readonly handlers: Record<string, Handler> = {
    [STRATEGIST_SCHEMA_NAME]: ({ prompt }) => mockStrategistFixture(prompt),
    [WRITER_SCHEMA_NAME]: ({ prompt }) => mockWriterFixture(prompt),
  };

  async generateObject<T>(input: { schema: z.ZodType<T>; schemaName: string; prompt: string; system?: string }) {
    this.calls.push({ schemaName: input.schemaName, prompt: input.prompt });
    const handler = this.handlers[input.schemaName];
    if (!handler) throw new Error(`FakeAi: no handler for ${input.schemaName}`);
    const output = handler(input);
    if (output instanceof Error) throw output;
    return {
      object: input.schema.parse(output),
      model: this.model,
      provider: 'fake',
      latencyMs: 1,
      usage: { inputTokens: 120, outputTokens: 60 },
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
