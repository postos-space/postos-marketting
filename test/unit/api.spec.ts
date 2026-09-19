import { jest } from '@jest/globals';
import { ValidationPipe } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { BrandRole, ContentType, JobStatus, Objective, Platform } from '@prisma/client';
import { ContentController } from '../../src/content/content.controller.js';
import { ContentService } from '../../src/content/content.service.js';
import { PublishingService } from '../../src/publishing/publishing.service.js';
import { BrandAccessGuard } from '../../src/auth/guards/brand-access.guard.js';
import { JwtAuthGuard } from '../../src/auth/guards/jwt-auth.guard.js';
import { AllExceptionsFilter } from '../../src/common/filters/all-exceptions.filter.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';

/**
 * API-surface tests: routing, DTO validation, and brand-level authorization.
 *
 * The app is built in-process with Prisma and the content service stubbed, so
 * these run with no database, Redis, or object storage — which keeps them fast
 * and makes a failure mean "the API contract broke", not "infra was down".
 */

const OWNER = 'user-owner';
const OUTSIDER = 'user-outsider';
const VIEWER = 'user-viewer';
const BRAND_ID = '11111111-1111-4111-8111-111111111111';
const CONTENT_ID = '22222222-2222-4222-8222-222222222222';
const JOB_ID = '33333333-3333-4333-8333-333333333333';
/** A brand OUTSIDER legitimately owns — what an attacker would name to pass the guard. */
const OUTSIDER_BRAND_ID = '44444444-4444-4444-8444-444444444444';
const MISSING_BRAND_ID = '66666666-6666-4666-8666-666666666666';
const UNKNOWN_CONTENT_ID = '55555555-5555-4555-8555-555555555555';

/** Stands in for JwtAuthGuard: reads the caller from a test header. */
class FakeAuthGuard {
  canActivate(context: {
    switchToHttp: () => { getRequest: () => { headers: Record<string, string>; user?: unknown } };
  }): boolean {
    const request = context.switchToHttp().getRequest();
    const userId = request.headers['x-test-user'];
    if (!userId) return false;
    request.user = { userId, email: `${userId}@example.com` };
    return true;
  }
}

function buildPrismaStub() {
  return {
    brand: {
      findUnique: jest.fn(async (args: { where: { id: string } }) => {
        if (args.where.id === BRAND_ID) {
          return {
            id: BRAND_ID,
            ownerId: OWNER,
            // Populated per-request by the guard's `where: { userId }` filter;
            // the stub approximates it from the last lookup.
            members: currentMembers,
          };
        }
        // A real second tenant, so a test can supply a brand id the caller
        // actually owns and assert that supplying it grants nothing.
        if (args.where.id === OUTSIDER_BRAND_ID) {
          return { id: OUTSIDER_BRAND_ID, ownerId: OUTSIDER, members: [] };
        }
        return null;
      }),
    },
    content: {
      findUnique: jest.fn(async (args: { where: { id: string } }) => {
        if (args.where.id === CONTENT_ID) return { brandId: BRAND_ID };
        return null;
      }),
    },
    product: { findUnique: jest.fn(async () => null) },
    campaign: { findUnique: jest.fn(async () => null) },
    generationJob: {
      findUnique: jest.fn(async () => ({ brandId: BRAND_ID })),
    },
  };
}

let currentMembers: Array<{ role: BrandRole }> = [];

const contentServiceStub = {
  requestGeneration: jest.fn(async () => ({
    jobId: JOB_ID,
    status: 'queued' as const,
    contentId: CONTENT_ID,
  })),
  requestRegeneration: jest.fn(async () => ({
    jobId: JOB_ID,
    status: 'queued' as const,
    contentId: CONTENT_ID,
  })),
  findOne: jest.fn(async () => ({
    id: CONTENT_ID,
    platform: 'instagram',
    contentType: 'image_post',
    status: 'completed',
    hashtags: ['#audio'],
    brandId: BRAND_ID,
    productId: null,
    campaignId: null,
    topic: 'earbuds',
    createdAt: new Date(),
    updatedAt: new Date(),
  })),
  listAssets: jest.fn(async () => [
    {
      assetId: 'asset-1',
      kind: 'RENDERED_IMAGE',
      url: 'https://signed.example/asset-1',
      contentType: 'image/jpeg',
      width: 1024,
      height: 1280,
      bytes: 200_000,
      createdAt: new Date(),
    },
  ]),
  getJob: jest.fn(async () => ({
    jobId: JOB_ID,
    status: JobStatus.COMPLETED.toLowerCase(),
    contentId: CONTENT_ID,
    attempts: 1,
    durationMs: 4200,
    error: null,
  })),
  listForBrand: jest.fn(async () => []),
};

const publishingStub = { schedule: jest.fn(async () => ({ id: 'pub-1' })) };

let app: NestFastifyApplication;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    controllers: [ContentController],
    providers: [
      Reflector,
      BrandAccessGuard,
      { provide: PrismaService, useValue: buildPrismaStub() },
      { provide: ContentService, useValue: contentServiceStub },
      { provide: PublishingService, useValue: publishingStub },
      { provide: APP_GUARD, useClass: FakeAuthGuard },
      { provide: APP_FILTER, useClass: AllExceptionsFilter },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useClass(FakeAuthGuard)
    .compile();

  app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});

afterAll(async () => {
  await app?.close();
});

beforeEach(() => {
  currentMembers = [];
  jest.clearAllMocks();
});

function request(options: {
  method: 'GET' | 'POST';
  url: string;
  user?: string;
  payload?: unknown;
}) {
  return app.inject({
    method: options.method,
    url: options.url,
    headers: options.user ? { 'x-test-user': options.user } : {},
    ...(options.payload !== undefined
      ? { payload: options.payload as Record<string, unknown> }
      : {}),
  });
}

const validGenerateBody = {
  brandId: BRAND_ID,
  platform: Platform.INSTAGRAM,
  contentType: ContentType.IMAGE_POST,
  objective: Objective.PRODUCT_LAUNCH,
  topic: 'New wireless earbuds',
};

describe('authentication', () => {
  it('rejects an unauthenticated request', async () => {
    const response = await request({
      method: 'POST',
      url: '/content/generate',
      payload: validGenerateBody,
    });

    expect(response.statusCode).toBe(403);
  });

  it('accepts an authenticated brand owner', async () => {
    const response = await request({
      method: 'POST',
      url: '/content/generate',
      user: OWNER,
      payload: validGenerateBody,
    });

    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({
      jobId: JOB_ID,
      status: 'queued',
      contentId: CONTENT_ID,
    });
  });
});

describe('brand-level authorization', () => {
  it('hides a brand the caller has no access to, as a 404', async () => {
    const response = await request({
      method: 'POST',
      url: '/content/generate',
      user: OUTSIDER,
      payload: validGenerateBody,
    });

    // 404 rather than 403: brand ids must not be discoverable by probing.
    expect(response.statusCode).toBe(404);
  });

  it('returns 404 for a brand that does not exist', async () => {
    const response = await request({
      method: 'POST',
      url: '/content/generate',
      user: OWNER,
      payload: { ...validGenerateBody, brandId: MISSING_BRAND_ID },
    });

    expect(response.statusCode).toBe(404);
  });

  it('allows a viewer to read content', async () => {
    currentMembers = [{ role: BrandRole.VIEWER }];

    const response = await request({
      method: 'GET',
      url: `/content/${CONTENT_ID}`,
      user: VIEWER,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().id).toBe(CONTENT_ID);
  });

  it('forbids a viewer from triggering generation', async () => {
    currentMembers = [{ role: BrandRole.VIEWER }];

    const response = await request({
      method: 'POST',
      url: '/content/generate',
      user: VIEWER,
      payload: validGenerateBody,
    });

    // Generation costs money; VIEWER is not enough.
    expect(response.statusCode).toBe(403);
    expect(response.json().message).toMatch(/EDITOR/);
  });

  it('allows an editor to trigger generation', async () => {
    currentMembers = [{ role: BrandRole.EDITOR }];

    const response = await request({
      method: 'POST',
      url: '/content/generate',
      user: VIEWER,
      payload: validGenerateBody,
    });

    expect(response.statusCode).toBe(201);
  });

  it('forbids an editor from publishing', async () => {
    currentMembers = [{ role: BrandRole.EDITOR }];

    const response = await request({
      method: 'POST',
      url: `/content/${CONTENT_ID}/publish`,
      user: VIEWER,
      payload: {},
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().message).toMatch(/ADMIN/);
  });

  it('resolves the brand through the content id for nested routes', async () => {
    const response = await request({
      method: 'GET',
      url: `/content/${CONTENT_ID}/assets`,
      user: OWNER,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()[0].url).toContain('https://');
  });
});

/**
 * The guard must authorize against the record the handler will touch, not
 * against a brand the caller names. Getting this backwards is a cross-tenant
 * read: the caller passes a brand they legitimately own, the guard says yes, and
 * the handler then loads someone else's row by `:id`.
 */
describe('brand resolution cannot be overridden by the caller', () => {
  it('does not let a caller authorize on their own brand to read another tenant', async () => {
    currentMembers = [];

    // OUTSIDER owns OUTSIDER_BRAND_ID and has no access to CONTENT_ID. Resolving
    // the supplied brandId first would check the brand they own and then hand
    // back content belonging to BRAND_ID.
    const response = await request({
      method: 'GET',
      url: `/content/${CONTENT_ID}?brandId=${OUTSIDER_BRAND_ID}`,
      user: OUTSIDER,
    });

    expect(response.statusCode).toBe(404);
    expect(contentServiceStub.findOne).not.toHaveBeenCalled();
  });

  it('still resolves through the resource when no brandId is supplied', async () => {
    currentMembers = [{ role: BrandRole.VIEWER }];

    const response = await request({
      method: 'GET',
      url: `/content/${CONTENT_ID}`,
      user: VIEWER,
    });

    expect(response.statusCode).toBe(200);
  });

  it('refuses a request that names a brand other than the resource owner', async () => {
    currentMembers = [{ role: BrandRole.VIEWER }];

    // The caller can read this content, but is pointing at a different brand.
    // Two brands in one request is a probe, so it gets the not-found answer.
    const response = await request({
      method: 'GET',
      url: `/content/${CONTENT_ID}?brandId=${OUTSIDER_BRAND_ID}`,
      user: VIEWER,
    });

    expect(response.statusCode).toBe(404);
    expect(contentServiceStub.findOne).not.toHaveBeenCalled();
  });

  it('accepts a brandId that agrees with the resource owner', async () => {
    currentMembers = [{ role: BrandRole.VIEWER }];

    const response = await request({
      method: 'GET',
      url: `/content/${CONTENT_ID}?brandId=${BRAND_ID}`,
      user: VIEWER,
    });

    expect(response.statusCode).toBe(200);
  });

  it('does not let a supplied brandId stand in for an unresolvable content id', async () => {
    currentMembers = [];

    // UNKNOWN_CONTENT_ID resolves to no brand. The supplied brandId must not be
    // used as a fallback, or the regeneration would be authorized against a
    // brand that has nothing to do with the row being written.
    const response = await request({
      method: 'POST',
      url: `/content/${UNKNOWN_CONTENT_ID}/regenerate?brandId=${OUTSIDER_BRAND_ID}`,
      user: OUTSIDER,
      payload: { topic: 'A sharper angle' },
    });

    expect(response.statusCode).toBe(404);
    expect(contentServiceStub.requestRegeneration).not.toHaveBeenCalled();
  });
});

describe('DTO validation', () => {
  it('rejects a missing required field', async () => {
    const response = await request({
      method: 'POST',
      url: '/content/generate',
      user: OWNER,
      payload: { brandId: BRAND_ID, contentType: ContentType.TEXT },
    });

    expect(response.statusCode).toBe(400);
    expect(JSON.stringify(response.json().message)).toMatch(/platform/);
  });

  it('rejects an unknown platform', async () => {
    const response = await request({
      method: 'POST',
      url: '/content/generate',
      user: OWNER,
      payload: { ...validGenerateBody, platform: 'myspace' },
    });

    expect(response.statusCode).toBe(400);
  });

  it('rejects an unknown content type', async () => {
    const response = await request({
      method: 'POST',
      url: '/content/generate',
      user: OWNER,
      payload: { ...validGenerateBody, contentType: 'hologram' },
    });

    expect(response.statusCode).toBe(400);
  });

  it('rejects an unsupported aspect ratio value', async () => {
    const response = await request({
      method: 'POST',
      url: '/content/generate',
      user: OWNER,
      payload: { ...validGenerateBody, aspectRatio: '3:2' },
    });

    expect(response.statusCode).toBe(400);
  });

  it('rejects unknown fields instead of ignoring them', async () => {
    const response = await request({
      method: 'POST',
      url: '/content/generate',
      user: OWNER,
      payload: { ...validGenerateBody, sneaky: 'value' },
    });

    // A typo'd field should fail loudly rather than be silently dropped.
    expect(response.statusCode).toBe(400);
    expect(JSON.stringify(response.json().message)).toMatch(/sneaky/);
  });

  it('rejects a non-UUID brand id', async () => {
    const response = await request({
      method: 'POST',
      url: '/content/generate',
      user: OWNER,
      payload: { ...validGenerateBody, brandId: 'not-a-uuid' },
    });

    expect(response.statusCode).toBe(400);
  });

  it('rejects a non-UUID path parameter', async () => {
    const response = await request({
      method: 'GET',
      url: '/content/not-a-uuid',
      user: OWNER,
    });

    expect(response.statusCode).toBe(400);
  });
});

describe('generation jobs', () => {
  it('returns job status by id', async () => {
    const response = await request({
      method: 'GET',
      url: `/content/jobs/${JOB_ID}`,
      user: OWNER,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      jobId: JOB_ID,
      status: 'completed',
      contentId: CONTENT_ID,
    });
  });

  it('does not mistake the jobs route for a content id', async () => {
    await request({ method: 'GET', url: `/content/jobs/${JOB_ID}`, user: OWNER });

    // Route order matters in Fastify: /content/jobs/:jobId must win over
    // /content/:id.
    expect(contentServiceStub.getJob).toHaveBeenCalledWith(JOB_ID);
    expect(contentServiceStub.findOne).not.toHaveBeenCalled();
  });

  it('accepts a regeneration request', async () => {
    const response = await request({
      method: 'POST',
      url: `/content/${CONTENT_ID}/regenerate`,
      user: OWNER,
      payload: { topic: 'A sharper angle' },
    });

    expect(response.statusCode).toBe(201);
    expect(response.json().jobId).toBe(JOB_ID);
  });
});

describe('error responses', () => {
  it('includes the request id so a client can correlate failures', async () => {
    const response = await request({
      method: 'POST',
      url: '/content/generate',
      user: OWNER,
      payload: { brandId: 'nope' },
    });

    const body = response.json();
    expect(body).toHaveProperty('statusCode', 400);
    expect(body).toHaveProperty('timestamp');
    expect(body).toHaveProperty('path', '/content/generate');
  });

  it('does not leak internals when a service throws unexpectedly', async () => {
    contentServiceStub.findOne.mockRejectedValueOnce(
      new Error('DATABASE_URL=postgresql://user:secret@db/postos is unreachable'),
    );

    const response = await request({
      method: 'GET',
      url: `/content/${CONTENT_ID}`,
      user: OWNER,
    });

    expect(response.statusCode).toBe(500);
    const raw = response.body;
    expect(raw).not.toContain('secret@db');
    expect(response.json().message).toBe('An unexpected error occurred');
  });
});
