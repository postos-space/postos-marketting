import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';

/** Validate the value only when it is set to something other than '' (which unlinks). */
const unlessUnlinking = ValidateIf((_dto: object, value: unknown) => value !== undefined && value !== null && value !== '');

export class UpdateMarketingSettingsDto {
  /**
   * post-agent workspace this brand hands drafts to; empty string unlinks. Both
   * ids are post-agent's UUIDs: post-agent answers anything else with a 500.
   */
  @IsOptional()
  @unlessUnlinking
  @IsUUID()
  postosWorkspaceId?: string;

  @IsOptional()
  @unlessUnlinking
  @IsUUID()
  postosClientId?: string;

  /** Content pillars. Changing them starts a new pillar-set version. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @IsString({ each: true })
  @MinLength(1, { each: true })
  @MaxLength(80, { each: true })
  pillars?: string[];

  /** Off by default: the Scout then reads competitors only and makes no Hashtag Search call. */
  @IsOptional()
  @IsBoolean()
  hashtagSearchEnabled?: boolean;
}

export class AddCompetitorDto {
  @IsString()
  @MinLength(1)
  @MaxLength(31)
  username!: string;
}

export class AddSeedHashtagDto {
  @IsString()
  @MinLength(2)
  @MaxLength(61)
  tag!: string;
}

export class CompleteBriefImageDto {
  @IsString()
  @MaxLength(500)
  key!: string;
}
