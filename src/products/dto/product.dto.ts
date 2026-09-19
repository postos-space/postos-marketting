import { OmitType, PartialType } from '@nestjs/mapped-types';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsISO4217CurrencyCode,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  IsUrl,
  Min,
  MaxLength,
  MinLength,
} from 'class-validator';
import { ProductKind } from '@prisma/client';

/**
 * Product DTOs.
 *
 * Everything here becomes an approved fact the copywriter is allowed to state,
 * so the fields are the contract for what the system may claim. Anything absent
 * cannot be claimed at all.
 */
export class CreateProductDto {
  @IsUUID()
  brandId!: string;

  @IsOptional()
  @IsEnum(ProductKind)
  kind?: ProductKind;

  @IsString()
  @MinLength(2)
  @MaxLength(200)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  tagline?: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  category?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(40)
  @MaxLength(300, { each: true })
  features?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(40)
  @MaxLength(300, { each: true })
  benefits?: string[];

  /** Structured spec sheet, e.g. `{ "battery": "40 hours" }`. */
  @IsOptional()
  @IsObject()
  specs?: Record<string, string | number | boolean>;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  price?: number;

  @IsOptional()
  @IsISO4217CurrencyCode()
  currency?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  priceNote?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  targetMarket?: string;

  /**
   * Verified claims only — awards, certifications, test results. QA blocks
   * superlatives that have no matching entry here.
   */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(30)
  @MaxLength(300, { each: true })
  proofPoints?: string[];

  @IsOptional()
  @IsArray()
  @IsUrl({ require_protocol: true }, { each: true })
  @ArrayMaxSize(20)
  imageUrls?: string[];

  @IsOptional()
  @IsUrl({ require_protocol: true })
  @MaxLength(1000)
  landingUrl?: string;
}

/**
 * `brandId` is omitted deliberately: a product cannot change owner, and
 * `update()` would silently ignore the field. Leaving it accepted-but-ignored
 * also gave callers a way to talk about a second brand in a request that
 * targets a resource in the first, which is not a conversation the authorization
 * guard should have to referee.
 */
export class UpdateProductDto extends PartialType(
  OmitType(CreateProductDto, ['brandId'] as const),
) {}
