import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig, CONFIG_KEY } from '../config/configuration.js';
import { MinioStorage } from './minio.storage.js';
import { R2Storage } from './r2.storage.js';
import { S3CompatibleStorage } from './s3-compatible.storage.js';
import { STORAGE_PROVIDER } from './storage.interface.js';
import { StorageService } from './storage.service.js';

@Module({
  providers: [
    {
      provide: STORAGE_PROVIDER,
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => {
        const { storage } = configService.getOrThrow<AppConfig>(CONFIG_KEY);
        const shared = {
          endpoint: storage.endpoint,
          accessKey: storage.accessKey,
          secretKey: storage.secretKey,
          bucket: storage.bucket,
          publicBaseUrl: storage.publicBaseUrl,
          signedUrlTtlSeconds: storage.signedUrlTtlSeconds,
        };

        switch (storage.driver) {
          case 'r2':
            return new R2Storage({
              ...shared,
              forcePathStyle: storage.forcePathStyle,
            });
          case 's3':
            return new S3CompatibleStorage({
              ...shared,
              name: 's3',
              region: storage.region,
              forcePathStyle: storage.forcePathStyle,
            });
          case 'minio':
            return new MinioStorage({ ...shared, region: storage.region });
          default: {
            const exhaustive: never = storage.driver;
            throw new Error(`Unsupported STORAGE_DRIVER: ${String(exhaustive)}`);
          }
        }
      },
    },
    StorageService,
  ],
  exports: [StorageService, STORAGE_PROVIDER],
})
export class StorageModule {}
