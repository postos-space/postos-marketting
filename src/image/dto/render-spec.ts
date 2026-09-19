import { Dimensions } from '../../config/image-dimensions.config.js';

/**
 * The renderer's input contract (§14).
 *
 * Everything here is data: no SVG fragments, no HTML, no font URLs. The
 * renderer builds the SVG document itself and escapes every interpolated value,
 * so a spec can never inject markup.
 */

export type TextAlign = 'left' | 'center' | 'right';
export type VerticalAnchor = 'top' | 'middle' | 'bottom';

export interface BrandStyle {
  primaryColor: string;
  secondaryColor: string;
  accentColor: string;
  fontFamily: string;
  logo?: ImageSource;
}

/** Bytes, or a storage key the renderer resolves through StorageService. */
export type ImageSource =
  | { kind: 'buffer'; buffer: Buffer }
  | { kind: 'storageKey'; key: string };

export interface BaseElement {
  /** Draw order; ties fall back to array position. */
  z?: number;
  opacity?: number;
}

export interface TextElement extends BaseElement {
  type: 'headline' | 'subtitle' | 'body' | 'text';
  text: string;
  x: number;
  y: number;
  fontSize: number;
  fontWeight?: number;
  color?: string;
  align?: TextAlign;
  /** Where `y` sits relative to the text block. */
  anchor?: VerticalAnchor;
  lineHeight?: number;
  letterSpacing?: number;
  /** Wrapping width in pixels; defaults to the space left on the canvas. */
  maxWidth?: number;
  maxLines?: number;
  uppercase?: boolean;
  /** Shrink the font until the text fits `maxLines`, down to this floor. */
  minFontSize?: number;
  /** Legibility aid over busy photography. */
  shadow?: boolean;
}

export interface SpecsElement extends BaseElement {
  type: 'specs';
  items: string[];
  x: number;
  y: number;
  fontSize: number;
  fontWeight?: number;
  color?: string;
  align?: TextAlign;
  lineHeight?: number;
  maxWidth?: number;
  bullet?: 'dot' | 'dash' | 'none';
  bulletColor?: string;
  uppercase?: boolean;
}

export interface CtaElement extends BaseElement {
  type: 'cta';
  text: string;
  /** Centre of the button. */
  x: number;
  y: number;
  fontSize: number;
  fontWeight?: number;
  textColor?: string;
  backgroundColor?: string;
  borderColor?: string;
  borderWidth?: number;
  paddingX?: number;
  paddingY?: number;
  radius?: number;
  uppercase?: boolean;
  letterSpacing?: number;
}

export interface RectElement extends BaseElement {
  type: 'rect';
  x: number;
  y: number;
  width: number;
  height: number;
  fill?: string;
  radius?: number;
  stroke?: string;
  strokeWidth?: number;
}

export interface CircleElement extends BaseElement {
  type: 'circle';
  cx: number;
  cy: number;
  r: number;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
}

export interface GradientElement extends BaseElement {
  type: 'gradient';
  x: number;
  y: number;
  width: number;
  height: number;
  direction?: 'to-bottom' | 'to-top' | 'to-right' | 'to-left';
  stops: Array<{ offset: number; color: string; opacity?: number }>;
}

export interface BorderElement extends BaseElement {
  type: 'border';
  inset: number;
  color: string;
  width: number;
  radius?: number;
}

export interface ImageElement extends BaseElement {
  type: 'image';
  source: ImageSource;
  x: number;
  y: number;
  width: number;
  height: number;
  fit?: 'cover' | 'contain';
  /** Marks the brand logo so QA can check its presence and placement. */
  role?: 'logo' | 'decoration';
}

export type RenderElement =
  | TextElement
  | SpecsElement
  | CtaElement
  | RectElement
  | CircleElement
  | GradientElement
  | BorderElement
  | ImageElement;

export interface RenderSpec {
  canvas: Dimensions;
  /** AI-generated scene. Omitted for pure-typographic creatives. */
  backgroundImage?: ImageSource;
  /** Used when there is no background image. */
  backgroundColor?: string;
  brand: BrandStyle;
  elements: RenderElement[];
  output?: { format: 'jpeg' | 'png' | 'webp'; quality?: number };
}

export interface RenderedImage {
  buffer: Buffer;
  width: number;
  height: number;
  contentType: string;
}
