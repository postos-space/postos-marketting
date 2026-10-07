import { Injectable, Logger } from '@nestjs/common';
import { AssetKind, type Brand } from '@prisma/client';
import sharp from 'sharp';
import type { VisualTextElement } from '../../agents/agent.schemas.js';
import { GeneratedAssetService } from '../../assets/generated-asset.service.js';
import { sniffContentType } from '../../common/utils/image.util.js';
import { safeErrorMessage } from '../../common/observability/redact.js';
import { getAspectRatioSpec, type AspectRatio } from '../../config/image-dimensions.config.js';
import { ImageGenerationService } from '../../image/image-generation.service.js';
import { ImageRendererService } from '../../image/image-renderer.service.js';
import { LayoutComposerService } from '../../image/layout-composer.service.js';
import { StorageService } from '../../storage/storage.service.js';
import {
  INSTAGRAM_MAX_ASPECT_RATIO,
  INSTAGRAM_MAX_JPEG_BYTES,
  INSTAGRAM_MIN_ASPECT_RATIO,
  type RenderSpecInput,
} from '../marketing.schemas.js';

/**
 * The one JPEG an image post carries (build plan §7.4, D6/D7).
 *
 * GENERATE: an AI backdrop from ImageGenerationService with the headline drawn
 * over it by ImageRendererService — the model never renders text. USER_UPLOAD:
 * the user's own file, checked and used as-is; generation never runs for it.
 */

export class ImagePreparationError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'ImagePreparationError';
  }
}

export interface PreparedImage {
  /** Object key in our storage, kept so a handoff can re-upload it. */
  key: string;
  bytes: Buffer;
  source: 'GENERATE' | 'USER_UPLOAD';
}

/** Lower JPEG quality one step at a time until the render fits Instagram's limit. */
const QUALITY_STEPS = [90, 82, 74, 66];

/** Instagram feed renders at 4:5; other image posts at 1:1. */
export function aspectRatioFor(platforms: readonly string[]): AspectRatio {
  return platforms.includes('INSTAGRAM') ? '4:5' : '1:1';
}

/**
 * JPEG by magic bytes and by decoder, under the size limit, and within
 * Instagram's aspect ratio as post-agent measures it (after EXIF rotation,
 * with its 0.005 tolerance) — or it is refused. A user's image is checked here,
 * on upload, so a photo post-agent would refuse never costs a Writer call.
 */
export async function assertInstagramJpeg(buffer: Buffer): Promise<void> {
  if (buffer.length > INSTAGRAM_MAX_JPEG_BYTES) {
    throw new ImagePreparationError(
      `image is ${(buffer.length / 1_048_576).toFixed(1)} MB; the limit is 8 MB`,
    );
  }
  if (sniffContentType(buffer) !== 'image/jpeg') {
    throw new ImagePreparationError('image is not a JPEG');
  }
  let shown: { width: number; height: number };
  try {
    const metadata = await sharp(buffer).metadata();
    if (metadata.format !== 'jpeg' || !metadata.width || !metadata.height) {
      throw new ImagePreparationError('image is not a readable JPEG');
    }
    // EXIF orientations 5–8 turn the image a quarter: it is shown height × width.
    const turned = (metadata.orientation ?? 1) >= 5;
    shown = turned
      ? { width: metadata.height, height: metadata.width }
      : { width: metadata.width, height: metadata.height };
  } catch (error) {
    if (error instanceof ImagePreparationError) throw error;
    throw new ImagePreparationError(`image could not be decoded: ${safeErrorMessage(error)}`);
  }
  const ratio = shown.width / shown.height;
  if (ratio < INSTAGRAM_MIN_ASPECT_RATIO - 0.005 || ratio > INSTAGRAM_MAX_ASPECT_RATIO + 0.005) {
    throw new ImagePreparationError(
      `image is ${shown.width}x${shown.height} (${ratio.toFixed(2)}); Instagram needs an aspect ratio between ` +
        `${INSTAGRAM_MIN_ASPECT_RATIO} (4:5) and ${INSTAGRAM_MAX_ASPECT_RATIO} (1.91:1)`,
    );
  }
}

export function textElementsFor(spec: RenderSpecInput): VisualTextElement[] {
  const placement =
    spec.layoutId === 'headline_top' ? 'top' : spec.layoutId === 'headline_bottom' ? 'bottom' : 'center';
  const elements: VisualTextElement[] = [{ type: 'headline', text: spec.headline, placement }];
  if (spec.subtext?.trim()) {
    elements.push({ type: 'subtitle', text: spec.subtext.trim(), placement });
  }
  return elements;
}

@Injectable()
export class MarketingImageService {
  private readonly logger = new Logger(MarketingImageService.name);

  constructor(
    private readonly imageGeneration: ImageGenerationService,
    private readonly composer: LayoutComposerService,
    private readonly renderer: ImageRendererService,
    private readonly assets: GeneratedAssetService,
    private readonly storage: StorageService,
  ) {}

  /** The user's upload, or null while it has not arrived. Never generates. */
  async userImage(brandId: string, key: string | null): Promise<PreparedImage | null> {
    if (!key) return null;
    if (!StorageService.isKeyOwnedByBrand(key, brandId)) {
      throw new ImagePreparationError('the uploaded image does not belong to this brand');
    }
    if (!(await this.storage.exists(key))) return null;
    const { body } = await this.storage.download(key);
    await assertInstagramJpeg(body);
    return { key, bytes: body, source: 'USER_UPLOAD' };
  }

  async render(params: {
    brand: Pick<Brand, 'id' | 'primaryColor' | 'secondaryColor' | 'accentColor' | 'fontFamily' | 'logoAssetKey'>;
    contentId: string | null;
    renderSpec: RenderSpecInput;
    platforms: readonly string[];
  }): Promise<PreparedImage> {
    const { brand, renderSpec } = params;
    const spec = getAspectRatioSpec(aspectRatioFor(params.platforms));

    let backdrop: Buffer;
    try {
      backdrop = (
        await this.imageGeneration.generate({
          prompt: renderSpec.backdropPrompt,
          quality: 'high',
          size: spec.providerSize,
          outputFormat: 'jpeg',
        })
      ).buffer;
    } catch (error) {
      throw new ImagePreparationError(`backdrop generation failed: ${safeErrorMessage(error)}`);
    }

    const logo =
      brand.logoAssetKey && StorageService.isKeyOwnedByBrand(brand.logoAssetKey, brand.id)
        ? ({ kind: 'storageKey', key: brand.logoAssetKey } as const)
        : undefined;

    for (const quality of QUALITY_STEPS) {
      let rendered: Buffer;
      try {
        const layout = this.composer.compose({
          canvas: spec.canvas,
          brand: {
            primaryColor: brand.primaryColor,
            secondaryColor: brand.secondaryColor,
            accentColor: brand.accentColor,
            fontFamily: brand.fontFamily,
          },
          backgroundImage: { kind: 'buffer', buffer: backdrop },
          elements: textElementsFor(renderSpec),
          logo,
          output: { format: 'jpeg', quality },
        });
        rendered = (await this.renderer.render(layout.spec)).buffer;
      } catch (error) {
        throw new ImagePreparationError(`render failed: ${safeErrorMessage(error)}`);
      }
      if (rendered.length > INSTAGRAM_MAX_JPEG_BYTES) {
        this.logger.warn(`Render at quality ${quality} is ${rendered.length} bytes; stepping down`);
        continue;
      }

      const asset = await this.assets.storeImage({
        brandId: brand.id,
        contentId: params.contentId ?? undefined,
        kind: AssetKind.RENDERED_IMAGE,
        buffer: rendered,
        contentType: 'image/jpeg',
        scope: 'renders',
        suffix: 'marketing-brief',
        provider: 'sharp-svg',
        metadata: { layoutId: renderSpec.layoutId, quality },
      });
      return { key: asset.storageKey, bytes: rendered, source: 'GENERATE' };
    }

    throw new ImagePreparationError('render stays above 8 MB even at the lowest quality');
  }

  /** Bytes of an image prepared earlier, for a retry or a handoff re-upload. */
  async load(key: string): Promise<Buffer> {
    return (await this.storage.download(key)).body;
  }
}
