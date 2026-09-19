import { jest } from '@jest/globals';
import sharp from 'sharp';
import { ImageRendererService } from '../../src/image/image-renderer.service.js';
import { LayoutComposerService } from '../../src/image/layout-composer.service.js';
import type { RenderSpec } from '../../src/image/dto/render-spec.js';
import type { StorageService } from '../../src/storage/storage.service.js';
import type { VisualTextElement } from '../../src/agents/agent.schemas.js';

const BRAND = {
  primaryColor: '#101418',
  secondaryColor: '#F4F1EC',
  accentColor: '#FF5A36',
  fontFamily: 'Inter',
};

async function scene(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: '#556677' },
  })
    .jpeg()
    .toBuffer();
}

function rendererWithoutStorage(): ImageRendererService {
  // Only storage-key sources touch StorageService; these specs use buffers.
  const storage = {
    download: jest.fn(async () => {
      throw new Error('storage should not be used in this test');
    }),
  } as unknown as StorageService;
  return new ImageRendererService(storage);
}

describe('ImageRendererService', () => {
  const renderer = rendererWithoutStorage();

  it('renders at exactly the requested canvas size regardless of source size', async () => {
    const spec: RenderSpec = {
      canvas: { width: 1024, height: 1280 },
      // Deliberately the wrong shape: the renderer must cover-fit, not stretch.
      backgroundImage: { kind: 'buffer', buffer: await scene(1024, 1536) },
      brand: BRAND,
      elements: [
        {
          type: 'headline',
          text: 'BUILT FOR THE DETAILS',
          x: 512,
          y: 120,
          fontSize: 88,
          fontWeight: 800,
          align: 'center',
        },
      ],
      output: { format: 'jpeg', quality: 90 },
    };

    const result = await renderer.render(spec);
    const metadata = await sharp(result.buffer).metadata();

    expect(result.width).toBe(1024);
    expect(result.height).toBe(1280);
    expect(metadata.width).toBe(1024);
    expect(metadata.height).toBe(1280);
    expect(result.contentType).toBe('image/jpeg');
  });

  it('produces byte-identical output for the same spec', async () => {
    const background = await scene(1024, 1024);
    const build = (): RenderSpec => ({
      canvas: { width: 1024, height: 1024 },
      backgroundImage: { kind: 'buffer', buffer: background },
      brand: BRAND,
      elements: [
        {
          type: 'headline',
          text: 'SAME EVERY TIME',
          x: 512,
          y: 200,
          fontSize: 72,
          align: 'center',
        },
        { type: 'cta', text: 'See the details', x: 512, y: 880, fontSize: 34 },
      ],
    });

    const [first, second] = await Promise.all([
      renderer.render(build()),
      renderer.render(build()),
    ]);

    // Determinism is the whole reason text is rendered here rather than by the
    // image model.
    expect(first.buffer.equals(second.buffer)).toBe(true);
  });

  it('renders without a background image using the brand colour', async () => {
    const result = await renderer.render({
      canvas: { width: 512, height: 512 },
      backgroundColor: '#101418',
      brand: BRAND,
      elements: [
        { type: 'headline', text: 'FLAT', x: 256, y: 200, fontSize: 64, align: 'center' },
      ],
      output: { format: 'png' },
    });

    const metadata = await sharp(result.buffer).metadata();
    expect(metadata.format).toBe('png');
    expect(result.contentType).toBe('image/png');
  });

  it('does not fail the render when a logo overlay cannot be decoded', async () => {
    const result = await renderer.render({
      canvas: { width: 512, height: 512 },
      backgroundImage: { kind: 'buffer', buffer: await scene(512, 512) },
      brand: BRAND,
      elements: [
        {
          type: 'image',
          // Not a decodable image: the renderer should skip it and carry on.
          source: { kind: 'buffer', buffer: Buffer.from('not an image') },
          x: 30,
          y: 30,
          width: 100,
          height: 50,
          role: 'logo',
        },
        { type: 'headline', text: 'STILL HERE', x: 256, y: 200, fontSize: 48 },
      ],
    });

    expect(result.width).toBe(512);
    expect(result.buffer.length).toBeGreaterThan(1000);
  });

  it('renders text containing SVG metacharacters without corrupting the document', async () => {
    // If escaping were missing, librsvg would reject the document and this would
    // throw rather than produce an image.
    const result = await renderer.render({
      canvas: { width: 600, height: 600 },
      backgroundColor: '#222222',
      brand: BRAND,
      elements: [
        {
          type: 'headline',
          text: '</text><script>alert("x")</script> & more <b>',
          x: 300,
          y: 100,
          fontSize: 40,
          align: 'center',
        },
        {
          type: 'body',
          text: `Quotes " ' and ampersand & <tags>`,
          x: 300,
          y: 300,
          fontSize: 24,
          align: 'center',
        },
      ],
    });

    expect(result.width).toBe(600);
    expect(result.height).toBe(600);
  });

  it('rejects an implausible canvas rather than allocating it', async () => {
    await expect(
      renderer.render({
        canvas: { width: 40_000, height: 40_000 },
        brand: BRAND,
        elements: [],
      }),
    ).rejects.toThrow(/implausible canvas/i);
  });

  it('renders every supported element type together', async () => {
    const result = await renderer.render({
      canvas: { width: 800, height: 1000 },
      backgroundImage: { kind: 'buffer', buffer: await scene(800, 1000) },
      brand: BRAND,
      elements: [
        {
          type: 'gradient',
          x: 0,
          y: 0,
          width: 800,
          height: 500,
          direction: 'to-bottom',
          stops: [
            { offset: 0, color: '#000000', opacity: 0.7 },
            { offset: 1, color: '#000000', opacity: 0 },
          ],
        },
        { type: 'rect', x: 40, y: 40, width: 200, height: 60, fill: '#FF5A36', radius: 8 },
        { type: 'circle', cx: 700, cy: 90, r: 30, fill: '#FFFFFF', opacity: 0.8 },
        { type: 'border', inset: 20, color: '#FFFFFF', width: 3 },
        { type: 'headline', text: 'EVERYTHING', x: 400, y: 200, fontSize: 70, align: 'center' },
        { type: 'subtitle', text: 'Subtitle line', x: 400, y: 300, fontSize: 32, align: 'center' },
        { type: 'body', text: 'Body copy that wraps across lines.', x: 400, y: 360, fontSize: 24, align: 'center' },
        {
          type: 'specs',
          items: ['40 hours battery', 'Bluetooth 5.3', 'IPX4'],
          x: 60,
          y: 500,
          fontSize: 28,
          align: 'left',
        },
        { type: 'cta', text: 'Shop now', x: 400, y: 900, fontSize: 32 },
      ],
    });

    expect(result.width).toBe(800);
    expect(result.height).toBe(1000);
  });
});

describe('LayoutComposerService', () => {
  const composer = new LayoutComposerService();
  const canvas = { width: 1024, height: 1280 };

  const elements: VisualTextElement[] = [
    { type: 'headline', text: 'BUILT FOR THE DETAILS', placement: 'top' },
    { type: 'subtitle', text: 'Designed around how you use it', placement: 'top' },
    { type: 'cta', text: 'See the details', placement: 'bottom' },
  ];

  it('keeps every element inside the canvas', () => {
    const { boxes } = composer.compose({ canvas, brand: BRAND, elements });

    for (const box of boxes) {
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(canvas.height);
    }
  });

  it('does not overlap stacked text blocks', () => {
    const { boxes } = composer.compose({ canvas, brand: BRAND, elements });

    const stacked = boxes
      .filter((box) => box.kind !== 'logo')
      .sort((a, b) => a.y - b.y);

    for (let i = 0; i < stacked.length - 1; i++) {
      expect(stacked[i].y + stacked[i].height).toBeLessThanOrEqual(stacked[i + 1].y + 2);
    }
  });

  it('adds a scrim behind text so it stays legible over photography', () => {
    const { spec } = composer.compose({ canvas, brand: BRAND, elements });

    const gradients = spec.elements.filter((element) => element.type === 'gradient');
    expect(gradients.length).toBeGreaterThan(0);
  });

  it('places the logo when one is supplied and reports it as a box', () => {
    const { spec, boxes } = composer.compose({
      canvas,
      brand: BRAND,
      elements,
      logo: { kind: 'storageKey', key: 'brands/x/logo.png' },
    });

    expect(boxes.some((box) => box.kind === 'logo')).toBe(true);
    expect(
      spec.elements.some(
        (element) => element.type === 'image' && element.role === 'logo',
      ),
    ).toBe(true);
  });

  it('scales type with the canvas so ratios read consistently', () => {
    const small = composer.compose({
      canvas: { width: 512, height: 512 },
      brand: BRAND,
      elements,
    });
    const large = composer.compose({
      canvas: { width: 1536, height: 1536 },
      brand: BRAND,
      elements,
    });

    const headlineSize = (result: typeof small) => {
      const headline = result.spec.elements.find(
        (element) => element.type === 'headline',
      );
      return headline && 'fontSize' in headline ? headline.fontSize : 0;
    };

    expect(headlineSize(large)).toBeGreaterThan(headlineSize(small));
  });

  it('chooses a readable CTA label colour for the brand accent', () => {
    const onLight = composer.compose({
      canvas,
      brand: { ...BRAND, accentColor: '#FFFFFF' },
      elements,
    });
    const onDark = composer.compose({
      canvas,
      brand: { ...BRAND, accentColor: '#101418' },
      elements,
    });

    const ctaColor = (result: typeof onLight) => {
      const cta = result.spec.elements.find((element) => element.type === 'cta');
      return cta && 'textColor' in cta ? cta.textColor : undefined;
    };

    expect(ctaColor(onLight)).toBe('#111111');
    expect(ctaColor(onDark)).toBe('#FFFFFF');
  });
});
