/**
 * backupArtifact.ts — which stored backup a restore test may open.
 *
 * The restore check wants the newest backup this product actually wrote that is
 * still on disk. "Newest" alone is not enough, because the backup scheduler
 * writes several scopes into the same log table. Measured on the NAS
 * 2026-11-23 over the preceding 14 days of `backup_job_logs` success rows:
 * CONFIG 14 runs (newest 3,563 kB), DB 25 runs (1,149 MB), FULL 11 runs
 * (1,149 MB) — and the CONFIG artifact was 13 minutes NEWER than the newest DB
 * dump, so it won. The verifier restored a settings-only file and failed
 * `core_tables_exist` on the clinical tables.
 *
 * So the check that exists to prove the patient record is restorable was
 * testing a 3.5 MB config file, and its failure said nothing about the 1.1 GB
 * dumps beside it. Only database-bearing scopes can answer that question:
 *
 *   DB   — pg_dump of this app's database.
 *   FULL — the same dump plus the files; measured at the same size class as DB.
 *
 * REPORTS, DICOM_METADATA and CONFIG are real backups of real things and keep
 * their own verification paths. They are simply not a database, so restoring
 * one cannot prove a database restores.
 */
import { db } from "@workspace/db";
import { backupJobLogsTable, backupJobsTable } from "@workspace/db/schema";
import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { promises as fsp } from "node:fs";

/** `backup_jobs.backup_type` values whose artifact contains the database. */
export const RESTORE_VERIFIABLE_BACKUP_TYPES = ["DB", "FULL"];

export interface VerifiableBackupArtifact {
  path: string;
  /** The `backup_job_logs.completed_at` of the run that wrote it. */
  loggedAt: Date | null;
  backupType: string | null;
}

/**
 * Newest verifiable artifact that is still present, or null when there is
 * nothing restorable to test.
 *
 * Retention prunes files, so the newest row is not necessarily the newest file:
 * the walk-back past missing paths is what keeps this useful after a retention
 * pass rather than failing on a file that legitimately no longer exists.
 */
export async function latestVerifiableBackupArtifact(): Promise<VerifiableBackupArtifact | null> {
  const rows = await db
    .select({
      filePath: backupJobLogsTable.filePath,
      completedAt: backupJobLogsTable.completedAt,
      backupType: backupJobsTable.backupType,
    })
    .from(backupJobLogsTable)
    .innerJoin(backupJobsTable, eq(backupJobsTable.id, backupJobLogsTable.jobId))
    .where(and(
      eq(backupJobLogsTable.status, "success"),
      isNotNull(backupJobLogsTable.filePath),
      inArray(backupJobsTable.backupType, RESTORE_VERIFIABLE_BACKUP_TYPES),
    ))
    .orderBy(desc(backupJobLogsTable.completedAt))
    .limit(10);

  for (const row of rows) {
    if (!row.filePath) continue;
    const exists = await fsp.stat(row.filePath).then(() => true).catch(() => false);
    if (exists) {
      return { path: row.filePath, loggedAt: row.completedAt ?? null, backupType: row.backupType ?? null };
    }
  }
  return null;
}

/** How a run should describe the artifact it opened, in an alert or a step. */
export function describeBackupArtifactSource(
  artifact: VerifiableBackupArtifact | null,
): string {
  return artifact
    ? `stored ${artifact.backupType ?? "backup"} artifact ${artifact.path}`
    : "a fresh pg_dump of the live database (NO stored backup artifact was available to test)";
}
