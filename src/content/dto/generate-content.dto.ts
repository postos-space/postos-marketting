import { IsEnum, IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { ContentType, Objective, Platform } from '@prisma/client';

/**
 * The generation request (§24).
 *
 * Platform and contentType are required and validated as enums, because platform
 * is a first-class input to generation rather than a post-hoc formatting step
 * (§5). Lowercase JSON values are accepted and normalised, so the API reads the
 * way the spec's examples do.
 */
export class GenerateContentDto {
  @IsUUID()
  brandId!: string;

  @IsOptional()
  @IsUUID()
  productId?: string;

  @IsOptional()
  @IsUUID()
  campaignId?: string;

  @IsEnum(Platform, {
    message: `platform must be one of: ${Object.values(Platform).join(', ').toLowerCase()}`,
  })
  platform!: Platform;

  @IsEnum(ContentType, {
    message: `contentType must be one of: ${Object.values(ContentType).join(', ').toLowerCase()}`,
  })
  contentType!: ContentType;

  @IsOptional()
  @IsEnum(Objective)
  objective?: Objective;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  topic?: string;

  /** Overrides the platform default when the platform supports it (§15). */
  @IsOptional()
  @IsIn(['1:1', '4:5', '9:16', '16:9'])
  aspectRatio?: string;
}

export class RegenerateContentDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  topic?: string;

  @IsOptional()
  @IsIn(['1:1', '4:5', '9:16', '16:9'])
  aspectRatio?: string;
}
