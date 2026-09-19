import { jest } from '@jest/globals';
import type { AxiosInstance } from 'axios';
import sharp from 'sharp';
import { CloudflareImageProvider } from '../../src/image/providers/cloudflare-image.provider.js';
import {
  ProviderAuthError,
  ProviderResponseError,
  UpstreamRateLimitError,
  UpstreamTimeoutError,
  UpstreamUnavailableError,
} from '../../src/common/errors/app.errors.js';

/** A real, decodable JPEG — the validator decodes the buffer, so stubs will not do. */
async function realJpeg(width = 1024, height = 1024): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: '#336699' },
  })
    .jpeg({ quality: 80 })
    .toBuffer();
}

/**
 * Builds the provider around a stub HTTP client. No module mocking: the client
 * is a constructor dependency, so the test controls it directly.
 */
function providerWith(post: (...args: never[]) => unknown): CloudflareImageProvider {
  return new CloudflareImageProvider(
    { url: 'https://worker.example/', apiKey: 'test-key', timeoutMs: 5000 },
    { post } as unknown as AxiosInstance,
  );
}

const INPUT = {
  prompt: 'a product on a table, no text',
  quality: 'high' as const,
  size: '1024x1024' as const,
  outputFormat: 'jpeg' as const,
};

describe('CloudflareImageProvider', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('request shape', () => {
    it('sends the documented payload with bearer auth and asks for binary back', async () => {
      const jpeg = await realJpeg();
      const post = jest.fn(async () => ({
        status: 200,
        data: jpeg,
        headers: { 'content-type': 'image/jpeg' },
      }));

      await providerWith(post).generateImage(INPUT);

      expect(post).toHaveBeenCalledTimes(1);
      const [path, body, options] = (post.mock.calls as unknown as Array<
        [string, Record<string, unknown>, { headers: Record<string, string>; responseType: string }]
      >)[0];

      expect(path).toBe('');
      expect(body).toEqual({
        prompt: INPUT.prompt,
        quality: 'high',
        size: '1024x1024',
        output_format: 'jpeg',
      });
      expect(options.headers.Authorization).toBe('Bearer test-key');
      expect(options.headers['Content-Type']).toBe('application/json');
      // Critical: the Worker returns bytes, so the body must never be JSON-parsed.
      expect(options.responseType).toBe('arraybuffer');
    });

    it('fails before making a request when no API key is configured', async () => {
      const post = jest.fn();
      const provider = new CloudflareImageProvider(
        { url: 'https://worker.example/', apiKey: '', timeoutMs: 5000 },
        { post } as unknown as AxiosInstance,
      );

      await expect(provider.generateImage(INPUT)).rejects.toBeInstanceOf(
        ProviderAuthError,
      );
      expect(post).not.toHaveBeenCalled();
    });
  });

  describe('binary response handling', () => {
    it('returns a normalised image with real dimensions read from the bytes', async () => {
      const jpeg = await realJpeg(1024, 1024);
      const post = jest.fn(async () => ({
        status: 200,
        data: jpeg,
        headers: { 'content-type': 'image/jpeg' },
      }));

      const result = await providerWith(post).generateImage(INPUT);

      expect(result.contentType).toBe('image/jpeg');
      expect(result.width).toBe(1024);
      expect(result.height).toBe(1024);
      expect(result.bytes).toBe(jpeg.length);
      expect(result.checksum).toMatch(/^[a-f0-9]{64}$/);
      expect(result.provider).toBe('cloudflare-worker');
      expect(Buffer.isBuffer(result.buffer)).toBe(true);
    });

    it('sniffs the content type when the header is missing or generic', async () => {
      const jpeg = await realJpeg();
      const post = jest.fn(async () => ({
        status: 200,
        data: jpeg,
        headers: { 'content-type': 'application/octet-stream' },
      }));

      const result = await providerWith(post).generateImage(INPUT);

      expect(result.contentType).toBe('image/jpeg');
    });

    it('rejects a 200 that carries JSON instead of an image', async () => {
      const post = jest.fn(async () => ({
        status: 200,
        data: Buffer.from(JSON.stringify({ error: 'model overloaded' })),
        headers: { 'content-type': 'application/json' },
      }));

      await expect(providerWith(post).generateImage(INPUT)).rejects.toBeInstanceOf(
        ProviderResponseError,
      );
    });

    it('rejects a truncated or corrupted image rather than storing it', async () => {
      const jpeg = await realJpeg();
      const post = jest.fn(async () => ({
        status: 200,
        // Header-only slice: claims to be a JPEG but cannot be decoded.
        data: jpeg.subarray(0, 2048).fill(0, 100),
        headers: { 'content-type': 'image/jpeg' },
      }));

      await expect(providerWith(post).generateImage(INPUT)).rejects.toThrow(
        /failed validation/i,
      );
    });

    it('rejects an empty body', async () => {
      const post = jest.fn(async () => ({
        status: 200,
        data: Buffer.alloc(0),
        headers: { 'content-type': 'image/jpeg' },
      }));

      await expect(providerWith(post).generateImage(INPUT)).rejects.toThrow(
        /failed validation/i,
      );
    });

    it('rejects an image far smaller than the requested size', async () => {
      // 500px is comfortably past the minimum-bytes guard, so this exercises the
      // dimension check rather than the size check.
      const tiny = await realJpeg(500, 500);
      const post = jest.fn(async () => ({
        status: 200,
        data: tiny,
        headers: { 'content-type': 'image/jpeg' },
      }));

      await expect(providerWith(post).generateImage(INPUT)).rejects.toThrow(
        /below minimum/i,
      );
    });
  });

  describe('error mapping', () => {
    it.each([
      [401, ProviderAuthError],
      [403, ProviderAuthError],
      [429, UpstreamRateLimitError],
      [408, UpstreamTimeoutError],
      [500, UpstreamUnavailableError],
      [503, UpstreamUnavailableError],
      [400, ProviderResponseError],
    ])('maps HTTP %i to the right domain error', async (status, expected) => {
      const post = jest.fn(async () => ({
        status,
        data: Buffer.from('{"error":"nope"}'),
        headers: { 'content-type': 'application/json' },
      }));

      await expect(providerWith(post).generateImage(INPUT)).rejects.toBeInstanceOf(
        expected,
      );
    });

    it('treats an authentication failure as permanent, not retryable', async () => {
      const post = jest.fn(async () => ({
        status: 401,
        data: Buffer.from('unauthorized'),
        headers: {},
      }));

      const error = await providerWith(post)
        .generateImage(INPUT)
        .catch((err: unknown) => err);

      expect(error).toBeInstanceOf(ProviderAuthError);
      expect((error as ProviderAuthError).permanent).toBe(true);
    });

    it('maps a connection timeout to an upstream timeout', async () => {
      const post = jest.fn(async () => {
        throw { isAxiosError: true, code: 'ECONNABORTED', message: 'timeout' };
      });

      await expect(providerWith(post).generateImage(INPUT)).rejects.toBeInstanceOf(
        UpstreamTimeoutError,
      );
    });

    it('maps a network failure to upstream unavailable', async () => {
      const post = jest.fn(async () => {
        throw { isAxiosError: true, code: 'ENOTFOUND', message: 'dns' };
      });

      await expect(providerWith(post).generateImage(INPUT)).rejects.toBeInstanceOf(
        UpstreamUnavailableError,
      );
    });

    it('never puts the API key in an error message', async () => {
      const post = jest.fn(async () => ({
        status: 500,
        data: Buffer.from('upstream exploded'),
        headers: {},
      }));

      const error = await providerWith(post)
        .generateImage(INPUT)
        .catch((err: unknown) => err);

      expect(JSON.stringify(error)).not.toContain('test-key');
    });
  });
});
