import { IsIn, IsOptional, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';
import { IMAGE_POST_PLATFORMS, type ImagePostPlatform } from '../post-image.schemas.js';

export class CreatePostImageDto {
  /** The post-agent workspace and client the image is for; they find the linked brand. */
  @IsUUID()
  postosWorkspaceId!: string;

  @IsUUID()
  postosClientId!: string;

  @IsIn(IMAGE_POST_PLATFORMS)
  platform!: ImagePostPlatform;

  /** What the post is about. */
  @IsString()
  @MinLength(3)
  @MaxLength(4000)
  brief!: string;

  /** A public page to screenshot and read. */
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  url?: string;
}
