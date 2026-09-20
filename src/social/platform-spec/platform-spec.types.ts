import { z } from 'zod';
import { Platform } from '@prisma/client';

export const platformSpecSchema = z.object({
  enabled: z.boolean(),
  contentSchema: z.object({
    requiredFields: z.array(z.string()).default([]),
  }),
  hardConstraints: z
    .record(
      z.string(),
      z
        .object({
          maxLength: z.number().int().positive().optional(),
          minLength: z.number().int().nonnegative().optional(),
        })
        .passthrough(),
    )
    .default({}),
  recommendations: z.record(z.string(), z.unknown()).default({}),
  source: z.string(),
  verifiedAt: z.string(),
});

export type PlatformSpec = z.infer<typeof platformSpecSchema>;

export const allPlatformSpecsSchema = z.record(
  z.nativeEnum(Platform),
  platformSpecSchema,
);

export type AllPlatformSpecs = Record<Platform, PlatformSpec>;

export interface ValidationError {
  field: string;
  code: string;
  message: string;
}

export interface ValidationResult {
  status: 'PASSED' | 'FAILED';
  errors: ValidationError[];
}
