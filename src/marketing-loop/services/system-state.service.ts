import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service.js';

/** Small JSON values shared across Lambda containers (`marketing_system_state`). */

export const META_TOKEN_STATE = 'meta.token';
export const refreshFailuresKey = (brandId: string) => `refresh.failures.${brandId}`;
/** The accounts (per media family) the brand's latest fresh Scout could not score. */
export const scoutUnscoredKey = (brandId: string) => `scout.unscored.${brandId}`;

export interface MetaTokenState {
  valid: boolean;
  checkedAt: string;
  expiresAt: string | null;
  error: string | null;
}

@Injectable()
export class SystemStateService {
  constructor(private readonly prisma: PrismaService) {}

  async get<T>(key: string): Promise<T | null> {
    const row = await this.prisma.marketingSystemState.findUnique({ where: { key } });
    return (row?.value as T | undefined) ?? null;
  }

  async set(key: string, value: unknown): Promise<void> {
    const json = value as Prisma.InputJsonValue;
    await this.prisma.marketingSystemState.upsert({
      where: { key },
      create: { key, value: json },
      update: { value: json },
    });
  }
}
