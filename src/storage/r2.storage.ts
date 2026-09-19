import { S3CompatibleStorage, S3StorageOptions } from './s3-compatible.storage.js';

/**
 * Cloudflare R2. R2 ignores per-object ACLs (public access is configured on the
 * bucket), so `publicRead` is dropped and public URLs come from the configured
 * r2.dev / custom domain instead.
 */
export class R2Storage extends S3CompatibleStorage {
  constructor(options: Omit<S3StorageOptions, 'name' | 'region'> & { region?: string }) {
    super({
      ...options,
      name: 'cloudflare-r2',
      // R2 only accepts "auto".
      region: 'auto',
    });
  }
}
