import { jest } from '@jest/globals';
import type { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { HttpException, Logger, type ExecutionContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Reflector } from '@nestjs/core';
import { RateLimitGuard } from '../../src/common/rate-limit/rate-limit.guard.js';
import {
  RATE_LIMIT_KEY,
  RATE_LIMIT_SKIP_KEY,
} from '../../src/common/rate-limit/rate-limit.decorator.js';
import {
  DynamoRateLimitStore,
  MemoryRateLimitStore,
  windowStartSeconds,
  type RateLimitStore,
} from '../../src/common/rate-limit/rate-limit.store.js';

/**
 * Rate limiting across a driver boundary.
 *
 * The behaviour that matters on Lambda is the pair of properties the old
 * in-process counter could not offer: windows that two containers agree on, and
 * a store outage that does not take the API down with it.
 */

Logger.overrideLogger(false);

const LIMIT = 2;
const WINDOW_SECONDS = 60;

class FakeController {}
function fakeHandler(): void {}

function buildContext(request: { user?: { userId: string }; ip?: string }) {
  const headers: Record<string, string> = {};
  const reply = {
    header: jest.fn((key: string, value: string) => {
      headers[key] = value;
      return reply;
    }),
  };

  const context = {
    getType: () => 'http',
    getHandler: () => fakeHandler,
    getClass: () => FakeController,
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => reply,
    }),
  } as unknown as ExecutionContext;

  return { context, headers };
}

function buildGuard(store: RateLimitStore, metadata: Record<string, unknown> = {}) {
  const reflector = {
    getAllAndOverride: jest.fn((key: string) => metadata[key]),
  } as unknown as Reflector;

  const configService = {
    getOrThrow: () => ({
      rateLimit: { limit: LIMIT, ttlSeconds: WINDOW_SECONDS },
    }),
  } as unknown as ConfigService;

  return new RateLimitGuard(reflector, store, configService);
}

describe('windowStartSeconds', () => {
  // 1_700_000_040_000 ms is itself a 60s boundary, so the window it opens runs
  // up to (but not including) 1_700_000_100_000.
  it('aligns to the epoch so separate processes agree on the boundary', () => {
    const early = windowStartSeconds(1_700_000_040_000, 60);
    const late = windowStartSeconds(1_700_000_099_999, 60);

    expect(early).toBe(late);
    expect(early % 60).toBe(0);
  });

  it('moves to the next window once the boundary is crossed', () => {
    const before = windowStartSeconds(1_700_000_099_999, 60);
    const after = windowStartSeconds(1_700_000_100_001, 60);

    expect(after).toBe(before + 60);
  });
});

describe('MemoryRateLimitStore', () => {
  it('counts hits per key and reports the window end', async () => {
    const store = new MemoryRateLimitStore();

    const first = await store.hit('user-a:Route', WINDOW_SECONDS);
    const second = await store.hit('user-a:Route', WINDOW_SECONDS);

    expect(first.count).toBe(1);
    expect(second.count).toBe(2);
    expect(second.resetAt).toBe(first.resetAt);
    expect(second.resetAt).toBeGreaterThan(Date.now());

    store.onModuleDestroy();
  });

  it('keeps separate keys independent', async () => {
    const store = new MemoryRateLimitStore();

    await store.hit('user-a:Route', WINDOW_SECONDS);
    await store.hit('user-a:Route', WINDOW_SECONDS);
    const other = await store.hit('user-b:Route', WINDOW_SECONDS);

    expect(other.count).toBe(1);

    store.onModuleDestroy();
  });
});

describe('DynamoRateLimitStore', () => {
  function build(attributes: Record<string, unknown> | undefined) {
    // Typed with the real DynamoDBDocumentClient.send argument, so the
    // assertions below read the command's actual input shape.
    const send = jest.fn<
      (command: UpdateCommand) => Promise<{ Attributes: Record<string, unknown> | undefined }>
    >(async () => ({ Attributes: attributes }));
    const store = new DynamoRateLimitStore({ send } as never, 'postos-rate-limits');
    return { store, send };
  }

  it('increments atomically and puts the window id in the partition key', async () => {
    const { store, send } = build({ hits: 4 });

    const hit = await store.hit('user-a:Route', WINDOW_SECONDS);

    expect(hit.count).toBe(4);

    const input = send.mock.calls[0][0].input;
    expect(input.TableName).toBe('postos-rate-limits');
    // ADD rather than a read-then-write, so concurrent containers cannot lose a count.
    expect(input.UpdateExpression).toContain('ADD #hits :one');

    const key = input.Key as { pk: string };
    const expectedWindow = windowStartSeconds(Date.now(), WINDOW_SECONDS);
    expect(key.pk).toBe(`user-a:Route#${expectedWindow}`);
  });

  it('writes the TTL in epoch seconds, past the window end', async () => {
    const { store, send } = build({ hits: 1 });

    const hit = await store.hit('user-a:Route', WINDOW_SECONDS);

    const input = send.mock.calls[0][0].input;
    const values = input.ExpressionAttributeValues as Record<string, number>;

    // Seconds, not milliseconds — DynamoDB ignores a TTL it cannot read as an
    // epoch second, and the row would never be reclaimed.
    expect(values[':expiresAt']).toBeGreaterThanOrEqual(hit.resetAt / 1000);
    expect(values[':expiresAt']).toBeLessThan(hit.resetAt);
  });

  it('treats an unreadable counter as a first request rather than throwing', async () => {
    const { store } = build(undefined);

    await expect(store.hit('user-a:Route', WINDOW_SECONDS)).resolves.toMatchObject({
      count: 1,
    });
  });
});

describe('RateLimitGuard', () => {
  it('allows a request under the limit and publishes the budget headers', async () => {
    const guard = buildGuard(new MemoryRateLimitStore());
    const { context, headers } = buildContext({ user: { userId: 'user-a' } });

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(headers['x-ratelimit-limit']).toBe(String(LIMIT));
    expect(headers['x-ratelimit-remaining']).toBe(String(LIMIT - 1));
    expect(Number(headers['x-ratelimit-reset'])).toBeGreaterThan(0);
  });

  it('rejects with 429 and a retry hint once the limit is exceeded', async () => {
    const guard = buildGuard(new MemoryRateLimitStore());
    const request = { user: { userId: 'user-a' } };

    for (let i = 0; i < LIMIT; i++) {
      await guard.canActivate(buildContext(request).context);
    }

    const { context, headers } = buildContext(request);
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(HttpException);
    expect(headers['retry-after']).toBeDefined();
    expect(headers['x-ratelimit-remaining']).toBe('0');
  });

  it('counts each caller separately, so one tenant cannot exhaust another', async () => {
    const guard = buildGuard(new MemoryRateLimitStore());

    for (let i = 0; i < LIMIT; i++) {
      await guard.canActivate(buildContext({ user: { userId: 'noisy' } }).context);
    }

    await expect(
      guard.canActivate(buildContext({ user: { userId: 'quiet' } }).context),
    ).resolves.toBe(true);
  });

  it('falls back to the client IP when there is no authenticated user', async () => {
    const store = new MemoryRateLimitStore();
    const guard = buildGuard(store);
    const hit = jest.spyOn(store, 'hit');

    await guard.canActivate(buildContext({ ip: '203.0.113.7' }).context);

    expect(hit.mock.calls[0][0]).toContain('203.0.113.7');
    store.onModuleDestroy();
  });

  it('skips counting entirely for a @SkipRateLimit handler', async () => {
    const store = new MemoryRateLimitStore();
    const hit = jest.spyOn(store, 'hit');
    const guard = buildGuard(store, { [RATE_LIMIT_SKIP_KEY]: true });

    await expect(
      guard.canActivate(buildContext({ user: { userId: 'user-a' } }).context),
    ).resolves.toBe(true);
    expect(hit).not.toHaveBeenCalled();

    store.onModuleDestroy();
  });

  it('honours a per-route limit over the global default', async () => {
    const guard = buildGuard(new MemoryRateLimitStore(), {
      [RATE_LIMIT_KEY]: { limit: 1, windowSeconds: WINDOW_SECONDS },
    });
    const request = { user: { userId: 'user-a' } };

    await expect(guard.canActivate(buildContext(request).context)).resolves.toBe(true);
    await expect(
      guard.canActivate(buildContext(request).context),
    ).rejects.toBeInstanceOf(HttpException);
  });

  it('fails open when the store is unreachable', async () => {
    const broken: RateLimitStore = {
      hit: () => Promise.reject(new Error('DynamoDB unreachable')),
    };
    const guard = buildGuard(broken);

    // A throttle that cannot count must not become an outage.
    await expect(
      guard.canActivate(buildContext({ user: { userId: 'user-a' } }).context),
    ).resolves.toBe(true);
  });

  it('ignores non-HTTP contexts', async () => {
    const store = new MemoryRateLimitStore();
    const hit = jest.spyOn(store, 'hit');
    const guard = buildGuard(store);

    const rpcContext = { getType: () => 'rpc' } as unknown as ExecutionContext;

    await expect(guard.canActivate(rpcContext)).resolves.toBe(true);
    expect(hit).not.toHaveBeenCalled();

    store.onModuleDestroy();
  });
});
