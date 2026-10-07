import {
  computeLift,
  driverId,
  engagementRateOf,
  type LiftPost,
} from '../../src/marketing-loop/lift.pure.js';

function post(
  id: number,
  engagementRate: number,
  labels: LiftPost['labels'],
  pillarSetVersion = 2,
): LiftPost {
  return { id: `p${id}`, engagementRate, labels, pillarSetVersion };
}

/** Twenty posts: 10 question hooks at 0.10, 6 stat hooks at 0.05, 4 story hooks at 0.02. */
function history(): LiftPost[] {
  const rows: LiftPost[] = [];
  let id = 0;
  for (let i = 0; i < 10; i++) {
    rows.push(post(id++, 0.1, { hook_type: 'question', format: 'single_image', topic_pillar: 'tips' }));
  }
  for (let i = 0; i < 6; i++) {
    rows.push(post(id++, 0.05, { hook_type: 'stat', format: 'single_image', topic_pillar: 'tips' }));
  }
  for (let i = 0; i < 4; i++) {
    rows.push(post(id++, 0.02, { hook_type: 'story', format: 'single_image', topic_pillar: 'behind' }));
  }
  return rows;
}

describe('computeLift', () => {
  it('computes lift as the bucket median over the overall median', () => {
    const table = computeLift(history(), { pillarSetVersion: 2 });

    // Overall median of 20 rates: the 10th and 11th sorted values are 0.05 and 0.1.
    expect(table.overallMedianEngagementRate).toBeCloseTo(0.075);
    const question = table.buckets.find(
      (bucket) => bucket.feature === 'hook_type' && bucket.value === 'question',
    )!;
    expect(question.n).toBe(10);
    expect(question.lift).toBeCloseTo(0.1 / 0.075);
    expect(question.status).toBe('ok');
  });

  it('marks buckets with fewer than 5 posts as insufficient data and keeps them out of the drivers', () => {
    const table = computeLift(history(), { pillarSetVersion: 2 });

    const story = table.buckets.find(
      (bucket) => bucket.feature === 'hook_type' && bucket.value === 'story',
    )!;
    expect(story.n).toBe(4);
    expect(story.status).toBe('insufficient_data');
    expect(table.drivers.some((bucket) => bucket.value === 'story')).toBe(false);
    expect(table.drivers.some((bucket) => bucket.value === 'question')).toBe(true);
  });

  it('computes no own drivers below the cold-start threshold of 20 posts', () => {
    const nineteen = history().slice(0, 19);

    const cold = computeLift(nineteen, { pillarSetVersion: 2 });
    expect(cold.coldStart).toBe(true);
    expect(cold.drivers).toEqual([]);
    expect(cold.postCount).toBe(19);

    const warm = computeLift(history(), { pillarSetVersion: 2 });
    expect(warm.coldStart).toBe(false);
    expect(warm.drivers.length).toBeGreaterThan(0);
  });

  it('does not count posts without a usable engagement rate toward the threshold', () => {
    const rows = history();
    rows[0] = { ...rows[0], engagementRate: null };
    expect(computeLift(rows, { pillarSetVersion: 2 }).coldStart).toBe(true);
  });

  it('computes pillar lift only within the current pillar-set version, fixed labels across all', () => {
    const rows = history().map((row, index) =>
      // Half the history was tagged under the previous pillar set.
      index % 2 === 0 ? { ...row, pillarSetVersion: 1 } : row,
    );

    const table = computeLift(rows, { pillarSetVersion: 2 });

    const tips = table.buckets.find(
      (bucket) => bucket.feature === 'topic_pillar' && bucket.value === 'tips',
    )!;
    expect(tips.n).toBe(8); // only the version-2 half of the 16 "tips" posts
    const question = table.buckets.find(
      (bucket) => bucket.feature === 'hook_type' && bucket.value === 'question',
    )!;
    expect(question.n).toBe(10); // hook lift carries across versions
  });
});

describe('engagementRateOf', () => {
  it("prefers post-agent's own rate, then interactions over reach, then impressions", () => {
    expect(engagementRateOf({ engagementRate: 0.07, likes: 1, reach: 1 })).toBe(0.07);
    expect(engagementRateOf({ likes: 8, comments: 2, reach: 100 })).toBe(0.1);
    expect(engagementRateOf({ likes: 8, comments: 2, impressions: 200 })).toBe(0.05);
    expect(engagementRateOf({ likes: 8, comments: 2 })).toBeNull();
    expect(engagementRateOf(null)).toBeNull();
  });
});

describe('driverId', () => {
  it('prefixes the source so attribution can tell own drivers from competitor ones', () => {
    expect(driverId('own', 'hook_type', 'question')).toBe('own:hook_type=question');
  });
});
