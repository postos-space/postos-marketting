import { ProviderSize } from '../../config/image-dimensions.config.js';

/**
 * Image generation contract (§13). The application knows only that "an image
 * provider" exists — never that Cloudflare is behind it (§3).
 */
export interface GenerateImageInput {
  prompt: string;
  quality: 'low' | 'medium' | 'high';
  size: ProviderSize;
  outputFormat: 'jpeg' | 'png' | 'webp';
}

/** Normalised provider result — binary, plus what it actually is. */
export interface GeneratedImage {
  buffer: Buffer;
  contentType: string;
  width: number;
  height: number;
  bytes: number;
  checksum: string;
  provider: string;
  model?: string;
  latencyMs: number;
}

export interface ImageGenerationProvider {
  readonly name: string;
  generateImage(input: GenerateImageInput): Promise<GeneratedImage>;
}

export const IMAGE_GENERATION_PROVIDER = Symbol('IMAGE_GENERATION_PROVIDER');
