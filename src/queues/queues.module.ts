import { Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SQSClient } from '@aws-sdk/client-sqs';
import { AnalyticsModule } from '../analytics/analytics.module.js';
import { AgentsModule } from '../agents/agents.module.js';
import { AppConfig, CONFIG_KEY } from '../config/configuration.js';
import { PublishingModule } from '../publishing/publishing.module.js';
import { GenerationJobService } from './generation-job.service.js';
import { JobDispatcher } from './job-dispatcher.js';
import { AnalyticsProcessor } from './processors/analytics.processor.js';
import { ContentGenerationProcessor } from './processors/content-generation.processor.js';
import { PublishingProcessor } from './processors/publishing.processor.js';
import {
  InlineQueuePublisher,
  QUEUE_PUBLISHER,
  SqsQueuePublisher,
  type QueuePublisher,
} from './queue.publisher.js';

/**
 * Queue wiring.
 *
 * Producers depend on `QUEUE_PUBLISHER` and handlers on `JobDispatcher`, so the
 * driver choice is confined to the factory below — the same shape as provider
 * selection in `AiModule` and `StorageModule`. The API and the SQS consumer are
 * built from this one module, which is why the handlers are plain injectables
 * rather than decorated workers: nothing here assumes a long-lived process.
 */
@Module({
  imports: [AgentsModule, AnalyticsModule, PublishingModule],
  providers: [
    GenerationJobService,
    ContentGenerationProcessor,
    AnalyticsProcessor,
    PublishingProcessor,
    JobDispatcher,
    {
      provide: QUEUE_PUBLISHER,
      inject: [ConfigService, JobDispatcher],
      useFactory: (
        configService: ConfigService,
        dispatcher: JobDispatcher,
      ): QueuePublisher => {
        const config = configService.getOrThrow<AppConfig>(CONFIG_KEY);
        const logger = new Logger('QueuesModule');

        if (config.queue.driver === 'sqs') {
          return new SqsQueuePublisher(
            new SQSClient({ region: config.queue.region }),
            config.queue.urls,
          );
        }

        logger.warn(
          'QUEUE_DRIVER=inline — jobs run in this process and are lost on restart. ' +
            'Set QUEUE_DRIVER=sqs for any deployment where the API and workers are separate.',
        );
        return new InlineQueuePublisher(dispatcher);
      },
    },
  ],
  exports: [GenerationJobService, JobDispatcher, QUEUE_PUBLISHER],
})
export class QueuesModule {}
