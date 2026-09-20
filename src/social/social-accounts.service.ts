import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  AccountType,
  Platform,
  SocialAccountStatus,
} from '@prisma/client';

export interface ConnectedAccountDto {
  socialAccountId: string;
  platform: Platform;
  accountName: string;
  accountType: AccountType;
  status: SocialAccountStatus;
}

@Injectable()
export class SocialAccountsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Returns list of connected social accounts for a brand.
   * Sanitized: never returns tokens or private details.
   */
  async listConnectedAccounts(brandId: string): Promise<ConnectedAccountDto[]> {
    const accounts = await this.prisma.socialAccount.findMany({
      where: {
        brandId,
        isActive: true,
        status: SocialAccountStatus.ACTIVE,
      },
      select: {
        id: true,
        platform: true,
        handle: true,
        accountName: true,
        accountType: true,
        status: true,
      },
      orderBy: { createdAt: 'asc' },
    });

    return accounts.map((acc) => ({
      socialAccountId: acc.id,
      platform: acc.platform,
      accountName: acc.accountName || acc.handle,
      accountType: acc.accountType || AccountType.PERSON,
      status: acc.status,
    }));
  }

  /**
   * Returns sanitized list of social accounts for a brand.
   */
  async getBrandAccounts(brandId: string) {
    const accounts = await this.prisma.socialAccount.findMany({
      where: { brandId },
      select: {
        id: true,
        platform: true,
        handle: true,
        accountName: true,
        accountType: true,
        status: true,
        tokenExpiresAt: true,
        lastError: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: { createdAt: 'asc' },
    });

    return accounts.map((acc) => ({
      id: acc.id,
      platform: acc.platform,
      handle: acc.handle,
      accountName: acc.accountName || acc.handle,
      accountType: acc.accountType || AccountType.PERSON,
      status: acc.status,
      tokenExpiresAt: acc.tokenExpiresAt ? acc.tokenExpiresAt.toISOString() : null,
      lastError: acc.lastError,
      createdAt: acc.createdAt.toISOString(),
      updatedAt: acc.updatedAt.toISOString(),
    }));
  }

  /**
   * Disconnects a social account: marks DISCONNECTED and wipes tokens.
   */
  async disconnectAccount(brandId: string, socialAccountId: string): Promise<void> {
    const account = await this.prisma.socialAccount.findUnique({
      where: { id: socialAccountId },
    });

    if (!account || account.brandId !== brandId) {
      throw new NotFoundException('Social account not found');
    }

    await this.prisma.socialAccount.update({
      where: { id: socialAccountId },
      data: {
        status: SocialAccountStatus.DISCONNECTED,
        isActive: false,
        accessToken: null,
        refreshToken: null,
        accessTokenEnc: null,
        refreshTokenEnc: null,
      },
    });
  }
}
