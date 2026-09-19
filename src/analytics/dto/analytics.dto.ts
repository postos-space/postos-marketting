import { Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsObject,
  IsOptional,
  IsUUID,
  Min,
  ValidateNested,
} from 'class-validator';
import { Platform } from '@prisma/client';

export class MetricsDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) impressions?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) reach?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) likes?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) comments?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) shares?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) saves?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) clicks?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) conversions?: number;
  /** Seconds. */
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) watchTime?: number;
}

export class RecordPerformanceDto {
  @IsUUID()
  contentId!: string;

  @IsOptional()
  @IsUUID()
  creativeId?: string;

  @IsOptional()
  @IsUUID()
  publicationId?: string;

  @IsOptional()
  @IsEnum(Platform)
  platform?: Platform;

  @ValidateNested()
  @Type(() => MetricsDto)
  metrics!: MetricsDto;

  /** Untouched platform payload, kept for auditing and re-derivation. */
  @IsOptional()
  @IsObject()
  raw?: Record<string, unknown>;
}
