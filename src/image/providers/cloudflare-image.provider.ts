import { Injectable, Logger } from '@nestjs/common';
import axios, { type AxiosInstance, type AxiosError } from 'axios';
import {
  ProviderAuthError,
  ProviderResponseError,
  UpstreamRateLimitError,
  UpstreamTimeoutError,
  UpstreamUnavailableError,
} from '../../common/errors/app.errors.js';
import {
  resolveContentType,
  validateImageBuffer,
} from '../../common/utils/image.util.js';
import { parseProviderSize } from '../../config/image-dimensions.config.js';
import {
  GenerateImageInput,
  GeneratedImage,
  ImageGenerationProvider,
} from '../interfaces/image-provider.interface.js';

export interface CloudflareImageProviderOptions {
  url: string;
  apiKey: string;
  timeoutMs: number;
}

/**
 * Calls the already-deployed Postos image Worker over HTTP (§2).
 *
 * The Worker responds with raw image bytes, not JSON — the request is made with
 * `responseType: 'arraybuffer'` and the body is never passed to `response.json()`.
 * The key comes from configuration and is never logged or returned (§29).
 */
@Injectable()
export class CloudflareImageProvider implements ImageGenerationProvider {
  readonly name = 'cloudflare-worker';
  private readonly logger = new Logger(CloudflareImageProvider.name);
  private readonly http: AxiosInstance;

  /**
   * `httpClient` is injectable so tests can supply a stub without mocking the
   * axios module; production always uses the instance built here.
   */
  constructor(
    private readonly options: CloudflareImageProviderOptions,
    httpClient?: AxiosInstance,
  ) {
    this.http = httpClient ?? axios.create({
      baseURL: options.url,
      timeout: options.timeoutMs,
      // Bytes in, bytes out — no JSON parsing of the response body.
      responseType: 'arraybuffer',
      // Non-2xx is handled explicitly below so error bodies can be decoded.
      validateStatus: () => true,
    });
  }

  async generateImage(input: GenerateImageInput): Promise<GeneratedImage> {
    if (!this.options.apiKey) {
      throw new ProviderAuthError(this.name);
    }

    const startedAt = Date.now();
    let response;

    try {
      response = await this.http.post(
        '',
        {
          prompt: input.prompt,
          quality: input.quality,
          size: input.size,
          output_format: input.outputFormat,
        },
        {
          headers: {
            Authorization: `Bearer ${this.options.apiKey}`,
            'Content-Type': 'application/json',
            Accept: 'image/*',
          },
          responseType: 'arraybuffer',
        },
      );
    } catch (error) {
      throw this.mapTransportError(error);
    }

    const status = response.status;
    const body = Buffer.from(response.data as ArrayBuffer);

    if (status < 200 || status >= 300) {
      throw this.mapStatusError(status, body, response.headers['retry-after']);
    }

    const contentType = resolveContentType(
      response.headers['content-type'] as string | undefined,
      body,
    );

    if (!contentType.startsWith('image/')) {
      // A 200 carrying JSON or HTML means the Worker reported a soft failure.
      throw new ProviderResponseError(
        this.name,
        `expected image bytes but received "${contentType}": ${this.describeNonImage(body)}`,
      );
    }

    const expected = parseProviderSize(input.size);
    // Never let a corrupted buffer be treated as a successful asset (§31).
    const validated = await validateImageBuffer(body, {
      minWidth: Math.floor(expected.width * 0.5),
      minHeight: Math.floor(expected.height * 0.5),
    });

    return {
      buffer: validated.buffer,
      contentType: validated.contentType,
      width: validated.width,
      height: validated.height,
      bytes: validated.bytes,
      checksum: validated.checksum,
      provider: this.name,
      latencyMs: Date.now() - startedAt,
    };
  }

  private mapStatusError(
    status: number,
    body: Buffer,
    retryAfter: unknown,
  ): Error {
    const detail = this.describeNonImage(body);

    if (status === 401 || status === 403) {
      // Terminal: retrying will not fix a rejected key.
      this.logger.error(`Image Worker rejected our credentials (HTTP ${status})`);
      return new ProviderAuthError(this.name);
    }
    if (status === 429) {
      const seconds = Number(retryAfter);
      return new UpstreamRateLimitError(
        this.name,
        Number.isFinite(seconds) ? seconds : undefined,
      );
    }
    if (status === 408 || status === 504) {
      return new UpstreamTimeoutError(this.name, detail);
    }
    if (status >= 500) {
      return new UpstreamUnavailableError(this.name, detail);
    }
    return new ProviderResponseError(this.name, `HTTP ${status}: ${detail}`);
  }

  private mapTransportError(error: unknown): Error {
    const axiosError = error as AxiosError;
    if (axiosError?.code === 'ECONNABORTED' || axiosError?.code === 'ETIMEDOUT') {
      return new UpstreamTimeoutError(this.name, axiosError.message);
    }
    if (axiosError?.isAxiosError) {
      return new UpstreamUnavailableError(this.name, axiosError.message);
    }
    return error instanceof Error ? error : new Error(String(error));
  }

  /** Error bodies are small text/JSON; surface a truncated, safe excerpt. */
  private describeNonImage(body: Buffer): string {
    const text = body.subarray(0, 512).toString('utf8').replace(/\s+/g, ' ').trim();
    return text || '<empty body>';
  }
}
