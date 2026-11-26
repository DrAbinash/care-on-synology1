/**
 * Overnight drain claim window — the ONE rule for what the 60-second overnight AI
 * drain is allowed to claim, and the ONE vocabulary for counting it.
 *
 * Two independent gates compose here:
 *  1. the legacy cutover hold (ai_scheduler_config.overnight_ops_json): pre-cutover
 *     rows stay HELD until an operator releases them;
 *  2. the operator's Study age window (ai_scheduler_config.study_age_window), which
 *     the night-batch preview and run already honoured — but the claim path never
 *     looked at, so un-pausing or releasing the backlog replayed every row the queue
 *     had ever accumulated.
 *
 * Ageing is on the queue row's `created_at` (the instant the work was admitted), not
 * on the DICOM study date: the shadow payload carries no study date, and only the
 * LOWER bound is applied — a calendar window ("Today") rolls over at midnight, and an
 * upper bound there would strand work that was clearly in-window when it was queued.
 *
 * Explicit release semantics:
 *  - an allowlisted job id bypasses BOTH gates — that is what releasing a job means;
 *  - `release_all` clears the hold gate but NOT the age window. The window is a
 *    standing operator setting; silently overriding it is exactly how a "release"
 *    turns into the bulk retry the clinic ruled out.
 */
import { sql, type SQL } from "drizzle-orm";
import {
  resolveLegacyHoldClaimFilter,
  type OvernightOpsControls,
} from "./overnightOpsControls";
import { resolveStudyAgeBounds, type StudyAgeWindow } from "./studyAgeWindow";

export type OvernightClaimBucket = "eligible" | "held_legacy" | "out_of_window";

export interface OvernightClaimWindow {
  /** The operator's setting, kept in every projection so a count can name its rule. */
  window: StudyAgeWindow;
  /** Inclusive lower bound on dicom_retry_queue.created_at. null = window is "all". */
  ageFrom: Date | null;
  /** Cutover instant while the legacy hold is active. null = no hold applies. */
  holdBefore: Date | null;
  /** Job ids released by name — bypass both gates. */
  releasedJobIds: number[];
}

export function resolveOvernightClaimWindow(opts: {
  ops: OvernightOpsControls;
  studyAgeWindow?: string | null;
  studyAgeCustomFrom?: Date | string | null;
  studyAgeCustomTo?: Date | string | null;
  now?: Date;
}): OvernightClaimWindow {
  const hold = resolveLegacyHoldClaimFilter(opts.ops);
  const bounds = resolveStudyAgeBounds({
    window: opts.studyAgeWindow,
    now: opts.now,
    customFrom: opts.studyAgeCustomFrom,
    customTo: opts.studyAgeCustomTo,
  });
  return {
    window: bounds.window,
    ageFrom: bounds.window === "all" ? null : bounds.from,
    holdBefore: hold ? new Date(hold.holdBefore) : null,
    releasedJobIds: hold?.releasedJobIds ?? opts.ops.legacyReleasedJobIds ?? [],
  };
}

function releasedIdSql(w: OvernightClaimWindow): SQL {
  return w.releasedJobIds.length === 0
    ? sql`false`
    : sql`q.id IN (${sql.join(w.releasedJobIds.map((id) => sql`${id}`), sql`, `)})`;
}

/** Rows the drain may claim right now: allowlisted, or inside both gates. */
export function overnightClaimEligibleSql(w: OvernightClaimWindow): SQL {
  const released = releasedIdSql(w);
  const ageOk = w.ageFrom ? sql`q.created_at >= ${w.ageFrom}` : sql`true`;
  const holdOk = w.holdBefore ? sql`q.created_at >= ${w.holdBefore}` : sql`true`;
  return sql`((${released}) OR ((${ageOk}) AND (${holdOk})))`;
}

/** Pre-cutover rows kept HELD. Takes precedence over the window so one row is one bucket. */
export function overnightClaimHeldSql(w: OvernightClaimWindow): SQL {
  if (!w.holdBefore) return sql`false`;
  return sql`(NOT (${releasedIdSql(w)})) AND q.created_at < ${w.holdBefore}`;
}

/** Due rows the window excludes: neither allowlisted nor held, just out of date range. */
export function overnightClaimOutOfWindowSql(w: OvernightClaimWindow): SQL {
  if (!w.ageFrom) return sql`false`;
  const notHeld = w.holdBefore
    ? sql`AND q.created_at >= ${w.holdBefore}`
    : sql``;
  return sql`(NOT (${releasedIdSql(w)})) AND q.created_at < ${w.ageFrom} ${notHeld}`;
}

/**
 * WHERE fragment for the claim / peek SQL. Empty when nothing filters, so a clinic
 * on window "all" with no hold sends byte-identical SQL to what it sends today.
 */
export function buildOvernightClaimSql(w: OvernightClaimWindow | null | undefined): SQL {
  if (!w) return sql``;
  const hasHold = w.holdBefore != null;
  const hasAge = w.ageFrom != null;
  const hasAllowlist = w.releasedJobIds.length > 0;
  if (!hasHold && !hasAge && !hasAllowlist) return sql``;
  return sql`AND ${overnightClaimEligibleSql(w)}`;
}

/** Pure twin of the SQL buckets, for tests and for non-SQL callers. */
export function classifyOvernightClaimBucket(
  w: OvernightClaimWindow,
  row: { id: number; createdAt: Date | string },
): OvernightClaimBucket {
  if (w.releasedJobIds.includes(row.id)) return "eligible";
  const createdMs = new Date(row.createdAt).getTime();
  if (w.holdBefore && createdMs < w.holdBefore.getTime()) return "held_legacy";
  if (w.ageFrom && createdMs < w.ageFrom.getTime()) return "out_of_window";
  return "eligible";
}

/** One-line label every surface uses when it reports the window. */
export function describeOvernightClaimWindow(w: OvernightClaimWindow): string {
  return w.ageFrom
    ? `study age window ${w.window} (since ${w.ageFrom.toISOString()})`
    : `study age window ${w.window}`;
}
