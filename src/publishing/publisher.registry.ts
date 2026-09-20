import { Inject, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Platform } from '@prisma/client';
import { AppConfig, CONFIG_KEY } from '../config/configuration.js';
import { FakePublisher } from './publishers/fake.publisher.js';
import type { SocialPublisher } from './publishing.types.js';

export const SOCIAL_PUBLISHER_PROVIDERS = Symbol('SOCIAL_PUBLISHER_PROVIDERS');

@Injectable()
export class PublisherRegistry implements OnModuleInit {
  private readonly logger = new Logger(PublisherRegistry.name);
  private readonly publishers = new Map<Platform, SocialPublisher>();
  private readonly fakePlatformsConfig: string;
  private readonly isDevelopment: boolean;

  constructor(
    configService: ConfigService,
    private readonly fakePublisher: FakePublisher,
    @Optional()
    @Inject(SOCIAL_PUBLISHER_PROVIDERS)
    publishers: SocialPublisher[] = [],
  ) {
    const config = configService.getOrThrow<AppConfig>(CONFIG_KEY);
    this.fakePlatformsConfig = config.publishing.fakePublishingPlatforms;
    this.isDevelopment = config.nodeEnv === 'development';

    for (const publisher of publishers) {
      this.publishers.set(publisher.platform, publisher);
    }
  }

  isPlatformFake(platform: Platform): boolean {
    const raw = this.fakePlatformsConfig.trim().toUpperCase();
    if (raw === 'ALL') return true;
    if (!raw) return false;
    const parts = raw.split(',').map((s) => s.trim());
    return parts.includes(platform);
  }

  onModuleInit(): void {
    const candidatePlatforms = Array.from(
      new Set([Platform.LINKEDIN, Platform.X, ...this.publishers.keys()]),
    );

    const fakePlatforms: Platform[] = [];
    const realPlatforms: Platform[] = [];

    for (const platform of candidatePlatforms) {
      if (this.isPlatformFake(platform)) {
        fakePlatforms.push(platform);
      } else if (this.publishers.has(platform)) {
        realPlatforms.push(platform);
      }
    }

    const fakeStr = fakePlatforms.length > 0 ? fakePlatforms.join(', ') : 'none';
    const realStr = realPlatforms.length > 0 ? realPlatforms.join(', ') : 'none';
    this.logger.log(`Publishing platforms: fake=[${fakeStr}], real=[${realStr}]`);
  }

  register(publisher: SocialPublisher): void {
    this.publishers.set(publisher.platform, publisher);
  }

  get(platform: Platform): SocialPublisher {
    if (this.isPlatformFake(platform)) {
      return this.fakePublisher;
    }

    const publisher = this.publishers.get(platform);
    if (!publisher) {
      return this.fakePublisher; // graceful fallback to fake publisher for unconfigured platforms
    }

    return publisher;
  }
}
