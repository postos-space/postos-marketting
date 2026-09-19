import { Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { AppConfig, CONFIG_KEY } from '../../config/configuration.js';
import {
  DynamoRateLimitStore,
  MemoryRateLimitStore,
  RATE_LIMIT_STORE,
  type RateLimitStore,
} from './rate-limit.store.js';

/**
 * Supplies the counter store. Exported so `RateLimitGuard`, registered as a
 * global `APP_GUARD` in `AppModule`, can resolve it.
 */
@Module({
  providers: [
    {
      provide: RATE_LIMIT_STORE,
      inject: [ConfigService],
      useFactory: (configService: ConfigService): RateLimitStore => {
        const config = configService.getOrThrow<AppConfig>(CONFIG_KEY);
        const logger = new Logger('RateLimitModule');

        if (config.rateLimit.driver === 'dynamodb') {
          return new DynamoRateLimitStore(
            DynamoDBDocumentClient.from(
              new DynamoDBClient({ region: config.queue.region }),
            ),
            config.rateLimit.tableName,
          );
        }

        logger.warn(
          'RATE_LIMIT_DRIVER=memory — counters are per-process, so limits are not ' +
            'enforced across replicas or Lambda containers. Use dynamodb for those.',
        );
        return new MemoryRateLimitStore();
      },
    },
  ],
  exports: [RATE_LIMIT_STORE],
})
export class RateLimitModule {}
