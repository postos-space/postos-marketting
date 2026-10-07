import { Inject, Injectable } from '@nestjs/common';
import {
  POSTOS_API,
  type PostosApi,
  type PostosBrandLink,
} from '../../clients/postos/postos-api.client.js';
import type {
  PostosAnalyticsAccount,
  PostosAnalyticsPost,
  PostosPlatform,
} from '../../clients/postos/postos-api.types.js';
import { POSTOS_PLATFORMS } from '../../clients/postos/postos-api.types.js';
import type { PublishedVariant } from '../watch.pure.js';

/**
 * Reads the brand's published posts from post-agent, across all of its
 * connected accounts. Only posts that went through post-agent are visible —
 * the v1 coverage limit in the build plan.
 */

export type PublishedRow = PostosAnalyticsPost & { accountId: string; publishedAtDate: Date };

export function isPostosPlatform(value: string): value is PostosPlatform {
  return (POSTOS_PLATFORMS as readonly string[]).includes(value);
}

@Injectable()
export class PostosAnalyticsReader {
  constructor(@Inject(POSTOS_API) private readonly postos: PostosApi) {}

  /** Every account post-agent has not disconnected, including ones that cannot take a draft. */
  accounts(brand: PostosBrandLink): Promise<PostosAnalyticsAccount[]> {
    return this.postos.forBrand(brand).listAccounts();
  }

  async published(
    brand: PostosBrandLink,
    since: Date,
    accounts?: PostosAnalyticsAccount[],
  ): Promise<PublishedRow[]> {
    const api = this.postos.forBrand(brand);
    const list = accounts ?? (await api.listAccounts());
    const rows: PublishedRow[] = [];
    for (const account of list) {
      const posts = await api.listPublishedPosts(account, since);
      for (const post of posts) {
        const publishedAtDate = new Date(post.publishedAt);
        if (Number.isNaN(publishedAtDate.getTime())) continue;
        rows.push({ ...post, accountId: account.accountId, publishedAtDate });
      }
    }
    return rows;
  }

  /**
   * An account post-agent takes a draft for: ACTIVE (its resolveDraftAccount
   * checks nothing else). `needsReconnect` only means the analytics scopes are
   * missing; publishing is unaffected.
   */
  static isDraftTarget(account: Pick<PostosAnalyticsAccount, 'status'>): boolean {
    return account.status === 'ACTIVE';
  }

  /**
   * The account a draft names per platform when the brief asks for none: the
   * first draft target, preferring one whose analytics are connected (so its
   * results can be read back). A platform without a draft target is left out.
   */
  static accountMap(accounts: readonly PostosAnalyticsAccount[]): Partial<Record<PostosPlatform, string>> {
    const map: Partial<Record<PostosPlatform, string>> = {};
    const targets = accounts.filter((account) => PostosAnalyticsReader.isDraftTarget(account));
    for (const account of [...targets.filter((target) => !target.needsReconnect), ...targets]) {
      if (isPostosPlatform(account.platform) && !map[account.platform]) {
        map[account.platform] = account.accountId;
      }
    }
    return map;
  }

  /**
   * The accounts a brief's draft names, the same for the gate's dry run and the
   * handoff: `preferred` (a next post follows the accounts of the post it
   * follows up) wherever that is still a draft target on that platform, else
   * the account map.
   */
  static draftAccounts(
    accounts: readonly PostosAnalyticsAccount[],
    preferred: Readonly<Record<string, string>> = {},
  ): Partial<Record<PostosPlatform, string>> {
    const map = PostosAnalyticsReader.accountMap(accounts);
    for (const [platform, accountId] of Object.entries(preferred)) {
      const account = accounts.find((candidate) => candidate.accountId === accountId);
      if (
        account &&
        account.platform === platform &&
        isPostosPlatform(platform) &&
        PostosAnalyticsReader.isDraftTarget(account)
      ) {
        map[platform] = accountId;
      }
    }
    return map;
  }

  static toPublishedVariant(row: PublishedRow): PublishedVariant {
    return {
      postId: row.postId,
      variantId: row.variantId,
      accountId: row.accountId,
      platform: row.platform,
      publishedAt: row.publishedAtDate,
      text: row.text ?? null,
    };
  }
}
