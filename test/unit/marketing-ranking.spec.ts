import {
  competitorOutlier,
  hashtagVelocityScore,
  median,
  mergeTopSignals,
  percentileRanks,
  type RankCandidate,
} from '../../src/marketing-loop/ranking.pure.js';

describe('competitorOutlier', () => {
  it('scores engagement (likes + comments) against the account median', () => {
    const posts = [
      { id: 'a', likeCount: 90, commentsCount: 10 }, // 100
      { id: 'b', likeCount: 180, commentsCount: 20 }, // 200
      { id: 'c', likeCount: 270, commentsCount: 30 }, // 300
    ];

    const scored = competitorOutlier(posts);

    expect(scored.map((entry) => entry.engagement)).toEqual([100, 200, 300]);
    expect(scored.map((entry) => entry.score)).toEqual([0.5, 1, 1.5]);
    expect(scored[0].likesHidden).toBe(false);
  });

  it('uses comments only, for the score and the median, when the account hides likes', () => {
    const posts = [
      { id: 'a', likeCount: 5000, commentsCount: 10 },
      { id: 'b', likeCount: null, commentsCount: 20 },
      { id: 'c', likeCount: 9000, commentsCount: 40 },
    ];

    const scored = competitorOutlier(posts);

    // Median of comments (10, 20, 40) is 20; likes are ignored everywhere.
    expect(scored.every((entry) => entry.likesHidden)).toBe(true);
    expect(scored.map((entry) => entry.engagement)).toEqual([10, 20, 40]);
    expect(scored.map((entry) => entry.score)).toEqual([0.5, 1, 2]);
  });

  it('does not divide by zero when the median engagement is zero', () => {
    const scored = competitorOutlier([
      { id: 'a', likeCount: 0, commentsCount: 0 },
      { id: 'b', likeCount: 0, commentsCount: 0 },
      { id: 'c', likeCount: 3, commentsCount: 0 },
    ]);
    expect(scored.map((entry) => entry.score)).toEqual([0, 0, 3]);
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
