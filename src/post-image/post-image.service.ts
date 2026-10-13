import { Inject, Injectable, Logger, UnprocessableEntityException } from '@nestjs/common';
import type { Brand } from '@prisma/client';
import sharp from 'sharp';
import { AiService } from '../ai/ai.service.js';
import type { PromptImage } from '../ai/interfaces/ai-provider.interface.js';
import { safeErrorMessage } from '../common/observability/redact.js';
import { assertInstagramJpeg } from '../marketing-loop/image/marketing-image.service.js';
import { STORED_SIGNAL_MAX_AGE_MS } from '../marketing-loop/marketing.constants.js';
import { AgentRunRecorder, type RunHandle } from '../marketing-loop/services/agent-run.recorder.js';
import { SignalStore } from '../marketing-loop/services/signal-store.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  HEADLESS_BROWSER,
  SiteCaptureError,
  type HeadlessBrowser,
  type Screenshot,
  type SiteCapture,
} from './browser/headless-browser.js';
import {
  CANVASES,
  POST_DESIGN_SCHEMA_NAME,
  PostDesignSchema,
  type ImagePostPlatform,
  type Layout,
  normalizeDesign,
  type PostDesign,
  type TrendSource,
} from './post-image.schemas.js';
import { buildPostHtml, resolveDesign } from './post-template.pure.js';
import { buildPostDesignerPrompt, POST_DESIGNER_SYSTEM_PROMPT } from './prompts/post-designer.prompt.js';
import { buildTrendBrief } from './trend-brief.pure.js';
import { parsePublicUrl, UnsafeUrlError } from './url-safety.js';

export interface PostImageRequest {
  postosWorkspaceId: string;
  postosClientId: string;
  platform: ImagePostPlatform;
  /** What the post is about, in the user's words plus anything the chat knows. */
  brief: string;
  url?: string | null;
}

export interface PostImageResult {
  image: { contentType: 'image/jpeg'; base64: string; width: number; height: number; bytes: number };
  design: {
    layout: Layout;
    eyebrow: string | null;
    headline: string;
    subtext: string | null;
    cta: string | null;
    rationale: string;
  };
  sources: {
    /** The page the screenshots came from, after redirects. */
    url: string | null;
    /** Why the link could not be used; the image is then made without it. */
    siteError: string | null;
    screenshotsTaken: number;
    screenshotsUsed: number;
    trendSource: TrendSource;
    scoutSignals: number;
    brandLinked: boolean;
  };
  model: string;
}

/** Lower JPEG quality one step at a time until the render fits the platform's limit. */
const QUALITY_STEPS = [90, 82, 74, 66];
/** Screenshots are downscaled before the model sees them: detail past this costs tokens, not judgement. */
const VISION_MAX_EDGE = 1200;
const MAX_SCREENSHOTS = 5;

/**
 * One post image, made on request: screenshots of the user's link (when given),
 * a design from Claude looking at them and at the Scout's signals, rendered
 * through a fixed template. post-agent stores the JPEG as the user's media.
 */
@Injectable()
export class PostImageService {
  private readonly logger = new Logger(PostImageService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ai: AiService,
    private readonly signals: SignalStore,
    private readonly recorder: AgentRunRecorder,
    @Inject(HEADLESS_BROWSER) private readonly browser: HeadlessBrowser,
  ) {}

  async create(request: PostImageRequest): Promise<PostImageResult> {
    // Refused before any work: a bad link is the user's to fix, not ours to skip.
    let target: URL | null = null;
    if (request.url) {
      try {
        target = parsePublicUrl(request.url);
      } catch (error) {
        throw new UnprocessableEntityException({
          message: `That link can't be opened: ${safeErrorMessage(error)}`,
          code: 'URL_NOT_ALLOWED',
        });
      }
    }

    const brand = await this.prisma.brand.findFirst({
      where: { postosWorkspaceId: request.postosWorkspaceId, postosClientId: request.postosClientId },
    });

    const make = (run: RunHandle | null) => this.make(request, target, brand, run);
    if (!brand) return make(null);
    return this.recorder.track(
      {
        brandId: brand.id,
        agentType: 'marketing.post_image',
        input: { platform: request.platform, url: target?.hostname ?? null },
      },
      make,
      (result) => ({
        layout: result.design.layout,
        screenshotsTaken: result.sources.screenshotsTaken,
        screenshotsUsed: result.sources.screenshotsUsed,
        trendSource: result.sources.trendSource,
        bytes: result.image.bytes,
      }),
    );
  }

  private async make(
    request: PostImageRequest,
    target: URL | null,
    brand: Brand | null,
    run: RunHandle | null,
  ): Promise<PostImageResult> {
    const canvas = CANVASES[request.platform];

    let site: SiteCapture | null = null;
    let siteError: string | null = null;
    if (target) {
      try {
        site = await this.browser.capture(target, { maxScreenshots: MAX_SCREENSHOTS });
      } catch (error) {
        if (error instanceof UnsafeUrlError) {
          throw new UnprocessableEntityException({
            message: `That link can't be opened: ${error.message}`,
            code: 'URL_NOT_ALLOWED',
          });
        }
        if (!(error instanceof SiteCaptureError)) throw error;
        siteError = error.message;
        this.logger.warn(`Site capture failed, designing without it: ${error.message}`);
      }
    }
    const shots = site?.screenshots ?? [];

    const trend = buildTrendBrief(brand ? await this.signals.latestSelected(brand.id, STORED_SIGNAL_MAX_AGE_MS) : []);

    const prompt = buildPostDesignerPrompt({
      platform: request.platform,
      canvas,
      brief: request.brief,
      brand: brand
        ? {
            name: brand.name,
            description: brand.description,
            industry: brand.industry,
            targetAudience: brand.targetAudience,
            tone: brand.tone,
            colors: { primary: brand.primaryColor, secondary: brand.secondaryColor, accent: brand.accentColor },
          }
        : null,
      site: site
        ? { url: site.url, title: site.title, description: site.description, headings: site.headings, text: site.text }
        : null,
      screenshots: shots,
      trend,
    });

    const designed = await this.ai.generateObject({
      system: POST_DESIGNER_SYSTEM_PROMPT,
      prompt,
      images: await Promise.all(shots.map(forVision)),
      schema: PostDesignSchema,
      schemaName: POST_DESIGN_SCHEMA_NAME,
      maxTokens: 2000,
      purpose: 'post-image.design',
    });
    run?.setModel(designed.model);
    run?.addUsage(designed.usage);

    const design: PostDesign = normalizeDesign(designed.object, {
      background: brand?.primaryColor ?? '#111111',
      text: brand?.secondaryColor ?? '#FFFFFF',
      accent: brand?.accentColor ?? '#FF4D2E',
    });
    const resolved = resolveDesign(design, shots);
    const html = buildPostHtml({ canvas, design, resolved, fontFamily: brand?.fontFamily });
    const jpeg = await this.render(html, canvas, request.platform);

    return {
      image: {
        contentType: 'image/jpeg',
        base64: jpeg.toString('base64'),
        width: canvas.width,
        height: canvas.height,
        bytes: jpeg.length,
      },
      design: {
        layout: resolved.layout,
        eyebrow: design.eyebrow,
        headline: design.headline,
        subtext: design.subtext,
        cta: design.cta,
        rationale: design.rationale,
      },
      sources: {
        url: site?.url ?? null,
        siteError,
        screenshotsTaken: shots.length,
        screenshotsUsed: resolved.shots.length,
        trendSource: trend.source,
        scoutSignals: trend.signals,
        brandLinked: Boolean(brand),
      },
      model: designed.model,
    };
  }

  private async render(html: string, canvas: (typeof CANVASES)[ImagePostPlatform], platform: ImagePostPlatform): Promise<Buffer> {
    for (const quality of QUALITY_STEPS) {
      let jpeg: Buffer;
      try {
        jpeg = await this.browser.renderHtml(html, { width: canvas.width, height: canvas.height, quality });
      } catch (error) {
        throw new Error(`post image render failed: ${safeErrorMessage(error)}`);
      }
      if (jpeg.length > canvas.maxBytes) continue;
      // The same check post-agent makes for Instagram, so a refused image never reaches it.
      if (platform === 'INSTAGRAM') await assertInstagramJpeg(jpeg);
      return jpeg;
    }
    throw new Error('post image stays above the platform size limit even at the lowest quality');
  }
}

async function forVision(shot: Screenshot): Promise<PromptImage> {
  const data = await sharp(shot.bytes)
    .resize({ width: VISION_MAX_EDGE, height: VISION_MAX_EDGE, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 80 })
    .toBuffer();
  return { mediaType: 'image/jpeg', data };
}
