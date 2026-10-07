import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig, CONFIG_KEY } from '../config/configuration.js';
import { extensionForContentType } from '../common/utils/image.util.js';
import {
  DownloadResult,
  STORAGE_PROVIDER,
  StorageProvider,
  UploadInput,
  UploadResult,
} from './storage.interface.js';

/**
 * Application-facing storage API. Owns key layout so that keys stay predictable
 * and brand-scoped, which matters for lifecycle rules and for auditing.
 */
@Injectable()
export class StorageService implements OnModuleInit {
  private readonly logger = new Logger(StorageService.name);
  private readonly config: AppConfig;

  constructor(
    @Inject(STORAGE_PROVIDER) private readonly provider: StorageProvider,
    configService: ConfigService,
  ) {
    this.config = configService.getOrThrow<AppConfig>(CONFIG_KEY);
  }

  async onModuleInit(): Promise<void> {
    // Local MinIO starts with no buckets; in production this is a no-op HEAD.
    try {
      await this.provider.ensureBucket();
    } catch (error) {
      this.logger.warn(
        `Could not verify bucket "${this.provider.bucket}": ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  get bucket(): string {
    return this.provider.bucket;
  }

  get driver(): string {
    return this.provider.name;
  }

  /**
   * Key layout: `brands/<brandId>/<scope>/<yyyy>/<mm>/<id>.<ext>`.
   * Date segments keep prefixes shallow enough for efficient listing.
   */
  buildKey(params: {
    brandId: string;
    scope: 'ai-images' | 'renders' | 'slides' | 'logos' | 'misc';
    contentType: string;
    contentId?: string;
    suffix?: string;
  }): string {
    const now = new Date();
    const year = now.getUTCFullYear();
    const month = String(now.getUTCMonth() + 1).padStart(2, '0');
    const ext = extensionForContentType(params.contentType);
    const name = [params.contentId, params.suffix, randomUUID()]
      .filter(Boolean)
      .join('-');
    return `brands/${params.brandId}/${params.scope}/${year}/${month}/${name}.${ext}`;
  }

  /** The prefix every object owned by a brand lives under. */
  static brandPrefix(brandId: string): string {
    return `brands/${brandId}/`;
  }

  /**
   * Whether a key belongs to the given brand.
   *
   * Storage keys that arrive from a request (`Brand.logoAssetKey`) must be
   * checked against this before the renderer downloads them: the download runs
   * with the application's bucket credentials, so an unchecked key turns the
   * renderer into a confused deputy that will fetch any object in the bucket —
   * including another tenant's — and composite it into an image the caller can
   * then read back through a signed URL.
   */
  static isKeyOwnedByBrand(key: string, brandId: string): boolean {
    if (!key || key.includes('..')) return false;
    return key.startsWith(StorageService.brandPrefix(brandId));
  }

  upload(input: UploadInput): Promise<UploadResult> {
    return this.provider.upload(input);
  }

  download(key: string): Promise<DownloadResult> {
    return this.provider.download(key);
  }

  delete(key: string): Promise<void> {
    return this.provider.delete(key);
  }

  exists(key: string): Promise<boolean> {
    return this.provider.exists(key);
  }

  getSignedUrl(key: string, expiresInSeconds?: number): Promise<string> {
    return this.provider.getSignedUrl(
      key,
      expiresInSeconds ?? this.config.storage.signedUrlTtlSeconds,
    );
  }

  getSignedUploadUrl(key: string, contentType: string, expiresInSeconds?: number): Promise<string> {
    return this.provider.getSignedUploadUrl(
      key,
      contentType,
      expiresInSeconds ?? this.config.storage.signedUrlTtlSeconds,
    );
  }
}
