import { Platform } from '@prisma/client';

export type AspectRatio = '1:1' | '4:5' | '9:16' | '16:9';

/** The only sizes the upstream image model accepts. */
export type ProviderSize = '1024x1024' | '1024x1536' | '1536x1024';

export interface Dimensions {
  width: number;
  height: number;
}

export interface AspectRatioSpec {
  ratio: AspectRatio;
  /** Final canvas we render and store. */
  canvas: Dimensions;
  /**
   * Size we ask the image model for. May differ from the canvas — the renderer
   * resizes with a cover fit, so we pick the closest supported shape and never
   * distort the generated scene.
   */
  providerSize: ProviderSize;
}

const SPECS: Record<AspectRatio, AspectRatioSpec> = {
  '1:1': {
    ratio: '1:1',
    canvas: { width: 1024, height: 1024 },
    providerSize: '1024x1024',
  },
  '4:5': {
    ratio: '4:5',
    canvas: { width: 1024, height: 1280 },
    providerSize: '1024x1536',
  },
  '9:16': {
    ratio: '9:16',
    canvas: { width: 1024, height: 1820 },
    providerSize: '1024x1536',
  },
  '16:9': {
    ratio: '16:9',
    canvas: { width: 1536, height: 864 },
    providerSize: '1536x1024',
  },
};

export function getAspectRatioSpec(ratio: AspectRatio): AspectRatioSpec {
  const spec = SPECS[ratio];
  if (!spec) {
    throw new Error(`Unsupported aspect ratio: ${ratio}`);
  }
  return spec;
}

export function isAspectRatio(value: string): value is AspectRatio {
  return value in SPECS;
}

/**
 * Resolves the ratio to render at. A requested ratio the platform does not
 * support falls back to that platform's default rather than failing — the
 * generation is still useful, just reshaped.
 */
export function resolveAspectRatio(
  platform: Platform,
  supported: AspectRatio[],
  requested: string | undefined,
  platformDefault: AspectRatio,
): AspectRatio {
  if (requested && isAspectRatio(requested) && supported.includes(requested)) {
    return requested;
  }
  return platformDefault;
}

export function parseProviderSize(size: ProviderSize): Dimensions {
  const [width, height] = size.split('x').map(Number);
  return { width, height };
}
