import { Module } from '@nestjs/common';
import { AssetsModule } from '../assets/assets.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { PublishingModule } from '../publishing/publishing.module.js';
import { QueuesModule } from '../queues/queues.module.js';
import { ContentController } from './content.controller.js';
import { ContentMapper } from './content.mapper.js';
import { ContentService } from './content.service.js';

@Module({
  imports: [QueuesModule, AssetsModule, AuthModule, PublishingModule],
  controllers: [ContentController],
  providers: [ContentService, ContentMapper],
  exports: [ContentService],
})
export class ContentModule {}
