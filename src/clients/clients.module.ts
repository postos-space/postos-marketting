import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig, CONFIG_KEY } from '../config/configuration.js';
import { DECISION_CLIENT, JevDecisionClient } from './decision/decision.client.js';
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
 * Jev, Meta and post-agent without touching the agents.
 */
@Module({
  providers: [
    {
      provide: DECISION_CLIENT,
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => {
        const { decision } = configService.getOrThrow<AppConfig>(CONFIG_KEY).marketing;
        return new JevDecisionClient({
          baseUrl: decision.baseUrl,
          apiKey: decision.apiKey,
          model: decision.model,
        });
      },
    },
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
    DECISION_CLIENT,
    META_GRAPH_CLIENT,
    POSTOS_CREDENTIALS,
    POSTOS_API,
    HashtagBudgetService,
    MetaCallThrottle,
  ],
})
export class ClientsModule {}
