import { BadRequestException } from '@nestjs/common';
import sharp from 'sharp';
import { ProviderAuthError } from '../../src/common/errors/app.errors.js';
import { sniffContentType } from '../../src/common/utils/image.util.js';
import {
  ImagePreparationError,
  MarketingImageService,
  assertInstagramJpeg,
} from '../../src/marketing-loop/image/marketing-image.service.js';
import { INSTAGRAM_MAX_JPEG_BYTES, WRITER_SCHEMA_NAME } from '../../src/marketing-loop/marketing.schemas.js';
import { createMarketingHarness, type MarketingHarness } from '../support/marketing-harness.js';
import { solidJpeg } from '../support/marketing-fakes.js';

const SPEC = {
  pillar: 'brewing tips',
  format: 'single_image',
  hook_type: 'question',
  cta_type: 'comment',
  angle: 'Why grind size matters more than the beans you buy',
  platforms: ['INSTAGRAM'],
  suggestedLocalTime: null,
};

const RENDER_SPEC = {
  headline: 'Grind before you buy',
  subtext: 'One setting, better cups',
  layoutId: 'headline_top' as const,
  backdropPrompt: 'Close-up of a burr grinder on a wooden counter, morning light, no text',
};

function insertBrief(h: MarketingHarness, brandId: string, overrides: Record<string, unknown> = {}) {
  return h.db.insert('postBrief', {
    brandId,
    kind: 'BATCH',
    status: 'PLANNED',
    brief: SPEC,
    platforms: ['INSTAGRAM'],
    pillarSetVersion: 1,
    ...overrides,
  });
}

describe('GENERATE: render spec → JPEG', () => {
  it('renders an Instagram JPEG at 4:5, under the 8 MB limit', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();

    const image = await h.services.images.render({
      brand,
      contentId: null,
      renderSpec: RENDER_SPEC,
      platforms: ['INSTAGRAM'],
    });

    expect(sniffContentType(image.bytes)).toBe('image/jpeg');
    expect(image.bytes.length).toBeLessThanOrEqual(INSTAGRAM_MAX_JPEG_BYTES);
    const metadata = await sharp(image.bytes).metadata();
    expect([metadata.width, metadata.height]).toEqual([1024, 1280]);
    expect(h.imageProvider.calls[0]).toMatchObject({ prompt: RENDER_SPEC.backdropPrompt, outputFormat: 'jpeg' });
    // Stored, so a handoff can re-upload without rendering again.
    expect(h.storageProvider.objects.has(image.key)).toBe(true);
  });

  it('steps JPEG quality down until the render fits the limit', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    const qualities: number[] = [];
    const fits = await solidJpeg(1024, 1280);
    const renderer = {
      render: async (spec: { output?: { quality?: number } }) => {
        qualities.push(spec.output?.quality ?? 0);
        return {
          buffer: qualities.length < 3 ? Buffer.alloc(INSTAGRAM_MAX_JPEG_BYTES + 1) : fits,
          width: 1024,
          height: 1280,
          contentType: 'image/jpeg',
        };
      },
    };
    const service = new MarketingImageService(
      (h.services.images as any).imageGeneration,
      (h.services.images as any).composer,
      renderer as never,
      (h.services.images as any).assets,
      h.storage,
    );

    const image = await service.render({ brand, contentId: null, renderSpec: RENDER_SPEC, platforms: ['INSTAGRAM'] });

    expect(qualities).toEqual([90, 82, 74]);
    expect(image.bytes).toBe(fits);
  });

  it('drops the brief when the render fails', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    h.imageProvider.failWith = new ProviderAuthError('image-worker');
    const row = insertBrief(h, brand.id);

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] });

    expect(row.status).toBe('DROPPED');
    expect(row.dropReason).toMatch(/image render failed/);
  });

  it('drops the brief when post-agent refuses the upload', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    h.postAgent.failNext('createUpload', 400);
    const row = insertBrief(h, brand.id);

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] });

    expect(row.status).toBe('DROPPED');
    expect(row.dropReason).toMatch(/image upload failed/);
  });

  it('retries the job (not the writing) when the upload fails transiently', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    h.postAgent.failNext('createUpload', 503);
    const row = insertBrief(h, brand.id);

    await expect(h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] }, 1, 3)).rejects.toThrow();
    expect(row.status).toBe('WRITTEN');

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] }, 2, 3);
    expect(row.status).toBe('GATED');
    expect(h.ai.callsFor(WRITER_SCHEMA_NAME)).toHaveLength(1);
  });
});

describe('USER_UPLOAD', () => {
  it('uses the user\'s file and never calls image generation', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    const key = `brands/${brand.id}/uploads/briefs/b1/photo.jpg`;
    await h.storageProvider.upload({ key, body: await solidJpeg(1080, 1350, '#aa5533'), contentType: 'image/jpeg' });
    const row = insertBrief(h, brand.id, { imageSource: 'USER_UPLOAD', userImageKey: key });

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] });

    expect(h.imageProvider.calls).toHaveLength(0);
    expect(row).toMatchObject({ status: 'GATED', imageKey: key });
    // The Writer was told not to produce a render spec.
    expect(h.ai.callsFor(WRITER_SCHEMA_NAME)[0].prompt).toContain('renderSpec: null');
  });

  it('waits in AWAITING_IMAGE without writing or generating while the file is missing, then resumes on upload', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    const row = insertBrief(h, brand.id, { imageSource: 'USER_UPLOAD' });

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] });

    expect(row.status).toBe('AWAITING_IMAGE');
    expect(h.imageProvider.calls).toHaveLength(0);
    expect(h.ai.callsFor(WRITER_SCHEMA_NAME)).toHaveLength(0);
    expect(h.messages(brand.id).some((message) => message.marketing?.kind === 'awaiting_image')).toBe(true);

    // The browser asks for a presigned URL, PUTs the JPEG, and completes.
    const upload = await h.services.uploads.createUpload(brand.id, row.id);
    expect(upload.uploadUrl).toContain('signed=put');
    await h.storageProvider.upload({ key: upload.key, body: await solidJpeg(1080, 1350), contentType: 'image/jpeg' });
    await h.services.uploads.complete(brand.id, row.id, upload.key);

    expect(row.userImageKey).toBe(upload.key);
    await h.drain();
    expect(row.status).toBe('HANDED_OFF');
    expect(h.imageProvider.calls).toHaveLength(0);
  });

  it('rejects a non-JPEG upload and deletes it', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    const row = insertBrief(h, brand.id, { imageSource: 'USER_UPLOAD' });
    const upload = await h.services.uploads.createUpload(brand.id, row.id);
    const png = await sharp({ create: { width: 400, height: 400, channels: 3, background: '#123456' } }).png().toBuffer();
    await h.storageProvider.upload({ key: upload.key, body: png, contentType: 'image/png' });

    await expect(h.services.uploads.complete(brand.id, row.id, upload.key)).rejects.toBeInstanceOf(BadRequestException);

    expect(h.storageProvider.objects.has(upload.key)).toBe(false);
    expect(row.userImageKey).toBeNull();
  });

  it('refuses an upload key outside the post\'s own prefix', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    const row = insertBrief(h, brand.id, { imageSource: 'USER_UPLOAD' });

    await expect(
      h.services.uploads.complete(brand.id, row.id, `brands/${brand.id}/renders/someone-elses.jpg`),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('assertInstagramJpeg refuses PNGs, oversized files and garbage', async () => {
    await expect(assertInstagramJpeg(await solidJpeg(200, 200))).resolves.toBeUndefined();
    const png = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#000' } }).png().toBuffer();
    await expect(assertInstagramJpeg(png)).rejects.toBeInstanceOf(ImagePreparationError);
    await expect(assertInstagramJpeg(Buffer.alloc(INSTAGRAM_MAX_JPEG_BYTES + 1))).rejects.toThrow(/8 MB/);
    const fakeJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2000)]);
    await expect(assertInstagramJpeg(fakeJpeg)).rejects.toBeInstanceOf(ImagePreparationError);
  });

  it("assertInstagramJpeg holds Instagram's 4:5 to 1.91:1, measured as shown (after EXIF rotation)", async () => {
    // The edges, with post-agent's 0.005 tolerance.
    await expect(assertInstagramJpeg(await solidJpeg(1080, 1350))).resolves.toBeUndefined();
    await expect(assertInstagramJpeg(await solidJpeg(1910, 1000))).resolves.toBeUndefined();
    // 3:4, the usual phone portrait, and a 2:1 panorama.
    await expect(assertInstagramJpeg(await solidJpeg(1080, 1440))).rejects.toThrow(
      'image is 1080x1440 (0.75); Instagram needs an aspect ratio between 0.8 (4:5) and 1.91 (1.91:1)',
    );
    await expect(assertInstagramJpeg(await solidJpeg(2000, 1000))).rejects.toBeInstanceOf(ImagePreparationError);
    // Stored 1440x1080, shown 1080x1440 (orientation 6): post-agent measures it as shown.
    const turned = await sharp(await solidJpeg(1440, 1080)).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    await expect(assertInstagramJpeg(turned)).rejects.toThrow(/1080x1440 \(0\.75\)/);
    await expect(assertInstagramJpeg(await solidJpeg(1440, 1080))).resolves.toBeUndefined();
  });

  it('refuses an upload Instagram would not take, before anything is written, and deletes it', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    const row = insertBrief(h, brand.id, { imageSource: 'USER_UPLOAD' });
    const upload = await h.services.uploads.createUpload(brand.id, row.id);
    await h.storageProvider.upload({ key: upload.key, body: await solidJpeg(1080, 1440), contentType: 'image/jpeg' });

    const refused = await h.services.uploads.complete(brand.id, row.id, upload.key).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(BadRequestException);
    expect((refused as BadRequestException).message).toBe(
      'Upload rejected: image is 1080x1440 (0.75); Instagram needs an aspect ratio between 0.8 (4:5) and 1.91 (1.91:1). Use a JPEG under 8 MB, from 4:5 portrait to 1.91:1 landscape.',
    );
    expect(h.storageProvider.objects.has(upload.key)).toBe(false);
    expect(row.userImageKey).toBeNull();
  });

  it('drops a brief whose stored upload Instagram would not take, without spending a Writer call on it', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand();
    const key = `brands/${brand.id}/uploads/briefs/b2/portrait.jpg`;
    await h.storageProvider.upload({ key, body: await solidJpeg(1080, 1440), contentType: 'image/jpeg' });
    const row = insertBrief(h, brand.id, { imageSource: 'USER_UPLOAD', userImageKey: key });

    await h.run({ type: 'MARKETING_WRITE', brandId: brand.id, briefIds: [row.id] });

    expect(row.status).toBe('DROPPED');
    expect(row.dropReason).toMatch(/^the uploaded image was refused: image is 1080x1440 \(0\.75\)/);
    expect(h.ai.callsFor(WRITER_SCHEMA_NAME)).toHaveLength(0);
    expect(h.postAgent.calls.some((call) => call.route === 'validate')).toBe(false);
  });
});
