import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { BrandRole } from '@prisma/client';
import { type FastifyRequest } from 'fastify';
import { PrismaService } from '../../prisma/prisma.service.js';
import { AuthenticatedUser } from '../auth.service.js';
import {
  BRAND_RESOURCE_KEY,
  BRAND_ROLES_KEY,
  BrandResourceKind,
} from '../decorators/brand-roles.decorator.js';

/**
 * Brand-level access control (§29).
 *
 * Resolves the brand for the request — from an explicit `brandId`, or by walking
 * up from the route's resource id — then requires that the caller owns the brand
 * or holds a sufficient membership role.
 *
 * Resolving through the parent record is the point: without it, `GET /content/:id`
 * would hand one tenant's content to any authenticated user.
 *
 * A caller with no access gets 404, not 403, so brand ids are not discoverable
 * by probing.
 */

/**
 * Guards run before validation pipes, so id shape is checked here. A malformed
 * id is a client error (400), not a missing resource (404) — and it saves a
 * pointless query with an unparseable key.
 */
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function assertUuid(value: string, field: string): string {
  if (!UUID_PATTERN.test(value)) {
    throw new BadRequestException(`${field} must be a valid UUID`);
  }
  return value;
}

const ROLE_RANK: Record<BrandRole, number> = {
  [BrandRole.VIEWER]: 1,
  [BrandRole.EDITOR]: 2,
  [BrandRole.ADMIN]: 3,
  [BrandRole.OWNER]: 4,
};

type GuardedRequest = FastifyRequest & {
  user?: AuthenticatedUser;
  brandId?: string;
  params?: Record<string, string>;
  body?: Record<string, unknown>;
  query?: Record<string, unknown>;
};

@Injectable()
export class BrandAccessGuard implements CanActivate {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<GuardedRequest>();

    const user = request.user;
    if (!user) throw new ForbiddenException('Authentication required');

    const resourceKind = this.reflector.getAllAndOverride<BrandResourceKind>(
      BRAND_RESOURCE_KEY,
      [context.getHandler(), context.getClass()],
    );

    const brandId = await this.resolveBrandId(request, resourceKind);
    if (!brandId) {
      // The resource does not exist, or the route did not carry enough to find
      // it. Either way the caller learns nothing about other tenants.
      throw new NotFoundException('Resource not found');
    }

    const brand = await this.prisma.brand.findUnique({
      where: { id: brandId },
      select: {
        id: true,
        ownerId: true,
        members: {
          where: { userId: user.userId },
          select: { role: true },
        },
      },
    });
    if (!brand) throw new NotFoundException('Resource not found');

    const required =
      this.reflector.getAllAndOverride<BrandRole>(BRAND_ROLES_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? BrandRole.VIEWER;

    const isOwner = brand.ownerId === user.userId;
    const membershipRole = brand.members[0]?.role;

    if (!isOwner && !membershipRole) {
      throw new NotFoundException('Resource not found');
    }

    const effectiveRole = isOwner ? BrandRole.OWNER : (membershipRole);
    if (ROLE_RANK[effectiveRole] < ROLE_RANK[required]) {
      throw new ForbiddenException(
        `This action requires the ${required} role on this brand`,
      );
    }

    // Cached so controllers and services need not resolve it again.
    request.brandId = brandId;
    return true;
  }

  /**
   * Resolves the brand that owns the data this request touches.
   *
   * Order matters, and it is the opposite of convenient: the brand is derived
   * from the *referenced record* first, and a caller-supplied `brandId` is only
   * consulted when the request names no record at all (creates, collection
   * listings). Trusting the supplied value first would mean
   * `GET /content/:id?brandId=<a brand I own>` authorises against my brand and
   * then hands back someone else's row — the guard would be checking a
   * different object from the one the handler operates on.
   *
   * When the request carries both, they must agree. A request that names two
   * different brands is a probe, so it gets the same answer as a missing
   * record rather than a hint that the id was real.
   */
  private async resolveBrandId(
    request: GuardedRequest,
    kind: BrandResourceKind | undefined,
  ): Promise<string | null> {
    const params = request.params ?? {};
    const body = request.body ?? {};
    const query = request.query ?? {};

    const supplied =
      params.brandId ??
      (typeof body.brandId === 'string' ? body.brandId : undefined) ??
      (typeof query.brandId === 'string' ? query.brandId : undefined);
    const claimed = supplied ? assertUuid(supplied, 'brandId') : null;

    const agrees = (owner: string | null) => {
      if (!owner) return null;
      return !claimed || claimed === owner ? owner : null;
    };

    // 1. The route path names a record. Fail closed: an `:id` route with no
    //    `@BrandResource` cannot be resolved, and must not fall back to the
    //    caller's claim.
    if (params.jobId || params.id) {
      return agrees(await this.resolveFromRoute(params, kind));
    }

    // 2. The body names a parent record (e.g. performance ingestion posts a
    //    contentId). Same rule: the parent's brand wins.
    const parentBrandId = await this.resolveFromBodyParent(body);
    if (parentBrandId) return agrees(parentBrandId);

    // 3. Nothing referenced — a create or a collection listing. The claim is
    //    all there is, and the membership check below is what validates it.
    return claimed;
  }

  private async resolveFromRoute(
    params: Record<string, string>,
    kind: BrandResourceKind | undefined,
  ): Promise<string | null> {
    // Job routes carry `jobId` rather than `id`.
    if (params.jobId) {
      const job = await this.prisma.generationJob.findUnique({
        where: { id: assertUuid(params.jobId, 'jobId') },
        select: { brandId: true },
      });
      return job?.brandId ?? null;
    }

    const id = assertUuid(params.id, 'id');
    switch (kind) {
      case 'brand':
        return id;
      case 'content': {
        const content = await this.prisma.content.findUnique({
          where: { id },
          select: { brandId: true },
        });
        return content?.brandId ?? null;
      }
      case 'product': {
        const product = await this.prisma.product.findUnique({
          where: { id },
          select: { brandId: true },
        });
        return product?.brandId ?? null;
      }
      case 'campaign': {
        const campaign = await this.prisma.campaign.findUnique({
          where: { id },
          select: { brandId: true },
        });
        return campaign?.brandId ?? null;
      }
      case 'job': {
        const job = await this.prisma.generationJob.findUnique({
          where: { id },
          select: { brandId: true },
        });
        return job?.brandId ?? null;
      }
      default:
        return null;
    }
  }

  private async resolveFromBodyParent(
    body: Record<string, unknown>,
  ): Promise<string | null> {
    if (typeof body.contentId === 'string') {
      const content = await this.prisma.content.findUnique({
        where: { id: assertUuid(body.contentId, 'contentId') },
        select: { brandId: true },
      });
      if (content) return content.brandId;
    }
    if (typeof body.productId === 'string') {
      const product = await this.prisma.product.findUnique({
        where: { id: assertUuid(body.productId, 'productId') },
        select: { brandId: true },
      });
      if (product) return product.brandId;
    }
    return null;
  }
}
