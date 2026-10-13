import { Platform } from '@prisma/client';
import { POSTOS_PLATFORMS } from '../../src/clients/postos/postos-api.types.js';
import { getPlatformProfile } from '../../src/config/platform.config.js';
import { isPublishable } from '../../src/marketing-loop/briefs.pure.js';
import { IMAGE_PLATFORMS, PUBLISHABLE_FORMATS } from '../../src/marketing-loop/marketing.schemas.js';
import { PlanningContextService } from '../../src/marketing-loop/services/planning-context.service.js';
import { PlatformSpecService } from '../../src/social/platform-spec/platform-spec.service.js';

/**
 * Connectors build (post-agent docs/CONNECTORS_BUILD_PLAN.md, Phase 7): every
 * platform post-agent supports parses here, and the Writer targets only those
 * a service draft can publish (text and media, no title or video).
 */

const active = (platform: string, accountId = `${platform.toLowerCase()}-1`) => ({
  accountId,
  platform,
  name: null,
  handle: null,
  status: 'ACTIVE',
  needsReconnect: false,
});

describe('post-agent platforms', () => {
  it('knows every post-agent platform, and the Platform enum matches', () => {
    expect([...POSTOS_PLATFORMS].sort()).toEqual(
      ['BLUESKY', 'DRIBBBLE', 'FACEBOOK', 'INSTAGRAM', 'LINKEDIN', 'MASTODON', 'PINTEREST', 'THREADS', 'TIKTOK', 'X', 'YOUTUBE'],
    );
    expect(Object.values(Platform).sort()).toEqual([...POSTOS_PLATFORMS].sort());
  });

  it('has a writing profile and a platform spec for every platform', () => {
    const specs = new PlatformSpecService();
    for (const platform of Object.values(Platform)) {
      expect(getPlatformProfile(platform).platform).toBe(platform);
      expect(specs.getSpec(platform)).toBeDefined();
    }
    expect(getPlatformProfile(Platform.BLUESKY).captionHardLimit).toBe(300);
    expect(getPlatformProfile(Platform.MASTODON).captionHardLimit).toBe(500);
  });

  it('plans only for connected platforms a service draft can publish: no video, no title-only platforms', () => {
    const accounts = POSTOS_PLATFORMS.map((platform) => active(platform));

    expect(PlanningContextService.publishablePlatforms(accounts)).toEqual([
      'BLUESKY',
      'FACEBOOK',
      'INSTAGRAM',
      'LINKEDIN',
      'MASTODON',
      'THREADS',
      'X',
    ]);
    for (const excluded of ['YOUTUBE', 'TIKTOK', 'PINTEREST', 'DRIBBBLE'] as const) {
      expect(PUBLISHABLE_FORMATS[excluded]).toBeUndefined();
      expect(isPublishable('text', excluded)).toBe(false);
    }
  });

  it('plans for a new platform only when the brand has an ACTIVE account on it', () => {
    expect(
      PlanningContextService.publishablePlatforms([
        active('BLUESKY'),
        { ...active('MASTODON'), status: 'NEEDS_RECONNECT' },
        active('PINTEREST'),
      ]),
    ).toEqual(['BLUESKY']);
  });

  it('sends text only to the new platforms (post-agent takes no media there from this agent)', () => {
    for (const platform of ['THREADS', 'BLUESKY', 'MASTODON'] as const) {
      expect(PUBLISHABLE_FORMATS[platform]).toEqual(['single_image', 'text']);
      expect(IMAGE_PLATFORMS).not.toContain(platform);
    }
  });
});
