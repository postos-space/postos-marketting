import {
  BRIEF_STATUSES,
  IllegalBriefTransitionError,
  TERMINAL_BRIEF_STATUSES,
  canTakeEvent,
  isTerminalBrief,
  legalBriefTransitions,
  nextBriefStatus,
  type BriefEvent,
  type BriefStatus,
} from '../../src/marketing-loop/brief-transitions.pure.js';

const EVENTS: BriefEvent[] = [
  'IMAGE_MISSING',
  'WRITTEN',
  'DROP',
  'GATE_PASSED',
  'HANDED_OFF',
  'HANDOFF_REVISE',
  'HANDOFF_REJECTED',
  'HANDOFF_FAILED',
];

/** The diagram in build plan §7.3, written out edge by edge. */
const EXPECTED: Array<[BriefStatus, BriefEvent, BriefStatus]> = [
  ['PLANNED', 'IMAGE_MISSING', 'AWAITING_IMAGE'],
  ['PLANNED', 'WRITTEN', 'WRITTEN'],
  ['PLANNED', 'DROP', 'DROPPED'],
  ['AWAITING_IMAGE', 'WRITTEN', 'WRITTEN'],
  ['AWAITING_IMAGE', 'DROP', 'DROPPED'],
  ['WRITTEN', 'GATE_PASSED', 'GATED'],
  ['WRITTEN', 'DROP', 'DROPPED'],
  ['GATED', 'HANDED_OFF', 'HANDED_OFF'],
  ['GATED', 'HANDOFF_REVISE', 'WRITTEN'],
  ['GATED', 'HANDOFF_REJECTED', 'HANDOFF_REJECTED'],
  ['GATED', 'HANDOFF_FAILED', 'HANDOFF_FAILED'],
  ['GATED', 'DROP', 'DROPPED'],
];

describe('PostBrief state machine', () => {
  it.each(EXPECTED)('%s --%s--> %s', (from, event, to) => {
    expect(nextBriefStatus(from, event)).toBe(to);
    expect(canTakeEvent(from, event)).toBe(true);
  });

  it('allows exactly the edges in the diagram and nothing else', () => {
    const legal = legalBriefTransitions().map(({ from, event, to }) => [from, event, to]);
    expect(legal.sort()).toEqual([...EXPECTED].sort());
  });

  const illegal = BRIEF_STATUSES.flatMap((from) =>
    EVENTS.filter((event) => !EXPECTED.some(([f, e]) => f === from && e === event)).map(
      (event) => [from, event] as const,
    ),
  );

  it.each(illegal)('throws on the illegal transition %s --%s-->', (from, event) => {
    expect(() => nextBriefStatus(from, event)).toThrow(IllegalBriefTransitionError);
    expect(canTakeEvent(from, event)).toBe(false);
  });

  it('never leaves a terminal state', () => {
    for (const status of TERMINAL_BRIEF_STATUSES) {
      expect(isTerminalBrief(status)).toBe(true);
      for (const event of EVENTS) {
        expect(() => nextBriefStatus(status, event)).toThrow(IllegalBriefTransitionError);
      }
    }
    expect(isTerminalBrief('GATED')).toBe(false);
  });

  it('cannot skip the gate on the way to post-agent', () => {
    expect(() => nextBriefStatus('WRITTEN', 'HANDED_OFF')).toThrow(/WRITTEN/);
    expect(() => nextBriefStatus('PLANNED', 'GATE_PASSED')).toThrow(/PLANNED/);
  });
});
