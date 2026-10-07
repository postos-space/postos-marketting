import { BadRequestException, ConflictException } from '@nestjs/common';
import { CompetitorRefusedError } from '../../src/marketing-loop/services/marketing-brand.service.js';
import { createMarketingHarness } from '../support/marketing-harness.js';

describe('brand marketing settings', () => {
  it('validates a competitor with one Business Discovery call and refuses personal or unknown accounts', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand({ competitors: [] });
    h.meta.competitors.set('real.business', { username: 'real.business', followersCount: 1200, media: [] });

    const added = await h.services.brands.addCompetitor(brand.id, '@Real.Business');
    expect(added).toMatchObject({ username: 'real.business', followersCount: 1200 });
    expect(h.meta.calls).toEqual(['bd:real.business']);
    expect(h.db.table('metaCallReservation')).toHaveLength(1);

    await expect(h.services.brands.addCompetitor(brand.id, 'personal.account')).rejects.toBeInstanceOf(
      CompetitorRefusedError,
    );
    await expect(h.services.brands.addCompetitor(brand.id, 'real.business')).rejects.toBeInstanceOf(ConflictException);
    await expect(h.services.brands.addCompetitor(brand.id, 'not a handle!')).rejects.toBeInstanceOf(
      CompetitorRefusedError,
    );
  });

  it('caps seed hashtags at 5 per brand and normalises them', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand({ hashtags: [] });

    for (const tag of ['#One', 'two', 'three', 'four', 'five']) {
      await h.services.brands.addSeedHashtag(brand.id, tag);
    }
    expect(h.db.table('seedHashtag').map((row) => row.tag)).toEqual(['one', 'two', 'three', 'four', 'five']);
    await expect(h.services.brands.addSeedHashtag(brand.id, 'six')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('bumps the pillar-set version only when the pillars actually change, and refuses "other"', async () => {
    const h = createMarketingHarness();
    const { brand } = h.seedBrand({ pillars: ['a', 'b'] });

    await h.services.brands.update(brand.id, { pillars: ['a', 'b'] });
    expect(brand.pillarSetVersion).toBe(1);
    const settings = await h.services.brands.update(brand.id, { pillars: ['a', 'c'], postosClientId: 'client-9' });
    expect(settings).toMatchObject({ pillars: ['a', 'c'], pillarSetVersion: 2, postosClientId: 'client-9' });
    await expect(h.services.brands.update(brand.id, { pillars: ['a', 'Other'] })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('only runs the loop for brands that are linked and have pillars', async () => {
    const h = createMarketingHarness();
    const linked = h.seedBrand().brand;
    h.seedBrand({ linked: false });
    h.seedBrand({ pillars: [] });

    await expect(h.services.brands.linkedBrandIds()).resolves.toEqual([linked.id]);
  });
});
