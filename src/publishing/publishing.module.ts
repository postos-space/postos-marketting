import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { CryptoModule } from '../common/crypto/crypto.module.js';
import { FakePublisher } from './publishers/fake.publisher.js';
import { LinkedInPublisher } from './publishers/linkedin.publisher.js';
import { PublisherRegistry, SOCIAL_PUBLISHER_PROVIDERS } from './publisher.registry.js';
import { PublishingService } from './publishing.service.js';

@Module({
  imports: [PrismaModule, CryptoModule],
  providers: [
    FakePublisher,
    LinkedInPublisher,
    {
      provide: SOCIAL_PUBLISHER_PROVIDERS,
      useFactory: (linkedIn: LinkedInPublisher) => [linkedIn],
      inject: [LinkedInPublisher],
    },
    PublisherRegistry,
    PublishingService,
  ],
  exports: [PublishingService, PublisherRegistry],
})
export class PublishingModule {}
