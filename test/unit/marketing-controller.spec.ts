import { jest } from '@jest/globals';
import { ConflictException, ValidationPipe } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { BrandRole } from '@prisma/client';
import { BrandAccessGuard } from '../../src/auth/guards/brand-access.guard.js';
import { JwtAuthGuard } from '../../src/auth/guards/jwt-auth.guard.js';
import { AllExceptionsFilter } from '../../src/common/filters/all-exceptions.filter.js';
import { BriefImageUploadService } from '../../src/marketing-loop/image/brief-image-upload.service.js';
import { MarketingController } from '../../src/marketing-loop/marketing.controller.js';
import { BatchPlanService } from '../../src/marketing-loop/services/batch-plan.service.js';
import { MarketingBrandService } from '../../src/marketing-loop/services/marketing-brand.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';

/** Routing, DTO validation and brand roles for the marketing settings API. */

const OWNER = 'user-owner';
const EDITOR = 'user-editor';
const OUTSIDER = 'user-outsider';
const BRAND_ID = '11111111-1111-4111-8111-111111111111';
const BRIEF_ID = '22222222-2222-4222-8222-222222222222';
// post-agent hands out uuid(7) ids.
const POSTOS_WORKSPACE_ID = '0199b3c4-5d6e-7f80-9a1b-2c3d4e5f6a7b';
const POSTOS_CLIENT_ID = '0199b3c4-5d6e-7f80-9a1b-2c3d4e5f6a7c';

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

const brands = {
  settings: jest.fn(async () => ({ brandId: BRAND_ID, pillars: [] })),
  update: jest.fn(async () => ({ brandId: BRAND_ID })),
  addCompetitor: jest.fn(async () => ({ username: 'rival' })),
  removeCompetitor: jest.fn(async () => undefined),
  addSeedHashtag: jest.fn(async () => ({ tag: 'coffee' })),
  removeSeedHashtag: jest.fn(async () => undefined),
};
const uploads = {
  createUpload: jest.fn(async () => ({ uploadUrl: 'https://storage.test/put', key: 'k' })),
  complete: jest.fn(async () => ({ briefId: BRIEF_ID })),
};
const plans = { open: jest.fn(async () => null) };

let app: NestFastifyApplication;

beforeAll(async () => {
  const prisma = {
    brand: {
      findUnique: jest.fn(async (args: { where: { id: string } }) =>
        args.where.id === BRAND_ID
          ? {
              id: BRAND_ID,
              ownerId: OWNER,
              members: currentUser === EDITOR ? [{ role: BrandRole.EDITOR }] : [],
            }
          : null,
      ),
    },
  };
  const moduleRef = await Test.createTestingModule({
    controllers: [MarketingController],
    providers: [
      Reflector,
      BrandAccessGuard,
      { provide: PrismaService, useValue: prisma },
      { provide: MarketingBrandService, useValue: brands },
      { provide: BatchPlanService, useValue: plans },
      { provide: BriefImageUploadService, useValue: uploads },
      { provide: APP_GUARD, useClass: FakeAuthGuard },
      { provide: APP_FILTER, useClass: AllExceptionsFilter },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useClass(FakeAuthGuard)
    .compile();

  app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});

afterAll(async () => {
  await app?.close();
});

let currentUser = OWNER;

function call(method: 'GET' | 'PATCH' | 'POST' | 'DELETE', url: string, user: string, payload?: unknown) {
  currentUser = user;
  return app.inject({
    method,
    url,
    headers: { 'x-test-user': user },
    ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
  });
}

describe('MarketingController', () => {
  it('lets the owner link the brand and set pillars, refusing unknown fields', async () => {
    const ok = await call('PATCH', `/brands/${BRAND_ID}/marketing`, OWNER, {
      postosWorkspaceId: POSTOS_WORKSPACE_ID,
      postosClientId: POSTOS_CLIENT_ID,
      pillars: ['tips', 'stories'],
    });
    expect(ok.statusCode).toBe(200);
    expect(brands.update).toHaveBeenCalledWith(BRAND_ID, {
      postosWorkspaceId: POSTOS_WORKSPACE_ID,
      postosClientId: POSTOS_CLIENT_ID,
      pillars: ['tips', 'stories'],
    });

    const unknown = await call('PATCH', `/brands/${BRAND_ID}/marketing`, OWNER, { apiKey: 'pk_x' });
    expect(unknown.statusCode).toBe(400);
  });

  it('takes post-agent ids only as UUIDs (anything else would be post-agent’s 500), and an empty string to unlink', async () => {
    brands.update.mockClear();
    for (const link of [
      { postosWorkspaceId: 'ws-1', postosClientId: POSTOS_CLIENT_ID },
      { postosWorkspaceId: POSTOS_WORKSPACE_ID, postosClientId: 'client-1' },
    ]) {
      const refused = await call('PATCH', `/brands/${BRAND_ID}/marketing`, OWNER, link);
      expect(refused.statusCode).toBe(400);
    }
    expect(brands.update).not.toHaveBeenCalled();

    const unlinked = await call('PATCH', `/brands/${BRAND_ID}/marketing`, OWNER, { postosWorkspaceId: '', postosClientId: '' });
    expect(unlinked.statusCode).toBe(200);
    expect(brands.update).toHaveBeenCalledWith(BRAND_ID, { postosWorkspaceId: '', postosClientId: '' });
  });

  it('turns Hashtag Search on or off with a boolean, and refuses anything else', async () => {
    brands.update.mockClear();
    const on = await call('PATCH', `/brands/${BRAND_ID}/marketing`, OWNER, { hashtagSearchEnabled: true });
    expect(on.statusCode).toBe(200);
    expect(brands.update).toHaveBeenCalledWith(BRAND_ID, { hashtagSearchEnabled: true });

    const refused = await call('PATCH', `/brands/${BRAND_ID}/marketing`, OWNER, { hashtagSearchEnabled: 'yes' });
    expect(refused.statusCode).toBe(400);
    expect(brands.update).toHaveBeenCalledTimes(1);
  });

  it('needs ADMIN to change settings but lets an EDITOR upload an image', async () => {
    const forbidden = await call('POST', `/brands/${BRAND_ID}/marketing/competitors`, EDITOR, { username: 'rival' });
    expect(forbidden.statusCode).toBe(403);

    const upload = await call('POST', `/brands/${BRAND_ID}/marketing/briefs/${BRIEF_ID}/image-upload`, EDITOR);
    expect(upload.statusCode).toBe(201);
    expect(uploads.createUpload).toHaveBeenCalledWith(BRAND_ID, BRIEF_ID);
  });

  it('answers 409 with the reason when the post goes out as text, on presign and on complete', async () => {
    const reason =
      `Post ${BRIEF_ID} ("Three brewing tips") goes out as text on LinkedIn, so it carries no image: ` +
      'there is nothing to generate or upload for it. Only Instagram posts carry an image.';
    uploads.createUpload.mockRejectedValueOnce(new ConflictException(reason));
    uploads.complete.mockRejectedValueOnce(new ConflictException(reason));

    const presign = await call('POST', `/brands/${BRAND_ID}/marketing/briefs/${BRIEF_ID}/image-upload`, EDITOR);
    const complete = await call('POST', `/brands/${BRAND_ID}/marketing/briefs/${BRIEF_ID}/image-upload/complete`, EDITOR, {
      key: `brands/${BRAND_ID}/uploads/briefs/${BRIEF_ID}/photo.jpg`,
    });

    for (const response of [presign, complete]) {
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ statusCode: 409, message: reason });
    }
  });

  it('hides another tenant\'s brand behind a 404', async () => {
    const response = await call('GET', `/brands/${BRAND_ID}/marketing`, OUTSIDER);
    expect(response.statusCode).toBe(404);
  });

  it('validates ids and bodies', async () => {
    expect((await call('DELETE', `/brands/${BRAND_ID}/marketing/competitors/not-a-uuid`, OWNER)).statusCode).toBe(400);
    expect((await call('POST', `/brands/${BRAND_ID}/marketing/hashtags`, OWNER, { tag: 'x' })).statusCode).toBe(400);
    expect(
      (await call('POST', `/brands/${BRAND_ID}/marketing/briefs/${BRIEF_ID}/image-upload/complete`, OWNER, {})).statusCode,
    ).toBe(400);
  });
});
