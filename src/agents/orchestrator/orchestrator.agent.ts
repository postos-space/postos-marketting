import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AssetKind, ContentStatus, ContentType, Prisma } from '@prisma/client';
import {
  GeneratedAssetService,
  UploadedAsset,
} from '../../assets/generated-asset.service.js';
import { AppConfig, CONFIG_KEY } from '../../config/configuration.js';
import {
  AspectRatio,
  getAspectRatioSpec,
  resolveAspectRatio,
} from '../../config/image-dimensions.config.js';
import { getPlatformProfile, platformSupports } from '../../config/platform.config.js';
import { GenerationQualityError } from '../../common/errors/app.errors.js';
import { GenerationTrace } from '../../common/observability/generation-trace.js';
import { safeErrorMessage } from '../../common/observability/redact.js';
import { ImageGenerationService } from '../../image/image-generation.service.js';
import { ImageRendererService } from '../../image/image-renderer.service.js';
import {
  ComposeResult,
  LayoutComposerService,
} from '../../image/layout-composer.service.js';
import { CreativeMemoryService } from '../../memory/creative-memory.service.js';
import { MemoryService } from '../../memory/memory.service.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { StorageService } from '../../storage/storage.service.js';
import { AnalyticsService } from '../../analytics/analytics.service.js';
import {
  CarouselDesignSystem,
  CarouselSlide,
  Copy,
  QaFinding,
  QaResult,
  Strategy,
  VideoPlan,
  VisualSpec,
  VisualTextElement,
} from '../agent.schemas.js';
import { GenerationContext } from '../agent.types.js';
import { CarouselAgent } from '../carousel/carousel.agent.js';
import { CopywriterAgent } from '../copywriter/copywriter.agent.js';
import { HashtagAgent } from '../hashtag/hashtag.agent.js';
import { QaSubject, QualityAgent } from '../quality/quality.agent.js';
import { StrategyAgent } from '../strategy/strategy.agent.js';
import { VideoPlanAgent } from '../video/video-plan.agent.js';
import { VisualAgent } from '../visual/visual.agent.js';

export interface OrchestrateInput {
  contentId: string;
  requestId: string;
  jobId?: string;
  aspectRatio?: string;
}

export interface OrchestrateResult {
  contentId: string;
  status: ContentStatus;
  attempts: number;
  qa: QaResult;
}

/** The generated backdrop, before any text is drawn over it. */
interface SceneImage {
  buffer: Buffer;
  contentType: string;
  provider: string;
}

/** One rendered creative, held in memory until QA approves the attempt. */
interface RenderedCreative {
  slideNumber: number;
  purpose?: string;
  headline: string;
  subtitle?: string;
  body?: string;
  cta?: string;
  imagePrompt: string;
  aiImage: SceneImage;
  rendered: { buffer: Buffer; contentType: string; width: number; height: number };
  layout: ComposeResult;
}

interface AttemptOutcome {
  strategy: Strategy;
  copy: Copy;
  hashtags: string[];
  visual?: VisualSpec;
  carouselDesign?: CarouselDesignSystem;
  carouselSlides?: CarouselSlide[];
  videoPlan?: VideoPlan;
  creatives: RenderedCreative[];
  qa: QaResult;
}

/**
 * The Postos orchestrator (§8).
 *
 * It owns the workflow end to end: loading context, selecting which sub-agents
 * the request actually needs, running them in a fixed order, calling tools, and
 * persisting the result. Sub-agents never call each other (§7) — every hop goes
 * through here, which is what makes the pipeline traceable and testable.
 */
@Injectable()
export class OrchestratorAgent {
  readonly name = 'OrchestratorAgent';
  private readonly logger = new Logger(OrchestratorAgent.name);
  private readonly config: AppConfig;

  constructor(
    private readonly prisma: PrismaService,
    private readonly memory: MemoryService,
    private readonly creativeMemory: CreativeMemoryService,
    private readonly strategyAgent: StrategyAgent,
    private readonly copywriterAgent: CopywriterAgent,
    private readonly hashtagAgent: HashtagAgent,
    private readonly visualAgent: VisualAgent,
    private readonly carouselAgent: CarouselAgent,
    private readonly videoPlanAgent: VideoPlanAgent,
    private readonly qualityAgent: QualityAgent,
    private readonly imageGeneration: ImageGenerationService,
    private readonly renderer: ImageRendererService,
    private readonly layout: LayoutComposerService,
    private readonly assets: GeneratedAssetService,
    private readonly analytics: AnalyticsService,
    configService: ConfigService,
  ) {
    this.config = configService.getOrThrow<AppConfig>(CONFIG_KEY);
  }

  async execute(input: OrchestrateInput): Promise<OrchestrateResult> {
    const trace = new GenerationTrace({
      requestId: input.requestId,
      jobId: input.jobId,
      contentId: input.contentId,
    });

    const content = await this.prisma.content.findUnique({
      where: { id: input.contentId },
      include: {
        brand: { include: { guidelines: { orderBy: { priority: 'desc' } } } },
        product: true,
        campaign: true,
      },
    });

    if (!content) {
      throw new NotFoundException(`Content ${input.contentId} not found`);
    }
    if (!platformSupports(content.platform, content.contentType)) {
      throw new BadRequestException(
        `${content.platform} does not support ${content.contentType}`,
      );
    }

    await this.prisma.content.update({
      where: { id: content.id },
      data: { status: ContentStatus.GENERATING, error: null },
    });

    try {
      const context = await this.buildContext({
        content,
        requestId: input.requestId,
        aspectRatio: input.aspectRatio,
        trace,
      });

      const maxAttempts = this.config.generation.qaMaxAttempts;
      let previousIssues: string[] | undefined;
      let lastOutcome: AttemptOutcome | undefined;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const outcome = await this.runAttempt(
          { ...context, attempt, previousIssues },
          trace,
          // Re-use the previous attempt's *scenes* when only the copy was at
          // fault — regenerating a good backdrop costs money and adds latency.
          // The text layer is always redrawn; see `reusableScenes`.
          this.reusableScenes(lastOutcome),
        );
        lastOutcome = outcome;

        if (outcome.qa.passed) {
          const result = await this.persist(content.id, context, outcome, trace);
          return { ...result, attempts: attempt };
        }

        previousIssues = outcome.qa.issues.map((issue) => issue.message);
        trace.record({
          step: 'qa.rejected',
          agent: this.qualityAgent.name,
          latencyMs: 0,
          status: 'error',
          attempt,
          meta: { issueCount: outcome.qa.issues.length },
        });
        this.logger.warn(
          `QA rejected attempt ${attempt}/${maxAttempts} for content ${content.id}: ${previousIssues.join('; ')}`,
        );
      }

      // Retry budget exhausted (§17): fail loudly rather than publishing
      // something that failed review.
      throw new GenerationQualityError(
        lastOutcome?.qa.issues.map((issue) => issue.message) ?? ['unknown'],
        maxAttempts,
      );
    } catch (error) {
      await this.prisma.content.update({
        where: { id: content.id },
        data: {
          status: ContentStatus.FAILED,
          error: safeErrorMessage(error),
          trace: trace.toJSON() as Prisma.InputJsonValue,
        },
      });
      await this.analytics.recordTrace({
        brandId: content.brandId,
        contentId: content.id,
        requestId: input.requestId,
        jobId: input.jobId,
        trace,
        status: 'error',
      });
      throw error;
    }
  }

  /** Steps 1–6 of §8: load everything the agents reason over. */
  private async buildContext(params: {
    content: Prisma.ContentGetPayload<{
      include: {
        brand: { include: { guidelines: true } };
        product: true;
        campaign: true;
      };
    }>;
    requestId: string;
    aspectRatio?: string;
    trace: GenerationTrace;
  }): Promise<GenerationContext> {
    const { content, requestId, trace } = params;
    const profile = getPlatformProfile(content.platform);

    const aspectRatio: AspectRatio = resolveAspectRatio(
      content.platform,
      profile.supportedAspectRatios,
      params.aspectRatio,
      profile.defaultAspectRatio,
    );

    const topic =
      content.topic?.trim() ||
      content.campaign?.keyMessage?.trim() ||
      content.product?.name ||
      content.brand.name;

    const retrievalQuery = [
      topic,
      content.product?.name,
      content.campaign?.name,
      content.objective,
      profile.label,
    ]
      .filter(Boolean)
      .join(' ');

    const [memories, priors] = await Promise.all([
      trace.track({ step: 'memory.recall', tool: 'MemoryService' }, () =>
        this.memory.recall({
          brandId: content.brandId,
          query: retrievalQuery,
          platform: content.platform,
          limit: 14,
        }),
      ),
      trace.track({ step: 'memory.priors', tool: 'CreativeMemoryService' }, () =>
        this.creativeMemory.getBrandPriors(content.brandId, content.platform),
      ),
    ]);

    return {
      requestId,
      brand: content.brand,
      product: content.product,
      campaign: content.campaign,
      platform: content.platform,
      platformProfile: profile,
      contentType: content.contentType,
      objective: content.objective,
      topic,
      aspectRatio,
      memories,
      priors,
      priorLines: this.creativeMemory.formatPriorsForPrompt(priors),
      attempt: 1,
    };
  }

  /**
   * Steps 7–13: select and run the agents this content type needs, then review.
   *
   * The agent set is chosen by content type — a LinkedIn text post never touches
   * the visual agent or the image tools (§25).
   */
  private async runAttempt(
    context: GenerationContext,
    trace: GenerationTrace,
    scenes: Map<string, SceneImage> | null,
  ): Promise<AttemptOutcome> {
    const strategy = await this.runAgent(trace, 'agent.strategy', context.attempt, () =>
      this.strategyAgent.run(context),
    );

    const copy = await this.runAgent(trace, 'agent.copywriter', context.attempt, () =>
      this.copywriterAgent.run(context, strategy),
    );

    const hashtags = await this.runAgent(trace, 'agent.hashtag', context.attempt, () =>
      this.hashtagAgent.run(context, strategy, copy),
    );

    const outcome: AttemptOutcome = {
      strategy,
      copy,
      hashtags,
      creatives: [],
      qa: { passed: false, issues: [], warnings: [] },
    };

    switch (context.contentType) {
      case ContentType.TEXT:
        // Text-only flow (§25): no visual agent, no image tools.
        break;

      case ContentType.IMAGE_POST: {
        const visual = await this.runAgent(trace, 'agent.visual', context.attempt, () =>
          this.visualAgent.run(context, strategy, copy),
        );
        outcome.visual = visual;
        outcome.creatives = [
          await this.buildCreative({
            context,
            trace,
            slideNumber: 1,
            imagePrompt: visual.imagePrompt,
            textElements: visual.textElements,
            headline: copy.headline,
            subtitle: copy.subtitle,
            cta: copy.cta,
            scenes,
          }),
        ];
        break;
      }

      case ContentType.CAROUSEL: {
        const plan = await this.runAgent(trace, 'agent.carousel', context.attempt, () =>
          this.carouselAgent.run(context, strategy, copy),
        );
        outcome.carouselDesign = plan.design;
        outcome.carouselSlides = plan.slides;
        outcome.creatives = await this.buildCarouselCreatives(
          context,
          trace,
          plan.design,
          plan.slides,
          scenes,
        );
        break;
      }

      case ContentType.VIDEO: {
        // MVP: a structured plan, no rendered video (§6).
        outcome.videoPlan = await this.runAgent(
          trace,
          'agent.videoPlan',
          context.attempt,
          () => this.videoPlanAgent.run(context, strategy, copy),
        );
        break;
      }
    }

    const primary = outcome.creatives[0];
    const canvas = getAspectRatioSpec(context.aspectRatio).canvas;

    outcome.qa = await this.runAgent(trace, 'agent.quality', context.attempt, () =>
      this.qualityAgent.run(context, {
          strategy: outcome.strategy,
          copy: outcome.copy,
          hashtags: outcome.hashtags,
          slideCount:
            context.contentType === ContentType.CAROUSEL
              ? outcome.creatives.length
              : undefined,
          image: primary
            ? {
                width: primary.rendered.width,
                height: primary.rendered.height,
                expectedWidth: canvas.width,
                expectedHeight: canvas.height,
                boxes: primary.layout.boxes,
                hasLogo: primary.layout.boxes.some((box) => box.kind === 'logo'),
                bytes: primary.rendered.buffer.length,
              }
            : undefined,
      } satisfies QaSubject),
    );

    return outcome;
  }

  /**
   * Runs one agent, recording provider, model, and latency on the trace (§30).
   * Errors are recorded and rethrown — tracing never changes control flow.
   */
  private async runAgent<T>(
    trace: GenerationTrace,
    step: string,
    attempt: number,
    fn: () => Promise<{ output: T; meta: { agent: string; provider: string; model: string; latencyMs: number } }>,
  ): Promise<T> {
    const startedAt = Date.now();
    try {
      const result = await fn();
      trace.record({
        step,
        agent: result.meta.agent,
        provider: result.meta.provider,
        model: result.meta.model,
        latencyMs: result.meta.latencyMs || Date.now() - startedAt,
        status: 'ok',
        attempt,
      });
      return result.output;
    } catch (error) {
      trace.record({
        step,
        latencyMs: Date.now() - startedAt,
        status: 'error',
        attempt,
        error: safeErrorMessage(error),
      });
      throw error;
    }
  }

  /**
   * The previous attempt's scenes, when QA found nothing wrong with the image or
   * layout — only copy-level problems.
   *
   * Only the *scene* carries over. The rendered buffer cannot: `buildCreative`
   * burns the headline, subtitle and CTA into the pixels, so reusing a render
   * from the attempt whose copy was rejected would publish an image whose text
   * disagrees with the copy stored alongside it — and would hand QA the old
   * attempt's layout boxes to check the new copy against.
   *
   * Keyed by image prompt rather than by slide number, so a scene is only reused
   * for a request that is byte-for-byte the one that produced it. A regenerated
   * slide with a reworded `visualPrompt` pays for a new scene, which keeps the
   * `imagePrompt` we persist an accurate description of the stored pixels.
   */
  private reusableScenes(previous?: AttemptOutcome): Map<string, SceneImage> | null {
    if (!previous?.creatives.length) return null;
    const imageProblems = previous.qa.issues.filter(
      (issue: QaFinding) => issue.category === 'image',
    );
    if (imageProblems.length > 0) return null;

    return new Map(
      previous.creatives.map((creative) => [creative.imagePrompt, creative.aiImage]),
    );
  }

  /** Steps 11–12: generate the scene, then render exact text over it. */
  private async buildCreative(params: {
    context: GenerationContext;
    trace: GenerationTrace;
    slideNumber: number;
    imagePrompt: string;
    textElements: VisualTextElement[];
    headline: string;
    subtitle?: string;
    body?: string;
    cta?: string;
    purpose?: string;
    /** Backdrops from a previous attempt, keyed by the prompt that made them. */
    scenes?: Map<string, SceneImage> | null;
  }): Promise<RenderedCreative> {
    const { context, trace } = params;
    const spec = getAspectRatioSpec(context.aspectRatio);

    const reusedScene = params.scenes?.get(params.imagePrompt);

    let aiImage: SceneImage;
    if (reusedScene) {
      aiImage = reusedScene;
      trace.record({
        step: 'image.scene.reused',
        tool: 'ImageGenerationService',
        latencyMs: 0,
        status: 'ok',
        attempt: context.attempt,
        meta: { slide: params.slideNumber },
      });
    } else {
      aiImage = await this.imageGeneration.generate(
        {
          prompt: params.imagePrompt,
          quality: 'high',
          size: spec.providerSize,
          outputFormat: 'jpeg',
        },
        trace,
      );
    }

    const logoSource = this.resolveLogoSource(context.brand);

    const layout = this.layout.compose({
      canvas: spec.canvas,
      brand: {
        primaryColor: context.brand.primaryColor,
        secondaryColor: context.brand.secondaryColor,
        accentColor: context.brand.accentColor,
        fontFamily: context.brand.fontFamily,
      },
      backgroundImage: { kind: 'buffer', buffer: aiImage.buffer },
      elements: params.textElements,
      logo: logoSource,
      output: { format: 'jpeg', quality: 92 },
    });

    const rendered = await trace.track(
      {
        step: 'image.render',
        tool: 'ImageRendererService',
        meta: { slide: params.slideNumber },
      },
      () => this.renderer.render(layout.spec),
    );

    return {
      slideNumber: params.slideNumber,
      purpose: params.purpose,
      headline: params.headline,
      subtitle: params.subtitle,
      body: params.body,
      cta: params.cta,
      imagePrompt: params.imagePrompt,
      aiImage: {
        buffer: aiImage.buffer,
        contentType: aiImage.contentType,
        provider: aiImage.provider,
      },
      rendered,
      layout,
    };
  }

  /**
   * The brand logo, if it points at an object the brand actually owns.
   *
   * `BrandsService` rejects foreign keys on write, but the renderer downloads
   * with the application's bucket credentials, so it re-checks rather than
   * trusting a stored value — rows written before that validation existed would
   * otherwise still be honoured. A skipped logo is already a QA warning, which
   * is the right way for this to surface.
   */
  private resolveLogoSource(
    brand: { id: string; logoAssetKey: string | null },
  ): { kind: 'storageKey'; key: string } | undefined {
    const key = brand.logoAssetKey;
    if (!key) return undefined;

    if (!StorageService.isKeyOwnedByBrand(key, brand.id)) {
      this.logger.error(
        `Refusing to render logo for brand ${brand.id}: asset key is outside the brand's own storage prefix`,
      );
      return undefined;
    }
    return { kind: 'storageKey', key };
  }

  /** Slides share one design system, so they are built from the same spec. */
  private async buildCarouselCreatives(
    context: GenerationContext,
    trace: GenerationTrace,
    design: CarouselDesignSystem,
    slides: CarouselSlide[],
    scenes: Map<string, SceneImage> | null,
  ): Promise<RenderedCreative[]> {
    const creatives: RenderedCreative[] = [];

    // Sequential rather than parallel: the image Worker is a shared, rate-limited
    // resource, and a burst of parallel requests turns into 429s.
    for (const slide of slides) {
      const textElements: VisualTextElement[] = [
        { type: 'headline', text: slide.headline, placement: 'top' },
      ];
      if (slide.body?.trim()) {
        textElements.push({ type: 'body', text: slide.body, placement: 'bottom' });
      }
      if (slide.cta?.trim()) {
        textElements.push({ type: 'cta', text: slide.cta, placement: 'bottom' });
      }

      creatives.push(
        await this.buildCreative({
          context,
          trace,
          slideNumber: slide.number,
          purpose: slide.purpose,
          // Fold the shared design system into every slide prompt so the deck
          // reads as one piece.
          imagePrompt: `${slide.visualPrompt}. Visual style: ${design.visualStyle}. Background: ${design.backgroundStyle}. Palette: ${design.colorPalette.join(', ')}`,
          textElements,
          headline: slide.headline,
          body: slide.body,
          cta: slide.cta,
          scenes,
        }),
      );
    }

    return creatives;
  }

  /** Steps 14–16: persist content, creatives, assets, and memory. */
  private async persist(
    contentId: string,
    context: GenerationContext,
    outcome: AttemptOutcome,
    trace: GenerationTrace,
  ): Promise<Omit<OrchestrateResult, 'attempts'>> {
    const spec = getAspectRatioSpec(context.aspectRatio);

    const features = this.creativeMemory.extractFeatures({
      platform: context.platform,
      contentType: context.contentType,
      topic: context.topic,
      hook: outcome.copy.hook,
      tone: outcome.strategy.tone,
      cta: outcome.copy.cta,
      visualStyle: outcome.visual?.style ?? outcome.carouselDesign?.visualStyle,
    });

    const isCarousel = outcome.creatives.length > 1;

    // 1. Every object into storage before the database is touched. An upload
    //    that fails here leaves the previous generation intact and untouched;
    //    doing it the other way round would let `COMPLETED` become visible with
    //    no images behind it.
    const uploads: Array<{
      creative: RenderedCreative;
      assets: UploadedAsset[];
    }> = [];
    for (const creative of outcome.creatives) {
      uploads.push({
        creative,
        assets: [
          // Keep the raw AI scene alongside the final render: it is what makes a
          // re-render possible without paying for generation again.
          await this.assets.upload({
            brandId: context.brand.id,
            contentId,
            kind: AssetKind.AI_IMAGE,
            buffer: creative.aiImage.buffer,
            contentType: creative.aiImage.contentType,
            scope: 'ai-images',
            suffix: `slide${creative.slideNumber}-scene`,
            provider: creative.aiImage.provider,
            metadata: { prompt: creative.imagePrompt, size: spec.providerSize },
          }),
          await this.assets.upload({
            brandId: context.brand.id,
            contentId,
            kind: isCarousel ? AssetKind.CAROUSEL_SLIDE : AssetKind.RENDERED_IMAGE,
            buffer: creative.rendered.buffer,
            contentType: creative.rendered.contentType,
            scope: isCarousel ? 'slides' : 'renders',
            suffix: `slide${creative.slideNumber}`,
            provider: 'sharp-svg',
            metadata: { aspectRatio: context.aspectRatio },
          }),
        ],
      });
    }

    // 2. Note what the new creatives are about to replace. Deleting a Creative
    //    cascades its GeneratedAsset rows away (see schema.prisma), which
    //    discards the only record of where those bytes live — so the keys have
    //    to be read before the delete, not after.
    const superseded = await this.prisma.generatedAsset.findMany({
      where: { creative: { contentId } },
      select: { storageKey: true },
    });

    // 3. One transaction, with the status flip last: no reader sees COMPLETED
    //    content until its creatives and assets are durable, and a failure
    //    part-way through leaves the previous generation in place rather than a
    //    half-replaced one.
    await this.prisma.$transaction(
      async (tx) => {
        await tx.creative.deleteMany({ where: { contentId } });

        for (const { creative, assets } of uploads) {
          const row = await tx.creative.create({
            data: {
              contentId,
              slideNumber: creative.slideNumber,
              purpose: creative.purpose ?? null,
              headline: creative.headline,
              subtitle: creative.subtitle ?? null,
              body: creative.body ?? null,
              cta: creative.cta ?? null,
              aspectRatio: context.aspectRatio,
              width: creative.rendered.width,
              height: creative.rendered.height,
              imagePrompt: creative.imagePrompt,
              renderSpec: sanitizeRenderSpec(creative.layout) as Prisma.InputJsonValue,
              features: features as Prisma.InputJsonValue,
            },
          });

          await this.assets.recordUploaded(
            assets.map((asset) => ({ ...asset, creativeId: row.id })),
            tx,
          );
        }

        await tx.content.update({
          where: { id: contentId },
          data: {
            status: ContentStatus.COMPLETED,
            strategy: outcome.strategy,
            copy: outcome.copy,
            hashtags: outcome.hashtags,
            visual: (outcome.visual ?? null) as unknown as Prisma.InputJsonValue,
            slides: (outcome.carouselSlides
              ? { design: outcome.carouselDesign, slides: outcome.carouselSlides }
              : outcome.videoPlan
                ? { videoPlan: outcome.videoPlan }
                : null) as unknown as Prisma.InputJsonValue,
            qa: outcome.qa,
            trace: trace.toJSON() as Prisma.InputJsonValue,
            error: null,
          },
        });
      },
      // A carousel writes up to 20 creatives plus their assets; the default 5s
      // budget is tight for that, and all the slow work is already done.
      { timeout: 30_000 },
    );

    // 4. The superseded rows are gone, so reclaim their bytes. After the commit
    //    and best-effort: if this fails the objects leak, which is strictly
    //    better than failing a generation that has already succeeded.
    if (superseded.length) {
      await this.assets.deleteObjects(superseded.map((asset) => asset.storageKey));
    }

    // Episodic + statistical memory for the next generation to learn from.
    await this.creativeMemory.recordCreative({
      brandId: context.brand.id,
      contentId,
      platform: context.platform,
      features,
      summary: `${context.platformProfile.label} ${context.contentType.toLowerCase()} — "${outcome.copy.headline}" (hook: ${outcome.copy.hook})`,
    });

    await this.analytics.recordTrace({
      brandId: context.brand.id,
      contentId,
      requestId: context.requestId,
      trace,
      status: 'ok',
    });

    return { contentId, status: ContentStatus.COMPLETED, qa: outcome.qa };
  }
}

/**
 * Render specs are persisted for reproducibility, but image buffers must not go
 * into a JSON column — they are replaced with a marker.
 */
function sanitizeRenderSpec(layout: ComposeResult): unknown {
  return {
    canvas: layout.spec.canvas,
    brand: layout.spec.brand,
    output: layout.spec.output,
    boxes: layout.boxes,
    elements: layout.spec.elements.map((element) =>
      element.type === 'image'
        ? { ...element, source: { kind: 'omitted' } }
        : element,
    ),
    backgroundImage: layout.spec.backgroundImage ? { kind: 'omitted' } : undefined,
  };
}
