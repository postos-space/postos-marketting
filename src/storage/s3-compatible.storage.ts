import { Logger } from '@nestjs/common';
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  DownloadResult,
  StorageProvider,
  UploadInput,
  UploadResult,
} from './storage.interface.js';

export interface S3StorageOptions {
  name: string;
  endpoint: string;
  region: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
  forcePathStyle: boolean;
  publicBaseUrl: string;
  signedUrlTtlSeconds: number;
}

/**
 * One implementation covers both Cloudflare R2 and MinIO — they speak the same
 * S3 API and differ only in endpoint style and region handling. The R2 and MinIO
 * subclasses exist to pin those differences, not to duplicate logic.
 */
export class S3CompatibleStorage implements StorageProvider {
  protected readonly logger = new Logger(S3CompatibleStorage.name);
  private readonly client: S3Client;

  constructor(protected readonly options: S3StorageOptions) {
    this.client = new S3Client({
      endpoint: options.endpoint,
      region: options.region,
      forcePathStyle: options.forcePathStyle,
      // Omitted when blank so the SDK falls back to its default chain — on Lambda
      // that is the function's IAM role, which needs no stored key.
      ...(options.accessKey && options.secretKey
        ? {
            credentials: {
              accessKeyId: options.accessKey,
              secretAccessKey: options.secretKey,
            },
          }
        : {}),
    });
  }

  get name(): string {
    return this.options.name;
  }

  get bucket(): string {
    return this.options.bucket;
  }

  async upload(input: UploadInput): Promise<UploadResult> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: input.key,
        Body: input.body,
        ContentType: input.contentType,
        CacheControl: input.cacheControl ?? 'public, max-age=31536000, immutable',
        Metadata: input.metadata,
        ...(input.publicRead ? { ACL: 'public-read' as const } : {}),
      }),
    );

    return {
      key: input.key,
      bucket: this.bucket,
      bytes: input.body.length,
      contentType: input.contentType,
      publicUrl: input.publicRead ? this.publicUrlFor(input.key) : undefined,
    };
  }

  async download(key: string): Promise<DownloadResult> {
    const response = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    if (!response.Body) {
      throw new Error(`Object ${key} returned an empty body`);
    }
    const body = Buffer.from(await response.Body.transformToByteArray());
    return {
      body,
      contentType: response.ContentType ?? 'application/octet-stream',
      bytes: body.length,
    };
  }

  async delete(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
    );
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return true;
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }

  async getSignedUrl(key: string, expiresInSeconds?: number): Promise<string> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn: expiresInSeconds ?? this.options.signedUrlTtlSeconds },
    );
  }

  async getSignedUploadUrl(
    key: string,
    contentType: string,
    expiresInSeconds?: number,
  ): Promise<string> {
    return getSignedUrl(
      this.client,
      new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: contentType }),
      { expiresIn: expiresInSeconds ?? this.options.signedUrlTtlSeconds },
    );
  }

  /** Creates the bucket if missing — convenient for MinIO on first boot. */
  async ensureBucket(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      return;
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    this.logger.log(`Creating bucket "${this.bucket}"`);
    await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
  }

  protected publicUrlFor(key: string): string | undefined {
    const base = this.options.publicBaseUrl?.replace(/\/$/, '');
    return base ? `${base}/${key}` : undefined;
  }
}

function isNotFound(error: unknown): boolean {
  const err = error as {
    name?: string;
    $metadata?: { httpStatusCode?: number };
  };
  return (
    err?.name === 'NotFound' ||
    err?.name === 'NoSuchKey' ||
    err?.name === 'NoSuchBucket' ||
    err?.$metadata?.httpStatusCode === 404
  );
}
