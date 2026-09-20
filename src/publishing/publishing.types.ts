import type { AccountType, Platform } from '@prisma/client';

export interface PublishRequestAccount {
  externalAccountId: string;
  accountType: AccountType;
  accessToken: string; // already decrypted
  tokenExpiresAt?: Date | null;
}

export interface PublishRequest {
  variantId: string;
  account: PublishRequestAccount;
  content: Record<string, unknown>; // validated platform JSON
  media: unknown[];
}

export interface PublishContext {
  markRequestSent(): Promise<void>;
}

export interface PublishSuccess {
  externalPostId: string;
  externalPostUrl?: string;
}

export interface SocialPublisher {
  readonly platform: Platform;
  publish(request: PublishRequest, ctx: PublishContext): Promise<PublishSuccess>;
}

export type FakePublishOutcome =
  | 'success'
  | 'retryable'
  | 'permanent'
  | 'auth'
  | 'hang_after_send';

export interface FakePublishOptions {
  outcome?: FakePublishOutcome;
  latencyMs?: number;
}
