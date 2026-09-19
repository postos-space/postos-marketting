import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';

/** Injection token — the guard depends on the interface, never on a driver. */
export const RATE_LIMIT_STORE = Symbol('RATE_LIMIT_STORE');

export interface RateLimitHit {
  /** Requests counted in the current window, including this one. */
  count: number;
  /** Epoch milliseconds at which the current window ends. */
  resetAt: number;
}

export interface RateLimitStore {
  hit(key: string, windowSeconds: number): Promise<RateLimitHit>;
}

/**
 * Windows are aligned to the epoch rather than started on a key's first request.
 *
 * This is what makes a shared store possible at all: every process computes the
 * same boundary for the same clock time, so two Lambda containers counting the
 * same user land in the same window instead of each opening its own.
 */
export function windowStartSeconds(nowMs: number, windowSeconds: number): number {
  return Math.floor(nowMs / 1000 / windowSeconds) * windowSeconds;
}

function windowFor(windowSeconds: number): { id: number; resetAt: number } {
  const id = windowStartSeconds(Date.now(), windowSeconds);
  return { id, resetAt: (id + windowSeconds) * 1000 };
}

/**
 * In-process counters. Correct for a single long-lived instance and for local
 * development; on Lambda each container would keep its own tally, which is why
 * the DynamoDB store exists.
 */
@Injectable()
export class MemoryRateLimitStore implements RateLimitStore, OnModuleDestroy {
  private readonly windows = new Map<string, RateLimitHit>();
  private readonly sweeper: NodeJS.Timeout;

  constructor() {
    // Expired windows are never read again; drop them so the map cannot grow
    // without bound under churny keys.
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.sweeper);
  }

  hit(key: string, windowSeconds: number): Promise<RateLimitHit> {
    const { id, resetAt } = windowFor(windowSeconds);
    const mapKey = `${key}#${id}`;

    const next: RateLimitHit = {
      count: (this.windows.get(mapKey)?.count ?? 0) + 1,
      resetAt,
    };
    this.windows.set(mapKey, next);

    return Promise.resolve(next);
  }

  private sweep(): void {
    const now = Date.now();
    for (const [mapKey, window] of this.windows) {
      if (window.resetAt <= now) this.windows.delete(mapKey);
    }
  }
}

/**
 * Counters shared across Lambda containers, in the always-free tier of DynamoDB.
 *
 * The window id is part of the partition key, so a window "resets" by nobody
 * writing to the old key again — there is no reset path to get wrong, and TTL
 * reclaims the rows. `ADD` is atomic server-side, so two containers hitting the
 * same key concurrently cannot lose a count the way read-then-write would.
 */
export class DynamoRateLimitStore implements RateLimitStore {
  private readonly logger = new Logger(DynamoRateLimitStore.name);

  /** Takes a document client rather than building one, so it can be faked in tests. */
  constructor(
    private readonly documents: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  async hit(key: string, windowSeconds: number): Promise<RateLimitHit> {
    const { id, resetAt } = windowFor(windowSeconds);

    const result = await this.documents.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { pk: `${key}#${id}` },
        UpdateExpression: 'SET #expiresAt = :expiresAt ADD #hits :one',
        ExpressionAttributeNames: { '#hits': 'hits', '#expiresAt': 'expiresAt' },
        ExpressionAttributeValues: {
          ':one': 1,
          // TTL is epoch *seconds*, with a grace period because DynamoDB deletes
          // expired items lazily — usually within 48 hours, not on the second.
          ':expiresAt': Math.ceil(resetAt / 1000) + 60,
        },
        ReturnValues: 'UPDATED_NEW',
      }),
    );

    const count = Number(result.Attributes?.hits ?? 1);
    if (!Number.isFinite(count)) {
      this.logger.warn(`Unreadable counter for ${key}; treating as first request`);
      return { count: 1, resetAt };
    }

    return { count, resetAt };
  }
}
