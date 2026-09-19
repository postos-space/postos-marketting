import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { Brand, BrandGuideline, BrandRole } from '@prisma/client';
import { AuthenticatedUser } from '../auth/auth.service.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { BrandResource, RequireBrandRole } from '../auth/decorators/brand-roles.decorator.js';
import { BrandAccessGuard } from '../auth/guards/brand-access.guard.js';
import { BrandWithGuidelines, BrandsService } from './brands.service.js';
import { CreateBrandDto, CreateBrandGuidelineDto, UpdateBrandDto } from './dto/brand.dto.js';

@Controller('brands')
export class BrandsController {
  constructor(private readonly brands: BrandsService) {}

  // No BrandAccessGuard: the brand does not exist yet, and the caller becomes
  // its owner.
  @Post()
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateBrandDto,
  ): Promise<BrandWithGuidelines> {
    return this.brands.create(user.userId, dto);
  }

  @Get()
  list(@CurrentUser() user: AuthenticatedUser): Promise<Brand[]> {
    return this.brands.listForUser(user.userId);
  }

  @Get(':id')
  @UseGuards(BrandAccessGuard)
  @BrandResource('brand')
  findOne(@Param('id', ParseUUIDPipe) id: string): Promise<BrandWithGuidelines> {
    return this.brands.findOne(id);
  }

  @Patch(':id')
  @UseGuards(BrandAccessGuard)
  @BrandResource('brand')
  @RequireBrandRole(BrandRole.ADMIN)
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateBrandDto,
  ): Promise<BrandWithGuidelines> {
    return this.brands.update(id, dto);
  }

  @Post(':id/guidelines')
  @UseGuards(BrandAccessGuard)
  @BrandResource('brand')
  @RequireBrandRole(BrandRole.ADMIN)
  addGuideline(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateBrandGuidelineDto,
  ): Promise<BrandGuideline> {
    return this.brands.addGuideline(id, dto);
  }
}
