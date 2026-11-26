/**
 * Legacy backlog hold — query helpers over dicom_retry_queue.
 * Hold state lives in overnight_ops_json; this module never deletes rows.
 *
 * The counts here are the SAME buckets the claim path enforces: every due
 * pending/retrying row is exactly one of held_legacy / out_of_window / eligible.
 * That is why countLegacyBacklogHold takes the study-age config — a count that
 * ignores the window would report backlog the drain will never claim as if it
 * were next in line.
 */
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import {
  resolveLegacyHoldClaimFilter,
  type OvernightOpsControls,
} from "./overnightOpsControls";
import {
  overnightClaimEligibleSql,
  overnightClaimHeldSql,
  overnightClaimOutOfWindowSql,
  resolveOvernightClaimWindow,
} from "./overnightClaimWindow";
import { type StudyAgeWindow } from "./studyAgeWindow";

const AI_SHADOW_PIPELINE_JOB = "ai_shadow_pipeline";

function executeRows<T>(res: unknown): T[] {
  const withRows = res as { rows?: T[] };
  if (Array.isArray(withRows.rows)) return withRows.rows;
  return Array.isArray(res) ? (res as T[]) : [];
}

export interface StudyAgeConfig {
  studyAgeWindow?: string | null;
  studyAgeCustomFrom?: Date | string | null;
  studyAgeCustomTo?: Date | string | null;
  now?: Date;
}

export interface LegacyBacklogCounts {
  held: boolean;
  holdBefore: string | null;
  /** The operator's window these counts were taken under. */
  studyAgeWindow: StudyAgeWindow;
  /** Inclusive created_at floor the claim applies; null when window is "all". */
  ageFrom: string | null;
  heldPending: number;
  heldRetrying: number;
  /** Due rows the window excludes — queued, not stale, just never claimable again until widened. */
  outOfWindowPending: number;
  outOfWindowRetrying: number;
  /** @deprecated use eligiblePending + eligibleRetrying */
  newEligible: number;
  eligiblePending: number;
  eligibleRetrying: number;
  releasedAllowlistSize: number;
}

const DUE = sql`(q.next_retry_at IS NULL OR q.next_retry_at <= NOW())`;

export async function countLegacyBacklogHold(
  ops: OvernightOpsControls,
  age: StudyAgeConfig = {},
): Promise<LegacyBacklogCounts> {
  const w = resolveOvernightClaimWindow({ ops, ...age });
  const eligible = overnightClaimEligibleSql(w);
  const held = overnightClaimHeldSql(w);
  const outOfWindow = overnightClaimOutOfWindowSql(w);

  const res = await db.execute(sql`
    SELECT
      count(*) FILTER (WHERE q.status = 'pending' AND ${held})::int AS held_pending,
      count(*) FILTER (WHERE q.status = 'retrying' AND ${held})::int AS held_retrying,
      count(*) FILTER (
        WHERE q.status = 'pending' AND ${DUE} AND ${outOfWindow}
      )::int AS out_of_window_pending,
      count(*) FILTER (
        WHERE q.status = 'retrying' AND ${DUE} AND ${outOfWindow}
      )::int AS out_of_window_retrying,
      count(*) FILTER (
        WHERE q.status = 'pending' AND ${DUE} AND ${eligible}
      )::int AS eligible_pending,
      count(*) FILTER (
        WHERE q.status = 'retrying' AND ${DUE} AND ${eligible}
      )::int AS eligible_retrying
    FROM dicom_retry_queue q
    WHERE q.operation_type = ${AI_SHADOW_PIPELINE_JOB}
      AND q.status IN ('pending', 'retrying')
  `);
  const row = executeRows<{
    held_pending: number;
    held_retrying: number;
    out_of_window_pending: number;
    out_of_window_retrying: number;
    eligible_pending: number;
    eligible_retrying: number;
  }>(res)[0];
  const eligiblePending = row?.eligible_pending ?? 0;
  const eligibleRetrying = row?.eligible_retrying ?? 0;
  return {
    held: w.holdBefore != null,
    holdBefore: w.holdBefore ? w.holdBefore.toISOString() : ops.legacyHoldBefore,
    studyAgeWindow: w.window,
    ageFrom: w.ageFrom ? w.ageFrom.toISOString() : null,
    heldPending: row?.held_pending ?? 0,
    heldRetrying: row?.held_retrying ?? 0,
    outOfWindowPending: row?.out_of_window_pending ?? 0,
    outOfWindowRetrying: row?.out_of_window_retrying ?? 0,
    newEligible: eligiblePending + eligibleRetrying,
    eligiblePending,
    eligibleRetrying,
    releasedAllowlistSize: w.releasedJobIds.length,
  };
}

/** Newest held shadow jobs (pending/retrying, pre-cutover, not allowlisted). */
export async function listNewestHeldLegacyShadowJobIds(
  ops: OvernightOpsControls,
  limit: number,
): Promise<number[]> {
  const filter = resolveLegacyHoldClaimFilter(ops);
  if (!filter || limit <= 0) return [];
  const holdBefore = new Date(filter.holdBefore);
  const released = filter.releasedJobIds;
  const releasedSql =
    released.length === 0
      ? sql`false`
      : sql`id IN (${sql.join(
          released.map((id) => sql`${id}`),
          sql`, `,
        )})`;
  const res = await db.execute(sql`
    SELECT id FROM dicom_retry_queue
    WHERE operation_type = ${AI_SHADOW_PIPELINE_JOB}
      AND status IN ('pending', 'retrying')
      AND created_at < ${holdBefore}
      AND NOT (${releasedSql})
    ORDER BY created_at DESC, id DESC
    LIMIT ${limit}
  `);
  return executeRows<{ id: number }>(res).map((r) => r.id);
}
