/** The numbers fixed by docs/BUILD_PLAN.md, in one place. */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** §1: a published post is analysed 24 hours after it goes out. */
export const NEXT_POST_MIN_AGE_MS = 24 * HOUR;
/** §7.2: the watch job lists posts published in the last 7 days. */
export const WATCH_LOOKBACK_MS = 7 * DAY;
/** A QUEUED AnalyzedPost older than this no longer blocks a new next-post. */
export const STALE_QUEUED_ANALYSIS_MS = 24 * HOUR;

/** §7.2: Scout signals under 7 days old are reused instead of re-scouting. */
export const SIGNAL_REUSE_MS = 7 * DAY;
/** §7.6: a failed or throttled Scout falls back to signals under 14 days old. */
export const STORED_SIGNAL_MAX_AGE_MS = 14 * DAY;
/** §6: TrendSignals are deleted after 90 days. */
export const SIGNAL_RETENTION_MS = 90 * DAY;

/** §7.2: Analyst and Scout each get 60 seconds. */
export const STAGE_TIMEOUT_MS = 60_000;
/** §7.2: Writers run at concurrency 6. */
export const WRITER_CONCURRENCY = 6;
/** Tagging batches (25 captions each) in flight at once. */
export const SCOUT_TAGGING_CONCURRENCY = 8;

/** §7.4: the Strategist sees, and the gate compares against, the last 30 days. */
export const RECENT_BRIEF_WINDOW_MS = 30 * DAY;

/** §7.2 BatchPlan rules. */
export const BATCH_PLAN_TTL_MS = 7 * DAY;
export const STAGE1_REUSE_MS = 24 * HOUR;
export const MAX_PLAN_REJECTS = 3;

/** §7.2 token check: alert when the house token expires within 7 days. */
export const TOKEN_EXPIRY_ALERT_MS = 7 * DAY;
/** §7.6: alert after 2 failed weekly refreshes in a row. */
export const REFRESH_FAILURE_ALERT_STREAK = 2;

/** §5.2: each brand defaults to 5 seed hashtags. */
export const MAX_SEED_HASHTAGS = 5;
/** The Scout backtest uses 15 handles; one Business Discovery call each. Caps adding by hand. */
export const MAX_COMPETITOR_HANDLES = 15;
/** Scout v2: approving a suggested competitor is refused once the brand tracks this many (by hand + suggested). */
export const MAX_TRACKED_COMPETITORS = 30;
/** Business Discovery returns this many recent posts per competitor. */
export const COMPETITOR_MEDIA_LIMIT = 25;
export const HASHTAG_MEDIA_LIMIT = 50;
/** §5.3: the Strategist gets the top 15, at least 5 from competitors. */
export const TOP_SIGNALS = 15;
export const MIN_COMPETITOR_SIGNALS = 5;

/** The Analyst's view of "the account's normal performance". */
export const ANALYST_LOOKBACK_MS = 180 * DAY;
/** A stored lift table is reused this long before the Analyst recomputes it. */
export const LIFT_TABLE_MAX_AGE_MS = 7 * DAY;

/** An unsent outbox row older than this is re-relayed by the hourly watch. */
export const OUTBOX_RELAY_AFTER_MS = 10 * 60_000;
