import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig, CONFIG_KEY } from '../config/configuration.js';
import { HashtagBudgetService, MetaCallThrottle } from './meta/meta-budget.service.js';
import { META_GRAPH_CLIENT, MetaGraphClient } from './meta/meta-graph.client.js';
import { POSTOS_API, PostosApiClient } from './postos/postos-api.client.js';
import {
  ConfiguredPostosCredentials,
  POSTOS_CREDENTIALS,
  type PostosCredentials,
} from './postos/postos-credentials.js';

/**
 * Outbound clients for the marketing loop. Each is built from configuration
 * here and injected by token, so tests and the E2E harness swap in fakes for
 * Meta and post-agent without touching the agents. (Tagging and the brand
 * check go through AiService on AI_TAGGING_MODEL.)
 */
@Module({
  providers: [
    {
      provide: META_GRAPH_CLIENT,
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => {
        const { meta } = configService.getOrThrow<AppConfig>(CONFIG_KEY).marketing;
        return new MetaGraphClient({
          graphVersion: meta.graphVersion,
          igUserId: meta.houseIgUserId,
          accessToken: meta.pageAccessToken,
        });
      },
    },
    { provide: POSTOS_CREDENTIALS, useClass: ConfiguredPostosCredentials },
    {
      provide: POSTOS_API,
      inject: [ConfigService, POSTOS_CREDENTIALS],
      useFactory: (configService: ConfigService, credentials: PostosCredentials) =>
        new PostosApiClient(
          { baseUrl: configService.getOrThrow<AppConfig>(CONFIG_KEY).marketing.postos.baseUrl },
          credentials,
        ),
    },
    HashtagBudgetService,
    MetaCallThrottle,
  ],
  exports: [
    META_GRAPH_CLIENT,
    POSTOS_CREDENTIALS,
    POSTOS_API,
    HashtagBudgetService,
    MetaCallThrottle,
  ],
})
export class ClientsModule {}
