import { OmitType, PartialType } from '@nestjs/mapped-types';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDate,
  IsEnum,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';
import { Objective, Platform } from '@prisma/client';

export class CreateCampaignDto {
  @IsUUID()
  brandId!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(200)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  description?: string;

  @IsOptional()
  @IsEnum(Objective)
  objective?: Objective;

  @IsOptional()
  @IsArray()
  @IsEnum(Platform, { each: true })
  @ArrayMaxSize(10)
  platforms?: Platform[];

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  audience?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  keyMessage?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @ArrayMaxSize(30)
  @MaxLength(60, { each: true })
  hashtags?: string[];

  @IsOptional()
  @Type(() => Date)
  @IsDate()
  startDate?: Date;

  @IsOptional()
  @Type(() => Date)
  @IsDate()
  endDate?: Date;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

/** `brandId` omitted: a campaign cannot change owner. See UpdateProductDto. */
export class UpdateCampaignDto extends PartialType(
  OmitType(CreateCampaignDto, ['brandId'] as const),
) {}
