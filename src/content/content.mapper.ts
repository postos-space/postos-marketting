import { Injectable } from '@nestjs/common';
import {
  AssetKind,
  Content,
  ContentType,
  Creative,
  GeneratedAsset,
} from '@prisma/client';
import { GeneratedAssetService } from '../assets/generated-asset.service.js';
import {
  Copy,
  QaResult,
  Strategy,
  VideoPlan,
  VisualSpec,
} from '../agents/agent.schemas.js';
import {
  ContentResponse,
  ContentSlideResponse,
} from './dto/content-response.dto.js';

type ContentWithRelations = Content & {
  creatives: Creative[];
  assets: GeneratedAsset[];
};

/**
 * Maps database rows to the API response shapes in §27.
 *
 * The response varies by content type: an image post carries `visual`, a
 * carousel carries `slides`, and text carries neither. Asset URLs are signed
 * here, at the boundary, so storage keys never reach a client.
 */
@Injectable()
export class ContentMapper {
  constructor(private readonly assets: GeneratedAssetService) {}

  async toResponse(content: ContentWithRelations): Promise<ContentResponse> {
    const strategy = content.strategy as Strategy | null;
    const copy = content.copy as Copy | null;
    const visual = content.visual as VisualSpec | null;
    const qa = content.qa as QaResult | null;
    const slidesPayload = content.slides as
      | { slides?: unknown[]; videoPlan?: VideoPlan }
      | null;

    const base: ContentResponse = {
      id: content.id,
      platform: content.platform.toLowerCase(),
      contentType: content.contentType.toLowerCase(),
      status: content.status.toLowerCase(),
      topic: content.topic,
      brandId: content.brandId,
      productId: content.productId,
      campaignId: content.campaignId,
      hashtags: content.hashtags,
      createdAt: content.createdAt,
      updatedAt: content.updatedAt,
      error: content.error,
    };

    if (strategy) {
      base.strategy = {
        objective: content.objective.toLowerCase(),
        angle: strategy.angle,
        audience: strategy.audience,
        hook: strategy.hook,
        keyMessage: strategy.keyMessage,
        tone: strategy.tone,
        visualDirection: strategy.visualDirection,
      };
    }

    if (copy) {
      base.content = {
        hook: copy.hook,
        headline: copy.headline,
        body: copy.body,
        caption: copy.caption,
        cta: copy.cta,
      };
    }

    if (qa) {
      base.qa = {
        passed: qa.passed,
        warnings: qa.warnings.map((warning) => warning.message),
      };
    }

    switch (content.contentType) {
      case ContentType.IMAGE_POST: {
        const primary = content.creatives[0];
        const asset = this.renderedAssetFor(content.assets, primary?.id);
        base.visual = {
          concept: visual?.concept ?? '',
          aspectRatio: primary?.aspectRatio ?? visual?.aspectRatio ?? '1:1',
          imageUrl: asset ? await this.assets.resolveUrl(asset) : null,
          assetId: asset?.id ?? null,
        };
        break;
      }

      case ContentType.CAROUSEL: {
        base.slides = await Promise.all(
          content.creatives.map(async (creative): Promise<ContentSlideResponse> => {
            const asset = this.renderedAssetFor(content.assets, creative.id);
            return {
              number: creative.slideNumber,
              purpose: creative.purpose ?? undefined,
              headline: creative.headline ?? '',
              body: creative.body ?? '',
              imageUrl: asset ? await this.assets.resolveUrl(asset) : null,
              assetId: asset?.id ?? null,
            };
          }),
        );
        base.caption = copy?.caption;
        break;
      }

      case ContentType.VIDEO:
        base.videoPlan = slidesPayload?.videoPlan ?? null;
        break;

      case ContentType.TEXT:
        // Text posts carry no visual payload (§27).
        break;
    }

    return base;
  }

  /**
   * Prefers the final rendered image over the raw AI scene — the render is what
   * gets published; the scene is kept only for re-rendering.
   */
  private renderedAssetFor(
    assets: GeneratedAsset[],
    creativeId: string | undefined,
  ): GeneratedAsset | undefined {
    if (!creativeId) {
      return assets.find(
        (asset) =>
          asset.kind === AssetKind.RENDERED_IMAGE ||
          asset.kind === AssetKind.CAROUSEL_SLIDE,
      );
    }
    return assets.find(
      (asset) =>
        asset.creativeId === creativeId &&
        (asset.kind === AssetKind.RENDERED_IMAGE ||
          asset.kind === AssetKind.CAROUSEL_SLIDE),
    );
  }
}
