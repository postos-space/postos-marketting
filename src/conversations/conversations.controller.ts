import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { BrandRole } from '@prisma/client';
import { CurrentUser, ResolvedBrandId } from '../auth/decorators/current-user.decorator.js';
import { RequireBrandRole } from '../auth/decorators/brand-roles.decorator.js';
import { BrandAccessGuard } from '../auth/guards/brand-access.guard.js';
import { RateLimit } from '../common/rate-limit/rate-limit.decorator.js';
import type { AuthenticatedUser } from '../auth/auth.service.js';
import { ConversationsService } from './conversations.service.js';
import { CreateConversationDto, SendMessageDto } from './dto/conversations.dto.js';

@Controller('brands/:brandId/conversations')
@UseGuards(BrandAccessGuard)
export class ConversationsController {
  constructor(private readonly conversations: ConversationsService) {}

  @Post()
  @RequireBrandRole(BrandRole.EDITOR)
  create(
    @ResolvedBrandId() brandId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateConversationDto,
  ) {
    return this.conversations.createConversation(brandId, user.userId, dto);
  }

  @Get()
  @RequireBrandRole(BrandRole.VIEWER)
  list(@ResolvedBrandId() brandId: string) {
    return this.conversations.listConversations(brandId);
  }

  @Get(':id')
  @RequireBrandRole(BrandRole.VIEWER)
  getOne(
    @ResolvedBrandId() brandId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.conversations.getConversation(brandId, id);
  }

  @Post(':id/messages')
  @RequireBrandRole(BrandRole.EDITOR)
  @RateLimit({ limit: 30, windowSeconds: 60 })
  sendMessage(
    @ResolvedBrandId() brandId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SendMessageDto,
  ) {
    return this.conversations.sendMessage(brandId, user.userId, id, dto);
  }
}
