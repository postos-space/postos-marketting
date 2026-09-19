import {
  clampNumber,
  escapeSvgText,
  sanitizeColor,
  sanitizeFontFamily,
  wrapText,
} from '../common/utils/svg.util.js';
import {
  BorderElement,
  CircleElement,
  CtaElement,
  GradientElement,
  RectElement,
  RenderElement,
  SpecsElement,
  TextAlign,
  TextElement,
} from './dto/render-spec.js';
import { Dimensions } from '../config/image-dimensions.config.js';

/**
 * Builds the SVG overlay document.
 *
 * Every value that reaches the markup is escaped or range-checked here — this
 * file is the boundary between untrusted spec data and the XML document.
 *
 * Widths are estimated rather than measured: librsvg does the real layout, so
 * we approximate advance widths to decide line breaks and auto-shrink. The
 * factors below are deliberately conservative so text under-fills rather than
 * overflows.
 */

/** Average glyph advance as a fraction of font size, by weight. */
function advanceFactor(fontWeight: number, uppercase: boolean): number {
  const weightFactor = fontWeight >= 700 ? 0.58 : fontWeight >= 500 ? 0.55 : 0.52;
  // Capitals are wider and have no descender-driven kerning wins.
  return uppercase ? weightFactor * 1.08 : weightFactor;
}

export function estimateTextWidth(
  text: string,
  fontSize: number,
  fontWeight = 400,
  uppercase = false,
  letterSpacing = 0,
): number {
  const factor = advanceFactor(fontWeight, uppercase);
  return text.length * fontSize * factor + Math.max(0, text.length - 1) * letterSpacing;
}

function charsPerLine(
  maxWidth: number,
  fontSize: number,
  fontWeight: number,
  uppercase: boolean,
  letterSpacing: number,
): number {
  const perChar = fontSize * advanceFactor(fontWeight, uppercase) + letterSpacing;
  return Math.max(1, Math.floor(maxWidth / Math.max(1, perChar)));
}

export interface LaidOutText {
  lines: string[];
  fontSize: number;
  lineHeight: number;
  /** Total block height in pixels. */
  height: number;
}

/**
 * Wraps text, shrinking the font size until it fits `maxLines`. Shrinking (down
 * to `minFontSize`) is preferred over truncation so brand copy survives intact;
 * only when the floor is reached does the last line get an ellipsis.
 */
export function layoutText(params: {
  text: string;
  fontSize: number;
  minFontSize?: number;
  fontWeight?: number;
  maxWidth: number;
  maxLines?: number;
  lineHeight?: number;
  uppercase?: boolean;
  letterSpacing?: number;
}): LaidOutText {
  const {
    text,
    maxWidth,
    fontWeight = 400,
    uppercase = false,
    letterSpacing = 0,
  } = params;
  const maxLines = params.maxLines ?? 6;
  const lineHeightRatio = params.lineHeight ?? 1.2;
  const floor = params.minFontSize ?? Math.max(12, Math.round(params.fontSize * 0.6));

  let fontSize = params.fontSize;
  let lines = wrapText(
    text,
    charsPerLine(maxWidth, fontSize, fontWeight, uppercase, letterSpacing),
  );

  while (lines.length > maxLines && fontSize > floor) {
    fontSize = Math.max(floor, Math.floor(fontSize * 0.92));
    lines = wrapText(
      text,
      charsPerLine(maxWidth, fontSize, fontWeight, uppercase, letterSpacing),
    );
  }

  if (lines.length > maxLines) {
    lines = wrapText(
      text,
      charsPerLine(maxWidth, fontSize, fontWeight, uppercase, letterSpacing),
      maxLines,
    );
  }

  const lineHeight = Math.round(fontSize * lineHeightRatio);
  return { lines, fontSize, lineHeight, height: lines.length * lineHeight };
}

function anchorFor(align: TextAlign): string {
  switch (align) {
    case 'left':
      return 'start';
    case 'right':
      return 'end';
    default:
      return 'middle';
  }
}

export class SvgLayerBuilder {
  private readonly defs: string[] = [];
  private readonly body: string[] = [];
  private gradientSeq = 0;
  private readonly fontFamily: string;

  constructor(
    private readonly canvas: Dimensions,
    fontFamily: string,
  ) {
    // A fallback chain keeps rendering correct when the brand font is not
    // installed in the container.
    const brandFont = sanitizeFontFamily(fontFamily, 'Inter');
    this.fontFamily = `${brandFont}, 'Liberation Sans', 'DejaVu Sans', sans-serif`;
  }

  get isEmpty(): boolean {
    return this.body.length === 0;
  }

  add(element: RenderElement): void {
    switch (element.type) {
      case 'headline':
      case 'subtitle':
      case 'body':
      case 'text':
        this.addText(element);
        break;
      case 'specs':
        this.addSpecs(element);
        break;
      case 'cta':
        this.addCta(element);
        break;
      case 'rect':
        this.addRect(element);
        break;
      case 'circle':
        this.addCircle(element);
        break;
      case 'gradient':
        this.addGradient(element);
        break;
      case 'border':
        this.addBorder(element);
        break;
      case 'image':
        // Raster images are composited by Sharp, not embedded in the SVG.
        break;
    }
  }

  private addText(element: TextElement): void {
    const uppercase = element.uppercase ?? element.type === 'headline';
    const raw = uppercase ? String(element.text ?? '').toUpperCase() : element.text;
    if (!raw?.trim()) return;

    const align = element.align ?? 'center';
    const fontWeight = clampNumber(element.fontWeight ?? 400, 100, 900, 400);
    const letterSpacing = clampNumber(element.letterSpacing ?? 0, -5, 20, 0);
    const maxWidth = clampNumber(
      element.maxWidth ?? this.canvas.width * 0.86,
      40,
      this.canvas.width,
      this.canvas.width * 0.86,
    );

    const layout = layoutText({
      text: raw,
      fontSize: clampNumber(element.fontSize, 8, 400, 48),
      minFontSize: element.minFontSize,
      fontWeight,
      maxWidth,
      maxLines: element.maxLines,
      lineHeight: element.lineHeight,
      uppercase,
      letterSpacing,
    });

    const top = this.resolveTop(element.y, layout.height, element.anchor);
    const x = clampNumber(element.x, -this.canvas.width, this.canvas.width * 2, 0);
    const color = sanitizeColor(element.color, '#FFFFFF');
    const opacity = clampNumber(element.opacity ?? 1, 0, 1, 1);

    const tspans = layout.lines
      .map((line, index) => {
        // First baseline sits one ascent below the block top.
        const y = Math.round(top + layout.lineHeight * index + layout.fontSize * 0.82);
        return `<tspan x="${x}" y="${y}">${escapeSvgText(line)}</tspan>`;
      })
      .join('');

    const shadow = element.shadow ?? element.type === 'headline';
    const paintOrder = shadow
      ? ` stroke="rgba(0,0,0,0.45)" stroke-width="${Math.max(
          2,
          Math.round(layout.fontSize * 0.06),
        )}" stroke-linejoin="round" paint-order="stroke fill"`
      : '';

    this.body.push(
      `<text font-family="${this.fontFamily}" font-size="${layout.fontSize}" ` +
        `font-weight="${fontWeight}" fill="${color}" fill-opacity="${opacity}" ` +
        `text-anchor="${anchorFor(align)}" letter-spacing="${letterSpacing}"${paintOrder}>` +
        `${tspans}</text>`,
    );
  }

  private addSpecs(element: SpecsElement): void {
    const items = (element.items ?? [])
      .map((item) => String(item ?? '').trim())
      .filter(Boolean)
      .slice(0, 8);
    if (!items.length) return;

    const fontSize = clampNumber(element.fontSize, 10, 200, 32);
    const fontWeight = clampNumber(element.fontWeight ?? 500, 100, 900, 500);
    const lineHeight = Math.round(fontSize * (element.lineHeight ?? 1.6));
    const align = element.align ?? 'left';
    const color = sanitizeColor(element.color, '#FFFFFF');
    const bulletColor = sanitizeColor(element.bulletColor, color);
    const bullet = element.bullet ?? 'dot';
    const bulletGap = Math.round(fontSize * 0.85);
    const uppercase = element.uppercase ?? false;

    // Bullets only make sense on left-aligned lists; otherwise the marker
    // detaches from the text as line widths vary.
    const drawBullets = bullet !== 'none' && align === 'left';
    const textX = element.x + (drawBullets ? bulletGap : 0);
    const maxWidth = clampNumber(
      (element.maxWidth ?? this.canvas.width * 0.8) - (drawBullets ? bulletGap : 0),
      40,
      this.canvas.width,
      this.canvas.width * 0.8,
    );

    items.forEach((item, index) => {
      const text = uppercase ? item.toUpperCase() : item;
      const layout = layoutText({
        text,
        fontSize,
        fontWeight,
        maxWidth,
        maxLines: 2,
        lineHeight: element.lineHeight ?? 1.25,
        uppercase,
      });
      const rowTop = element.y + index * lineHeight;
      const baseline = Math.round(rowTop + fontSize * 0.82);

      if (drawBullets) {
        if (bullet === 'dot') {
          this.body.push(
            `<circle cx="${element.x + Math.round(fontSize * 0.22)}" cy="${
              baseline - Math.round(fontSize * 0.28)
            }" r="${Math.max(2, Math.round(fontSize * 0.14))}" fill="${bulletColor}"/>`,
          );
        } else {
          this.body.push(
            `<rect x="${element.x}" y="${baseline - Math.round(fontSize * 0.32)}" ` +
              `width="${Math.round(fontSize * 0.44)}" height="${Math.max(
                2,
                Math.round(fontSize * 0.09),
              )}" fill="${bulletColor}"/>`,
          );
        }
      }

      const tspans = layout.lines
        .map(
          (line, lineIndex) =>
            `<tspan x="${textX}" y="${
              baseline + lineIndex * layout.lineHeight
            }">${escapeSvgText(line)}</tspan>`,
        )
        .join('');

      this.body.push(
        `<text font-family="${this.fontFamily}" font-size="${layout.fontSize}" ` +
          `font-weight="${fontWeight}" fill="${color}" text-anchor="${anchorFor(align)}">` +
          `${tspans}</text>`,
      );
    });
  }

  private addCta(element: CtaElement): void {
    const label = String(element.text ?? '').trim();
    if (!label) return;

    const uppercase = element.uppercase ?? true;
    const text = uppercase ? label.toUpperCase() : label;
    const fontSize = clampNumber(element.fontSize, 10, 120, 32);
    const fontWeight = clampNumber(element.fontWeight ?? 700, 100, 900, 700);
    const letterSpacing = clampNumber(element.letterSpacing ?? 1, -2, 12, 1);
    const paddingX = clampNumber(element.paddingX ?? fontSize * 1.4, 0, 400, fontSize * 1.4);
    const paddingY = clampNumber(element.paddingY ?? fontSize * 0.7, 0, 200, fontSize * 0.7);

    const textWidth = estimateTextWidth(text, fontSize, fontWeight, uppercase, letterSpacing);
    const width = Math.round(Math.min(this.canvas.width * 0.9, textWidth + paddingX * 2));
    const height = Math.round(fontSize + paddingY * 2);
    const x = Math.round(element.x - width / 2);
    const y = Math.round(element.y - height / 2);

    const background = sanitizeColor(element.backgroundColor, '#FFFFFF');
    const textColor = sanitizeColor(element.textColor, '#111111');
    const radius = clampNumber(element.radius ?? height / 2, 0, height, height / 2);
    const strokeWidth = clampNumber(element.borderWidth ?? 0, 0, 20, 0);
    const stroke =
      strokeWidth > 0
        ? ` stroke="${sanitizeColor(element.borderColor, textColor)}" stroke-width="${strokeWidth}"`
        : '';

    this.body.push(
      `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${radius}" ry="${radius}" ` +
        `fill="${background}" fill-opacity="${clampNumber(element.opacity ?? 1, 0, 1, 1)}"${stroke}/>`,
    );
    this.body.push(
      `<text x="${element.x}" y="${Math.round(y + height / 2 + fontSize * 0.35)}" ` +
        `font-family="${this.fontFamily}" font-size="${fontSize}" font-weight="${fontWeight}" ` +
        `fill="${textColor}" text-anchor="middle" letter-spacing="${letterSpacing}">` +
        `${escapeSvgText(text)}</text>`,
    );
  }

  private addRect(element: RectElement): void {
    const radius = clampNumber(element.radius ?? 0, 0, 2000, 0);
    const strokeWidth = clampNumber(element.strokeWidth ?? 0, 0, 40, 0);
    const stroke =
      strokeWidth > 0
        ? ` stroke="${sanitizeColor(element.stroke, '#000000')}" stroke-width="${strokeWidth}"`
        : '';
    this.body.push(
      `<rect x="${element.x}" y="${element.y}" width="${Math.max(0, element.width)}" ` +
        `height="${Math.max(0, element.height)}" rx="${radius}" ry="${radius}" ` +
        `fill="${sanitizeColor(element.fill, 'none')}" ` +
        `fill-opacity="${clampNumber(element.opacity ?? 1, 0, 1, 1)}"${stroke}/>`,
    );
  }

  private addCircle(element: CircleElement): void {
    const strokeWidth = clampNumber(element.strokeWidth ?? 0, 0, 40, 0);
    const stroke =
      strokeWidth > 0
        ? ` stroke="${sanitizeColor(element.stroke, '#000000')}" stroke-width="${strokeWidth}"`
        : '';
    this.body.push(
      `<circle cx="${element.cx}" cy="${element.cy}" r="${Math.max(0, element.r)}" ` +
        `fill="${sanitizeColor(element.fill, 'none')}" ` +
        `fill-opacity="${clampNumber(element.opacity ?? 1, 0, 1, 1)}"${stroke}/>`,
    );
  }

  private addGradient(element: GradientElement): void {
    const id = `pg${++this.gradientSeq}`;
    const vector = this.gradientVector(element.direction ?? 'to-bottom');
    const stops = (element.stops ?? [])
      .slice(0, 8)
      .map(
        (stop) =>
          `<stop offset="${clampNumber(stop.offset, 0, 1, 0)}" ` +
          `stop-color="${sanitizeColor(stop.color, '#000000')}" ` +
          `stop-opacity="${clampNumber(stop.opacity ?? 1, 0, 1, 1)}"/>`,
      )
      .join('');
    if (!stops) return;

    this.defs.push(
      `<linearGradient id="${id}" x1="${vector.x1}" y1="${vector.y1}" x2="${vector.x2}" y2="${vector.y2}">${stops}</linearGradient>`,
    );
    this.body.push(
      `<rect x="${element.x}" y="${element.y}" width="${Math.max(0, element.width)}" ` +
        `height="${Math.max(0, element.height)}" fill="url(#${id})" ` +
        `fill-opacity="${clampNumber(element.opacity ?? 1, 0, 1, 1)}"/>`,
    );
  }

  private addBorder(element: BorderElement): void {
    const inset = clampNumber(element.inset, 0, Math.min(this.canvas.width, this.canvas.height) / 2, 24);
    const width = clampNumber(element.width, 1, 60, 4);
    this.body.push(
      `<rect x="${inset}" y="${inset}" ` +
        `width="${this.canvas.width - inset * 2}" height="${this.canvas.height - inset * 2}" ` +
        `rx="${clampNumber(element.radius ?? 0, 0, 400, 0)}" fill="none" ` +
        `stroke="${sanitizeColor(element.color, '#FFFFFF')}" stroke-width="${width}" ` +
        `stroke-opacity="${clampNumber(element.opacity ?? 1, 0, 1, 1)}"/>`,
    );
  }

  private gradientVector(direction: GradientElement['direction']): {
    x1: string;
    y1: string;
    x2: string;
    y2: string;
  } {
    switch (direction) {
      case 'to-top':
        return { x1: '0', y1: '1', x2: '0', y2: '0' };
      case 'to-right':
        return { x1: '0', y1: '0', x2: '1', y2: '0' };
      case 'to-left':
        return { x1: '1', y1: '0', x2: '0', y2: '0' };
      default:
        return { x1: '0', y1: '0', x2: '0', y2: '1' };
    }
  }

  private resolveTop(
    y: number,
    blockHeight: number,
    anchor: 'top' | 'middle' | 'bottom' = 'top',
  ): number {
    if (anchor === 'middle') return y - blockHeight / 2;
    if (anchor === 'bottom') return y - blockHeight;
    return y;
  }

  /** Serialises the layer. Namespaced, self-contained, no external references. */
  toSvg(): string {
    const defs = this.defs.length ? `<defs>${this.defs.join('')}</defs>` : '';
    return (
      `<svg xmlns="http://www.w3.org/2000/svg" width="${this.canvas.width}" ` +
      `height="${this.canvas.height}" viewBox="0 0 ${this.canvas.width} ${this.canvas.height}">` +
      `${defs}${this.body.join('')}</svg>`
    );
  }
}
