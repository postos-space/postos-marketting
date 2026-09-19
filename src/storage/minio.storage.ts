import { S3CompatibleStorage, S3StorageOptions } from './s3-compatible.storage.js';

/**
 * MinIO for local development. Always path-style addressing, because a local
 * MinIO has no wildcard DNS for virtual-hosted buckets.
 */
export class MinioStorage extends S3CompatibleStorage {
  constructor(options: Omit<S3StorageOptions, 'name' | 'forcePathStyle'>) {
    super({ ...options, name: 'minio', forcePathStyle: true });
  }
}
