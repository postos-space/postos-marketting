import { Injectable, Logger } from '@nestjs/common';
import sharp, { type OverlayOptions, type Sharp } from 'sharp';
import { sanitizeColor } from '../common/utils/svg.util.js';
import { StorageService } from '../storage/storage.service.js';
import {
  ImageElement,
  ImageSource,
  RenderElement,
  RenderSpec,
  RenderedImage,
} from './dto/render-spec.js';
import { SvgLayerBuilder } from './svg-builder.js';

/**
 * Deterministic image composition (§14).
 *
 * The AI image is only ever the backdrop. Headlines, specs, CTAs, and the logo
 * are drawn here, from exact strings, so marketing text is always correct and
 * pixel-identical for the same spec (§36.9, §36.10).
 *
 * Composition order is the element order in the spec. Vector elements are
 * batched into SVG layers and raster images are composited by Sharp; batching
 * splits at each image so z-order is preserved.
 */
@Injectable()
export class ImageRendererService {
  private readonly logger = new Logger(ImageRendererService.name);

  constructor(private readonly storage: StorageService) {}

  async render(spec: RenderSpec): Promise<RenderedImage> {
    const width = Math.round(spec.canvas.width);
    const height = Math.round(spec.canvas.height);
    if (width < 16 || height < 16 || width > 8192 || height > 8192) {
      throw new Error(`Refusing to render an implausible canvas: ${width}x${height}`);
    }

    let pipeline = await this.buildBase(spec, width, height);

    const composites: OverlayOptions[] = [];
    for (const layer of this.buildLayers(spec, width, height)) {
      if (layer.kind === 'svg') {
        composites.push({ input: Buffer.from(layer.svg), top: 0, left: 0 });
      } else {
        const overlay = await this.prepareImageOverlay(layer.element, width, height);
        if (overlay) composites.push(overlay);
      }
    }

    if (composites.length) {
      pipeline = pipeline.composite(composites);
    }

    const format = spec.output?.format ?? 'jpeg';
    const quality = spec.output?.quality ?? 90;
    const encoded = await this.encode(pipeline, format, quality);

    return {
      buffer: encoded,
      width,
      height,
      contentType: `image/${format}`,
    };
  }

  /**
   * The backdrop: the generated scene resized with a cover fit (never
   * distorted), or a flat brand colour when there is no image.
   */
  private async buildBase(
    spec: RenderSpec,
    width: number,
    height: number,
  ): Promise<Sharp> {
    if (!spec.backgroundImage) {
      return sharp({
        create: {
          width,
          height,
          channels: 4,
          background: sanitizeColor(
            spec.backgroundColor ?? spec.brand.primaryColor,
            '#111111',
          ),
        },
      });
    }

    const source = await this.resolveSource(spec.backgroundImage);
    const resized = await sharp(source)
      .rotate() // honour EXIF orientation before cropping
      .resize({ width, height, fit: 'cover', position: 'attention' })
      .toBuffer();
    return sharp(resized);
  }

  /** Groups consecutive vector elements, splitting at raster images. */
  private buildLayers(
    spec: RenderSpec,
    width: number,
    height: number,
  ): Array<{ kind: 'svg'; svg: string } | { kind: 'image'; element: ImageElement }> {
    const ordered = this.orderElements(spec.elements ?? []);
    const layers: Array<
      { kind: 'svg'; svg: string } | { kind: 'image'; element: ImageElement }
    > = [];

    let builder = new SvgLayerBuilder({ width, height }, spec.brand.fontFamily);

    const flush = () => {
      if (!builder.isEmpty) layers.push({ kind: 'svg', svg: builder.toSvg() });
      builder = new SvgLayerBuilder({ width, height }, spec.brand.fontFamily);
    };

    for (const element of ordered) {
      if (element.type === 'image') {
        flush();
        layers.push({ kind: 'image', element });
      } else {
        builder.add(element);
      }
    }
    flush();

    return layers;
  }

  /** Stable sort by explicit `z`, falling back to declaration order. */
  private orderElements(elements: RenderElement[]): RenderElement[] {
    return elements
      .map((element, index) => ({ element, index }))
      .sort((a, b) => {
        const za = a.element.z ?? 0;
        const zb = b.element.z ?? 0;
        return za === zb ? a.index - b.index : za - zb;
      })
      .map((entry) => entry.element);
  }

  private async prepareImageOverlay(
    element: ImageElement,
    canvasWidth: number,
    canvasHeight: number,
  ): Promise<OverlayOptions | null> {
    const targetWidth = Math.round(Math.min(element.width, canvasWidth));
    const targetHeight = Math.round(Math.min(element.height, canvasHeight));
    if (targetWidth < 1 || targetHeight < 1) return null;

    try {
      const source = await this.resolveSource(element.source);
      const resized = await sharp(source)
        .resize({
          width: targetWidth,
          height: targetHeight,
          // `contain` protects logo aspect ratio; transparent padding keeps the
          // placement box intact.
          fit: element.fit ?? 'contain',
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        })
        .png()
        .toBuffer();

      const withOpacity =
        element.opacity !== undefined && element.opacity < 1
          ? await this.applyOpacity(resized, element.opacity)
          : resized;

      return {
        input: withOpacity,
        top: Math.max(0, Math.round(element.y)),
        left: Math.max(0, Math.round(element.x)),
      };
    } catch (error) {
      // A missing or unreadable logo must not fail the whole render; QA reports
      // the absent logo instead.
      this.logger.warn(
        `Skipping ${element.role ?? 'image'} overlay: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  private async applyOpacity(buffer: Buffer, opacity: number): Promise<Buffer> {
    const alpha = Math.round(Math.min(1, Math.max(0, opacity)) * 255);
    const { width, height } = await sharp(buffer).metadata();
    if (!width || !height) return buffer;

    return sharp(buffer)
      .composite([
        {
          input: {
            create: {
              width,
              height,
              channels: 4,
              background: { r: 0, g: 0, b: 0, alpha: alpha / 255 },
            },
          },
          blend: 'dest-in',
        },
      ])
      .png()
      .toBuffer();
  }

  private async resolveSource(source: ImageSource): Promise<Buffer> {
    if (source.kind === 'buffer') return source.buffer;
    const downloaded = await this.storage.download(source.key);
    return downloaded.body;
  }

  private encode(
    pipeline: Sharp,
    format: 'jpeg' | 'png' | 'webp',
    quality: number,
  ): Promise<Buffer> {
    switch (format) {
      case 'png':
        // Flatten first: JPEG-less transparency would otherwise darken edges.
        return pipeline.png({ compressionLevel: 9 }).toBuffer();
      case 'webp':
        return pipeline.webp({ quality }).toBuffer();
      default:
        return pipeline
          .flatten({ background: '#000000' })
          .jpeg({ quality, mozjpeg: true })
          .toBuffer();
    }
  }
}
