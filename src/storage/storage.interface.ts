/**
 * Object-storage contract (§21). Callers never learn whether the bytes live in
 * R2, MinIO, or anything added later.
 */
export interface UploadInput {
  key: string;
  body: Buffer;
  contentType: string;
  /** Only set for objects deliberately made world-readable. */
  publicRead?: boolean;
  cacheControl?: string;
  metadata?: Record<string, string>;
}

export interface UploadResult {
  key: string;
  bucket: string;
  bytes: number;
  contentType: string;
  /** Present only when the object is public and a public base URL is set. */
  publicUrl?: string;
}

export interface DownloadResult {
  body: Buffer;
  contentType: string;
  bytes: number;
}

export interface StorageProvider {
  readonly name: string;
  readonly bucket: string;

  upload(input: UploadInput): Promise<UploadResult>;
  download(key: string): Promise<DownloadResult>;
  delete(key: string): Promise<void>;
  exists(key: string): Promise<boolean>;
  /** Time-limited read URL — how the frontend gets at private assets (§29). */
  getSignedUrl(key: string, expiresInSeconds?: number): Promise<string>;
  /**
   * Time-limited PUT URL for one object. The content type is signed, so the
   * upload must send exactly that `Content-Type`; size is checked after upload.
   */
  getSignedUploadUrl(key: string, contentType: string, expiresInSeconds?: number): Promise<string>;
  ensureBucket(): Promise<void>;
}

export const STORAGE_PROVIDER = Symbol('STORAGE_PROVIDER');
