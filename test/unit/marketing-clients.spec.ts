import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import {
  DecisionAuthError,
  DecisionRequestError,
  DecisionUnavailableError,
  JevDecisionClient,
  normalizeScore,
} from '../../src/clients/decision/decision.client.js';
import {
  MetaAccountNotFoundError,
  MetaAuthError,
  MetaGraphClient,
  MetaNotConfiguredError,
  MetaRateLimitError,
} from '../../src/clients/meta/meta-graph.client.js';
import {
  HashtagBudgetExhaustedError,
  HashtagBudgetService,
  MetaCallThrottle,
} from '../../src/clients/meta/meta-budget.service.js';
import { FakeClock } from '../../src/common/clock/clock.js';

Logger.overrideLogger(false);

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

describe('JevDecisionClient', () => {
  const options = {
    baseUrl: 'https://decisions.test/',
    apiKey: 'test-key',
    model: 'jev-latest',
    retryDelayMs: 0,
  };

  it('sends one systemone call with the state and every question, and returns typed answers', async () => {
    const fetchImpl = jest.fn(async (_url: string, _init: RequestInit) =>
      jsonResponse(200, {
        model: 'jev-1.13.0',
        answers: {
          hook_type: {
            type: 'choice',
            choice: 'question',
            probabilities: { question: 0.9, stat: 0.1 },
            confidence: 0.8,
          },
          brand_fit: { type: 'score', score: 3, probabilities: {}, confidence: 0.7 },
        },
        usage: { input_tokens: 120, output_tokens: 4 },
      }),
    );
    const client = new JevDecisionClient(options, fetchImpl);

    const result = await client.decide('Why do most launches stall?', {
      hook_type: { type: 'choice', instructions: 'Hook?', criteria: { question: null, stat: null } },
      brand_fit: { type: 'score', instructions: 'Fit?', criteria: ['a', 'b', 'c', 'd', 'e'] },
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://decisions.test/v1/systemone');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer test-key');
    const body = JSON.parse(init.body as string);
    expect(body.model).toBe('jev-latest');
    expect(Object.keys(body.questions)).toEqual(['hook_type', 'brand_fit']);
    expect(result.answers.hook_type.choice).toBe('question');
    expect(result.answers.brand_fit.score).toBe(3);
    expect(result.usage).toEqual({ inputTokens: 120, outputTokens: 4 });
  });

  it('retries once on a timeout-class failure and then raises a typed, degradable error', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse(529, { error: 'overloaded' }));
    const client = new JevDecisionClient(options, fetchImpl);

    await expect(client.classify('text', ['a', 'b'])).rejects.toBeInstanceOf(
      DecisionUnavailableError,
    );
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('recovers when the single retry succeeds', async () => {
    const fetchImpl = jest
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockRejectedValueOnce(Object.assign(new Error('aborted'), { name: 'TimeoutError' }))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          answers: { label: { type: 'choice', choice: 'b', probabilities: { b: 0.7 }, confidence: 0.6 } },
        }),
      );
    const client = new JevDecisionClient(options, fetchImpl);

    await expect(client.classify('text', ['a', 'b'])).resolves.toEqual({ label: 'b', probability: 0.7 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('does not retry an auth failure or a malformed request', async () => {
    const auth = jest.fn(async () => jsonResponse(401, {}));
    await expect(new JevDecisionClient(options, auth).score('t', 'q')).rejects.toBeInstanceOf(
      DecisionAuthError,
    );
    expect(auth).toHaveBeenCalledTimes(1);

    const bad = jest.fn(async () => jsonResponse(422, { detail: 'criteria' }));
    await expect(new JevDecisionClient(options, bad).score('t', 'q')).rejects.toBeInstanceOf(
      DecisionRequestError,
    );
    expect(bad).toHaveBeenCalledTimes(1);
  });

  it('fails fast as unavailable when it is not configured', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse(200, {}));
    const client = new JevDecisionClient({ ...options, apiKey: '' }, fetchImpl);
    await expect(client.score('t', 'q')).rejects.toBeInstanceOf(DecisionUnavailableError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('normalises a score to 0..1 over its levels', async () => {
    expect(normalizeScore(2, 5)).toBe(0.5);
    expect(normalizeScore(9, 5)).toBe(1);
    const client = new JevDecisionClient(
      options,
      async () =>
        jsonResponse(200, {
          answers: { score: { type: 'score', score: 3, probabilities: {}, confidence: 1 } },
        }),
    );
    await expect(client.score('caption', 'fits the brand?')).resolves.toBe(0.75);
  });
});

describe('MetaGraphClient', () => {
  const options = { graphVersion: 'v24.0', igUserId: '1789', accessToken: 'page-token' };

  it('reads a competitor through Business Discovery, keeping hidden likes as null', async () => {
    const fetchImpl = jest.fn(async (_url: string, _init: RequestInit) =>
      jsonResponse(200, {
        business_discovery: {
          username: 'rival',
          followers_count: 5400,
          media: {
            data: [
              {
                id: 'm1',
                caption: 'Three ways to plan',
                like_count: 120,
                comments_count: 8,
                timestamp: '2026-10-01T10:00:00+0000',
                media_type: 'CAROUSEL_ALBUM',
                permalink: 'https://instagram.com/p/m1',
              },
              { id: 'm2', comments_count: 3, timestamp: '2026-09-30T10:00:00+0000', media_type: 'IMAGE' },
            ],
          },
        },
        id: '1789',
      }),
    );
    const client = new MetaGraphClient(options, fetchImpl);

    const result = await client.businessDiscovery('@Rival');

    const url = new URL(fetchImpl.mock.calls[0][0]);
    expect(url.pathname).toBe('/v24.0/1789');
    expect(url.searchParams.get('fields')).toContain('business_discovery.username(rival)');
    expect(url.searchParams.get('fields')).toContain('media.limit(25)');
    expect(result.followersCount).toBe(5400);
    expect(result.media[0]).toMatchObject({ id: 'm1', likeCount: 120, commentsCount: 8, mediaType: 'CAROUSEL_ALBUM' });
    expect(result.media[1].likeCount).toBeNull();
    expect(result.media[1].caption).toBe('');
  });

  it('refuses a personal or unknown account with a clear error', async () => {
    const client = new MetaGraphClient(options, async () =>
      jsonResponse(400, {
        error: { message: 'Invalid user id', type: 'OAuthException', code: 110, error_subcode: 2207013 },
      }),
    );
    await expect(client.businessDiscovery('someone_personal')).rejects.toBeInstanceOf(
      MetaAccountNotFoundError,
    );
  });

  it('searches a hashtag id and reads its top media', async () => {
    const fetchImpl = jest
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(jsonResponse(200, { data: [{ id: 'h-17' }] }))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          data: [{ id: 't1', caption: 'x', comments_count: 2, timestamp: '2026-10-02T00:00:00Z', media_type: 'VIDEO' }],
        }),
      );
    const client = new MetaGraphClient(options, fetchImpl);

    await expect(client.searchHashtag('#Coffee')).resolves.toBe('h-17');
    const media = await client.hashtagTopMedia('h-17');

    expect(new URL(fetchImpl.mock.calls[0][0]).searchParams.get('q')).toBe('Coffee');
    expect(new URL(fetchImpl.mock.calls[1][0]).pathname).toBe('/v24.0/h-17/top_media');
    expect(media[0]).toMatchObject({ id: 't1', likeCount: null, mediaType: 'VIDEO' });
  });

  it('maps throttling to a rate-limit error and a dead token to an auth error', async () => {
    const throttled = new MetaGraphClient(options, async () =>
      jsonResponse(400, { error: { message: 'Application request limit reached', code: 4 } }),
    );
    await expect(throttled.businessDiscovery('rival')).rejects.toBeInstanceOf(MetaRateLimitError);

    const expired = new MetaGraphClient(options, async () =>
      jsonResponse(400, { error: { message: 'Error validating access token', code: 190 } }),
    );
    await expect(expired.searchHashtag('coffee')).rejects.toBeInstanceOf(MetaAuthError);
  });

  it('parses debug_token, treating expires_at 0 as never', async () => {
    const client = new MetaGraphClient(options, async () =>
      jsonResponse(200, {
        data: { is_valid: true, expires_at: 0, data_access_expires_at: 1793000000, scopes: ['instagram_basic'] },
      }),
    );
    const info = await client.debugToken();
    expect(info.isValid).toBe(true);
    expect(info.expiresAt).toBeNull();
    expect(info.dataAccessExpiresAt).toEqual(new Date(1793000000 * 1000));
  });

  it('never calls out without a configured house account', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse(200, {}));
    const client = new MetaGraphClient({ ...options, accessToken: '' }, fetchImpl);
    await expect(client.debugToken()).rejects.toBeInstanceOf(MetaNotConfiguredError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

/** Just enough of Prisma for the two budget tables, with a pass-through transaction. */
function budgetPrisma() {
  const hashtagUses: Array<{ tag: string; firstUsedAt: Date; hashtagId: string | null }> = [];
  const reservations: Array<{ calls: number; reservedAt: Date; purpose: string }> = [];
  const prisma: any = {
    $executeRaw: jest.fn(async () => 1),
    hashtagBudgetUse: {
      findMany: jest.fn(async ({ where }: any) =>
        hashtagUses.filter((use) => use.firstUsedAt > where.firstUsedAt.gt),
      ),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const existing = hashtagUses.find((use) => use.tag === where.tag);
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const row = { ...create, hashtagId: null };
        hashtagUses.push(row);
        return row;
      }),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    metaCallReservation: {
      findMany: jest.fn(async ({ where }: any) =>
        reservations.filter((row) => row.reservedAt > where.reservedAt.gt),
      ),
      create: jest.fn(async ({ data }: any) => {
        reservations.push(data);
        return data;
      }),
    },
  };
  prisma.$transaction = jest.fn(async (fn: any) => fn(prisma));
  return { prisma, hashtagUses, reservations };
}

describe('HashtagBudgetService', () => {
  it('refuses the 31st unique hashtag in 7 days, under the advisory lock', async () => {
    const clock = new FakeClock('2026-10-05T12:00:00Z');
    const { prisma } = budgetPrisma();
    const budget = new HashtagBudgetService(prisma, clock);

    for (let i = 0; i < 30; i++) {
      await expect(budget.acquire(`tag${i}`)).resolves.toMatchObject({ decision: 'consume' });
      clock.advance(60_000);
    }

    await expect(budget.acquire('tag31')).rejects.toBeInstanceOf(HashtagBudgetExhaustedError);
    // Re-querying one already in the window costs nothing.
    await expect(budget.acquire('#TAG3')).resolves.toMatchObject({ decision: 'reuse' });
    expect(prisma.$executeRaw).toHaveBeenCalled();

    // A week after the first one, its slot is free again.
    clock.set('2026-10-12T12:00:30Z');
    await expect(budget.acquire('tag31')).resolves.toMatchObject({ decision: 'consume' });
  });
});

describe('MetaCallThrottle', () => {
  it('reserves calls until the hourly budget is used, then returns notBefore without reserving', async () => {
    const clock = new FakeClock('2026-10-05T12:00:00Z');
    const { prisma, reservations } = budgetPrisma();
    const config: any = {
      getOrThrow: () => ({ marketing: { meta: { hourlyCallBudget: 50 } } }),
    };
    const throttle = new MetaCallThrottle(prisma, clock, config);

    await expect(throttle.reserve(30, 'scout brand-a')).resolves.toEqual({ ok: true });
    clock.advance(10 * 60_000);
    const decision = await throttle.reserve(30, 'scout brand-b');

    expect(decision).toEqual({ ok: false, notBefore: new Date('2026-10-05T13:00:00Z') });
    expect(reservations).toHaveLength(1);
  });
});
