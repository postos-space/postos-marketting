import { PostStatus, VariantStatus } from '@prisma/client';
import { computePostStatus } from '../../src/publishing/compute-post-status.pure.js';
import { classifyHttpError } from '../../src/publishing/publish.error.js';
import { escapeLinkedInText } from '../../src/publishing/publishers/linkedin-text.pure.js';

describe('Publishing Pure Functions', () => {
  describe('computePostStatus', () => {
    it('returns DRAFT for empty variants without current status', () => {
      expect(computePostStatus([])).toBe(PostStatus.DRAFT);
    });

    it('returns PUBLISHING if any variant is PUBLISHING', () => {
      expect(
        computePostStatus([
          VariantStatus.PUBLISHED,
          VariantStatus.PUBLISHING,
          VariantStatus.DRAFT,
        ]),
      ).toBe(PostStatus.PUBLISHING);
    });

    it('returns PUBLISHED if all variants are PUBLISHED', () => {
      expect(
        computePostStatus([VariantStatus.PUBLISHED, VariantStatus.PUBLISHED]),
      ).toBe(PostStatus.PUBLISHED);
    });

    it('returns FAILED if all variants are FAILED or NEEDS_REVIEW', () => {
      expect(
        computePostStatus([VariantStatus.FAILED, VariantStatus.NEEDS_REVIEW]),
      ).toBe(PostStatus.FAILED);
    });

    it('returns PARTIALLY_PUBLISHED if mixed published and failed with no pending', () => {
      expect(
        computePostStatus([VariantStatus.PUBLISHED, VariantStatus.FAILED]),
      ).toBe(PostStatus.PARTIALLY_PUBLISHED);
    });
  });

  describe('classifyHttpError', () => {
    it('classifies 401 as AUTH', () => {
      const res = classifyHttpError({ status: 401, message: 'Bad credentials' });
      expect(res.kind).toBe('AUTH');
      expect(res.code).toBe('UNAUTHORIZED');
    });

    it('classifies 429 as RETRYABLE with parsed Retry-After header', () => {
      const res = classifyHttpError({
        status: 429,
        headers: { 'retry-after': '30' },
      });
      expect(res.kind).toBe('RETRYABLE');
      expect(res.code).toBe('RATE_LIMITED');
      expect(res.retryAfterMs).toBe(30000);
    });

    it('classifies 500 server errors as RETRYABLE', () => {
      const res = classifyHttpError({ status: 503, message: 'Service Unavailable' });
      expect(res.kind).toBe('RETRYABLE');
      expect(res.code).toBe('HTTP_503');
    });

    it('classifies 400 client errors as PERMANENT', () => {
      const res = classifyHttpError({ status: 400, message: 'Invalid field' });
      expect(res.kind).toBe('PERMANENT');
      expect(res.code).toBe('HTTP_400');
    });
  });

  describe('escapeLinkedInText', () => {
    it('escapes reserved characters with backslashes', () => {
      const input = 'Hello (world) [brackets] {braces} <tags> @mention #hashtag *bold* _italic_ ~strike~ |pipe| \\slash';
      const output = escapeLinkedInText(input);

      expect(output).toBe(
        'Hello \\(world\\) \\[brackets\\] \\{braces\\} \\<tags\\> \\@mention \\#hashtag \\*bold\\* \\_italic\\_ \\~strike\\~ \\|pipe\\| \\\\slash',
      );
    });

    it('preserves emojis and plain characters', () => {
      const input = '🚀 Announcing Postos 2.0! Great news for everyone.';
      expect(escapeLinkedInText(input)).toBe('🚀 Announcing Postos 2.0! Great news for everyone.');
    });
  });
});
