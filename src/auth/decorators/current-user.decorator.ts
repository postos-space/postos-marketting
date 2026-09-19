import { ExecutionContext, createParamDecorator } from '@nestjs/common';
import { type FastifyRequest } from 'fastify';
import { AuthenticatedUser } from '../auth.service.js';

/** Injects the JWT-derived user. Never trust a user id from the request body. */
export const CurrentUser = createParamDecorator(
  (_data: unknown, context: ExecutionContext): AuthenticatedUser => {
    const request = context
      .switchToHttp()
      .getRequest<FastifyRequest & { user?: AuthenticatedUser }>();
    return request.user as AuthenticatedUser;
  },
);

/** Injects the brand id resolved by BrandAccessGuard. */
export const ResolvedBrandId = createParamDecorator(
  (_data: unknown, context: ExecutionContext): string => {
    const request = context
      .switchToHttp()
      .getRequest<FastifyRequest & { brandId?: string }>();
    return request.brandId as string;
  },
);
