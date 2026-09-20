import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Injectable } from '@nestjs/common';
import type { Platform } from '@prisma/client';
import {
  allPlatformSpecsSchema,
  type AllPlatformSpecs,
  type PlatformSpec,
} from './platform-spec.types.js';

@Injectable()
export class PlatformSpecService {
  private readonly specs: AllPlatformSpecs;

  constructor() {
    this.specs = this.loadAndValidateSpecs();
  }

  private loadAndValidateSpecs(): AllPlatformSpecs {
    const configPath = this.resolveConfigPath();
    const rawContent = fs.readFileSync(configPath, 'utf-8');

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawContent);
    } catch (err) {
      throw new Error(
        `Failed to parse social_media.json at ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const parseResult = allPlatformSpecsSchema.safeParse(parsedJson);
    if (!parseResult.success) {
      const formattedErrors = parseResult.error.issues
        .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
        .join('\n');
      throw new Error(
        `Invalid social_media.json platform specification configuration:\n${formattedErrors}`,
      );
    }

    return parseResult.data as AllPlatformSpecs;
  }

  private resolveConfigPath(): string {
    const directPath = fileURLToPath(new URL('./configs/social_media.json', import.meta.url));
    if (fs.existsSync(directPath)) {
      return directPath;
    }

    const srcFallback = path.resolve(
      process.cwd(),
      'src/social/platform-spec/configs/social_media.json',
    );
    if (fs.existsSync(srcFallback)) {
      return srcFallback;
    }

    const distFallback = path.resolve(
      process.cwd(),
      'dist/social/platform-spec/configs/social_media.json',
    );
    if (fs.existsSync(distFallback)) {
      return distFallback;
    }

    throw new Error(`social_media.json configuration file not found at ${directPath}`);
  }

  /**
   * Retrieves the specification for a platform.
   */
  getSpec(platform: Platform): PlatformSpec {
    const spec = this.specs[platform];
    if (!spec) {
      throw new Error(`No platform specification found for: ${platform}`);
    }
    return spec;
  }
}
