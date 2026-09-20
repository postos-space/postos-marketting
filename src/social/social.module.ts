import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { PlatformSpecService } from './platform-spec/platform-spec.service.js';
import { ContentValidatorService } from './platform-spec/content-validator.service.js';
import { SocialAccountsService } from './social-accounts.service.js';

@Module({
  imports: [PrismaModule],
  providers: [
    PlatformSpecService,
    ContentValidatorService,
    SocialAccountsService,
  ],
  exports: [
    PlatformSpecService,
    ContentValidatorService,
    SocialAccountsService,
  ],
})
export class SocialModule {}
