import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { FastifyReply, FastifyRequest } from 'fastify';
import { AppConfig, CONFIG_KEY } from '../../config/configuration.js';
import { AuthenticatedUser } from '../../auth/auth.service.js';
import {
  RATE_LIMIT_KEY,
  RATE_LIMIT_SKIP_KEY,
  RateLimitOptions,
} from './rate-limit.decorator.js';
import { RATE_LIMIT_STORE, type RateLimitStore } from './rate-limit.store.js';

/**
 * Fixed-window rate limiting (§29).
 *
 * Counting is delegated to a `RateLimitStore` so the same guard works in a
 * single long-lived process and across Lambda containers — see
 * `rate-limit.store.ts` for why the windows are epoch-aligned.
 *
 * Keyed by authenticated user when there is one, falling back to client IP, so
 * one noisy tenant cannot exhaust another's budget.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  private readonly logger = new Logger(RateLimitGuard.name);
  private readonly defaults: RateLimitOptions;

  constructor(
    private readonly reflector: Reflector,
    @Inject(RATE_LIMIT_STORE) private readonly store: RateLimitStore,
    configService: ConfigService,
  ) {
    const config = configService.getOrThrow<AppConfig>(CONFIG_KEY);
    this.defaults = {
      limit: config.rateLimit.limit,
      windowSeconds: config.rateLimit.ttlSeconds,
    };
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;

    const skip = this.reflector.getAllAndOverride<boolean>(RATE_LIMIT_SKIP_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (skip) return true;

    const options =
      this.reflector.getAllAndOverride<RateLimitOptions>(RATE_LIMIT_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? this.defaults;

    const http = context.switchToHttp();
    const request = http.getRequest<FastifyRequest & { user?: AuthenticatedUser }>();
    const reply = http.getResponse<FastifyReply>();

    const key = this.keyFor(request, context);

    let hit;
    try {
      hit = await this.store.hit(key, options.windowSeconds);
    } catch (error) {
      // Fail open. A throttle that cannot count is an availability problem, not
      // a security boundary — authorization is enforced by the auth guards, and
      // refusing every request because the counter store blinked is worse than
      // briefly allowing an unmetered one.
      this.logger.error(
        `Rate limit store unavailable, allowing request: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return true;
    }

    const remaining = Math.max(0, options.limit - hit.count);
    const resetSeconds = Math.max(0, Math.ceil((hit.resetAt - Date.now()) / 1000));

    void reply.header('x-ratelimit-limit', String(options.limit));
    void reply.header('x-ratelimit-remaining', String(remaining));
    void reply.header('x-ratelimit-reset', String(resetSeconds));

    if (hit.count > options.limit) {
      void reply.header('retry-after', String(resetSeconds));
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          error: 'Too Many Requests',
          message: `Rate limit exceeded. Retry in ${resetSeconds}s.`,
          retryAfterSeconds: resetSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    return true;
  }

  private keyFor(
    request: FastifyRequest & { user?: AuthenticatedUser },
    context: ExecutionContext,
  ): string {
    const identity = request.user?.userId ?? request.ip ?? 'unknown';
    // Scope per handler so a burst on one endpoint does not lock the others.
    const route = `${context.getClass().name}.${context.getHandler().name}`;
    return `${identity}:${route}`;
  }
}
