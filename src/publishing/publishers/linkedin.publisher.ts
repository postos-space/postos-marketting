import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Platform } from '@prisma/client';
import { AppConfig, CONFIG_KEY } from '../../config/configuration.js';
import { PublishError, sanitizeDetails } from '../publish.error.js';
import type {
  PublishContext,
  PublishRequest,
  PublishSuccess,
  SocialPublisher,
} from '../publishing.types.js';
import { escapeLinkedInText } from './linkedin-text.pure.js';

@Injectable()
export class LinkedInPublisher implements SocialPublisher {
  private readonly logger = new Logger(LinkedInPublisher.name);
  readonly platform: Platform = Platform.LINKEDIN;
  private readonly config: AppConfig['publishing']['linkedin'];

  constructor(configService: ConfigService) {
    const appConfig = configService.getOrThrow<AppConfig>(CONFIG_KEY);
    this.config = appConfig.publishing.linkedin;
  }

  /**
   * Publishes a text post to LinkedIn using the Posts API (POST /rest/posts).
   */
  async publish(
    request: PublishRequest,
    ctx: PublishContext,
  ): Promise<PublishSuccess> {
    if (
      request.account.tokenExpiresAt &&
      request.account.tokenExpiresAt.getTime() <= Date.now()
    ) {
      throw new PublishError('LinkedIn access token is expired', {
        kind: 'AUTH',
        code: 'TOKEN_EXPIRED',
      });
    }

    const rawText =
      typeof request.content.text === 'string'
        ? request.content.text
        : typeof request.content.text === 'number'
          ? String(request.content.text)
          : '';
    const commentary = escapeLinkedInText(rawText);

    const payload = {
      author: `urn:li:person:${request.account.externalAccountId}`,
      commentary,
      visibility: this.config.defaultVisibility || 'CONNECTIONS',
      distribution: {
        feedDistribution: 'MAIN_FEED',
        targetEntities: [],
        thirdPartyDistributionChannels: [],
      },
      lifecycleState: 'PUBLISHED',
      isReshareDisabledByAuthor: false,
    };

    const headers: Record<string, string> = {
      Authorization: `Bearer ${request.account.accessToken}`,
      'LinkedIn-Version': this.config.apiVersion || '202608',
      'X-Restli-Protocol-Version': '2.0.0',
      'Content-Type': 'application/json',
    };

    await ctx.markRequestSent();

    let response: Response;
    try {
      response = await fetch('https://api.linkedin.com/rest/posts', {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (networkOrTimeoutError) {
      this.logger.warn(
        `[LinkedInPublisher] Network error or timeout after request sent for variant ${request.variantId}: ${
          networkOrTimeoutError instanceof Error
            ? networkOrTimeoutError.message
            : String(networkOrTimeoutError)
        }`,
      );
      throw networkOrTimeoutError instanceof Error
        ? networkOrTimeoutError
        : new Error(String(networkOrTimeoutError));
    }

    if (response.status === 201) {
      const externalPostId =
        response.headers.get('x-restli-id') ||
        response.headers.get('X-RestLi-Id') ||
        '';

      const externalPostUrl = externalPostId
        ? `https://www.linkedin.com/feed/update/${externalPostId}/`
        : undefined;

      this.logger.log(
        `[LinkedInPublisher] Successfully published post ${externalPostId} for variant ${request.variantId}`,
      );

      return {
        externalPostId,
        externalPostUrl,
      };
    }

    let errorBody: unknown = null;
    let rawErrorMessage = `LinkedIn API error (HTTP ${response.status})`;

    try {
      errorBody = await response.json();
      if (errorBody && typeof errorBody === 'object') {
        const msg = (errorBody as Record<string, unknown>).message;
        if (typeof msg === 'string' && msg.trim()) {
          rawErrorMessage = msg.trim();
        }
      }
    } catch {
      try {
        const textBody = await response.text();
        if (textBody.trim()) {
          rawErrorMessage = textBody.trim();
        }
      } catch {
        // use default fallback
      }
    }

    const sanitizedMsg =
      rawErrorMessage.length > 200
        ? `${rawErrorMessage.slice(0, 197)}...`
        : rawErrorMessage;

    const details = sanitizeDetails({
      status: response.status,
      errorBody,
    }) as Record<string, unknown>;

    if (response.status === 401) {
      throw new PublishError(sanitizedMsg, {
        kind: 'AUTH',
        code: 'UNAUTHORIZED',
        details,
      });
    }

    if (response.status === 403) {
      throw new PublishError(sanitizedMsg, {
        kind: 'AUTH',
        code: 'FORBIDDEN_SCOPE',
        details,
      });
    }

    if (response.status === 400 || response.status === 422) {
      const isDuplicate = /duplicate/i.test(sanitizedMsg);
      const code = isDuplicate
        ? 'DUPLICATE_CONTENT'
        : response.status === 422
          ? 'UNPROCESSABLE_ENTITY'
          : 'BAD_REQUEST';

      throw new PublishError(sanitizedMsg, {
        kind: 'PERMANENT',
        code,
        details,
      });
    }

    if (response.status === 429) {
      const retryAfterHeader = response.headers.get('retry-after');
      const retryAfterSec = retryAfterHeader ? Number.parseInt(retryAfterHeader, 10) : 60;
      const retryAfterMs = Number.isNaN(retryAfterSec) ? 60_000 : retryAfterSec * 1000;

      throw new PublishError(sanitizedMsg, {
        kind: 'RETRYABLE',
        code: 'RATE_LIMITED',
        retryAfterMs,
        details,
      });
    }

    if (response.status >= 500 && response.status <= 599) {
      throw new PublishError(sanitizedMsg, {
        kind: 'RETRYABLE',
        code: `HTTP_${response.status}`,
        details,
      });
    }

    throw new PublishError(sanitizedMsg, {
      kind: 'PERMANENT',
      code: `HTTP_${response.status}`,
      details,
    });
  }
}
