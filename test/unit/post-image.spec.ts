import { jest } from '@jest/globals';
import { ServiceUnavailableException, UnauthorizedException, UnprocessableEntityException } from '@nestjs/common';
import sharp from 'sharp';
import { AnthropicProvider } from '../../src/ai/providers/anthropic.provider.js';
import { MockAIProvider } from '../../src/ai/providers/mock.provider.js';
import type { SignalView } from '../../src/marketing-loop/services/signal-store.service.js';
import {
  SiteCaptureError,
  type HeadlessBrowser,
  type Screenshot,
  type SiteCapture,
} from '../../src/post-image/browser/headless-browser.js';
import { pickInternalLink } from '../../src/post-image/browser/playwright-browser.js';
import {
  CANVASES,
  POST_DESIGN_SCHEMA_NAME,
  PostDesignSchema,
  clip,
  normalizeDesign,
  type PostDesign,
} from '../../src/post-image/post-image.schemas.js';
import { PostImageService } from '../../src/post-image/post-image.service.js';
import {
  buildPostHtml,
  contrastRatio,
  escapeHtml,
  readableOn,
  resolveDesign,
} from '../../src/post-image/post-template.pure.js';
import { buildPostDesignerPrompt } from '../../src/post-image/prompts/post-designer.prompt.js';
import { ServiceKeyGuard } from '../../src/post-image/service-key.guard.js';
import { buildTrendBrief } from '../../src/post-image/trend-brief.pure.js';
import { HostGuard, isPrivateAddress, parsePublicUrl, UnsafeUrlError } from '../../src/post-image/url-safety.js';

// ── Fixtures ────────────────────────────────────────────────────────────────

async function jpeg(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: '#3355aa' } }).jpeg().toBuffer();
}

async function shot(kind: Screenshot['kind'], label: string): Promise<Screenshot> {
  const [width, height] = kind === 'mobile' ? [780, 1688] : [1440, 900];
  return { kind, label, url: 'https://www.housiee.com/', bytes: await jpeg(width, height), width, height };
}

async function capture(): Promise<SiteCapture> {
  return {
    url: 'https://www.housiee.com/',
    title: 'Housiee | PGs and co-working in Jaipur',
    description: 'Find student PGs, hostels and co-working spaces.',
    headings: ['Find the perfect service for you', 'Accommodation'],
    text: 'Find the perfect service for you. From cozy PGs to home-cooked meals.',
    screenshots: [
      await shot('desktop', 'Home, top of the page'),
      await shot('mobile', 'Home on a phone'),
      await shot('desktop', 'Home, section 2'),
    ],
  };
}

const DESIGN: PostDesign = {
  layout: 'browser_and_phone',
  screenshots: [1, 2],
  eyebrow: 'JUST SHIPPED',
  headline: 'Find your next home, faster',
  subtext: 'We designed and built housiee.com',
  cta: 'Link in bio',
  palette: { background: '#0F172A', backgroundEnd: '#1E293B', text: '#FFFFFF', accent: '#F97316' },
  rationale: 'A device mockup with a benefit headline.',
};

function signal(overrides: Partial<SignalView['labels']> = {}, outlierScore = 3): SignalView {
  return {
    id: 's',
    source: 'COMPETITOR',
    labels: { format: 'carousel', hook_type: 'how_to', cta_type: 'save', topic_pillar: 'student living', ...overrides },
    mediaType: 'CAROUSEL_ALBUM',
    outlierScore,
    brandFit: 1,
    percentile: 0.9,
    finalScore: 3,
    postedAt: new Date(),
    createdAt: new Date(),
    minhash: [],
    handle: 'rival',
    hashtag: null,
  };
}

class FakeBrowser implements HeadlessBrowser {
  readonly renders: Array<{ html: string; width: number; height: number; quality: number }> = [];
  captureResult: SiteCapture | Error | null = null;
  renderBytes: (quality: number) => Promise<Buffer> = () => jpeg(1080, 1350);

  async capture(): Promise<SiteCapture> {
    if (this.captureResult instanceof Error) throw this.captureResult;
    if (!this.captureResult) throw new Error('FakeBrowser: no capture set');
    return this.captureResult;
  }

  async renderHtml(html: string, options: { width: number; height: number; quality: number }): Promise<Buffer> {
    this.renders.push({ html, ...options });
    return this.renderBytes(options.quality);
  }
}

const LINKED_BRAND = {
  id: '5a6c56e4-b967-4645-b2a2-bfdb8f0ec82d',
  name: 'Neuron UI',
  description: 'A web design studio',
  industry: 'Design',
  targetAudience: 'Founders',
  tone: 'confident',
  primaryColor: '#111111',
  secondaryColor: '#FFFFFF',
  accentColor: '#FF4D2E',
  fontFamily: 'Inter',
};

function setup(options: { brand?: typeof LINKED_BRAND | null; signals?: SignalView[]; design?: PostDesign } = {}) {
  const browser = new FakeBrowser();
  const aiCalls: Array<{ prompt: string; images?: readonly unknown[]; schemaName: string }> = [];
  const ai = {
    generateObject: jest.fn(async (input: { prompt: string; images?: readonly unknown[]; schemaName: string; schema: { parse(v: unknown): unknown } }) => {
      aiCalls.push(input);
      return {
        object: input.schema.parse(options.design ?? DESIGN),
        model: 'claude-test',
        provider: 'fake',
        latencyMs: 1,
        usage: { inputTokens: 100, outputTokens: 20 },
      };
    }),
  };
  const prisma = { brand: { findFirst: jest.fn(async () => (options.brand === undefined ? LINKED_BRAND : options.brand)) } };
  const signals = { latestSelected: jest.fn(async () => options.signals ?? []) };
  const runs: Array<{ agentType: string; model?: string; usage: unknown[] }> = [];
  const recorder = {
    track: jest.fn(async (params: { agentType: string }, fn: (run: unknown) => Promise<unknown>) => {
      const run = { agentType: params.agentType, usage: [] as unknown[], model: undefined as string | undefined };
      runs.push(run);
      return fn({ setModel: (model: string) => (run.model = model), addUsage: (usage: unknown) => run.usage.push(usage) });
    }),
  };
  const service = new PostImageService(prisma as never, ai as never, signals as never, recorder as never, browser);
  return { service, browser, ai, aiCalls, prisma, signals, recorder, runs };
}

const REQUEST = {
  postosWorkspaceId: '01a0f235-0000-7000-8000-000000000001',
  postosClientId: '01a0f25c-aec4-751a-a29b-7fadb80bf5f2',
  platform: 'INSTAGRAM' as const,
  brief: 'An Instagram post about housiee.com, which we just shipped for a client',
};

// ── URL safety ──────────────────────────────────────────────────────────────

describe('post image: URL safety', () => {
  it('accepts public http(s) links', () => {
    expect(parsePublicUrl('https://housiee.com').hostname).toBe('housiee.com');
    expect(parsePublicUrl(' http://www.example.org/path?q=1 ').pathname).toBe('/path');
  });

  it.each([
    ['ftp://example.com', 'only http and https'],
    ['file:///etc/passwd', 'only http and https'],
    ['https://user:pw@example.com', 'credentials'],
    ['https://example.com:8080', 'standard web ports'],
    ['http://localhost:80', 'public internet'],
    ['http://admin.internal', 'public internet'],
    ['http://127.0.0.1', 'public internet'],
    ['http://169.254.169.254/latest/meta-data', 'public internet'],
    ['http://10.0.0.5', 'public internet'],
    ['http://[::1]', 'public internet'],
    ['http://intranet', 'public internet'],
    ['not a url', 'not a valid URL'],
  ])('refuses %s', (raw, reason) => {
    expect(() => parsePublicUrl(raw)).toThrow(UnsafeUrlError);
    expect(() => parsePublicUrl(raw)).toThrow(reason);
  });

  it('knows private address ranges, v4 and v6', () => {
    for (const address of ['10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '127.0.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) {
      expect(isPrivateAddress(address)).toBe(true);
    }
    for (const address of ['8.8.8.8', '172.32.0.1', '104.21.3.4', '2606:4700::1111', '::ffff:8.8.8.8']) {
      expect(isPrivateAddress(address)).toBe(false);
    }
  });

  it('refuses a name that resolves to a private address, even once among public ones (DNS rebinding)', async () => {
    const guard = new HostGuard(async (host) =>
      host === 'evil.example' ? ['93.184.216.34', '10.0.0.7'] : host === 'down.example' ? [] : ['93.184.216.34'],
    );
    expect(await guard.allows('good.example')).toBe(true);
    expect(await guard.allows('evil.example')).toBe(false);
    expect(await guard.allows('down.example')).toBe(false);
    expect(await guard.allows('127.0.0.1')).toBe(false);
    expect(await guard.allows('metadata.google.internal')).toBe(false);
  });

  it('resolves each host once per capture', async () => {
    const resolve = jest.fn(async () => ['93.184.216.34']);
    const guard = new HostGuard(resolve);
    await Promise.all([guard.allows('cdn.example'), guard.allows('CDN.example'), guard.allows('cdn.example')]);
    expect(resolve).toHaveBeenCalledTimes(1);
  });
});

describe('post image: the second page to screenshot', () => {
  it('takes the first same-site page that is not the home page, an anchor, a file or an auth page', () => {
    const links = [
      'https://www.housiee.com/#top',
      'https://www.housiee.com/',
      'https://twitter.com/housiee',
      'https://www.housiee.com/login',
      'https://www.housiee.com/brochure.pdf',
      'https://www.housiee.com/accommodation#list',
      'https://www.housiee.com/libraries',
    ];
    expect(pickInternalLink(links, 'https://www.housiee.com/')).toBe('https://www.housiee.com/accommodation');
    expect(pickInternalLink(['https://other.com/a'], 'https://www.housiee.com/')).toBeNull();
  });
});

// ── Trends ──────────────────────────────────────────────────────────────────

describe('post image: trend brief from the Scout', () => {
  it('falls back to the model when the Scout has no signals', () => {
    expect(buildTrendBrief([])).toEqual({ source: 'model', signals: 0, lines: [] });
  });

  it('summarises the hooks, formats and calls to action the outliers share', () => {
    const brief = buildTrendBrief([
      signal({}, 2),
      signal({}, 4),
      signal({ hook_type: 'stat', cta_type: 'comment', format: 'single_image' }, 6),
    ]);
    expect(brief.source).toBe('scout');
    expect(brief.signals).toBe(3);
    const text = brief.lines.join('\n');
    expect(text).toContain('Hooks: how to (2 of 3), stat (1 of 3)');
    expect(text).toContain('Formats: carousel (2 of 3), single image (1 of 3)');
    expect(text).toContain('Calls to action: save (2 of 3), comment (1 of 3)');
    expect(text).toContain('Median performance: 4.0x');
    // Signals carry no handle into the prompt.
    expect(text).not.toContain('rival');
  });
});

// ── Template ────────────────────────────────────────────────────────────────

describe('post image: template', () => {
  it('fills each slot with a shot of the right kind, preferring the model’s picks', async () => {
    const shots = (await capture()).screenshots;
    expect(resolveDesign({ layout: 'browser_and_phone', screenshots: [3, 2] }, shots).shots).toEqual([shots[2], shots[1]]);
    // A desktop pick in the phone slot is swapped for the phone shot.
    expect(resolveDesign({ layout: 'phone_hero', screenshots: [1] }, shots).shots).toEqual([shots[1]]);
    // Picks out of range are ignored.
    expect(resolveDesign({ layout: 'browser_hero', screenshots: [9] }, shots).shots).toEqual([shots[0]]);
  });

  it('falls back to a layout the shots can fill, and to a statement with none', async () => {
    const desktopOnly = [await shot('desktop', 'Home')];
    expect(resolveDesign({ layout: 'browser_and_phone', screenshots: [1, 2] }, desktopOnly).layout).toBe('browser_hero');
    expect(resolveDesign({ layout: 'screens_stack', screenshots: [1] }, desktopOnly).layout).toBe('browser_hero');
    expect(resolveDesign({ layout: 'phone_hero', screenshots: [] }, [])).toEqual({ layout: 'statement', shots: [] });
  });

  it('stacks two cards when only two shots exist', async () => {
    const two = [await shot('desktop', 'A'), await shot('desktop', 'B')];
    const resolved = resolveDesign({ layout: 'screens_stack', screenshots: [1, 2, 3] }, two);
    expect(resolved.layout).toBe('screens_stack');
    expect(resolved.shots).toHaveLength(2);
  });

  it('escapes every word from the model', () => {
    const html = buildPostHtml({
      canvas: CANVASES.INSTAGRAM,
      design: { ...DESIGN, layout: 'statement', headline: '<img src=x onerror=alert(1)>', eyebrow: '"quoted"', subtext: 'a & b' },
      resolved: { layout: 'statement', shots: [] },
    });
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&quot;quoted&quot;');
    expect(html).toContain('a &amp; b');
    expect(escapeHtml(`'`)).toBe('&#39;');
  });

  it('inlines the screenshots and loads nothing but the font', async () => {
    const shots = (await capture()).screenshots;
    const html = buildPostHtml({ canvas: CANVASES.INSTAGRAM, design: DESIGN, resolved: resolveDesign(DESIGN, shots) });
    expect(html.match(/data:image\/jpeg;base64,/g)).toHaveLength(2);
    const urls = [...html.matchAll(/(?:href|src)="(https?:[^"]+)"/g)].map((match) => new URL(match[1]).hostname);
    expect(urls).toEqual(['fonts.googleapis.com']);
    expect(html).toContain('housiee.com');
  });

  it('only puts a plain font name into the font URL', () => {
    const html = buildPostHtml({
      canvas: CANVASES.INSTAGRAM,
      design: { ...DESIGN, layout: 'statement' },
      resolved: { layout: 'statement', shots: [] },
      fontFamily: `Inter'); background: url(https://evil.example`,
    });
    expect(html).not.toContain('evil.example');
    expect(html).toContain('family=Inter');
  });

  it('keeps the text readable when the model picks a colour that is not', () => {
    expect(readableOn('#FFFFFF', ['#0F172A'])).toBe('#FFFFFF');
    expect(readableOn('#EEEEEE', ['#FFFFFF', '#F5F5F5'])).toBe('#111111');
    expect(readableOn('#222222', ['#000000'])).toBe('#FFFFFF');
    expect(contrastRatio('#FFFFFF', '#000000')).toBeCloseTo(21, 0);
  });

  it('sizes the page to the platform canvas', () => {
    const html = buildPostHtml({ canvas: CANVASES.DRIBBBLE, design: { ...DESIGN, layout: 'statement' }, resolved: { layout: 'statement', shots: [] } });
    expect(html).toContain('width: 1600px; height: 1200px;');
  });
});

describe('post image: holding the model to the template', () => {
  const FALLBACK = { background: '#111111', text: '#FFFFFF', accent: '#FF4D2E' };

  it('accepts an over-long answer on the wire (structured outputs do not enforce lengths) and clips it after', () => {
    const raw = PostDesignSchema.parse({ ...DESIGN, rationale: 'word '.repeat(150), headline: 'H'.repeat(120), screenshots: [2, 2, 1, 3, 4] });
    const design = normalizeDesign(raw, FALLBACK);
    expect(design.rationale.length).toBeLessThanOrEqual(400);
    expect(design.rationale.endsWith('…')).toBe(true);
    expect(design.headline.length).toBeLessThanOrEqual(70);
    expect(design.screenshots).toEqual([2, 1, 3]);
  });

  it('replaces colours that are not #RRGGBB and drops empty optional lines', () => {
    const design = normalizeDesign(
      { ...DESIGN, eyebrow: '  ', cta: '', palette: { background: 'navy', backgroundEnd: 'oops', text: '#fff', accent: '#F97316' } },
      FALLBACK,
    );
    expect(design.palette).toEqual({ background: '#111111', backgroundEnd: '#111111', text: '#FFFFFF', accent: '#F97316' });
    expect(design.eyebrow).toBeNull();
    expect(design.cta).toBeNull();
  });

  it('clips at a word boundary', () => {
    expect(clip('Find your next home faster than ever before', 20)).toBe('Find your next home…');
    expect(clip('short', 20)).toBe('short');
  });
});

// ── Prompt ──────────────────────────────────────────────────────────────────

describe('post image: designer prompt', () => {
  it('lists the screenshots by number and kind, the site text and the Scout lines', async () => {
    const site = await capture();
    const prompt = buildPostDesignerPrompt({
      platform: 'INSTAGRAM',
      canvas: CANVASES.INSTAGRAM,
      brief: REQUEST.brief,
      brand: { name: 'Neuron UI', description: null, industry: null, targetAudience: null, tone: null, colors: { primary: '#111111', secondary: '#FFFFFF', accent: '#FF4D2E' } },
      site,
      screenshots: site.screenshots,
      trend: buildTrendBrief([signal()]),
    });
    expect(prompt).toContain('S1: desktop, Home, top of the page');
    expect(prompt).toContain('S2: mobile, Home on a phone');
    expect(prompt).toContain('Title: Housiee | PGs and co-working in Jaipur');
    expect(prompt).toContain("The Scout's 1 top-performing posts");
    expect(prompt).toContain('browser_and_phone [d, m]');
  });

  it('says when there are no Scout signals and no screenshots', () => {
    const prompt = buildPostDesignerPrompt({
      platform: 'THREADS',
      canvas: CANVASES.THREADS,
      brief: 'Announce our new pricing',
      brand: null,
      site: null,
      screenshots: [],
      trend: buildTrendBrief([]),
    });
    expect(prompt).toContain('Use the "statement" layout');
    expect(prompt).toContain('No Scout signals for this niche yet');
    expect(prompt).toContain('no brand profile is linked');
  });

  it('the mock provider’s design satisfies the schema and uses the listed shots', async () => {
    const result = await new MockAIProvider().generateObject({
      prompt: 'Screenshots:\nS1: desktop, Home\nS2: mobile, Phone',
      schema: PostDesignSchema,
      schemaName: POST_DESIGN_SCHEMA_NAME,
    });
    expect(result.object).toMatchObject({ layout: 'browser_and_phone', screenshots: [1, 2] });
  });
});

// ── Service ─────────────────────────────────────────────────────────────────

describe('post image: service', () => {
  it('screenshots the link, shows the shots to the model, and returns a 4:5 JPEG for Instagram', async () => {
    const t = setup();
    t.browser.captureResult = await capture();

    const result = await t.service.create({ ...REQUEST, url: 'https://housiee.com' });

    expect(t.aiCalls).toHaveLength(1);
    expect(t.aiCalls[0].schemaName).toBe(POST_DESIGN_SCHEMA_NAME);
    expect(t.aiCalls[0].images).toHaveLength(3);
    expect(t.aiCalls[0].prompt).toContain('S2: mobile');
    expect(t.browser.renders[0]).toMatchObject({ width: 1080, height: 1350, quality: 90 });
    expect(result.image).toMatchObject({ contentType: 'image/jpeg', width: 1080, height: 1350 });
    expect((await sharp(Buffer.from(result.image.base64, 'base64')).metadata()).format).toBe('jpeg');
    expect(result.design).toMatchObject({ layout: 'browser_and_phone', headline: DESIGN.headline });
    expect(result.sources).toEqual({
      url: 'https://www.housiee.com/',
      siteError: null,
      screenshotsTaken: 3,
      screenshotsUsed: 2,
      trendSource: 'model',
      scoutSignals: 0,
      brandLinked: true,
    });
    // Recorded against the linked brand, with the model and its tokens.
    expect(t.runs).toEqual([{ agentType: 'marketing.post_image', model: 'claude-test', usage: [{ inputTokens: 100, outputTokens: 20 }] }]);
  });

  it('downscales screenshots before the model sees them', async () => {
    const t = setup();
    t.browser.captureResult = await capture();
    await t.service.create({ ...REQUEST, url: 'https://housiee.com' });
    for (const image of t.aiCalls[0].images as Array<{ data: Buffer }>) {
      const { width, height } = await sharp(image.data).metadata();
      expect(Math.max(width, height)).toBeLessThanOrEqual(1200);
    }
  });

  it('reads the Scout’s stored signals for the linked brand', async () => {
    const t = setup({ signals: [signal(), signal()] });
    t.browser.captureResult = await capture();
    const result = await t.service.create({ ...REQUEST, url: 'https://housiee.com' });
    expect(t.signals.latestSelected).toHaveBeenCalledWith(LINKED_BRAND.id, expect.any(Number));
    expect(t.aiCalls[0].prompt).toContain("The Scout's 2 top-performing posts");
    expect(result.sources).toMatchObject({ trendSource: 'scout', scoutSignals: 2 });
  });

  it('designs a statement post with no link, and works for a client with no linked brand', async () => {
    const t = setup({ brand: null, design: { ...DESIGN, layout: 'statement', screenshots: [] } });
    const result = await t.service.create({ ...REQUEST, platform: 'PINTEREST' });
    expect(t.signals.latestSelected).not.toHaveBeenCalled();
    expect(t.recorder.track).not.toHaveBeenCalled();
    expect(t.aiCalls[0].images).toHaveLength(0);
    expect(t.browser.renders[0]).toMatchObject({ width: 1000, height: 1500 });
    expect(result.sources).toMatchObject({ url: null, screenshotsTaken: 0, brandLinked: false, trendSource: 'model' });
    expect(result.design.layout).toBe('statement');
  });

  it('still makes the image when the site cannot be opened, and says why', async () => {
    const t = setup({ design: { ...DESIGN, layout: 'browser_hero' } });
    t.browser.captureResult = new SiteCaptureError('could not open housiee.com: timeout');
    const result = await t.service.create({ ...REQUEST, url: 'https://housiee.com' });
    expect(result.design.layout).toBe('statement');
    expect(result.sources).toMatchObject({ siteError: 'could not open housiee.com: timeout', screenshotsTaken: 0 });
  });

  it('refuses a private link with 422 before opening anything', async () => {
    const t = setup();
    await expect(t.service.create({ ...REQUEST, url: 'http://169.254.169.254/latest' })).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
    expect(t.prisma.brand.findFirst).not.toHaveBeenCalled();
    expect(t.browser.renders).toHaveLength(0);
  });

  it('a link whose name resolves privately is refused as 422, not designed around', async () => {
    const t = setup();
    t.browser.captureResult = new UnsafeUrlError('that host is not on the public internet');
    await expect(t.service.create({ ...REQUEST, url: 'https://rebind.example' })).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
    expect(t.ai.generateObject).not.toHaveBeenCalled();
  });

  it('steps JPEG quality down until the render fits the platform limit', async () => {
    const t = setup();
    t.browser.captureResult = await capture();
    const small = await jpeg(1080, 1350);
    t.browser.renderBytes = async (quality) => (quality > 74 ? Buffer.concat([small, Buffer.alloc(9 * 1_048_576)]) : small);
    await t.service.create({ ...REQUEST, url: 'https://housiee.com' });
    expect(t.browser.renders.map((render) => render.quality)).toEqual([90, 82, 74]);
  });

  it('refuses an Instagram render that post-agent would refuse', async () => {
    const t = setup();
    t.browser.captureResult = await capture();
    t.browser.renderBytes = () => jpeg(1080, 300);
    await expect(t.service.create({ ...REQUEST, url: 'https://housiee.com' })).rejects.toThrow('aspect ratio');
  });
});

// ── Guard and provider ──────────────────────────────────────────────────────

describe('post image: service key', () => {
  const config = (key: string) => ({ getOrThrow: () => ({ postImage: { serviceApiKey: key } }) }) as never;
  const context = (authorization?: string) =>
    ({ switchToHttp: () => ({ getRequest: () => ({ headers: authorization ? { authorization } : {} }) }) }) as never;

  it('lets the right bearer key through', () => {
    expect(new ServiceKeyGuard(config('k'.repeat(40))).canActivate(context(`Bearer ${'k'.repeat(40)}`))).toBe(true);
  });

  it('refuses a missing or wrong key', () => {
    const guard = new ServiceKeyGuard(config('k'.repeat(40)));
    expect(() => guard.canActivate(context())).toThrow(UnauthorizedException);
    expect(() => guard.canActivate(context('Bearer nope'))).toThrow(UnauthorizedException);
    expect(() => guard.canActivate(context('k'.repeat(40)))).toThrow(UnauthorizedException);
  });

  it('is off, not open, without a configured key', () => {
    expect(() => new ServiceKeyGuard(config('')).canActivate(context('Bearer '))).toThrow(ServiceUnavailableException);
  });
});

describe('post image: Anthropic vision', () => {
  it('sends the images as base64 blocks before the prompt', async () => {
    const parse = jest.fn(async (_body: Record<string, any>) => ({
      parsed_output: DESIGN,
      model: 'claude-opus-5',
      stop_reason: 'end_turn',
      stop_details: null,
      usage: { input_tokens: 10, output_tokens: 2 },
    }));
    const provider = new AnthropicProvider(
      { apiKey: 'k', model: 'claude-opus-5', maxTokens: 16_000, effort: 'high', timeoutMs: 1000, maxRetries: 0 },
      { messages: { parse } } as never,
    );
    const data = Buffer.from([0xff, 0xd8, 0xff]);
    await provider.generateObject({ prompt: 'design it', images: [{ mediaType: 'image/jpeg', data }], schema: PostDesignSchema, schemaName: 'x' });
    await provider.generateObject({ prompt: 'no images', schema: PostDesignSchema, schemaName: 'x' });

    const [withImages, without] = parse.mock.calls.map(([body]) => body);
    expect(withImages.messages[0].content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: data.toString('base64') } },
      { type: 'text', text: 'design it' },
    ]);
    expect(without.messages[0].content).toBe('no images');
  });
});
