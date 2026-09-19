import { PartialType } from '@nestjs/mapped-types';
import {
  ArrayMaxSize,
  IsArray,
  IsHexColor,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

/**
 * Brand DTOs. Colours are hex-validated because they are interpolated into SVG
 * attributes downstream; the renderer sanitises again, but rejecting bad input
 * at the edge gives the caller a usable error.
 */
export class CreateBrandDto {
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(60)
  @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
    message: 'slug must be lowercase alphanumeric words separated by hyphens',
  })
  slug?: string;

  @IsOptional()
  @IsUrl({ require_protocol: true })
  @MaxLength(500)
  website?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  industry?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  voice?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  tone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  targetAudience?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(20)
  @MaxLength(300, { each: true })
  valueProps?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(50)
  @MaxLength(80, { each: true })
  keywords?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(200)
  @MaxLength(80, { each: true })
  bannedWords?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(100)
  @MaxLength(200, { each: true })
  bannedTopics?: string[];

  @IsOptional()
  @IsUrl({ require_protocol: true })
  @MaxLength(1000)
  logoUrl?: string;

  @IsOptional()
  @IsHexColor()
  primaryColor?: string;

  @IsOptional()
  @IsHexColor()
  secondaryColor?: string;

  @IsOptional()
  @IsHexColor()
  accentColor?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  fontFamily?: string;
}

export class UpdateBrandDto extends PartialType(CreateBrandDto) {
  /**
   * Object-storage key of the brand's logo. Only settable here, not at creation:
   * the key has to name an object under this brand's own prefix, which cannot be
   * true before the brand has an id. The service re-checks the prefix, because
   * the renderer fetches this key with the application's bucket credentials —
   * an unconstrained value would read any object in the bucket.
   */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  logoAssetKey?: string;
}

export class CreateBrandGuidelineDto {
  @IsString()
  @MaxLength(60)
  category!: string;

  @IsString()
  @MaxLength(200)
  title!: string;

  @IsString()
  @MaxLength(4000)
  body!: string;

  @IsOptional()
  required?: boolean;
}
