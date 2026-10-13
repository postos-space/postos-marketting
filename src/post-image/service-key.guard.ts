import { createHash, timingSafeEqual } from 'node:crypto';
import {
  CanActivate,
  ExecutionContext,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfig, CONFIG_KEY } from '../config/configuration.js';

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/**
 * post-agent → this agent. The caller sends `Authorization: Bearer
 * <POST_IMAGE_SERVICE_API_KEY>`; the comparison is constant-time. With no key
 * configured the endpoint is off, never open.
 */
@Injectable()
export class ServiceKeyGuard implements CanActivate {
  private readonly expected: Buffer | null;

  constructor(configService: ConfigService) {
    const key = configService.getOrThrow<AppConfig>(CONFIG_KEY).postImage.serviceApiKey;
    this.expected = key ? digest(key) : null;
  }

  canActivate(context: ExecutionContext): boolean {
    if (!this.expected) {
      throw new ServiceUnavailableException('Post images are not configured on the marketing agent');
    }
    const request = context.switchToHttp().getRequest<{ headers: Record<string, string | string[] | undefined> }>();
    const header = request.headers['authorization'];
    const value = Array.isArray(header) ? header[0] : header;
    const token = value?.startsWith('Bearer ') ? value.slice('Bearer '.length).trim() : '';
    if (!token || !timingSafeEqual(digest(token), this.expected)) {
      throw new UnauthorizedException('Invalid service key');
    }
    return true;
  }
}
