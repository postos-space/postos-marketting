import { Injectable, NotFoundException } from '@nestjs/common';
import { MemoryKind, MemoryLayer, Prisma, Product } from '@prisma/client';
import { MemoryService } from '../memory/memory.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CreateProductDto, UpdateProductDto } from './dto/product.dto.js';

@Injectable()
export class ProductsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly memory: MemoryService,
  ) {}

  async create(dto: CreateProductDto): Promise<Product> {
    const product = await this.prisma.product.create({
      data: {
        brandId: dto.brandId,
        kind: dto.kind ?? 'PRODUCT',
        name: dto.name,
        tagline: dto.tagline ?? null,
        description: dto.description ?? null,
        category: dto.category ?? null,
        features: dto.features ?? [],
        benefits: dto.benefits ?? [],
        specs: (dto.specs ?? {}),
        price: dto.price !== undefined ? new Prisma.Decimal(dto.price) : null,
        currency: dto.currency ?? null,
        priceNote: dto.priceNote ?? null,
        targetMarket: dto.targetMarket ?? null,
        proofPoints: dto.proofPoints ?? [],
        imageUrls: dto.imageUrls ?? [],
        landingUrl: dto.landingUrl ?? null,
      },
    });

    await this.syncProductMemory(product);
    return product;
  }

  async findOne(id: string): Promise<Product> {
    const product = await this.prisma.product.findUnique({ where: { id } });
    if (!product) throw new NotFoundException('Product not found');
    return product;
  }

  async listForBrand(brandId: string): Promise<Product[]> {
    return this.prisma.product.findMany({
      where: { brandId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async update(id: string, dto: UpdateProductDto): Promise<Product> {
    await this.findOne(id);

    const data: Prisma.ProductUpdateInput = {};
    if (dto.kind !== undefined) data.kind = dto.kind;
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.tagline !== undefined) data.tagline = dto.tagline;
    if (dto.description !== undefined) data.description = dto.description;
    if (dto.category !== undefined) data.category = dto.category;
    if (dto.features !== undefined) data.features = dto.features;
    if (dto.benefits !== undefined) data.benefits = dto.benefits;
    if (dto.specs !== undefined) data.specs = dto.specs;
    if (dto.price !== undefined) data.price = new Prisma.Decimal(dto.price);
    if (dto.currency !== undefined) data.currency = dto.currency;
    if (dto.priceNote !== undefined) data.priceNote = dto.priceNote;
    if (dto.targetMarket !== undefined) data.targetMarket = dto.targetMarket;
    if (dto.proofPoints !== undefined) data.proofPoints = dto.proofPoints;
    if (dto.imageUrls !== undefined) data.imageUrls = dto.imageUrls;
    if (dto.landingUrl !== undefined) data.landingUrl = dto.landingUrl;

    const product = await this.prisma.product.update({ where: { id }, data });
    await this.syncProductMemory(product);
    return product;
  }

  /**
   * Mirrors the approved facts into semantic memory so retrieval can surface the
   * right product details even when the request does not name a productId.
   */
  private async syncProductMemory(product: Product): Promise<void> {
    await this.prisma.memory.deleteMany({
      where: {
        brandId: product.brandId,
        kind: MemoryKind.PRODUCT_FACT,
        tags: { has: product.id },
      },
    });

    const facts = [
      `${product.name}${product.tagline ? ` — ${product.tagline}` : ''}`,
      product.description,
      product.features.length ? `Features: ${product.features.join('; ')}` : null,
      product.benefits.length ? `Benefits: ${product.benefits.join('; ')}` : null,
      product.proofPoints.length
        ? `Verified proof points: ${product.proofPoints.join('; ')}`
        : null,
    ].filter((fact): fact is string => Boolean(fact?.trim()));

    await this.memory.rememberMany(
      facts.map((fact) => ({
        brandId: product.brandId,
        layer: MemoryLayer.SEMANTIC,
        kind: MemoryKind.PRODUCT_FACT,
        content: fact,
        importance: 0.75,
        tags: [product.id],
        metadata: { productId: product.id, productName: product.name },
      })),
    );
  }
}
