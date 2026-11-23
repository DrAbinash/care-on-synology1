/**
 * Database half of the restore-verify cadence. The rules — presets, normalization, the occurrence
 * arithmetic and the staleness window — live in `restoreVerifySchedulePure.ts` with no DB import,
 * so they stay testable without one.
 *
 * The scheduler keeps the occurrence rule `lib/backupSchedule.ts` was written for: a run belongs to
 * a scheduled OCCURRENCE, and an occurrence runs at most once. The cursor here is a CLAIM written
 * before the run starts, not a completion recorded after it, because a proof takes tens of minutes
 * and a cursor that only advances on completion lets the next tick start a second restore beside
 * the first. That is the exact shape of the 2026-11-23 storm.
 */
import { db } from "@workspace/db";
import { radiologyOpsChecksTable, pacsSettingsTable } from "@workspace/db/schema";
import { and, desc, eq } from "drizzle-orm";
import { formatLocalMinute, decideBackupRun } from "./backupSchedule";
import {
  RESTORE_VERIFY_SCHEDULE_CATEGORY,
  RESTORE_VERIFY_SCHEDULE_KEY,
  describeRestoreVerifyCadence,
  nextRestoreVerifyOccurrence,
  normalizeRestoreVerifySchedule,
  restoreVerifyCronText,
} from "./restoreVerifySchedulePure";

export * from "./restoreVerifySchedulePure";

/**
 * The cadence as a screen needs it: the stored value, what it means in words, and when the next
 * occurrence falls. One function so the dashboard and the scheduler never disagree about which
 * setting is in force.
 */
export async function restoreVerifyCadenceState(
  now: Date = new Date(),
  env: Record<string, string | undefined> = process.env,
): Promise<{ schedule: string; cadenceLabel: string; nextRunAt: string | null }> {
  const schedule = await resolveRestoreVerifySchedule(env);
  const upcoming = nextRestoreVerifyOccurrence(schedule, now);
  return {
    schedule,
    cadenceLabel: describeRestoreVerifyCadence(schedule),
    nextRunAt: upcoming ? upcoming.toISOString() : null,
  };
}

/**
 * The cadence in force: Settings → Backup wins, `RESTORE_VERIFY_SCHEDULE` is the fallback for a
 * store that has never been given the setting, and the shipped default keeps a fresh install
 * proving its backups every day. Read once per tick, so changing it needs no restart.
 */
export async function resolveRestoreVerifySchedule(
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  const fallback = normalizeRestoreVerifySchedule(env["RESTORE_VERIFY_SCHEDULE"]);
  try {
    const [row] = await db
      .select({ value: pacsSettingsTable.value })
      .from(pacsSettingsTable)
      .where(
        and(
          eq(pacsSettingsTable.category, RESTORE_VERIFY_SCHEDULE_CATEGORY),
          eq(pacsSettingsTable.key, RESTORE_VERIFY_SCHEDULE_KEY),
        ),
      )
      .limit(1);
    if (!row) return fallback;
    return normalizeRestoreVerifySchedule(row.value, fallback);
  } catch {
    // A settings read that fails must not stop the restore proof.
    return fallback;
  }
}

/**
 * A claim is recorded under its own check_name, which every reader of `radiology_ops_checks`
 * filters out by name, so it cannot be mistaken for a verification result.
 */
export const RESTORE_VERIFY_CLAIM_CHECK_NAME = "restore_verification_claim";

/** The occurrence this scheduler last claimed, or null when it has never claimed one. */
export async function lastRestoreVerifyClaim(): Promise<Date | null> {
  const [row] = await db
    .select({ ranAt: radiologyOpsChecksTable.ranAt })
    .from(radiologyOpsChecksTable)
    .where(eq(radiologyOpsChecksTable.checkName, RESTORE_VERIFY_CLAIM_CHECK_NAME))
    .orderBy(desc(radiologyOpsChecksTable.ranAt))
    .limit(1);
  return row?.ranAt ? new Date(row.ranAt) : null;
}

/** Written BEFORE the run starts, so a restart or a slow run cannot begin a second restore. */
export async function claimRestoreVerifyOccurrence(
  occurrence: Date,
  ranBy: string,
): Promise<void> {
  await db.insert(radiologyOpsChecksTable).values({
    checkName: RESTORE_VERIFY_CLAIM_CHECK_NAME,
    // Not a result: `pass|warn|fail` is what the classifier reads for real checks, and no reader
    // looks at this name. The value says what it is so a person querying the table is not misled.
    status: "claimed",
    ranBy,
    detail: { occurrence: formatLocalMinute(occurrence) },
  });
}

/**
 * Ask the setting whether an occurrence is owed, without running or claiming anything.
 *
 * The occurrence rule is the one `backup_jobs` already uses (`decideBackupRun`): a run belongs to a
 * scheduled occurrence, is honoured for `BACKUP_CATCHUP_GRACE_MS` after it, and never repeats. The
 * cursor it compares against is the CLAIM, not the last proof result — see the file header.
 */
export async function decideRestoreVerifyTick(now: Date = new Date()): Promise<{
  schedule: string;
  due: boolean;
  occurrence: Date | null;
  reason: string;
}> {
  const schedule = await resolveRestoreVerifySchedule();
  const expression = restoreVerifyCronText(schedule);
  if (!expression) return { schedule, due: false, occurrence: null, reason: "off" };
  const decision = decideBackupRun({
    schedule: expression,
    lastRunAt: await lastRestoreVerifyClaim(),
    now,
  });
  return {
    schedule,
    due: decision.due,
    occurrence: decision.occurrence,
    reason: decision.reason,
  };
}
