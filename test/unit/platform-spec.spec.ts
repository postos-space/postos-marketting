import { Platform } from '@prisma/client';
import { PlatformSpecService } from '../../src/social/platform-spec/platform-spec.service.js';
import { ContentValidatorService } from '../../src/social/platform-spec/content-validator.service.js';

describe('Platform Specs and Content Validator', () => {
  const specService = new PlatformSpecService();
  const validator = new ContentValidatorService(specService);

  it('loads valid platform specifications from JSON config', () => {
    const linkedinSpec = specService.getSpec(Platform.LINKEDIN);
    expect(linkedinSpec.enabled).toBe(true);
    expect(linkedinSpec.contentSchema.requiredFields).toContain('text');
    expect(linkedinSpec.hardConstraints.text?.maxLength).toBe(3000);

    const xSpec = specService.getSpec(Platform.X);
    expect(xSpec.enabled).toBe(true);
    expect(xSpec.hardConstraints.text?.maxLength).toBe(280);
  });

  it('passes validation for text conforming to platform limits', () => {
    const result = validator.validate(Platform.LINKEDIN, {
      text: 'Excited to announce our new AI-powered product updates! #AI #Tech',
    });
    expect(result.status).toBe('PASSED');
    expect(result.errors).toHaveLength(0);
  });

  it('fails validation when required fields are missing or empty', () => {
    const missing = validator.validate(Platform.LINKEDIN, {});
    expect(missing.status).toBe('FAILED');
    expect(missing.errors.some((e) => e.code === 'REQUIRED_FIELD_MISSING')).toBe(true);

    const empty = validator.validate(Platform.LINKEDIN, { text: '   ' });
    expect(empty.status).toBe('FAILED');
    expect(empty.errors.some((e) => e.code === 'EMPTY_TEXT')).toBe(true);
  });

  it('fails validation when character limit is exceeded', () => {
    const longText = 'a'.repeat(281);
    const result = validator.validate(Platform.X, { text: longText });

    expect(result.status).toBe('FAILED');
    expect(result.errors.some((e) => e.code === 'TEXT_TOO_LONG')).toBe(true);
  });

  it('rejects disabled platforms', () => {
    const result = validator.validate(Platform.TIKTOK, { title: 'Dance video' });
    expect(result.status).toBe('FAILED');
    expect(result.errors.some((e) => e.code === 'PLATFORM_DISABLED')).toBe(true);
  });
});
