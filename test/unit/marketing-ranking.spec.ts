import { accountsFooter } from '../../src/marketing-loop/jobs/job-text.js';
import {
  ageFairOutlier,
  hashtagVelocityScore,
  median,
  mergeTopSignals,
  percentileRanks,
  rankShippedSignals,
  unscoredFamilies,
  type AgeFairPost,
  type RankCandidate,
  type ShippedCandidate,
} from '../../src/marketing-loop/ranking.pure.js';

const NOW = new Date('2026-10-05T12:00:00Z');
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);

/** One account's post; `days` old. */
function post(
  id: string,
  days: number,
  counts: { likes?: number | null; comments?: number; views?: number | null; family?: 'REEL' | 'IMAGE' } = {},
): AgeFairPost {
  return {
    id,
    family: counts.family ?? 'IMAGE',
    timestamp: hoursAgo(days * 24),
    likeCount: counts.likes === undefined ? 100 : counts.likes,
    commentsCount: counts.comments ?? 0,
    viewCount: counts.views ?? null,
  };
}

/** Mature (8–12 days old) posts of one family with these engagements / views. */
function mature(family: 'REEL' | 'IMAGE', values: Array<{ likes?: number | null; comments?: number; views?: number | null }>) {
  return values.map((value, index) => post(`m${family}${index}`, 8 + index, { ...value, family }));
}

describe('ageFairOutlier', () => {
  it('scores a Reel on views against the median views of 5+ mature Reels, with viewRate', () => {
    const reels = mature('REEL', [1000, 2000, 3000, 4000, 5000].map((views) => ({ views })));
    const fresh = post('r', 2, { family: 'REEL', views: 9000, likes: 10 });

    // Median views 3000 → 9000 / 3000.
    expect(ageFairOutlier(fresh, [fresh, ...reels], NOW, { followersCount: 4500 })).toEqual({
      multiple: 3,
      metric: 'views',
      viewRate: 2,
    });
  });

  it('falls back to engagement against ALL mature Reels when fewer than 5 have views', () => {
    const reels = [
      ...mature('REEL', [{ views: 1000, likes: 100 }, { views: 1000, likes: 200 }]),
      ...mature('REEL', [{ likes: 300 }, { likes: 400 }, { likes: 500 }]).map((item, i) => ({ ...item, id: `nv${i}` })),
    ];
    const fresh = post('r', 1, { family: 'REEL', views: 50_000, likes: 900 });

    // Engagement median of all five mature Reels (100…500) is 300 → 900 / 300.
    expect(ageFairOutlier(fresh, [fresh, ...reels], NOW)).toMatchObject({ multiple: 3, metric: 'engagement' });
  });

  it('scores an image on likes + comments against mature images only', () => {
    const images = mature('IMAGE', [100, 150, 200, 250, 300].map((likes) => ({ likes, comments: 0 })));
    const reels = mature('REEL', [5000, 5000, 5000, 5000, 5000].map((likes) => ({ likes, views: 10 })));
    const fresh = post('i', 3, { likes: 380, comments: 20 });

    // Reels never enter an image's pool: median 200 → 400 / 200.
    expect(ageFairOutlier(fresh, [fresh, ...images, ...reels], NOW)).toEqual({
      multiple: 2,
      metric: 'engagement',
      viewRate: null,
    });
  });

  it('uses comments only, for the post and the median, when the account hides likes', () => {
    const images = mature('IMAGE', [
      { likes: 9000, comments: 10 },
      { likes: null, comments: 20 },
      { likes: 9000, comments: 30 },
      { likes: 9000, comments: 40 },
      { likes: 9000, comments: 50 },
    ]);
    const fresh = post('i', 2, { likes: 5, comments: 90 });

    // Median comments 30 → 90 / 30; the 9000 likes count nowhere.
    expect(ageFairOutlier(fresh, [fresh, ...images], NOW)).toMatchObject({ multiple: 3, metric: 'engagement' });
  });

  it('leaves a post under 6 hours old unscored as too_new', () => {
    const images = mature('IMAGE', [100, 100, 100, 100, 100].map((likes) => ({ likes })));
    const young = { ...post('i', 0), timestamp: hoursAgo(5.9) };
    expect(ageFairOutlier(young, [young, ...images], NOW)).toEqual({ unscored: 'too_new' });
    const sixHours = { ...post('i', 0), timestamp: hoursAgo(6) };
    expect(ageFairOutlier(sixHours, [sixHours, ...images], NOW)).toMatchObject({ metric: 'engagement' });
  });

  it('leaves a post unscored as too_little_history with fewer than 5 mature comparable posts', () => {
    const fourMature = mature('IMAGE', [100, 100, 100, 100].map((likes) => ({ likes })));
    // Young posts (under 7 days) never count toward the pool, and neither does the post itself.
    const young = [post('y1', 6.9), post('y2', 3)];
    const target = post('t', 9, { likes: 900 });
    expect(ageFairOutlier(target, [target, ...fourMature, ...young], NOW)).toEqual({ unscored: 'too_little_history' });

    // A Reel with views: under 5 mature Reels in all, even the engagement fallback has no baseline.
    const reels = mature('REEL', [1, 2, 3].map((views) => ({ views })));
    const reel = post('r', 2, { family: 'REEL', views: 100 });
    expect(ageFairOutlier(reel, [reel, ...reels], NOW)).toEqual({ unscored: 'too_little_history' });
  });

  it('holds a young post to the same mature baseline as an old one', () => {
    const images = mature('IMAGE', [100, 100, 100, 100, 100].map((likes) => ({ likes })));
    const young = post('young', 1, { likes: 250 });
    const old = post('old', 20, { likes: 250 });
    expect(ageFairOutlier(young, [young, old, ...images], NOW)).toMatchObject({ multiple: 2.5 });
    // The old post is mature itself, but its own pool excludes it.
    expect(ageFairOutlier(old, [young, old, ...images], NOW)).toMatchObject({ multiple: 2.5 });
  });

  it('gives viewRate only when both views and followers exist', () => {
    const reels = mature('REEL', [10, 10, 10, 10, 10].map((views) => ({ views })));
    const reel = post('r', 2, { family: 'REEL', views: 30 });
    expect(ageFairOutlier(reel, [reel, ...reels], NOW)).toMatchObject({ viewRate: null });
    expect(ageFairOutlier(reel, [reel, ...reels], NOW, { followersCount: 0 })).toMatchObject({ viewRate: null });
    expect(ageFairOutlier(reel, [reel, ...reels], NOW, { followersCount: 60 })).toMatchObject({ viewRate: 0.5 });
  });
});

describe('unscoredFamilies', () => {
  it('names a family only when nothing in it scored and some post lacked history', () => {
    const scored = { multiple: 1, metric: 'engagement' as const, viewRate: null };
    expect(
      unscoredFamilies([
        { family: 'IMAGE', score: { unscored: 'too_little_history' } },
        { family: 'IMAGE', score: { unscored: 'too_new' } },
        { family: 'REEL', score: { unscored: 'too_little_history' } },
        { family: 'REEL', score: scored },
      ]),
    ).toEqual(['IMAGE']);
    // Only too new: nothing to say about the account yet.
    expect(unscoredFamilies([{ family: 'REEL', score: { unscored: 'too_new' } }])).toEqual([]);
  });

  it('becomes the chat footer, one line per account', () => {
    expect(
      accountsFooter([
        { handle: 'x', family: 'IMAGE' },
        { handle: 'y', family: 'REEL' },
        { handle: 'y', family: 'IMAGE' },
      ]),
    ).toBe('Accounts: @x: images not scored, too little history; @y: images and reels not scored, too little history.');
    expect(accountsFooter([])).toBe('');
  });
});

describe('rankShippedSignals (the shipped pipeline)', () => {
  const candidate = (id: string, multiple: number, relevance: number, extra: Partial<ShippedCandidate> = {}): ShippedCandidate => ({
    id,
    multiple,
    relevance,
    relevanceUnknown: false,
    topicPillar: 'brewing tips',
    ...extra,
  });

  it('keeps multiple ≥ 2.0, then drops off-pillar posts under 0.3 relevance, then ranks by multiple × relevance', () => {
    const ranked = rankShippedSignals([
      candidate('below-two', 1.99, 1),
      candidate('exactly-two', 2, 1), // 2.0
      candidate('off-pillar-low', 9, 0.29, { topicPillar: 'other' }), // dropped
      candidate('off-pillar-ok', 3, 0.3, { topicPillar: 'other' }), // 0.9, kept
      candidate('on-pillar-low', 5, 0.1), // 0.5, kept: only "other" is filtered
      candidate('best', 4, 0.9), // 3.6
    ]);

    expect(ranked.map((entry) => entry.id)).toEqual(['best', 'exactly-two', 'off-pillar-ok', 'on-pillar-low']);
    [3.6, 2, 0.9, 0.5].forEach((score, index) => expect(ranked[index].finalScore).toBeCloseTo(score, 10));
    expect(ranked.map((entry) => entry.rank)).toEqual([1, 2, 3, 4]);
  });

  it('on a tie, ranks a captioned post above a relevanceUnknown one', () => {
    const ranked = rankShippedSignals([
      candidate('a-unknown', 4, 0.5, { relevanceUnknown: true }),
      candidate('z-captioned', 4, 0.5),
    ]);
    expect(ranked.map((entry) => entry.id)).toEqual(['z-captioned', 'a-unknown']);
  });

  it('selects the top 15', () => {
    const ranked = rankShippedSignals(Array.from({ length: 20 }, (_, i) => candidate(`c${i}`, 2 + i, 1)));
    expect(ranked).toHaveLength(20);
    expect(ranked.filter((entry) => entry.selected).map((entry) => entry.id)).toEqual(
      Array.from({ length: 15 }, (_, i) => `c${19 - i}`),
    );
  });
});

describe('hashtagVelocityScore', () => {
  const now = new Date('2026-10-05T12:00:00Z');
  const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);

  it('divides engagement by days since posting (at least one) and scores against the median velocity', () => {
    const media = [
      { id: 'fresh', likeCount: 40, commentsCount: 0, timestamp: daysAgo(0.25) }, // 40/1 = 40
      { id: 'two-days', likeCount: 100, commentsCount: 0, timestamp: daysAgo(2) }, // 50
      { id: 'ten-days', likeCount: 600, commentsCount: 0, timestamp: daysAgo(10) }, // 60
    ];

    const scored = hashtagVelocityScore(media, now);

    expect(scored.map((entry) => entry.velocity)).toEqual([40, 50, 60]);
    expect(scored.map((entry) => entry.score)).toEqual([0.8, 1, 1.2]);
  });

  it('counts a post with hidden likes on comments alone', () => {
    const [scored] = hashtagVelocityScore(
      [{ id: 'x', likeCount: undefined, commentsCount: 12, timestamp: daysAgo(3) }],
      now,
    );
    expect(scored.engagement).toBe(12);
    expect(scored.velocity).toBe(4);
  });
});

describe('percentileRanks and median', () => {
  it('gives the best item 1 and lets ties share a rank', () => {
    expect(percentileRanks([10, 20, 20, 40])).toEqual([0.25, 0.75, 0.75, 1]);
    expect(percentileRanks([])).toEqual([]);
  });

  it('takes the middle of an odd set and the mean of the two middles of an even one', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBe(0);
  });
});

describe('mergeTopSignals', () => {
  function candidates(source: 'COMPETITOR' | 'HASHTAG', count: number, fit: number) {
    return Array.from(
      { length: count },
      (_, index): RankCandidate => ({
        id: `${source.toLowerCase()}-${index}`,
        source,
        score: index + 1,
        brandFit: fit,
      }),
    );
  }

  it('ranks by percentile within the source times brand fit', () => {
    const { ranked } = mergeTopSignals([
      { id: 'c-low', source: 'COMPETITOR', score: 1, brandFit: 1 },
      { id: 'c-high', source: 'COMPETITOR', score: 9, brandFit: 0.5 },
      { id: 'h-only', source: 'HASHTAG', score: 0.1, brandFit: 0.9 },
    ]);

    // c-high: percentile 1 × 0.5; c-low: 0.5 × 1; h-only: 1 × 0.9.
    expect(ranked.map((entry) => entry.id)).toEqual(['h-only', 'c-high', 'c-low']);
    expect(ranked.find((entry) => entry.id === 'c-low')!.finalScore).toBe(0.5);
  });

  it('keeps at least five competitor signals in the top 15 when that many exist', () => {
    // Hashtags fit perfectly and would take every slot on score alone.
    const pool = [...candidates('HASHTAG', 30, 1), ...candidates('COMPETITOR', 8, 0.2)];

    const { top, ranked } = mergeTopSignals(pool, { limit: 15, minCompetitor: 5 });

    expect(top).toHaveLength(15);
    expect(top.filter((entry) => entry.source === 'COMPETITOR')).toHaveLength(5);
    // The promoted competitors are the best five of the eight.
    expect(
      top.filter((entry) => entry.source === 'COMPETITOR').map((entry) => entry.id).sort(),
    ).toEqual(['competitor-3', 'competitor-4', 'competitor-5', 'competitor-6', 'competitor-7']);
    // The full list survives for the backtest.
    expect(ranked).toHaveLength(38);
    expect(ranked.filter((entry) => entry.selected)).toHaveLength(15);
  });

  it('takes every competitor when fewer than five exist, without inventing any', () => {
    const pool = [...candidates('HASHTAG', 20, 1), ...candidates('COMPETITOR', 3, 0.1)];

    const { top } = mergeTopSignals(pool);

    expect(top).toHaveLength(15);
    expect(top.filter((entry) => entry.source === 'COMPETITOR')).toHaveLength(3);
  });

  it('does not demote anything when competitors already meet the quota', () => {
    const pool = [...candidates('COMPETITOR', 10, 1), ...candidates('HASHTAG', 10, 0.5)];

    const withQuota = mergeTopSignals(pool, { limit: 15, minCompetitor: 5 });
    const withoutQuota = mergeTopSignals(pool, { limit: 15, minCompetitor: 0 });

    expect(withQuota.top.filter((entry) => entry.source === 'COMPETITOR').length).toBeGreaterThanOrEqual(5);
    expect(withQuota.top.map((entry) => entry.id)).toEqual(withoutQuota.top.map((entry) => entry.id));
  });
});
