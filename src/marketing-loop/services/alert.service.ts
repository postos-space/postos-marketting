import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AnalyticsService } from '../../analytics/analytics.service.js';
import type { PostosApiError } from '../../clients/postos/postos-api.client.js';
import { linkBrokenAlert, type LinkBrokenContext } from '../postos-refusal.js';

/**
 * Founder alerts. One structured error line (`"event":"marketing.alert"`) that
 * a CloudWatch metric filter turns into an alarm — see deploy/README.md — plus
 * an AnalyticsEvent so the history is queryable.
 */

export type AlertKind =
  | 'meta_token_invalid'
  | 'meta_token_expiring'
  | 'meta_token_unchecked'
  | 'refresh_failing'
  | 'postos_auth_failed'
  | 'postos_link_broken'
  | 'planning_failed';

@Injectable()
export class AlertService {
  private readonly logger = new Logger('MarketingAlert');

  constructor(private readonly analytics: AnalyticsService) {}

  async raise(
    kind: AlertKind,
    message: string,
    data: { brandId?: string | null } & Record<string, unknown> = {},
  ): Promise<void> {
    this.logger.error(JSON.stringify({ event: 'marketing.alert', kind, message, ...data }));
    await this.analytics.record({
      type: `marketing.alert.${kind}`,
      brandId: data.brandId ?? null,
      status: 'alert',
      error: message,
      payload: data as Prisma.InputJsonValue,
    });
  }

  /**
   * postos_link_broken: post-agent answered 404 WORKSPACE_NOT_FOUND or
   * CLIENT_NOT_FOUND (see isLinkBroken). Callers raise it once per job.
   */
  linkBroken(error: PostosApiError, context: LinkBrokenContext): Promise<void> {
    const { message, data } = linkBrokenAlert(error, context);
    return this.raise('postos_link_broken', message, data);
  }
}
