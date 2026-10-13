import type { SignalView } from '../marketing-loop/services/signal-store.service.js';
import type { TrendSource } from './post-image.schemas.js';

/**
 * What the Scout's latest selected signals say is working for this brand's
 * niche, reduced to what a designer can use: which formats, hooks and calls to
 * action the outlier posts share, and how far above their creators' usual they
 * ran. Signals hold no captions or images, so this steers the hook and the
 * framing, never copies a competitor's words or look.
 */

export interface TrendBrief {
  source: TrendSource;
  signals: number;
  /** Prompt lines; empty when the source is the model. */
  lines: string[];
}

function ranked<T extends string>(values: readonly T[]): Array<{ value: T; count: number }> {
  const counts = new Map<T, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function describe<T extends string>(label: string, values: readonly T[], total: number): string {
  const top = ranked(values)
    .slice(0, 3)
    .map(({ value, count }) => `${value.replace(/_/g, ' ')} (${count} of ${total})`);
  return `- ${label}: ${top.join(', ')}`;
}

export function buildTrendBrief(signals: readonly SignalView[]): TrendBrief {
  if (signals.length === 0) return { source: 'model', signals: 0, lines: [] };
  const total = signals.length;
  const lines = [
    `The Scout's ${total} top-performing posts in this brand's niche (Instagram, ranked by how far each beat its creator's usual):`,
    describe('Formats', signals.map((signal) => signal.labels.format), total),
    describe('Hooks', signals.map((signal) => signal.labels.hook_type), total),
    describe('Calls to action', signals.map((signal) => signal.labels.cta_type), total),
    describe('Topics', signals.map((signal) => signal.labels.topic_pillar), total),
    `- Median performance: ${median(signals.map((signal) => signal.outlierScore)).toFixed(1)}x the creator's usual`,
  ];
  return { source: 'scout', signals: total, lines };
}
