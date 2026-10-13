import { randomUUID } from 'node:crypto';
import type { Clock } from '../../src/common/clock/clock.js';
import { FakePostAgent, newFakeApiKey, startFakePostAgentServer } from './fake-post-agent.js';

/**
 * What the E2E needs from post-agent besides the service API the loop calls:
 * a linked workspace/client/key, a way to publish a user post, and a look at
 * the approval queue. Two implementations:
 *
 * - `startFakeDriver`: the in-memory contract fake behind a local HTTP server.
 * - `connectPostAgent`: a real post-agent started with
 *   `apps/api/test/support/marketing-e2e.server.ts` (see deploy/README.md),
 *   driven through that harness's control endpoints. Each connection gets a
 *   fresh workspace, client, Instagram account and API key.
 */

export interface DraftView {
  postId: string;
  idempotencyKey: string | null;
  externalRef: string | null;
  /**
   * The post's time in UTC ISO 8601, or null. While AWAITING_APPROVAL it is the proposed time:
   * the draft's `scheduleAt`, or the slot post-agent picked for `proposeSchedule`.
   */
  scheduledAt: string | null;
  /** What the marketing agent's gate reported on the wire: passed | skipped (null: not a service draft). */
  brandCheck: string | null;
  variants: Array<{ platform: string; mediaIds: string[] }>;
}

export interface PostAgentDriver {
  readonly baseUrl: string;
  readonly link: { workspaceId: string; clientId: string; apiKey: string };
  /** The linked client's IANA timezone, which post-agent reads and proposes local times in. */
  readonly timezone: string;
  publishUserPost(input: { text: string; publishedAt: Date }): Promise<void>;
  draftsAwaitingApproval(): Promise<DraftView[]>;
  mediaStatus(mediaId: string): Promise<string | null>;
  /**
   * The user approves the draft and it is published. A real post-agent publishes it now through
   * its publish route; the harness then dates it `at`, the simulated clock.
   */
  approveAndPublish(postId: string, at: Date): Promise<void>;
  close(): Promise<void>;
}

export async function startFakeDriver(clock: Clock): Promise<PostAgentDriver> {
  // UUIDs and a key in post-agent's formats, as a real post-agent hands them out.
  const fake = new FakePostAgent(clock, {
    workspaceId: randomUUID(),
    clientId: randomUUID(),
    apiKey: newFakeApiKey(),
  });
  const server = await startFakePostAgentServer(fake);
  return {
    baseUrl: server.baseUrl,
    link: fake.link,
    timezone: fake.client().timezone,
    publishUserPost: async (input) => {
      fake.publishUserPost(input);
    },
    draftsAwaitingApproval: async () =>
      fake.draftsAwaitingApproval().map((post) => ({
        postId: post.postId,
        idempotencyKey: post.idempotencyKey,
        externalRef: post.externalRef,
        scheduledAt: post.scheduledAt?.toISOString() ?? null,
        brandCheck: post.brandCheck,
        variants: post.variants.map((variant) => ({ platform: variant.platform, mediaIds: variant.mediaIds })),
      })),
    mediaStatus: async (mediaId) => fake.media.get(mediaId)?.status ?? null,
    approveAndPublish: async (postId, at) => fake.approveAndPublish(postId, at),
    close: server.close,
  };
}

interface ControlLink {
  baseUrl: string;
  workspaceId: string;
  clientId: string;
  apiKey: string;
  /** The linked client's IANA timezone (marketing-e2e.server.ts createLink). */
  timezone: string;
}

export async function connectPostAgent(controlUrl: string): Promise<PostAgentDriver> {
  const call = async <T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T | null> => {
    const response = await fetch(`${controlUrl}${path}`, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`post-agent control ${method} ${path}: HTTP ${response.status} ${await response.text()}`);
    return (await response.json()) as T;
  };
  const required = async <T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> => {
    const result = await call<T>(method, path, body);
    if (result === null) throw new Error(`post-agent control ${method} ${path}: not found`);
    return result;
  };

  const link = await required<ControlLink>('POST', '/links');
  if (typeof link.timezone !== 'string' || !link.timezone) {
    throw new Error('post-agent control POST /links returned no timezone: start a harness that returns it');
  }
  const scope = `/links/${link.clientId}`;
  return {
    baseUrl: link.baseUrl,
    link: { workspaceId: link.workspaceId, clientId: link.clientId, apiKey: link.apiKey },
    timezone: link.timezone,
    publishUserPost: async (input) => {
      await required('POST', `${scope}/published-posts`, { text: input.text, publishedAt: input.publishedAt.toISOString() });
    },
    draftsAwaitingApproval: () => required<DraftView[]>('GET', `${scope}/drafts?status=AWAITING_APPROVAL`),
    mediaStatus: async (mediaId) => (await call<{ status: string }>('GET', `${scope}/media/${mediaId}`))?.status ?? null,
    approveAndPublish: async (postId, at) => {
      await required('POST', `${scope}/posts/${postId}/publish`, { publishedAt: at.toISOString() });
    },
    close: async () => undefined,
  };
}
