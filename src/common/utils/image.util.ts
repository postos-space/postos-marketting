import { createHash } from 'node:crypto';
import sharp, { type Metadata } from 'sharp';

/**
 * Guards against storing corrupted images as successful assets (§31).
 *
 * A provider can return HTTP 200 with a truncated body, an HTML error page, or
 * a zero-byte payload. Sharp decoding the header is the cheapest way to prove
 * we actually hold a decodable image before it reaches object storage.
 */
export interface ValidatedImage {
  buffer: Buffer;
  contentType: string;
  width: number;
  height: number;
  format: string;
  bytes: number;
  checksum: string;
}

export class InvalidImageError extends Error {
  constructor(reason: string) {
    super(`Generated image failed validation: ${reason}`);
    this.name = 'InvalidImageError';
  }
}

const FORMAT_CONTENT_TYPES: Record<string, string> = {
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
  tiff: 'image/tiff',
};

/** Anything smaller than this cannot be a real generated image. */
const MIN_PLAUSIBLE_BYTES = 1024;

export async function validateImageBuffer(
  buffer: Buffer,
  expected?: { minWidth?: number; minHeight?: number },
): Promise<ValidatedImage> {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new InvalidImageError('empty response body');
  }
  if (buffer.length < MIN_PLAUSIBLE_BYTES) {
    throw new InvalidImageError(`implausibly small payload (${buffer.length} bytes)`);
  }

  let metadata: Metadata;
  try {
    metadata = await sharp(buffer).metadata();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new InvalidImageError(`undecodable payload (${reason})`);
  }

  const { format, width, height } = metadata;
  if (!format || !width || !height) {
    throw new InvalidImageError('missing image dimensions or format');
  }
  const contentType = FORMAT_CONTENT_TYPES[format];
  if (!contentType) {
    throw new InvalidImageError(`unsupported image format "${format}"`);
  }
  if (expected?.minWidth && width < expected.minWidth) {
    throw new InvalidImageError(`width ${width} below minimum ${expected.minWidth}`);
  }
  if (expected?.minHeight && height < expected.minHeight) {
    throw new InvalidImageError(`height ${height} below minimum ${expected.minHeight}`);
  }

  return {
    buffer,
    contentType,
    width,
    height,
    format,
    bytes: buffer.length,
    checksum: sha256(buffer),
  };
}

export function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * Maps a Worker/axios `content-type` header onto a canonical value, falling
 * back to sniffed magic bytes when the header is missing or generic.
 */
export function resolveContentType(
  header: string | undefined,
  buffer: Buffer,
): string {
  const normalized = header?.split(';')[0]?.trim().toLowerCase();
  if (normalized && normalized.startsWith('image/')) return normalized;
  return sniffContentType(buffer) ?? 'application/octet-stream';
}

export function sniffContentType(buffer: Buffer): string | null {
  if (buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png';
  }
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

export function extensionForContentType(contentType: string): string {
  switch (contentType) {
    case 'image/jpeg':
      return 'jpg';
    case 'image/png':
      return 'png';
    case 'image/webp':
      return 'webp';
    case 'image/avif':
      return 'avif';
    default:
      return 'bin';
  }
}
