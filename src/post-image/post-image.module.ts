import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AiModule } from '../ai/ai.module.js';
import { AppConfig, CONFIG_KEY } from '../config/configuration.js';
import { MarketingLoopModule } from '../marketing-loop/marketing-loop.module.js';
import { HEADLESS_BROWSER } from './browser/headless-browser.js';
import { PlaywrightBrowser } from './browser/playwright-browser.js';
import { PostImageController } from './post-image.controller.js';
import { PostImageService } from './post-image.service.js';
import { ServiceKeyGuard } from './service-key.guard.js';

@Module({
  imports: [AiModule, MarketingLoopModule],
  controllers: [PostImageController],
  providers: [
    {
      provide: HEADLESS_BROWSER,
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => {
        const { postImage } = configService.getOrThrow<AppConfig>(CONFIG_KEY);
        return new PlaywrightBrowser({
          executablePath: postImage.browserExecutablePath,
          navigationTimeoutMs: postImage.navigationTimeoutMs,
        });
      },
    },
    PostImageService,
    ServiceKeyGuard,
  ],
})
export class PostImageModule {}
