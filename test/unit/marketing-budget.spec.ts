import {
  MAX_SQS_DELAY_SECONDS,
  hashtagBudgetDecision,
  metaThrottleDecision,
  normalizeHashtag,
  notBeforeHop,
  type HashtagUse,
} from '../../src/marketing-loop/budget.pure.js';

const now = new Date('2026-10-05T12:00:00Z');
const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);

describe('hashtagBudgetDecision', () => {
  function uses(count: number, ageHours = 24): HashtagUse[] {
    return Array.from({ length: count }, (_, index) => ({
      tag: `tag${index}`,
      firstUsedAt: hoursAgo(ageHours),
    }));
  }

  it('refuses the 31st unique hashtag in a rolling 7 days', () => {
    expect(hashtagBudgetDecision(uses(29), 'fresh', now)).toBe('consume');
    expect(hashtagBudgetDecision(uses(30), 'fresh', now)).toBe('refuse');
  });

  it('lets a hashtag already in the window be queried again for free', () => {
    expect(hashtagBudgetDecision(uses(30), 'tag7', now)).toBe('reuse');
    expect(hashtagBudgetDecision(uses(30), '#TAG7', now)).toBe('reuse');
  });

  it('frees a slot once a use is older than 7 days', () => {
    const window = [...uses(29), { tag: 'old', firstUsedAt: hoursAgo(7 * 24 + 1) }];
    expect(hashtagBudgetDecision(window, 'fresh', now)).toBe('consume');
    // The expired tag itself has to be consumed again, not reused.
    expect(hashtagBudgetDecision(window, 'old', now)).toBe('consume');
  });

  it('normalises tags so "#Coffee" and "coffee" are one hashtag', () => {
    expect(normalizeHashtag('  #Coffee ')).toBe('coffee');
  });
});

describe('metaThrottleDecision', () => {
  it('allows a run that fits the rolling hour', () => {
    const decision = metaThrottleDecision(
      [{ calls: 150, reservedAt: hoursAgo(0.5) }],
      40,
      now,
      200,
    );
    expect(decision).toEqual({ ok: true });
  });

  it('defers to the moment enough old reservations age out', () => {
    const decision = metaThrottleDecision(
      [
        { calls: 120, reservedAt: hoursAgo(0.75) }, // ages out at +15 min
        { calls: 70, reservedAt: hoursAgo(0.25) }, // ages out at +45 min
      ],
      40,
      now,
      200,
    );
    expect(decision).toEqual({
      ok: false,
      notBefore: new Date(now.getTime() + 15 * 60_000),
    });
  });

  it('ignores reservations from more than an hour ago', () => {
    expect(
      metaThrottleDecision([{ calls: 500, reservedAt: hoursAgo(1.01) }], 200, now, 200),
    ).toEqual({ ok: true });
  });
});

describe('notBeforeHop', () => {
  it('re-queues in hops of at most 15 minutes until notBefore passes', () => {
    const notBefore = new Date(now.getTime() + 50 * 60_000);

    expect(notBeforeHop(notBefore, now)).toEqual({
      action: 'requeue',
      delaySeconds: MAX_SQS_DELAY_SECONDS,
    });
    expect(notBeforeHop(notBefore, new Date(notBefore.getTime() - 4 * 60_000))).toEqual({
      action: 'requeue',
      delaySeconds: 240,
    });
    expect(notBeforeHop(notBefore, notBefore)).toEqual({ action: 'run' });
    expect(notBeforeHop(notBefore.toISOString(), new Date(notBefore.getTime() + 1))).toEqual({
      action: 'run',
    });
  });

  it('runs immediately when there is no notBefore', () => {
    expect(notBeforeHop(undefined, now)).toEqual({ action: 'run' });
  });
});
