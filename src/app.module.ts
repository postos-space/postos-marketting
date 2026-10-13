import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { AgentsModule } from './agents/agents.module.js';
import { AiModule } from './ai/ai.module.js';
import { AnalyticsModule } from './analytics/analytics.module.js';
import { AssetsModule } from './assets/assets.module.js';
import { AuthModule } from './auth/auth.module.js';
import { BrandsModule } from './brands/brands.module.js';
import { CampaignsModule } from './campaigns/campaigns.module.js';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter.js';
import { RequestContextInterceptor } from './common/interceptors/request-context.interceptor.js';
import { RateLimitGuard } from './common/rate-limit/rate-limit.guard.js';
import { RateLimitModule } from './common/rate-limit/rate-limit.module.js';
import { buildConfig } from './config/configuration.js';
import { validateEnv } from './config/env.validation.js';
import { ContentModule } from './content/content.module.js';
import { HealthModule } from './health/health.module.js';
import { ImageModule } from './image/image.module.js';
import { JwtAuthGuard } from './auth/guards/jwt-auth.guard.js';
import { MemoryModule } from './memory/memory.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { ProductsModule } from './products/products.module.js';
import { QueuesModule } from './queues/queues.module.js';
import { StorageModule } from './storage/storage.module.js';
import { UsersModule } from './users/users.module.js';
import { SocialModule } from './social/social.module.js';
import { ConversationsModule } from './conversations/conversations.module.js';
import { ClockModule } from './common/clock/clock.module.js';
import { MarketingLoopModule } from './marketing-loop/marketing-loop.module.js';
import { PostImageModule } from './post-image/post-image.module.js';

/**
 * A modular monolith (§36.19). Modules are separated along the seams that would
 * become services later, but nothing is split prematurely.
 *
 * Authentication, rate limiting, request correlation, and error mapping are
 * registered globally here so no controller can forget them.
 */
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      // Fails fast at boot on bad configuration rather than at first request.
      validate: (raw) => {
        const env = validateEnv(raw);
        return { ...raw, ...env, ...buildConfig(env) };
      },
      load: [],
    }),

    PrismaModule,
    ClockModule,
    RateLimitModule,
    AiModule,
    StorageModule,
    ImageModule,
    MemoryModule,
    AssetsModule,
    AnalyticsModule,
    AgentsModule,
    QueuesModule,

    AuthModule,
    UsersModule,
    BrandsModule,
    ProductsModule,
    CampaignsModule,
    ContentModule,
    SocialModule,
    ConversationsModule,
    MarketingLoopModule,
    PostImageModule,
    HealthModule,
  ],
  providers: [
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RateLimitGuard },
    { provide: APP_INTERCEPTOR, useClass: RequestContextInterceptor },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class AppModule {}
