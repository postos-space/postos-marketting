import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { Platform } from '@prisma/client';
import { PublishError } from '../publish.error.js';
import type {
  FakePublishOptions,
  PublishContext,
  PublishRequest,
  PublishSuccess,
  SocialPublisher,
} from '../publishing.types.js';

@Injectable()
export class FakePublisher implements SocialPublisher {
  private readonly logger = new Logger(FakePublisher.name);
  readonly platform: Platform = Platform.LINKEDIN;

  async publish(request: PublishRequest, ctx: PublishContext): Promise<PublishSuccess> {
    const fake = (request.content?._fake ?? {}) as FakePublishOptions;
    const outcome = fake.outcome ?? 'success';
    const latencyMs = fake.latencyMs !== undefined ? fake.latencyMs : 100;

    if (latencyMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, latencyMs));
    }

    if (outcome === 'hang_after_send') {
      await ctx.markRequestSent();
      throw new Error('Simulated network hang / lost response after request was sent');
    }

    if (outcome === 'retryable') {
      throw new PublishError('Simulated retryable publishing failure', {
        kind: 'RETRYABLE',
        code: 'FAKE_RETRYABLE',
      });
    }

    if (outcome === 'permanent') {
      throw new PublishError('Simulated permanent publishing failure', {
        kind: 'PERMANENT',
        code: 'FAKE_PERMANENT',
      });
    }

    if (outcome === 'auth') {
      throw new PublishError('Simulated authentication publishing failure', {
        kind: 'AUTH',
        code: 'FAKE_AUTH',
      });
    }

    // Default: 'success'
    await ctx.markRequestSent();
    const externalPostId = `fake-${randomUUID()}`;
    const externalPostUrl = `https://fake-social.local/posts/${externalPostId}`;

    this.logger.log(
      `[FakePublisher] Successfully published fake post ${externalPostId} for variant ${request.variantId}`,
    );

    return {
      externalPostId,
      externalPostUrl,
    };
  }
}
