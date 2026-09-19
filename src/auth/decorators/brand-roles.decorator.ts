import { SetMetadata } from '@nestjs/common';
import { BrandRole } from '@prisma/client';

export const BRAND_ROLES_KEY = 'postos:brandRole';

/**
 * Minimum brand role required for a route. Defaults to VIEWER when absent, so
 * read endpoints need no annotation and write endpoints must opt in explicitly.
 */
export const RequireBrandRole = (role: BrandRole) => SetMetadata(BRAND_ROLES_KEY, role);

export const BRAND_RESOURCE_KEY = 'postos:brandResource';

/**
 * Tells BrandAccessGuard what the route's `:id` parameter refers to, so it can
 * walk up to the owning brand. Without this the guard cannot distinguish
 * `/content/:id` from `/products/:id`.
 */
export type BrandResourceKind = 'brand' | 'content' | 'product' | 'campaign' | 'job';

export const BrandResource = (kind: BrandResourceKind) =>
  SetMetadata(BRAND_RESOURCE_KEY, kind);
