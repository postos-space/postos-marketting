import { IsEnum, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import type { FakePublishOutcome } from '../../publishing/publishing.types.js';

export class CreateConversationDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  title?: string;
}

export class SendMessageDto {
  @IsString()
  @MinLength(1)
  @MaxLength(10000)
  message!: string;

  @IsOptional()
  @IsString()
  fakeOutcome?: FakePublishOutcome;
}
