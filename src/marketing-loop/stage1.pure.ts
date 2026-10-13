import type { UnscoredAccount } from './ranking.pure.js';

/**
 * Stage 1 outcome → what the Strategist gets (build plan §7.6, the failure
 * table). The rule that matters most: a plan is never built from nothing.
 */

export type ScoutOutcome<S> =
  | {
      status: 'ok';
      signals: S[];
      hashtagsSkipped: boolean;
      reused: boolean;
      /** Accounts the Scout could not score, per media family (the chat's "Accounts:" note). */
      unscored?: UnscoredAccount[];
    }
  /** Meta's hourly budget is spent; fresh signals are not available until `notBefore`. */
  | { status: 'budget'; notBefore: Date }
  | { status: 'failed'; error: string };

export type AnalystOutcome<D> =
  | { status: 'ok'; drivers: D[]; coldStart: boolean }
  | { status: 'failed'; error: string };

export type Degradation = 'scout' | 'scout_budget' | 'analyst' | 'hashtags: skipped';

export type Stage1Decision<S, D> =
  | {
      action: 'proceed';
      signals: S[];
      drivers: D[];
      degraded: Degradation[];
      /** The Analyst failed: lean on stored PERFORMANCE_INSIGHT memories. */
      useStoredInsights: boolean;
    }
  | { action: 'defer'; notBefore: Date }
  | { action: 'abort'; reason: string };

export function decideStage1<S, D>(
  scout: ScoutOutcome<S>,
  analyst: AnalystOutcome<D>,
  /** Signals already stored for the brand, under 14 days old. */
  storedSignals: S[],
): Stage1Decision<S, D> {
  const drivers = analyst.status === 'ok' ? analyst.drivers : [];
  const analystDegraded: Degradation[] = analyst.status === 'failed' ? ['analyst'] : [];

  let signals: S[];
  const degraded: Degradation[] = [];

  switch (scout.status) {
    case 'ok':
      signals = scout.signals;
      if (scout.hashtagsSkipped) degraded.push('hashtags: skipped');
      break;

    case 'budget':
      if (!storedSignals.length) return { action: 'defer', notBefore: scout.notBefore };
      signals = storedSignals;
      degraded.push('scout_budget');
      break;

    case 'failed':
      if (analyst.status === 'failed') {
        return { action: 'abort', reason: `Scout and Analyst both failed (${scout.error}; ${analyst.error})` };
      }
      if (!storedSignals.length && !drivers.length) {
        return {
          action: 'abort',
          reason: `Scout failed (${scout.error}) with no stored signals, and there are no own drivers yet`,
        };
      }
      signals = storedSignals;
      degraded.push('scout');
      break;
  }

  if (!signals.length && !drivers.length) {
    return {
      action: 'abort',
      reason:
        'No market signals and no own drivers to plan from (add competitors or seed hashtags, or wait for more published posts)',
    };
  }

  return {
    action: 'proceed',
    signals,
    drivers,
    degraded: [...degraded, ...analystDegraded],
    useStoredInsights: analyst.status === 'failed',
  };
}
