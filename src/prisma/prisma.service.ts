import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { AppConfig, CONFIG_KEY } from '../config/configuration.js';

/**
 * Prisma 7 connects through a driver adapter rather than a schema-level URL, so
 * the connection string is supplied here from validated configuration.
 */
@Injectable()
export class PrismaService
  extends PrismaClient<{
    adapter: PrismaPg;
    log: [{ emit: 'event'; level: 'warn' }, { emit: 'event'; level: 'error' }];
  }>
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PrismaService.name);

  constructor(configService: ConfigService) {
    const config = configService.getOrThrow<AppConfig>(CONFIG_KEY);
    super({
      adapter: new PrismaPg({
        connectionString: config.database.url,
        // Pool sizing is a deployment property, not a code constant: one
        // long-lived container wants a healthy pool, while N warm Lambda
        // containers each holding one is how a free-tier Postgres runs out of
        // connections. See DATABASE_POOL_MAX.
        max: config.database.poolMax,
        // Generous enough to absorb a serverless Postgres waking from idle
        // (Neon and Supabase both suspend), short enough to surface a genuinely
        // unreachable database rather than hanging the request.
        connectionTimeoutMillis: 10_000,
        // Release idle connections quickly so a frozen Lambda container is not
        // squatting on one it cannot use.
        idleTimeoutMillis: 10_000,
      }),
      log: [
        { emit: 'event', level: 'warn' },
        { emit: 'event', level: 'error' },
      ],
    });
  }

  async onModuleInit(): Promise<void> {
    this.$on('warn', (event) => this.logger.warn(event.message));
    this.$on('error', (event) => this.logger.error(event.message));
    await this.$connect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
