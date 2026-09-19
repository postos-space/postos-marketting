import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { type FastifyReply, type FastifyRequest } from 'fastify';
import { safeErrorMessage } from '../observability/redact.js';

/**
 * Widened to `number` on purpose: the statuses being compared come from
 * `getStatus()` and from our own mapping, so they are plain numbers rather than
 * enum members.
 */
const SERVER_ERROR_THRESHOLD: number = HttpStatus.INTERNAL_SERVER_ERROR;

interface ErrorBody {
  statusCode: number;
  error: string;
  message: string | string[];
  requestId?: string;
  path?: string;
  timestamp: string;
}

/**
 * Single place that turns any thrown value into an HTTP response. Unexpected
 * errors are logged with their stack but answered with a generic 500 — internals
 * and secrets never reach the client.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const reply = ctx.getResponse<FastifyReply>();
    const request = ctx.getRequest<FastifyRequest & { requestId?: string }>();

    const { status, error, message } = this.normalize(exception);

    const body: ErrorBody = {
      statusCode: status,
      error,
      message,
      requestId: request?.requestId,
      path: request?.url,
      timestamp: new Date().toISOString(),
    };

    if (status >= SERVER_ERROR_THRESHOLD) {
      this.logger.error(
        JSON.stringify({
          requestId: request?.requestId,
          path: request?.url,
          message: safeErrorMessage(exception),
        }),
        exception instanceof Error ? exception.stack : undefined,
      );
    }

    void reply.status(status).send(body);
  }

  private normalize(exception: unknown): {
    status: number;
    error: string;
    message: string | string[];
  } {
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const response = exception.getResponse();
      if (typeof response === 'string') {
        return { status, error: exception.name, message: response };
      }
      const payload = response as Record<string, unknown>;
      return {
        status,
        // Only trust `error` when it is a string. Coercing it blindly turns a
        // nested object into the literal "[object Object]" in the response body.
        error: typeof payload.error === 'string' ? payload.error : exception.name,
        message: (payload.message ?? exception.message) as string | string[],
      };
    }

    if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      return this.fromPrisma(exception);
    }

    if (exception instanceof Prisma.PrismaClientValidationError) {
      return {
        status: HttpStatus.BAD_REQUEST,
        error: 'Bad Request',
        message: 'Invalid data supplied',
      };
    }

    return {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      error: 'Internal Server Error',
      message: 'An unexpected error occurred',
    };
  }

  private fromPrisma(error: Prisma.PrismaClientKnownRequestError): {
    status: number;
    error: string;
    message: string;
  } {
    switch (error.code) {
      case 'P2002':
        return {
          status: HttpStatus.CONFLICT,
          error: 'Conflict',
          message: `A record with that ${this.targetFields(error) ?? 'value'} already exists`,
        };
      case 'P2003':
      case 'P2025':
        return {
          status: HttpStatus.NOT_FOUND,
          error: 'Not Found',
          message: 'The requested record does not exist',
        };
      case 'P2000':
      case 'P2019':
        return {
          status: HttpStatus.BAD_REQUEST,
          error: 'Bad Request',
          message: 'Input value is invalid for this field',
        };
      default:
        return {
          status: HttpStatus.INTERNAL_SERVER_ERROR,
          error: 'Internal Server Error',
          message: 'A database error occurred',
        };
    }
  }

  private targetFields(error: Prisma.PrismaClientKnownRequestError): string | null {
    const target = (error.meta as { target?: string[] | string } | undefined)?.target;
    if (Array.isArray(target)) return target.join(', ');
    return typeof target === 'string' ? target : null;
  }
}
