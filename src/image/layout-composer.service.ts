import { Injectable } from '@nestjs/common';
import { Dimensions } from '../config/image-dimensions.config.js';
import { VisualTextElement } from '../agents/agent.schemas.js';
import {
  BrandStyle,
  ImageSource,
  RenderElement,
  RenderSpec,
  TextAlign,
} from './dto/render-spec.js';
import { layoutText } from './svg-builder.js';

/**
 * Turns a VisualAgent text plan into concrete geometry.
 *
 * Layout is computed, not guessed by a model: elements are stacked inside
 * placement zones with fixed margins, type scale is derived from canvas width,
 * and the resulting boxes are returned so QA can verify overlap and safe-area
 * rules arithmetically rather than by asking an LLM to look at the picture.
 */

export interface LayoutBox {
  id: string;
  kind: 'headline' | 'subtitle' | 'body' | 'specs' | 'cta' | 'logo';
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ComposeInput {
  canvas: Dimensions;
  brand: BrandStyle;
  backgroundImage?: ImageSource;
  backgroundColor?: string;
  elements: VisualTextElement[];
  logo?: ImageSource;
  output?: RenderSpec['output'];
}

export interface ComposeResult {
  spec: RenderSpec;
  boxes: LayoutBox[];
}

type Zone = 'top' | 'center' | 'bottom';

interface ScaledType {
  headline: number;
  subtitle: number;
  body: number;
  specs: number;
  cta: number;
  badge: number;
}

@Injectable()
export class LayoutComposerService {
  compose(input: ComposeInput): ComposeResult {
    const { canvas, brand } = input;
    const margin = Math.round(canvas.width * 0.07);
    const contentWidth = canvas.width - margin * 2;
    const type = this.typeScale(canvas.width);

    const grouped = this.groupByZone(input.elements);
    const boxes: LayoutBox[] = [];
    const drawn: RenderElement[] = [];

    // Logo occupies the top-left corner; text zones account for it below.
    const logoSize = Math.round(canvas.width * 0.14);
    const hasLogo = Boolean(input.logo ?? brand.logo);
    const logoBottom = hasLogo ? margin + logoSize : margin;

    // Scrims first — text over photography needs guaranteed contrast.
    if (grouped.top.length) {
      drawn.push({
        type: 'gradient',
        x: 0,
        y: 0,
        width: canvas.width,
        height: Math.round(canvas.height * 0.52),
        direction: 'to-bottom',
        stops: [
          { offset: 0, color: '#000000', opacity: 0.72 },
          { offset: 1, color: '#000000', opacity: 0 },
        ],
        z: 0,
      });
    }
    if (grouped.bottom.length) {
      drawn.push({
        type: 'gradient',
        x: 0,
        y: Math.round(canvas.height * 0.48),
        width: canvas.width,
        height: Math.round(canvas.height * 0.52),
        direction: 'to-top',
        stops: [
          { offset: 0, color: '#000000', opacity: 0.78 },
          { offset: 1, color: '#000000', opacity: 0 },
        ],
        z: 0,
      });
    }

    // Top zone stacks downward from beneath the logo.
    let cursor = grouped.top.length ? logoBottom + Math.round(margin * 0.6) : logoBottom;
    for (const element of grouped.top) {
      cursor = this.place({
        element,
        zone: 'top',
        cursor,
        margin,
        contentWidth,
        canvas,
        type,
        brand,
        drawn,
        boxes,
        direction: 'down',
      });
    }

    // Bottom zone stacks upward from the bottom margin, so the visual order
    // stays the spec order.
    let bottomCursor = canvas.height - margin;
    for (const element of [...grouped.bottom].reverse()) {
      bottomCursor = this.place({
        element,
        zone: 'bottom',
        cursor: bottomCursor,
        margin,
        contentWidth,
        canvas,
        type,
        brand,
        drawn,
        boxes,
        direction: 'up',
      });
    }

    // Centre zone is measured as one block and centred as a whole.
    if (grouped.center.length) {
      const heights = grouped.center.map((element) =>
        this.measure(element, type, contentWidth),
      );
      const gap = Math.round(margin * 0.5);
      const total =
        heights.reduce((sum, h) => sum + h, 0) + gap * (grouped.center.length - 1);
      let centerCursor = Math.round((canvas.height - total) / 2);
      for (const element of grouped.center) {
        centerCursor =
          this.place({
            element,
            zone: 'center',
            cursor: centerCursor,
            margin,
            contentWidth,
            canvas,
            type,
            brand,
            drawn,
            boxes,
            direction: 'down',
          }) + gap;
      }
    }

    const logoSource = input.logo ?? brand.logo;
    if (logoSource) {
      drawn.push({
        type: 'image',
        source: logoSource,
        x: margin,
        y: margin,
        width: logoSize,
        height: Math.round(logoSize * 0.5),
        fit: 'contain',
        role: 'logo',
        z: 30,
      });
      boxes.push({
        id: 'logo',
        kind: 'logo',
        x: margin,
        y: margin,
        width: logoSize,
        height: Math.round(logoSize * 0.5),
      });
    }

    return {
      spec: {
        canvas,
        backgroundImage: input.backgroundImage,
        backgroundColor: input.backgroundColor,
        brand,
        elements: drawn,
        output: input.output ?? { format: 'jpeg', quality: 90 },
      },
      boxes,
    };
  }

  /** Type scale anchored to canvas width so every ratio reads consistently. */
  private typeScale(width: number): ScaledType {
    return {
      headline: Math.round(width * 0.085),
      subtitle: Math.round(width * 0.042),
      body: Math.round(width * 0.034),
      specs: Math.round(width * 0.038),
      cta: Math.round(width * 0.036),
      badge: Math.round(width * 0.028),
    };
  }

  private groupByZone(
    elements: VisualTextElement[],
  ): Record<Zone, VisualTextElement[]> {
    const grouped: Record<Zone, VisualTextElement[]> = {
      top: [],
      center: [],
      bottom: [],
    };
    for (const element of elements ?? []) {
      if (!element?.text?.trim() && !element?.items?.length) continue;
      grouped[this.zoneOf(element.placement)].push(element);
    }
    return grouped;
  }

  private zoneOf(placement: VisualTextElement['placement']): Zone {
    if (placement.startsWith('top')) return 'top';
    if (placement.startsWith('bottom')) return 'bottom';
    return 'center';
  }

  private alignOf(placement: VisualTextElement['placement']): TextAlign {
    if (placement.endsWith('-left')) return 'left';
    if (placement.endsWith('-right')) return 'right';
    return 'center';
  }

  private fontSizeFor(element: VisualTextElement, type: ScaledType): number {
    switch (element.type) {
      case 'headline':
        return type.headline;
      case 'subtitle':
        return type.subtitle;
      case 'body':
        return type.body;
      case 'specs':
        return type.specs;
      case 'cta':
        return type.cta;
      case 'badge':
        return type.badge;
    }
  }

  private maxLinesFor(element: VisualTextElement): number {
    switch (element.type) {
      case 'headline':
        return 3;
      case 'subtitle':
        return 2;
      case 'body':
        return 5;
      default:
        return 3;
    }
  }

  /** Height the element will occupy, used for centring and overlap checks. */
  private measure(
    element: VisualTextElement,
    type: ScaledType,
    contentWidth: number,
  ): number {
    const fontSize = this.fontSizeFor(element, type);

    if (element.type === 'cta') {
      return Math.round(fontSize + fontSize * 0.7 * 2);
    }
    if (element.type === 'specs') {
      const items = element.items ?? [];
      return Math.round(items.length * fontSize * 1.6);
    }
    return layoutText({
      text: element.type === 'headline' ? element.text.toUpperCase() : element.text,
      fontSize,
      fontWeight: element.type === 'headline' ? 800 : 400,
      maxWidth: contentWidth,
      maxLines: this.maxLinesFor(element),
      uppercase: element.type === 'headline',
      lineHeight: element.type === 'headline' ? 1.08 : 1.35,
    }).height;
  }

  /**
   * Emits the render element(s) for one text element and returns the next
   * cursor position. `direction: 'up'` means `cursor` is the block's bottom.
   */
  private place(params: {
    element: VisualTextElement;
    zone: Zone;
    cursor: number;
    margin: number;
    contentWidth: number;
    canvas: Dimensions;
    type: ScaledType;
    brand: BrandStyle;
    drawn: RenderElement[];
    boxes: LayoutBox[];
    direction: 'up' | 'down';
  }): number {
    const {
      element,
      cursor,
      margin,
      contentWidth,
      canvas,
      type,
      brand,
      drawn,
      boxes,
      direction,
    } = params;

    const align = this.alignOf(element.placement);
    const fontSize = this.fontSizeFor(element, type);
    const height = this.measure(element, type, contentWidth);
    const top = direction === 'up' ? cursor - height : cursor;
    const anchorX =
      align === 'left'
        ? margin
        : align === 'right'
          ? canvas.width - margin
          : Math.round(canvas.width / 2);

    const boxX = align === 'left' ? margin : align === 'right' ? margin : margin;

    if (element.type === 'cta') {
      const centerY = Math.round(top + height / 2);
      drawn.push({
        type: 'cta',
        text: element.text,
        x: Math.round(canvas.width / 2),
        y: centerY,
        fontSize,
        fontWeight: 700,
        backgroundColor: brand.accentColor,
        textColor: this.readableTextColor(brand.accentColor),
        radius: Math.round(height / 2),
        z: 20,
      });
      boxes.push({
        id: 'cta',
        kind: 'cta',
        x: boxX,
        y: top,
        width: contentWidth,
        height,
      });
      return direction === 'up' ? top - Math.round(margin * 0.6) : top + height + Math.round(margin * 0.5);
    }

    if (element.type === 'specs') {
      drawn.push({
        type: 'specs',
        items: element.items ?? [],
        x: align === 'center' ? Math.round(canvas.width / 2) : anchorX,
        y: top,
        fontSize,
        fontWeight: 600,
        color: '#FFFFFF',
        align,
        bullet: align === 'left' ? 'dot' : 'none',
        bulletColor: brand.accentColor,
        maxWidth: contentWidth,
        z: 10,
      });
      boxes.push({
        id: 'specs',
        kind: 'specs',
        x: boxX,
        y: top,
        width: contentWidth,
        height,
      });
      return direction === 'up'
        ? top - Math.round(margin * 0.6)
        : top + height + Math.round(margin * 0.5);
    }

    const isHeadline = element.type === 'headline';
    drawn.push({
      type: isHeadline ? 'headline' : element.type === 'subtitle' ? 'subtitle' : 'body',
      text: element.text,
      x: anchorX,
      y: top,
      fontSize,
      fontWeight: isHeadline ? 800 : element.type === 'subtitle' ? 500 : 400,
      color: '#FFFFFF',
      align,
      anchor: 'top',
      maxWidth: contentWidth,
      maxLines: this.maxLinesFor(element),
      lineHeight: isHeadline ? 1.08 : 1.35,
      uppercase: isHeadline,
      letterSpacing: isHeadline ? Math.round(fontSize * 0.01) : 0,
      shadow: true,
      z: 10,
    });
    boxes.push({
      id: element.type,
      kind: element.type === 'badge' ? 'subtitle' : element.type,
      x: boxX,
      y: top,
      width: contentWidth,
      height,
    });

    const gap = Math.round(margin * (isHeadline ? 0.45 : 0.4));
    return direction === 'up' ? top - gap : top + height + gap;
  }

  /**
   * Picks black or white for text on a brand colour using the WCAG relative
   * luminance threshold, so CTA labels stay legible on any accent colour.
   */
  private readableTextColor(background: string): string {
    const hex = background.trim().replace('#', '');
    if (!/^[0-9a-fA-F]{6}$/.test(hex)) return '#111111';

    const toLinear = (channel: number) => {
      const c = channel / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    const r = toLinear(parseInt(hex.slice(0, 2), 16));
    const g = toLinear(parseInt(hex.slice(2, 4), 16));
    const b = toLinear(parseInt(hex.slice(4, 6), 16));
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    return luminance > 0.179 ? '#111111' : '#FFFFFF';
  }
}
