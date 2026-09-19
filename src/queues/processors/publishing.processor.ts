import { Injectable, Logger } from '@nestjs/common';
import { PublishingService } from '../../publishing/publishing.service.js';
import { type PublishJobData } from '../job-payloads.js';

/**
 * Publishing worker. The queue, the Publication record, and the retry policy are
 * in place; the per-platform API clients are the remaining piece (§23).
 */
@Injectable()
export class PublishingProcessor {
  private readonly logger = new Logger(PublishingProcessor.name);

  constructor(private readonly publishing: PublishingService) {}

  async handle(data: PublishJobData): Promise<unknown> {
    return this.publishing.deliver(data.publicationId, data.requestId);
  }
}
