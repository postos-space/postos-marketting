import { Injectable } from '@nestjs/common';
import type { Platform } from '@prisma/client';
import { PlatformSpecService } from './platform-spec.service.js';
import type { ValidationError, ValidationResult } from './platform-spec.types.js';

@Injectable()
export class ContentValidatorService {
  constructor(private readonly specService: PlatformSpecService) {}

  /**
   * Validates draft post variant content against platform-specific specifications.
   * Deterministically enforces required fields and hard constraints.
   * Ignores the `_fake` debugging/testing key.
   */
  validate(platform: Platform, content: Record<string, unknown>): ValidationResult {
    const errors: ValidationError[] = [];
    const spec = this.specService.getSpec(platform);

    // 1. Platform enabled check
    if (!spec.enabled) {
      return {
        status: 'FAILED',
        errors: [
          {
            field: 'platform',
            code: 'PLATFORM_DISABLED',
            message: `Platform ${platform} is currently disabled`,
          },
        ],
      };
    }

    // Clone content without _fake key
    const { _fake: _, ...cleanContent } = content;

    // 2. Required fields check
    for (const field of spec.contentSchema.requiredFields) {
      const val = cleanContent[field];
      if (val === undefined || val === null) {
        errors.push({
          field,
          code: 'REQUIRED_FIELD_MISSING',
          message: `Field "${field}" is required for ${platform}`,
        });
        continue;
      }

      if (typeof val === 'string' && val.trim().length === 0) {
        errors.push({
          field,
          code: 'EMPTY_TEXT',
          message: `Field "${field}" cannot be empty`,
        });
      }
    }

    // 3. Hard constraints check
    for (const [field, constraints] of Object.entries(spec.hardConstraints)) {
      const val = cleanContent[field];
      if (typeof val === 'string') {
        if (constraints.maxLength !== undefined && val.length > constraints.maxLength) {
          errors.push({
            field,
            code: 'TEXT_TOO_LONG',
            message: `Field "${field}" exceeds maximum length of ${constraints.maxLength} characters (got ${val.length})`,
          });
        }

        if (constraints.minLength !== undefined && val.length < constraints.minLength) {
          errors.push({
            field,
            code: 'TEXT_TOO_SHORT',
            message: `Field "${field}" must have at least ${constraints.minLength} characters`,
          });
        }
      }
    }

    return {
      status: errors.length === 0 ? 'PASSED' : 'FAILED',
      errors,
    };
  }
}
