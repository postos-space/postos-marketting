import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CLOCK, type Clock } from '../../common/clock/clock.js';
import { AppConfig, CONFIG_KEY } from '../../config/configuration.js';

/**
 * Where a brand's post-agent API key comes from.
 *
 * Each linked brand has its own workspace key, so one leaked key reaches one
 * client. In production that key lives in SSM Parameter Store at
 * `${POSTOS_API_KEY_SSM_PREFIX}/<brandId>/POSTOS_API_KEY`; local development
 * uses a single POSTOS_API_KEY for every brand.
 */

export const POSTOS_CREDENTIALS = Symbol('POSTOS_CREDENTIALS');

export interface PostosCredentials {
  getApiKey(brandId: string): Promise<string>;
}

export class PostosCredentialsMissingError extends Error {
  constructor(brandId: string, where: string) {
    super(`No post-agent API key for brand ${brandId} (${where})`);
    this.name = 'PostosCredentialsMissingError';
  }
}

/** Cached briefly: a revoked key should stop working within minutes, not hours. */
const CACHE_TTL_MS = 5 * 60_000;

@Injectable()
export class ConfiguredPostosCredentials implements PostosCredentials {
  private readonly cache = new Map<string, { value: string; expiresAt: number }>();
  private readonly source: AppConfig['marketing']['postos'];
  private ssm: Pick<SSMClient, 'send'> | null = null;

  constructor(
    configService: ConfigService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {
    this.source = configService.getOrThrow<AppConfig>(CONFIG_KEY).marketing.postos;
  }

  /** Test seam for the SSM client. */
  useSsmClient(client: Pick<SSMClient, 'send'>): void {
    this.ssm = client;
  }

  async getApiKey(brandId: string): Promise<string> {
    if (this.source.apiKeySource === 'env') {
      if (!this.source.apiKey) throw new PostosCredentialsMissingError(brandId, 'POSTOS_API_KEY');
      return this.source.apiKey;
    }

    const now = this.clock.now().getTime();
    const cached = this.cache.get(brandId);
    if (cached && cached.expiresAt > now) return cached.value;

    const name = `${this.source.apiKeySsmPrefix.replace(/\/+$/, '')}/${brandId}/POSTOS_API_KEY`;
    this.ssm ??= new SSMClient({});
    let value: string | undefined;
    try {
      const result = await this.ssm.send(
        new GetParameterCommand({ Name: name, WithDecryption: true }),
      );
      value = result.Parameter?.Value;
    } catch (error) {
      if ((error as { name?: string })?.name === 'ParameterNotFound') {
        throw new PostosCredentialsMissingError(brandId, name);
      }
      throw error;
    }
    if (!value) throw new PostosCredentialsMissingError(brandId, name);

    this.cache.set(brandId, { value, expiresAt: now + CACHE_TTL_MS });
    return value;
  }
}
