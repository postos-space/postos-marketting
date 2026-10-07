/**
 * The PostBrief state machine (build plan §7.3).
 *
 *   PLANNED ─► (AWAITING_IMAGE ─►) WRITTEN ─► GATED+outbox ─► HANDED_OFF
 *                                    ▲          │
 *                                    └─ 422 & revisionsUsed=0
 *   DROPPED ◄── writer fails x2 / gate REJECT / render or upload fail
 *   HANDOFF_REJECTED (422 & revisionsUsed=1) · HANDOFF_FAILED (transient x3)
 *
 * Every write to `PostBrief.status` goes through `nextBriefStatus`, so a bug
 * that would skip the gate or resurrect a terminal brief throws instead.
 */

export const BRIEF_STATUSES = [
  'PLANNED',
  'AWAITING_IMAGE',
  'WRITTEN',
  'GATED',
  'HANDED_OFF',
  'DROPPED',
  'HANDOFF_REJECTED',
  'HANDOFF_FAILED',
] as const;
export type BriefStatus = (typeof BRIEF_STATUSES)[number];

export const TERMINAL_BRIEF_STATUSES: readonly BriefStatus[] = [
  'HANDED_OFF',
  'DROPPED',
  'HANDOFF_REJECTED',
  'HANDOFF_FAILED',
];

export type BriefEvent =
  /** USER_UPLOAD brief reached write time without its file. */
  | 'IMAGE_MISSING'
  /** Writer output and image are both in place. */
  | 'WRITTEN'
  /** Writer failed twice, the render or upload failed, or the gate rejected. */
  | 'DROP'
  /** Gate passed; the outbox row is written in the same transaction. */
  | 'GATE_PASSED'
  /** post-agent stored the draft (201) or already had it (200). */
  | 'HANDED_OFF'
  /** post-agent 422 with the revision still unused: rewrite, then gate again. */
  | 'HANDOFF_REVISE'
  /** post-agent 422 after the revision was spent. */
  | 'HANDOFF_REJECTED'
  /** Transient handoff failures exhausted the SQS attempts. */
  | 'HANDOFF_FAILED';

const TRANSITIONS: Record<BriefStatus, Partial<Record<BriefEvent, BriefStatus>>> = {
  PLANNED: {
    IMAGE_MISSING: 'AWAITING_IMAGE',
    WRITTEN: 'WRITTEN',
    DROP: 'DROPPED',
  },
  AWAITING_IMAGE: {
    WRITTEN: 'WRITTEN',
    DROP: 'DROPPED',
  },
  WRITTEN: {
    GATE_PASSED: 'GATED',
    DROP: 'DROPPED',
  },
  GATED: {
    HANDED_OFF: 'HANDED_OFF',
    HANDOFF_REVISE: 'WRITTEN',
    HANDOFF_REJECTED: 'HANDOFF_REJECTED',
    HANDOFF_FAILED: 'HANDOFF_FAILED',
    // post-agent refused the handoff for good (its image, an archived client, a
    // key conflict): retrying the same request cannot help.
    DROP: 'DROPPED',
  },
  HANDED_OFF: {},
  DROPPED: {},
  HANDOFF_REJECTED: {},
  HANDOFF_FAILED: {},
};

export class IllegalBriefTransitionError extends Error {
  constructor(
    readonly from: BriefStatus,
    readonly event: BriefEvent,
  ) {
    super(`PostBrief cannot take ${event} from ${from}`);
    this.name = 'IllegalBriefTransitionError';
  }
}

export function nextBriefStatus(from: BriefStatus, event: BriefEvent): BriefStatus {
  const to = TRANSITIONS[from]?.[event];
  if (!to) throw new IllegalBriefTransitionError(from, event);
  return to;
}

export function canTakeEvent(from: BriefStatus, event: BriefEvent): boolean {
  return Boolean(TRANSITIONS[from]?.[event]);
}

export function isTerminalBrief(status: BriefStatus): boolean {
  return TERMINAL_BRIEF_STATUSES.includes(status);
}

/** Every legal (from, event, to) triple — the test matrix, and nothing else. */
export function legalBriefTransitions(): Array<{
  from: BriefStatus;
  event: BriefEvent;
  to: BriefStatus;
}> {
  return BRIEF_STATUSES.flatMap((from) =>
    Object.entries(TRANSITIONS[from]).map(([event, to]) => ({
      from,
      event: event as BriefEvent,
      to: to,
    })),
  );
}
