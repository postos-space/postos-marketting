import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { BrandRole, Product } from '@prisma/client';
import { BrandResource, RequireBrandRole } from '../auth/decorators/brand-roles.decorator.js';
import { BrandAccessGuard } from '../auth/guards/brand-access.guard.js';
import { CreateProductDto, UpdateProductDto } from './dto/product.dto.js';
import { ProductsService } from './products.service.js';

@Controller('products')
@UseGuards(BrandAccessGuard)
@BrandResource('product')
export class ProductsController {
  constructor(private readonly products: ProductsService) {}

  @Post()
  @RequireBrandRole(BrandRole.EDITOR)
  create(@Body() dto: CreateProductDto): Promise<Product> {
    return this.products.create(dto);
  }

  @Get()
  list(@Query('brandId', ParseUUIDPipe) brandId: string): Promise<Product[]> {
    return this.products.listForBrand(brandId);
  }

  @Get(':id')
  findOne(@Param('id', ParseUUIDPipe) id: string): Promise<Product> {
    return this.products.findOne(id);
  }

  @Patch(':id')
  @RequireBrandRole(BrandRole.EDITOR)
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateProductDto,
  ): Promise<Product> {
    return this.products.update(id, dto);
  }
}
