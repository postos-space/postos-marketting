import { Type } from 'class-transformer';
import { IsDate, IsOptional, IsUUID } from 'class-validator';

export class PublishContentDto {
  /** Defaults to the brand's active account for the content's platform. */
  @IsOptional()
  @IsUUID()
  socialAccountId?: string;

  /** Omit to publish as soon as a worker picks it up. */
  @IsOptional()
  @Type(() => Date)
  @IsDate()
  scheduledAt?: Date;
}
