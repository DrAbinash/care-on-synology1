/**
 * Which stored backup the restore test is allowed to open.
 *
 * Measured on the NAS 2026-11-23 over 14 days of successful
 * `backup_job_logs` rows that carry a file path: CONFIG 14 runs (newest 3,563
 * kB), DB 25 runs (1,149 MB), FULL 11 runs (1,149 MB). The CONFIG artifact was
 * 13 minutes NEWER than the newest DB dump, so a recency-only selector picked a
 * settings file and the clinical-table step failed. These tests run the real
 * query over real rows and real files.
 *
 * Skipped when DATABASE_URL is unset.
 */
import { describe, expect, test, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inArray } from "drizzle-orm";
import { hasDatabaseUrl } from "../testSupport/apiTestApp";

const dbAvailable = hasDatabaseUrl();

// Both entry points must go through the one selector. A second copy of the
// recency query — the shape that hid the config dump for weeks — is the bug,
// not a style preference, so it is pinned here without needing a database.
describe("every restore-verify entry point uses the scoped selector", () => {
  const HERE = dirname(fileURLToPath(import.meta.url));
  const consumers: Array<{ label: string; file: string }> = [
    { label: "the scheduler", file: join(HERE, "..", "cron.ts") },
    { label: "the ops button job handler", file: join(HERE, "radiologyJobHandlers.ts") },
  ];

  for (const { label, file } of consumers) {
    test(`${label} resolves its artifact through backupArtifact`, () => {
      const src = readFileSync(file, "utf8");
      expect(src).toMatch(/latestVerifiableBackupArtifact/);
      expect(src).not.toMatch(/latestRealBackupArtifact/);
    });
  }
});

describe.skipIf(!dbAvailable)("the restore test picks a database-bearing artifact", () => {
  const marker = `vitest_artifact_${randomUUID().slice(0, 8)}`;
  const jobIds: number[] = [];
  const dir = mkdtempSync(join(tmpdir(), "backup-artifact-"));

  afterAll(async () => {
    rmSync(dir, { recursive: true, force: true });
    if (!dbAvailable || jobIds.length === 0) return;
    const { db } = await import("@workspace/db");
    const { backupJobsTable, backupJobLogsTable } = await import("@workspace/db/schema");
    await db.delete(backupJobLogsTable).where(inArray(backupJobLogsTable.jobId, jobIds));
    await db.delete(backupJobsTable).where(inArray(backupJobsTable.id, jobIds));
  }, 30_000);

  /** One backup job + one successful run whose artifact really exists on disk. */
  async function seedArtifact(backupType: string, ageMinutes: number) {
    const { db } = await import("@workspace/db");
    const { backupJobsTable, backupJobLogsTable } = await import("@workspace/db/schema");
    const file = join(dir, `${marker}_${backupType}_${ageMinutes}.sql.enc`);
    writeFileSync(file, "Salted__ciphertext");
    const completedAt = new Date(Date.now() - ageMinutes * 60_000);

    const [job] = await db
      .insert(backupJobsTable)
      .values({
        jobName: `${marker}_${backupType}_${ageMinutes}`,
        backupType,
        destinationType: "SYNOLOGY_NAS",
        destinationPath: dir,
        schedule: "MANUAL",
      })
      .returning({ id: backupJobsTable.id });
    jobIds.push(job.id);

    await db.insert(backupJobLogsTable).values({
      jobId: job.id,
      status: "success",
      startedAt: completedAt,
      completedAt,
      filePath: file,
    });
    return file;
  }

  test("a newer CONFIG dump does not displace an older database dump", async () => {
    const { latestVerifiableBackupArtifact } = await import("./backupArtifact");

    const dbDump = await seedArtifact("DB", 120);
    const configDump = await seedArtifact("CONFIG", 13);

    const artifact = await latestVerifiableBackupArtifact();
    expect(artifact, "the result must be one of the artifacts this test seeded").not.toBeNull();
    expect(artifact!.path).toBe(dbDump);
    expect(artifact!.backupType).toBe("DB");
    // The failure mode being fixed, stated plainly: recency alone chose this
    // file, and restoring it proved nothing about the patient record.
    expect(artifact!.path).not.toBe(configDump);
  }, 60_000);

  test("FULL counts as database-bearing and REPORTS does not", async () => {
    const { latestVerifiableBackupArtifact } = await import("./backupArtifact");

    const full = await seedArtifact("FULL", 60);
    const reports = await seedArtifact("REPORTS", 5);

    const artifact = await latestVerifiableBackupArtifact();
    expect(artifact?.path).toBe(full);
    expect(artifact?.backupType).toBe("FULL");
    expect(artifact?.path).not.toBe(reports);
  }, 60_000);

  test("a pruned database artifact walks back to an older database artifact", async () => {
    const { latestVerifiableBackupArtifact } = await import("./backupArtifact");

    const older = await seedArtifact("DB", 55);
    const newest = await seedArtifact("DB", 20);
    // Retention deletes the file and leaves the log row, which is exactly what
    // the walk-back exists for.
    rmSync(newest, { force: true });

    const artifact = await latestVerifiableBackupArtifact();
    expect(artifact?.path).toBe(older);
  }, 60_000);

  test("the source label names the file, or says that no artifact existed", async () => {
    const { describeBackupArtifactSource, RESTORE_VERIFIABLE_BACKUP_TYPES } =
      await import("./backupArtifact");

    expect(describeBackupArtifactSource(null)).toMatch(/NO stored backup artifact/i);
    expect(
      describeBackupArtifactSource({ path: "/x/nightly.sql.enc", loggedAt: null, backupType: "DB" }),
    ).toContain("/x/nightly.sql.enc");
    expect(RESTORE_VERIFIABLE_BACKUP_TYPES).toEqual(["DB", "FULL"]);
  });
});
