import { randomUUID } from 'node:crypto';
import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { type FastifyReply, type FastifyRequest } from 'fastify';
import { Observable, tap } from 'rxjs';

export const REQUEST_ID_HEADER = 'x-request-id';

/**
 * Assigns a requestId to every request and echoes it back, so a client can
 * correlate an API call with the background job and agent steps it triggered.
 */
@Injectable()
export class RequestContextInterceptor implements NestInterceptor {
  private readonly logger = new Logger('HTTP');

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const request = http.getRequest<
      FastifyRequest & { requestId?: string; user?: { userId?: string } }
    >();
    const reply = http.getResponse<FastifyReply>();

    const incoming = request.headers[REQUEST_ID_HEADER];
    const requestId =
      (Array.isArray(incoming) ? incoming[0] : incoming)?.slice(0, 64) || randomUUID();

    request.requestId = requestId;
    void reply.header(REQUEST_ID_HEADER, requestId);

    const startedAt = Date.now();
    return next.handle().pipe(
      tap({
        next: () => this.log(request, requestId, startedAt, reply.statusCode),
        error: (error: unknown) => {
          const status =
            typeof (error as { status?: number })?.status === 'number'
              ? (error as { status: number }).status
              : 500;
          this.log(request, requestId, startedAt, status);
        },
      }),
    );
  }

  private log(
    request: FastifyRequest & { user?: { userId?: string } },
    requestId: string,
    startedAt: number,
    status: number,
  ): void {
    this.logger.log(
      JSON.stringify({
        requestId,
        method: request.method,
        path: request.url,
        status,
        latencyMs: Date.now() - startedAt,
        userId: request.user?.userId ?? null,
      }),
    );
  }
}
