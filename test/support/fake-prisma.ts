import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { Clock } from '../../src/common/clock/clock.js';

/**
 * An in-memory stand-in for the slice of Prisma the marketing loop uses, so
 * job tests exercise real status transitions, unique keys and outbox writes
 * without a database. It is deliberately small: where a query shape is not
 * supported it throws, rather than silently matching everything.
 */

type Row = Record<string, any>;

interface Relation {
  model: string;
  localKey: string;
  foreignKey: string;
  many: boolean;
}

const RELATIONS: Record<string, Record<string, Relation>> = {
  brand: {
    guidelines: { model: 'brandGuideline', localKey: 'id', foreignKey: 'brandId', many: true },
    competitorHandles: { model: 'competitorHandle', localKey: 'id', foreignKey: 'brandId', many: true },
    seedHashtags: { model: 'seedHashtag', localKey: 'id', foreignKey: 'brandId', many: true },
    members: { model: 'brandMember', localKey: 'id', foreignKey: 'brandId', many: true },
  },
  batchPlan: {
    briefs: { model: 'postBrief', localKey: 'id', foreignKey: 'batchPlanId', many: true },
  },
  handoffOutbox: {
    brief: { model: 'postBrief', localKey: 'briefId', foreignKey: 'id', many: false },
  },
};

/** Columns that are unique, per model; composite keys are arrays. */
const UNIQUE: Record<string, Array<string | string[]>> = {
  analyzedPost: ['postosVariantId'],
  handoffOutbox: ['briefId'],
  batchPlan: ['requestKey'],
  postBrief: ['contentId'],
  hashtagBudgetUse: ['tag'],
  competitorHandle: [['brandId', 'username']],
  seedHashtag: [['brandId', 'tag']],
  marketingSystemState: ['key'],
  tagCache: [['brandId', 'mediaId', 'pillarSetVersion']],
  suggestedCompetitor: [['brandId', 'username']],
  ownPostSnapshot: ['postosVariantId'],
  brand: ['slug'],
};

const DEFAULTS: Record<string, () => Row> = {
  brand: () => ({
    hashtagSearchEnabled: false,
    postosWorkspaceId: null,
    postosClientId: null,
    currentPillarSet: [],
    pillarSetVersion: 1,
    valueProps: [],
    keywords: [],
    bannedWords: [],
    bannedTopics: [],
    primaryColor: '#111111',
    secondaryColor: '#FFFFFF',
    accentColor: '#FF4D2E',
    fontFamily: 'Inter',
    logoAssetKey: null,
    voice: null,
    tone: null,
    targetAudience: null,
    description: null,
    industry: null,
    website: null,
  }),
  postBrief: () => ({
    batchPlanId: null,
    imageSource: 'GENERATE',
    userImageKey: null,
    draft: null,
    status: 'PLANNED',
    revisionsUsed: 0,
    revisionReason: null,
    dropReason: null,
    driverIds: [],
    signalIds: [],
    attribution: [],
    imageKey: null,
    postosMediaId: null,
    postosMediaKey: null,
    postosPostId: null,
    brandCheck: 'PENDING',
    originality: 'PENDING',
    contentId: null,
    sourceAnalyzedPostId: null,
    conversationId: null,
    handedOffAt: null,
  }),
  analyzedPost: () => ({ status: 'QUEUED', briefId: null, platform: null }),
  batchPlan: () => ({
    status: 'AWAITING_APPROVAL',
    stage1: {},
    degraded: [],
    rejectCount: 0,
    feedback: null,
    previousPlanId: null,
    requestKey: null,
    approvedAt: null,
    deliveryReportedAt: null,
    conversationId: null,
    requestedById: null,
  }),
  handoffOutbox: () => ({ sentAt: null }),
  trendSignal: () => ({
    selected: false,
    minhash: [],
    labels: {},
    competitorHandleId: null,
    mediaProductType: null,
    viewCount: null,
    viewRate: null,
    relevance: null,
    relevanceUnknown: false,
  }),
  memory: () => ({ tags: [], importance: 0.5, metadata: {}, platform: null, contentId: null, expiresAt: null }),
  content: () => ({ productId: null, campaignId: null, conversationId: null, hashtags: [], error: null }),
  conversation: () => ({ deletedAt: null, title: null }),
  agentRun: () => ({ output: null, error: null, inputTokens: null, outputTokens: null, completedAt: null }),
  competitorHandle: () => ({ followersCount: null, source: 'MANUAL' }),
  hashtagBudgetUse: () => ({ hashtagId: null }),
  tagCache: () => ({ relevanceUnknown: false }),
  suggestedCompetitor: () => ({ status: 'QUEUED', mentionCount: 0, distinctCompetitors: 0, recheckAfter: null }),
  competitorMediaSnapshot: () => ({ viewCount: null }),
  ownPostSnapshot: () => ({ views: null }),
  generatedAsset: () => ({ metadata: {}, publicUrl: null, creativeId: null, contentId: null }),
};

function isPlainObject(value: unknown): value is Row {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !Buffer.isBuffer(value)
  );
}

function isDbNull(value: unknown): boolean {
  return value === Prisma.DbNull || value === Prisma.JsonNull;
}

function same(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (isDbNull(b)) return a === null || a === undefined;
  return a === b;
}

function compare(a: unknown, b: unknown): number {
  const left = a instanceof Date ? a.getTime() : (a as number | string);
  const right = b instanceof Date ? b.getTime() : (b as number | string);
  if (left === right) return 0;
  if (left === null || left === undefined) return -1;
  if (right === null || right === undefined) return 1;
  return left < right ? -1 : 1;
}

const OPERATORS = new Set([
  'equals', 'in', 'notIn', 'not', 'gt', 'gte', 'lt', 'lte', 'has', 'hasSome', 'contains', 'startsWith', 'path',
]);

function matchField(value: unknown, condition: unknown): boolean {
  if (!isPlainObject(condition)) return same(value, condition);
  const keys = Object.keys(condition);
  if (!keys.every((key) => OPERATORS.has(key))) {
    throw new Error(`FakePrisma: unsupported filter ${JSON.stringify(condition)}`);
  }
  if ('path' in condition) {
    let current: unknown = value;
    for (const segment of condition.path as string[]) current = (current as Row | undefined)?.[segment];
    return 'equals' in condition ? same(current, condition.equals) : current !== undefined;
  }
  for (const [operator, operand] of Object.entries(condition)) {
    switch (operator) {
      case 'equals':
        if (!same(value, operand)) return false;
        break;
      case 'in':
        if (!(operand as unknown[]).some((candidate) => same(value, candidate))) return false;
        break;
      case 'notIn':
        if ((operand as unknown[]).some((candidate) => same(value, candidate))) return false;
        break;
      case 'not':
        if (isPlainObject(operand) ? matchField(value, operand) : same(value, operand)) return false;
        break;
      case 'gt':
        if (value === null || value === undefined || compare(value, operand) <= 0) return false;
        break;
      case 'gte':
        if (value === null || value === undefined || compare(value, operand) < 0) return false;
        break;
      case 'lt':
        if (value === null || value === undefined || compare(value, operand) >= 0) return false;
        break;
      case 'lte':
        if (value === null || value === undefined || compare(value, operand) > 0) return false;
        break;
      case 'has':
        if (!Array.isArray(value) || !value.includes(operand)) return false;
        break;
      case 'hasSome':
        if (!Array.isArray(value) || !(operand as unknown[]).some((item) => value.includes(item))) return false;
        break;
      case 'contains':
        if (typeof value !== 'string' || !value.includes(operand as string)) return false;
        break;
      case 'startsWith':
        if (typeof value !== 'string' || !value.startsWith(operand as string)) return false;
        break;
    }
  }
  return true;
}

export class FakePrismaError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PrismaClientKnownRequestError';
  }
}

export class FakePrisma {
  readonly tables: Record<string, Row[]> = {};
  /** Every model method call, for assertions about what ran inside a transaction. */
  readonly log: Array<{ model: string; method: string; inTransaction: boolean }> = [];
  private transactionDepth = 0;

  constructor(private readonly clock: Clock) {
    return new Proxy(this, {
      get: (target, property, receiver) => {
        if (typeof property === 'string' && !(property in target)) {
          return target.model(property);
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
  }

  table(model: string): Row[] {
    return (this.tables[model] ??= []);
  }

  /** Seed a row with defaults applied. Typed loosely: tests treat it as the model row. */
  insert(model: string, data: Row): any {
    return this.createRow(model, data);
  }

  async $transaction<T>(fn: ((tx: this) => Promise<T>) | Array<Promise<unknown>>): Promise<T> {
    if (Array.isArray(fn)) return Promise.all(fn) as unknown as T;
    this.transactionDepth++;
    try {
      return await fn(this);
    } finally {
      this.transactionDepth--;
    }
  }

  async $executeRaw(): Promise<number> {
    return 1;
  }

  async $queryRaw(): Promise<unknown[]> {
    return [];
  }

  async $connect(): Promise<void> {}
  async $disconnect(): Promise<void> {}
  $on(): void {}

  private model(name: string) {
    const call = <T>(method: string, fn: () => T): T => {
      this.log.push({ model: name, method, inTransaction: this.transactionDepth > 0 });
      return fn();
    };
    return {
      findUnique: async (args: Row) => call('findUnique', () => this.project(name, this.find(name, args.where)[0], args)),
      findUniqueOrThrow: async (args: Row) =>
        call('findUniqueOrThrow', () => {
          const row = this.find(name, args.where)[0];
          if (!row) throw new FakePrismaError('P2025', `${name} not found`);
          return this.project(name, row, args);
        }),
      findFirst: async (args: Row = {}) => call('findFirst', () => this.project(name, this.query(name, args)[0], args)),
      findFirstOrThrow: async (args: Row = {}) =>
        call('findFirstOrThrow', () => {
          const row = this.query(name, args)[0];
          if (!row) throw new FakePrismaError('P2025', `${name} not found`);
          return this.project(name, row, args);
        }),
      findMany: async (args: Row = {}) =>
        call('findMany', () => this.query(name, args).map((row) => this.project(name, row, args))),
      count: async (args: Row = {}) => call('count', () => this.query(name, args).length),
      create: async (args: Row) => call('create', () => this.project(name, this.createRow(name, args.data), args)),
      createMany: async (args: Row) =>
        call('createMany', () => {
          let count = 0;
          for (const data of args.data as Row[]) {
            try {
              this.createRow(name, data);
              count++;
            } catch (error) {
              if (!(args.skipDuplicates && error instanceof FakePrismaError && error.code === 'P2002')) throw error;
            }
          }
          return { count };
        }),
      update: async (args: Row) =>
        call('update', () => {
          const row = this.find(name, args.where)[0];
          if (!row) throw new FakePrismaError('P2025', `${name} to update not found`);
          this.apply(name, row, args.data);
          return this.project(name, row, args);
        }),
      updateMany: async (args: Row) =>
        call('updateMany', () => {
          const rows = this.find(name, args.where ?? {});
          for (const row of rows) this.apply(name, row, args.data);
          return { count: rows.length };
        }),
      upsert: async (args: Row) =>
        call('upsert', () => {
          const row = this.find(name, args.where)[0];
          if (row) {
            this.apply(name, row, args.update);
            return this.project(name, row, args);
          }
          return this.project(name, this.createRow(name, args.create), args);
        }),
      delete: async (args: Row) =>
        call('delete', () => {
          const row = this.find(name, args.where)[0];
          if (!row) throw new FakePrismaError('P2025', `${name} to delete not found`);
          this.tables[name] = this.table(name).filter((candidate) => candidate !== row);
          return row;
        }),
      deleteMany: async (args: Row = {}) =>
        call('deleteMany', () => {
          const rows = new Set(this.find(name, args.where ?? {}));
          this.tables[name] = this.table(name).filter((candidate) => !rows.has(candidate));
          return { count: rows.size };
        }),
      groupBy: async () => call('groupBy', () => []),
    };
  }

  private find(model: string, where: Row = {}): Row[] {
    return this.table(model).filter((row) => this.matches(model, row, where));
  }

  private matches(model: string, row: Row, where: Row): boolean {
    for (const [key, condition] of Object.entries(where)) {
      if (condition === undefined) continue;
      if (key === 'AND') {
        if (!(condition as Row[]).every((part) => this.matches(model, row, part))) return false;
        continue;
      }
      if (key === 'OR') {
        if (!(condition as Row[]).some((part) => this.matches(model, row, part))) return false;
        continue;
      }
      if (key === 'NOT') {
        if (this.matches(model, row, condition as Row)) return false;
        continue;
      }
      // Compound unique selectors such as { brandId_username: { … } }.
      if (key.includes('_') && isPlainObject(condition) && !(key in row)) {
        if (!this.matches(model, row, condition)) return false;
        continue;
      }
      const relation = RELATIONS[model]?.[key];
      if (relation && isPlainObject(condition)) {
        const related = this.related(row, relation);
        const list = Array.isArray(related) ? related : related ? [related] : [];
        if ('some' in condition) {
          if (!list.some((item) => this.matches(relation.model, item, condition.some as Row))) return false;
        } else if (!list.some((item) => this.matches(relation.model, item, condition))) {
          return false;
        }
        continue;
      }
      if (!matchField(row[key], condition)) return false;
    }
    return true;
  }

  private query(model: string, args: Row): Row[] {
    let rows = this.find(model, args.where ?? {});
    const orderBy = args.orderBy ? (Array.isArray(args.orderBy) ? args.orderBy : [args.orderBy]) : [];
    if (orderBy.length) {
      rows = [...rows].sort((a, b) => {
        for (const order of orderBy as Row[]) {
          const [field, direction] = Object.entries(order)[0] as [string, 'asc' | 'desc'];
          const result = compare(a[field], b[field]);
          if (result !== 0) return direction === 'desc' ? -result : result;
        }
        return 0;
      });
    }
    if (typeof args.skip === 'number') rows = rows.slice(args.skip);
    if (typeof args.take === 'number') rows = rows.slice(0, args.take);
    return rows;
  }

  private related(row: Row, relation: Relation): Row[] | Row | null {
    const matches = this.table(relation.model).filter((candidate) =>
      same(candidate[relation.foreignKey], row[relation.localKey]),
    );
    return relation.many ? matches : (matches[0] ?? null);
  }

  private project(model: string, row: Row | undefined, args: Row): Row | null {
    if (!row) return null;
    const shape = (args.select ?? args.include) as Row | undefined;
    const base: Row = args.select ? {} : { ...row };
    if (!shape) return base;

    for (const [key, spec] of Object.entries(shape)) {
      if (!spec) continue;
      const relation = RELATIONS[model]?.[key];
      if (relation) {
        const related = this.related(row, relation);
        const nested = spec === true ? {} : (spec as Row);
        if (Array.isArray(related)) {
          base[key] = this.query(relation.model, { ...nested, where: { ...(nested.where ?? {}), [relation.foreignKey]: row[relation.localKey] } })
            .map((item) => this.project(relation.model, item, nested));
        } else {
          base[key] = related ? this.project(relation.model, related, nested) : null;
        }
        continue;
      }
      if (args.select) base[key] = row[key];
    }
    return base;
  }

  private createRow(model: string, data: Row): Row {
    const now = this.clock.now();
    const row: Row = {
      id: randomUUID(),
      createdAt: now,
      updatedAt: now,
      ...(DEFAULTS[model]?.() ?? {}),
      ...this.resolve(data),
    };
    for (const unique of UNIQUE[model] ?? []) {
      const keys = Array.isArray(unique) ? unique : [unique];
      if (keys.some((key) => row[key] === null || row[key] === undefined)) continue;
      if (this.table(model).some((existing) => keys.every((key) => same(existing[key], row[key])))) {
        throw new FakePrismaError('P2002', `Unique constraint failed on ${model}.${keys.join('+')}`);
      }
    }
    if (this.table(model).some((existing) => existing.id === row.id)) {
      throw new FakePrismaError('P2002', `Unique constraint failed on ${model}.id`);
    }
    this.table(model).push(row);
    return row;
  }

  private apply(model: string, row: Row, data: Row): void {
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      if (isPlainObject(value) && 'increment' in value) {
        row[key] = (row[key] ?? 0) + (value.increment as number);
      } else if (isPlainObject(value) && 'set' in value) {
        row[key] = value.set;
      } else {
        row[key] = isDbNull(value) ? null : value;
      }
    }
    if ('updatedAt' in row && !('updatedAt' in data)) row.updatedAt = this.clock.now();
  }

  private resolve(data: Row): Row {
    return Object.fromEntries(
      Object.entries(data).map(([key, value]) => [key, isDbNull(value) ? null : value]),
    );
  }
}
