import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { Public } from '../auth/decorators/public.decorator.js';
import { RateLimit } from '../common/rate-limit/rate-limit.decorator.js';
import { CreatePostImageDto } from './dto/post-image.dto.js';
import { PostImageService } from './post-image.service.js';
import { ServiceKeyGuard } from './service-key.guard.js';

/**
 * Called by post-agent's chat, not by users: no JWT, a service key instead.
 * Answers with the JPEG inline; post-agent stores it as the client's media.
 */
@Controller('service/post-images')
@Public()
@UseGuards(ServiceKeyGuard)
export class PostImageController {
  constructor(private readonly images: PostImageService) {}

  @Post()
  @HttpCode(200)
  @RateLimit({ limit: 30, windowSeconds: 60 })
  create(@Body() dto: CreatePostImageDto) {
    return this.images.create({
      postosWorkspaceId: dto.postosWorkspaceId,
      postosClientId: dto.postosClientId,
      platform: dto.platform,
      brief: dto.brief,
      url: dto.url ?? null,
    });
  }
}
