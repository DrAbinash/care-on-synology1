/**
 * Pure half of the scheduled daily-summary retry rule: when the next attempt is allowed, and
 * whether this attempt is worth a log line. No database, no clock of its own, no email — same
 * split as `restoreVerifySchedulePure.ts` and `pacs/mwlWorklistRetentionPure.ts`.
 *
 * Why this file exists. `scheduleDaily()` ticks every minute and re-sends any slot whose time has
 * passed today and whose entry in `email_settings.daily_summary_last_sent_slots` is not today's
 * date. That stamp is written only after a SUCCESSFUL send — deliberately, because that is what
 * makes the scheduler survive a redeploy or a crash during the configured minute. The side effect
 * is that a failing transport never writes it, so the slot stays permanently eligible and the
 * "catch up once" rule turns into "retry every minute forever".
 *
 * Measured on the clinic NAS at 2026-11-23 15:47–15:59Z (21:17–21:29 IST), against the live
 * `email_settings` row (slots `["17:00","13:00"]`, stamps `{"17:00":"2026-11-16","13:00":"2026-11-17"}`,
 * Gmail answering `535-5.7.8 Username and Password not accepted` since ~17 Nov): exactly 2 attempts
 * per minute, one per eligible slot, at :01 and :03 — 2,880 attempts a day, ~19,000 since the
 * credential broke. Each one re-runs the whole day's aggregation first (`SELECT *` over today's
 * bills, payments, bill_audits, expenses, patients and joined order_tests: 1,203 rows for that day)
 * against the same two-disk RAID1 that a deploy build already saturates, and then opens a fresh TLS
 * connection to smtp.gmail.com. The log cost is the other half of the damage: 2,880 multi-line
 * stack dumps a day into an unrotated Docker json-file log, which buries the failures worth reading.
 *
 * The rule this implements instead: a slot that has failed keeps its own attempt counter and is not
 * eligible again until a bounded exponential delay has passed, and only attempts 1, 2, 4, 8, 16…
 * print the error. Same shape the Orthanc reachability poller already uses for the identical
 * failure mode (`pacs/orthancChangesPoller.ts`, "warn-once-then-throttle"), for the same reason:
 * a dependency that is down is one finding, not thousands.
 *
 * Two properties this deliberately does NOT touch:
 * - Restart catch-up stays. The state is in-memory, so a container restart clears it and the next
 *   tick attempts again within a minute — which is the whole point of the persisted stamp, and is
 *   why resetting the counter here is safe rather than a regression.
 * - Manual sends are never throttled. The gate lives in the caller that owns the schedule, so
 *   "Send Summary Now" and `POST /api/internal/cron/daily-summary` still attempt immediately and
 *   still print the real reason.
 */

/** First retry waits a minute — long enough to ride out a transient SMTP timeout. */
export const SUMMARY_BACKOFF_BASE_MS = 60_000;

/** Cap. A credential fixed mid-afternoon is therefore picked up within an hour, not tomorrow. */
export const SUMMARY_BACKOFF_MAX_MS = 60 * 60_000;

export interface SlotBackoff {
  /** Scheduled attempts that have failed for this slot since the process started. */
  failures: number;
  /** Wall-clock ms since epoch before which this slot must not be attempted again. */
  nextAttemptAtMs: number;
}

/** A slot this process has never tried (or has just succeeded with). */
export const NEVER_ATTEMPTED: SlotBackoff = { failures: 0, nextAttemptAtMs: 0 };

/** True for 1, 2, 4, 8, 16 … and false for everything else, including 0. */
export function isLoggedAttempt(attemptNumber: number): boolean {
  if (attemptNumber <= 0) return false;
  return (attemptNumber & (attemptNumber - 1)) === 0;
}

/**
 * How long this attempt waits before the next one. `failures` is the count INCLUDING this attempt,
 * so the first failure waits a minute and never zero, which would re-attempt on the same tick.
 */
export function retryDelayMs(failures: number): number {
  if (failures <= 0) return SUMMARY_BACKOFF_BASE_MS;
  return Math.min(SUMMARY_BACKOFF_MAX_MS, SUMMARY_BACKOFF_BASE_MS * 2 ** (failures - 1));
}

export interface SummaryAttemptGate {
  /** False while the slot is inside its backoff window: do not connect, do not aggregate, do not log. */
  run: boolean;
  /** 1-based number of the attempt this tick would be. */
  attemptNumber: number;
  /** Whether THIS attempt's failure should be printed. */
  logThisAttempt: boolean;
}

export function summaryAttemptGate(state: SlotBackoff, nowMs: number): SummaryAttemptGate {
  const run = state.nextAttemptAtMs === 0 || nowMs >= state.nextAttemptAtMs;
  const attemptNumber = state.failures + 1;
  return { run, attemptNumber, logThisAttempt: isLoggedAttempt(attemptNumber) };
}

/** Recorded for an attempt that failed. Returns the state for the next tick, without mutating. */
export function afterSummaryFailure(state: SlotBackoff, nowMs: number): SlotBackoff {
  const failures = state.failures + 1;
  return { failures, nextAttemptAtMs: nowMs + retryDelayMs(failures) };
}

/** The state a success leaves behind. */
export function afterSummarySuccess(): SlotBackoff {
  return NEVER_ATTEMPTED;
}

/**
 * How many identical failures went unprinted between the last logged attempt and this one, so the
 * line that does print can say what the silence covered. Only meaningful on a logged attempt:
 * 1st → 0, 2nd → 0, 4th → 1, 8th → 3, 16th → 7.
 */
export function suppressedSinceLastLog(attemptNumber: number): number {
  if (!isLoggedAttempt(attemptNumber) || attemptNumber < 2) return 0;
  return attemptNumber / 2 - 1;
}
