import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig, CONFIG_KEY } from '../config/configuration.js';
import { StorageModule } from '../storage/storage.module.js';
import { ImageGenerationService } from './image-generation.service.js';
import { ImageRendererService } from './image-renderer.service.js';
import { LayoutComposerService } from './layout-composer.service.js';
import { IMAGE_GENERATION_PROVIDER } from './interfaces/image-provider.interface.js';
import { CloudflareImageProvider } from './providers/cloudflare-image.provider.js';

/**
 * Image tools. Swapping in another image model means adding a provider class
 * and one branch here (§36.15).
 */
@Module({
  imports: [StorageModule],
  providers: [
    {
      provide: IMAGE_GENERATION_PROVIDER,
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => {
        const { imageProvider } = configService.getOrThrow<AppConfig>(CONFIG_KEY);
        return new CloudflareImageProvider({
          url: imageProvider.url,
          apiKey: imageProvider.apiKey,
          timeoutMs: imageProvider.timeoutMs,
        });
      },
    },
    ImageGenerationService,
    ImageRendererService,
    LayoutComposerService,
  ],
  exports: [
    ImageGenerationService,
    ImageRendererService,
    LayoutComposerService,
    IMAGE_GENERATION_PROVIDER,
  ],
})
export class ImageModule {}
