/**
 * Claim path for dicom_retry_queue — the overnight AI drain uses this
 * runner. A grep that scheduleRadiologyJobs exists cannot catch
 * FOR UPDATE SKIP LOCKED / due-at SQL that returns no rows.
 *
 * Uses a dedicated operation_type so we never claim live ai_shadow_pipeline
 * rows. Skipped when DATABASE_URL is unset.
 */
import { describe, expect, test, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { hasDatabaseUrl } from "../testSupport/apiTestApp";
import type { OvernightClaimWindow } from "./ai/overnightClaimWindow";

const dbAvailable = hasDatabaseUrl();

describe.skipIf(!dbAvailable)("radiology job claim (FOR UPDATE SKIP LOCKED)", () => {
  const marker = `vitest-claim-${randomUUID().slice(0, 8)}`;
  const op = `vitest_overnight_claim`;
  const ids: number[] = [];

  afterAll(async () => {
    if (!dbAvailable) return;
    const { db } = await import("@workspace/db");
    const { dicomRetryQueueTable } = await import("@workspace/db/schema");
    if (ids.length > 0) {
      const { inArray } = await import("drizzle-orm");
      await db.delete(dicomRetryQueueTable).where(inArray(dicomRetryQueueTable.id, ids));
    }
    await db.delete(dicomRetryQueueTable).where(eq(dicomRetryQueueTable.operationType, op));
  }, 30_000);

  test("claims a due pending row and runs the handler", async () => {
    const { db } = await import("@workspace/db");
    const { dicomRetryQueueTable } = await import("@workspace/db/schema");
    const { runRadiologyJobTick, countDueJobs } = await import("./radiologyJobs");

    const [row] = await db
      .insert(dicomRetryQueueTable)
      .values({
        operationType: op,
        entityType: "study",
        entityId: null,
        payload: { marker },
        idempotencyKey: `vitest:${marker}`,
        status: "pending",
        nextRetryAt: new Date(),
        maxRetries: 3,
      })
      .returning({ id: dicomRetryQueueTable.id });
    ids.push(row.id);

    expect(await countDueJobs(op)).toBeGreaterThanOrEqual(1);

    const result = await runRadiologyJobTick(
      {
        [op]: async () => ({ ok: true, detail: "vitest-claim-ok" }),
      },
      { maxJobs: 1, workerId: `vitest-${marker}` },
    );

    expect(result.ran).toEqual([
      expect.objectContaining({ id: row.id, operationType: op, outcome: "success" }),
    ]);

    const [after] = await db
      .select({ status: dicomRetryQueueTable.status })
      .from(dicomRetryQueueTable)
      .where(eq(dicomRetryQueueTable.id, row.id));
    expect(after.status).toBe("success");
  });

  test("concurrency 0 does not claim that type (peak hold)", async () => {
    const { db } = await import("@workspace/db");
    const { dicomRetryQueueTable } = await import("@workspace/db/schema");
    const { runRadiologyJobTick } = await import("./radiologyJobs");

    const [row] = await db
      .insert(dicomRetryQueueTable)
      .values({
        operationType: op,
        entityType: "study",
        entityId: null,
        payload: { marker: `${marker}-peak` },
        idempotencyKey: `vitest:${marker}-peak`,
        status: "pending",
        nextRetryAt: new Date(),
        maxRetries: 3,
      })
      .returning({ id: dicomRetryQueueTable.id });
    ids.push(row.id);

    const result = await runRadiologyJobTick(
      { [op]: async () => ({ ok: true }) },
      { maxJobs: 5, concurrencyByType: { [op]: 0 }, workerId: `vitest-${marker}-peak` },
    );
    expect(result.ran).toEqual([]);

    const [after] = await db
      .select({ status: dicomRetryQueueTable.status })
      .from(dicomRetryQueueTable)
      .where(eq(dicomRetryQueueTable.id, row.id));
    expect(after.status).toBe("pending");
  });

  test("overnight_ai claim skips superseded duplicates and prefers a fresh job", async () => {
    const { db } = await import("@workspace/db");
    const { dicomRetryQueueTable } = await import("@workspace/db/schema");
    const { runRadiologyJobTick } = await import("./radiologyJobs");
    const uid = `1.2.vitest.${marker}`;
    const old = await db.insert(dicomRetryQueueTable).values({
      operationType: op,
      entityType: "study",
      payload: { studyInstanceUid: uid, modality: "MR", marker: `${marker}-old` },
      idempotencyKey: `vitest:${marker}-dup-old`,
      status: "pending",
      retryCount: 2,
      nextRetryAt: new Date(),
      maxRetries: 5,
    }).returning({ id: dicomRetryQueueTable.id });
    const fresh = await db.insert(dicomRetryQueueTable).values({
      operationType: op,
      entityType: "study",
      payload: { studyInstanceUid: `${uid}.fresh`, modality: "MR", marker: `${marker}-fresh` },
      idempotencyKey: `vitest:${marker}-fresh`,
      status: "pending",
      retryCount: 0,
      nextRetryAt: new Date(),
      maxRetries: 5,
    }).returning({ id: dicomRetryQueueTable.id });
    ids.push(old[0].id, fresh[0].id);

    const result = await runRadiologyJobTick(
      { [op]: async () => ({ ok: true, detail: "fresh-ok" }) },
      {
        maxJobs: 1,
        claimStrategy: "overnight_ai",
        preferNewest: true,
        workerId: `vitest-${marker}-fresh`,
      },
    );
    expect(result.ran[0]?.id).toBe(fresh[0].id);
    const [oldAfter] = await db.select({ status: dicomRetryQueueTable.status }).from(dicomRetryQueueTable).where(eq(dicomRetryQueueTable.id, old[0].id));
    expect(oldAfter.status).toBe("pending");
  });

  test("explicit jobId canary claims that row even if a lower id is due", async () => {
    const { db } = await import("@workspace/db");
    const { dicomRetryQueueTable } = await import("@workspace/db/schema");
    const { runRadiologyJobTick } = await import("./radiologyJobs");
    const first = await db.insert(dicomRetryQueueTable).values({
      operationType: op,
      entityType: "study",
      payload: { marker: `${marker}-first` },
      idempotencyKey: `vitest:${marker}-first`,
      status: "pending",
      nextRetryAt: new Date(),
      maxRetries: 3,
    }).returning({ id: dicomRetryQueueTable.id });
    const target = await db.insert(dicomRetryQueueTable).values({
      operationType: op,
      entityType: "study",
      payload: { marker: `${marker}-target` },
      idempotencyKey: `vitest:${marker}-target`,
      status: "pending",
      nextRetryAt: new Date(),
      maxRetries: 3,
    }).returning({ id: dicomRetryQueueTable.id });
    ids.push(first[0].id, target[0].id);

    const result = await runRadiologyJobTick(
      { [op]: async () => ({ ok: true, detail: "canary-ok" }) },
      { maxJobs: 1, jobId: target[0].id, workerId: `vitest-${marker}-canary` },
    );
    expect(result.ran).toEqual([
      expect.objectContaining({ id: target[0].id, outcome: "success" }),
    ]);
    const [firstAfter] = await db.select({ status: dicomRetryQueueTable.status }).from(dicomRetryQueueTable).where(eq(dicomRetryQueueTable.id, first[0].id));
    expect(firstAfter.status).toBe("pending");
  });

  test("overnight AI canary tick claims one ai_shadow_pipeline job and leaves a terminal/retry state", async () => {
    const { db } = await import("@workspace/db");
    const { dicomRetryQueueTable } = await import("@workspace/db/schema");
    const { AI_SHADOW_PIPELINE_JOB } = await import("./ai/shadowPipeline");
    const { fireOvernightAiTick } = await import("../cron");
    const uid = `1.2.840.vitest.${marker}`;
    const [row] = await db.insert(dicomRetryQueueTable).values({
      operationType: AI_SHADOW_PIPELINE_JOB,
      entityType: "study",
      payload: { studyInstanceUid: uid, modality: "MR" },
      idempotencyKey: `ai:shadow:${uid}:vitest-canary`,
      status: "pending",
      nextRetryAt: new Date(),
      maxRetries: 5,
    }).returning({ id: dicomRetryQueueTable.id });
    ids.push(row.id);

    const result = await fireOvernightAiTick({ canary: true, jobId: row.id });
    expect(result.skipped).not.toBe("in_flight");
    expect(result.ran.length).toBe(1);
    expect(result.ran[0].id).toBe(row.id);

    const [after] = await db
      .select({ status: dicomRetryQueueTable.status, failureReason: dicomRetryQueueTable.failureReason })
      .from(dicomRetryQueueTable)
      .where(eq(dicomRetryQueueTable.id, row.id));
    expect(["retrying", "abandoned", "success"]).toContain(after.status);
    expect(after.status).not.toBe("pending");
    expect(after.status).not.toBe("running");
  }, 60_000);

  test("legacy hold: pre-cutover pending/retrying not claimed; post-cutover claimed; canary bypass; selective release; no delete", async () => {
    const { db } = await import("@workspace/db");
    const { dicomRetryQueueTable } = await import("@workspace/db/schema");
    const { runRadiologyJobTick } = await import("./radiologyJobs");
    const { sql, eq: eqCol } = await import("drizzle-orm");
    const holdOp = `vitest_legacy_hold_${marker.slice(-8)}`;
    const holdBefore = new Date("2026-08-21T10:00:00.000Z");
    const oldPending = await db.insert(dicomRetryQueueTable).values({
      operationType: holdOp,
      entityType: "study",
      payload: { marker: `${marker}-legacy-pending` },
      idempotencyKey: `vitest:${marker}-legacy-pending`,
      status: "pending",
      nextRetryAt: new Date(),
      maxRetries: 3,
      createdAt: new Date("2026-08-20T08:00:00.000Z"),
    }).returning({ id: dicomRetryQueueTable.id });
    const oldRetrying = await db.insert(dicomRetryQueueTable).values({
      operationType: holdOp,
      entityType: "study",
      payload: { marker: `${marker}-legacy-retrying` },
      idempotencyKey: `vitest:${marker}-legacy-retrying`,
      status: "retrying",
      retryCount: 1,
      nextRetryAt: new Date(),
      maxRetries: 5,
      createdAt: new Date("2026-08-20T09:00:00.000Z"),
    }).returning({ id: dicomRetryQueueTable.id });
    const fresh = await db.insert(dicomRetryQueueTable).values({
      operationType: holdOp,
      entityType: "study",
      payload: { marker: `${marker}-post-cutover` },
      idempotencyKey: `vitest:${marker}-post-cutover`,
      status: "pending",
      nextRetryAt: new Date(),
      maxRetries: 3,
      createdAt: new Date("2026-08-21T12:00:00.000Z"),
    }).returning({ id: dicomRetryQueueTable.id });
    ids.push(oldPending[0].id, oldRetrying[0].id, fresh[0].id);

    const hold: OvernightClaimWindow = {
      window: "all",
      ageFrom: null,
      holdBefore,
      releasedJobIds: [],
    };

    const blocked = await runRadiologyJobTick(
      { [holdOp]: async () => ({ ok: true }) },
      {
        maxJobs: 5,
        claimStrategy: "overnight_ai",
        claimWindow: hold,
        workerId: `vitest-${marker}-hold-block`,
      },
    );
    // Only post-cutover should run among the three.
    expect(blocked.ran.map((r) => r.id)).toEqual([fresh[0].id]);

    const [pendingStill] = await db
      .select({ status: dicomRetryQueueTable.status })
      .from(dicomRetryQueueTable)
      .where(eqCol(dicomRetryQueueTable.id, oldPending[0].id));
    const [retryingStill] = await db
      .select({ status: dicomRetryQueueTable.status })
      .from(dicomRetryQueueTable)
      .where(eqCol(dicomRetryQueueTable.id, oldRetrying[0].id));
    expect(pendingStill.status).toBe("pending");
    expect(retryingStill.status).toBe("retrying");

    // Explicit canary jobId bypasses hold.
    const canary = await runRadiologyJobTick(
      { [holdOp]: async () => ({ ok: true, detail: "canary-legacy" }) },
      {
        maxJobs: 1,
        jobId: oldPending[0].id,
        claimWindow: hold,
        workerId: `vitest-${marker}-hold-canary`,
      },
    );
    expect(canary.ran[0]?.id).toBe(oldPending[0].id);

    // Selective release: only allowlisted legacy retrying becomes claimable.
    const releasedHold: OvernightClaimWindow = {
      window: "all",
      ageFrom: null,
      holdBefore,
      releasedJobIds: [oldRetrying[0].id],
    };
    const afterRelease = await runRadiologyJobTick(
      { [holdOp]: async () => ({ ok: true }) },
      {
        maxJobs: 1,
        claimStrategy: "overnight_ai",
        claimWindow: releasedHold,
        workerId: `vitest-${marker}-hold-release`,
      },
    );
    expect(afterRelease.ran[0]?.id).toBe(oldRetrying[0].id);

    // No row deletion — all three ids still exist.
    const remaining = await db.execute(sql`
      SELECT count(*)::int AS n FROM dicom_retry_queue
      WHERE id IN (${oldPending[0].id}, ${oldRetrying[0].id}, ${fresh[0].id})
    `);
    const remainingRows = remaining as unknown as { rows?: Array<{ n: number }> } | Array<{ n: number }>;
    const n = Array.isArray(remainingRows)
      ? remainingRows[0]?.n
      : remainingRows.rows?.[0]?.n;
    expect(n).toBe(3);

    await db.delete(dicomRetryQueueTable).where(eqCol(dicomRetryQueueTable.operationType, holdOp));
  });

  // The Study age window used to be a batch-preview rule only. The claim SQL never
  // looked at it, so un-pausing overnight AI (or releasing the legacy backlog)
  // replayed every row the queue had ever accumulated — 2,472 of them across 225
  // studies on the 2026-11-26 production census. These prove the gate is in the
  // claim itself, in both directions, on real rows.
  test("study-age window is enforced at claim time, and window=all restores the old behaviour", async () => {
    const { db } = await import("@workspace/db");
    const { dicomRetryQueueTable } = await import("@workspace/db/schema");
    const { runRadiologyJobTick } = await import("./radiologyJobs");
    const { eq: eqCol } = await import("drizzle-orm");
    const winOp = `vitest_age_win_${marker.slice(-8)}`;
    const floor = new Date(Date.now() - 48 * 3600_000);

    const ancient = await db.insert(dicomRetryQueueTable).values({
      operationType: winOp,
      entityType: "study",
      payload: { marker: `${marker}-ancient` },
      idempotencyKey: `vitest:${marker}-ancient`,
      status: "pending",
      nextRetryAt: new Date(),
      maxRetries: 3,
      createdAt: new Date(Date.now() - 30 * 86400_000),
    }).returning({ id: dicomRetryQueueTable.id });
    const recent = await db.insert(dicomRetryQueueTable).values({
      operationType: winOp,
      entityType: "study",
      payload: { marker: `${marker}-recent` },
      idempotencyKey: `vitest:${marker}-recent`,
      status: "pending",
      nextRetryAt: new Date(),
      maxRetries: 3,
      createdAt: new Date(),
    }).returning({ id: dicomRetryQueueTable.id });
    const ancientReleased = await db.insert(dicomRetryQueueTable).values({
      operationType: winOp,
      entityType: "study",
      payload: { marker: `${marker}-ancient-released` },
      idempotencyKey: `vitest:${marker}-ancient-released`,
      status: "pending",
      nextRetryAt: new Date(),
      maxRetries: 3,
      createdAt: new Date(Date.now() - 30 * 86400_000),
    }).returning({ id: dicomRetryQueueTable.id });
    ids.push(ancient[0].id, recent[0].id, ancientReleased[0].id);

    const last48h: OvernightClaimWindow = {
      window: "last_48h",
      ageFrom: floor,
      holdBefore: null,
      releasedJobIds: [ancientReleased[0].id],
    };
    const ran = await runRadiologyJobTick(
      { [winOp]: async () => ({ ok: true }) },
      {
        maxJobs: 5,
        claimStrategy: "overnight_ai",
        claimWindow: last48h,
        workerId: `vitest-${marker}-window-gate`,
      },
    );
    const ranIds = ran.ran.map((r) => r.id).sort((a, b) => a - b);
    // the allowlisted old row is claimable, the recent row is, the plain old row is not
    expect(ranIds).toEqual([recent[0].id, ancientReleased[0].id].sort((a, b) => a - b));
    expect(ranIds).not.toContain(ancient[0].id);

    const [stillPending] = await db
      .select({ status: dicomRetryQueueTable.status })
      .from(dicomRetryQueueTable)
      .where(eqCol(dicomRetryQueueTable.id, ancient[0].id));
    expect(stillPending.status).toBe("pending");

    // Same rows, window off: the excluded row becomes claimable again, which is
    // what makes the assertion above a gate rather than an accident of ordering.
    const noWindow: OvernightClaimWindow = {
      window: "all",
      ageFrom: null,
      holdBefore: null,
      releasedJobIds: [],
    };
    const unblocked = await runRadiologyJobTick(
      { [winOp]: async () => ({ ok: true }) },
      {
        maxJobs: 5,
        claimStrategy: "overnight_ai",
        claimWindow: noWindow,
        workerId: `vitest-${marker}-window-off`,
      },
    );
    expect(unblocked.ran.map((r) => r.id)).toContain(ancient[0].id);

    await db.delete(dicomRetryQueueTable).where(eqCol(dicomRetryQueueTable.operationType, winOp));
  });

  test("the read-only peek shows the same window the claim enforces", async () => {
    const { db } = await import("@workspace/db");
    const { dicomRetryQueueTable } = await import("@workspace/db/schema");
    const { peekOvernightAiClaim } = await import("./radiologyJobs");
    const { inArray } = await import("drizzle-orm");
    // peek is hard-scoped to ai_shadow_pipeline, so this row has to be that type.
    // It is created 6 h ago: old enough for a last_48h floor of 1 h to refuse it, yet
    // still inside the peek's first candidate tier (retry_count 0 and under 48 h), and
    // inserted last so preferNewest answers with it. An "oldest row in the table"
    // premise was the old version of this test and it is wrong twice over — the peek
    // orders by tier then id, and every suite shares this table.
    const outOfWindow = await db.insert(dicomRetryQueueTable).values({
      operationType: "ai_shadow_pipeline",
      entityType: "study",
      payload: { marker: `${marker}-peek-out-of-window`, modality: "MR" },
      idempotencyKey: `vitest:${marker}-peek-out-of-window`,
      status: "pending",
      nextRetryAt: new Date(Date.now() - 60_000),
      maxRetries: 3,
      createdAt: new Date(Date.now() - 6 * 3600_000),
    }).returning({ id: dicomRetryQueueTable.id });
    ids.push(outOfWindow[0].id);
    const floor = new Date(Date.now() - 3600_000);
    const window: OvernightClaimWindow = {
      window: "last_48h",
      ageFrom: floor,
      holdBefore: null,
      releasedJobIds: [],
    };

    // Non-vacuous first: without a gate the peek does reach this very row, so a refusal
    // below is the door and not an unrelated clause.
    const unfiltered = await peekOvernightAiClaim({ preferNewest: true });
    expect(unfiltered?.id, "the peek did not answer with the row this test inserted").toBe(
      outOfWindow[0].id,
    );

    const gated = await peekOvernightAiClaim({ preferNewest: true, claimWindow: window });
    expect(gated?.id, "the peek returned the row the age window refuses").not.toBe(outOfWindow[0].id);
    if (gated) expect(new Date(String(gated.createdAt)).getTime()).toBeGreaterThanOrEqual(floor.getTime());

    // The allowlist is the door's own release lever. A peek that interpolated no gate SQL
    // at all could not put the row back on the strength of an id list, so this leg is what
    // fails if buildOvernightClaimSql is dropped from the peek.
    const released = await peekOvernightAiClaim({
      preferNewest: true,
      claimWindow: { ...window, releasedJobIds: [outOfWindow[0].id] },
    });
    expect(released?.id).toBe(outOfWindow[0].id);

    await db.delete(dicomRetryQueueTable).where(inArray(dicomRetryQueueTable.id, [outOfWindow[0].id]));
  });

  // 2026-11-23 production incident: one admin click enqueued a restore
  // verification that legitimately runs ~33 min. The 10 min blanket reclaim did
  // not know that, so every tick requeued the still-working row, and because the
  // requeue path never consumes the retry budget the row stayed claimable
  // indefinitely — ten concurrent restores, 7.1 GB of throwaway databases and
  // 11 GB of decrypted dumps. The fixes are the heartbeat (a live attempt keeps
  // its lock stamp fresh, so "stale" means silent, not slow) and the ownership
  // check on write-back (an attempt that lost the row cannot restamp it).
  test("a live handler keeps refreshing its lock, so reclaim never starts a second copy of it", async () => {
    const { db } = await import("@workspace/db");
    const { dicomRetryQueueTable } = await import("@workspace/db/schema");
    const { runRadiologyJobTick, requeueStaleRunningJobs } = await import("./radiologyJobs");

    const [row] = await db.insert(dicomRetryQueueTable).values({
      operationType: op,
      entityType: "study",
      entityId: null,
      payload: { marker: `${marker}-heartbeat` },
      idempotencyKey: `vitest:${marker}-heartbeat`,
      status: "pending",
      nextRetryAt: new Date(),
      maxRetries: 3,
    }).returning({ id: dicomRetryQueueTable.id });
    ids.push(row.id);

    let requeuedWhileLive = 0;
    let lockStamps = 0;
    const tick = runRadiologyJobTick(
      {
        [op]: async () => {
          for (let i = 0; i < 4; i++) {
            await new Promise((r) => setTimeout(r, 120));
            const [live] = await db
              .select({ lockedAt: dicomRetryQueueTable.lockedAt })
              .from(dicomRetryQueueTable)
              .where(eq(dicomRetryQueueTable.id, row.id));
            if (live?.lockedAt) lockStamps++;
            // What the NEXT minute's tick would have done to this row, summed:
            // once a reclaim fires the row leaves `running`, so only the count
            // of requeues proves the attempt stayed unclaimed.
            requeuedWhileLive += await requeueStaleRunningJobs([op], { staleMs: 300 });
          }
          return { ok: true, detail: "vitest-heartbeat-ok" };
        },
      },
      { maxJobs: 1, jobId: row.id, workerId: `vitest-${marker}-heartbeat`, heartbeatMs: 60 },
    );

    const result = await tick;
    // Stale window 300 ms, handler 480 ms long: with no heartbeat this is the
    // requeue-into-duplication path that fired in production, so it must be 0.
    expect(requeuedWhileLive).toBe(0);
    expect(lockStamps).toBe(4);
    expect(result.ran).toEqual([
      expect.objectContaining({ id: row.id, operationType: op, outcome: "success" }),
    ]);

    const [after] = await db
      .select({ status: dicomRetryQueueTable.status, lockedBy: dicomRetryQueueTable.lockedBy })
      .from(dicomRetryQueueTable)
      .where(eq(dicomRetryQueueTable.id, row.id));
    expect(after.status).toBe("success");
    expect(after.lockedBy).toBeNull();
  }, 60_000);

  test("an attempt whose row was taken over writes nothing back", async () => {
    const { db } = await import("@workspace/db");
    const { dicomRetryQueueTable } = await import("@workspace/db/schema");
    const { runRadiologyJobTick } = await import("./radiologyJobs");

    const [row] = await db.insert(dicomRetryQueueTable).values({
      operationType: op,
      entityType: "study",
      entityId: null,
      payload: { marker: `${marker}-takeover` },
      idempotencyKey: `vitest:${marker}-takeover`,
      status: "pending",
      nextRetryAt: new Date(),
      maxRetries: 1,
    }).returning({ id: dicomRetryQueueTable.id });
    ids.push(row.id);

    const result = await runRadiologyJobTick(
      {
        [op]: async () => {
          // Simulate the reclaim + re-claim that the stale window performs on a
          // slow job: the row now belongs to someone else and is not running.
          await db
            .update(dicomRetryQueueTable)
            .set({ status: "retrying", lockedBy: `vitest-other-${marker}`, lockedAt: new Date() })
            .where(eq(dicomRetryQueueTable.id, row.id));
          return { ok: true, detail: "late attempt" };
        },
      },
      { maxJobs: 1, jobId: row.id, workerId: `vitest-${marker}-takeover` },
    );

    expect(result.ran).toEqual([
      expect.objectContaining({ id: row.id, operationType: op, outcome: "stale_attempt" }),
    ]);

    const [after] = await db
      .select({
        status: dicomRetryQueueTable.status,
        lockedBy: dicomRetryQueueTable.lockedBy,
        retryCount: dicomRetryQueueTable.retryCount,
      })
      .from(dicomRetryQueueTable)
      .where(eq(dicomRetryQueueTable.id, row.id));
    // The new owner's claim is untouched: before these guards the late attempt
    // overwrote it with "success" and cleared the lock.
    expect(after.status).toBe("retrying");
    expect(after.lockedBy).toBe(`vitest-other-${marker}`);
    expect(after.retryCount).toBe(0);
  }, 60_000);

  test("the beat stops at the type's own window, so a wedged handler stays reclaimable", async () => {
    const { db } = await import("@workspace/db");
    const { dicomRetryQueueTable } = await import("@workspace/db/schema");
    const { runRadiologyJobTick, requeueStaleRunningJobs } = await import("./radiologyJobs");

    // Own operation type: this test counts requeues globally, so no other
    // running row may be visible to the reclaim pass.
    const wedgedOp = `${op}_wedged_${marker}`;
    const [row] = await db.insert(dicomRetryQueueTable).values({
      operationType: wedgedOp,
      entityType: "study",
      entityId: null,
      payload: { marker: `${marker}-wedged` },
      idempotencyKey: `vitest:${marker}-wedged`,
      status: "pending",
      nextRetryAt: new Date(),
      maxRetries: 3,
    }).returning({ id: dicomRetryQueueTable.id });
    ids.push(row.id);

    let requeues = 0;
    const result = await runRadiologyJobTick(
      {
        [wedgedOp]: async () => {
          // ~1200 ms of work against a 300 ms window: the beat protects the row
          // until 300 ms, then freezes, so from ~600 ms the reclaim sees silence.
          for (let i = 0; i < 12; i++) {
            await new Promise((r) => setTimeout(r, 100));
            requeues += await requeueStaleRunningJobs([wedgedOp], { staleMs: 300 });
          }
          return { ok: true, detail: "vitest-wedged" };
        },
      },
      {
        maxJobs: 1,
        jobId: row.id,
        workerId: `vitest-${marker}-wedged`,
        heartbeatMs: 50,
        staleMs: 300,
      },
    );

    expect(requeues).toBe(1);
    expect(result.ran).toEqual([
      expect.objectContaining({ id: row.id, operationType: wedgedOp, outcome: "stale_attempt" }),
    ]);

    const [after] = await db
      .select({
        status: dicomRetryQueueTable.status,
        lockedBy: dicomRetryQueueTable.lockedBy,
        retryCount: dicomRetryQueueTable.retryCount,
      })
      .from(dicomRetryQueueTable)
      .where(eq(dicomRetryQueueTable.id, row.id));
    // The reclaim's own state survives: the late attempt cannot re-stamp it.
    expect(after.status).toBe("retrying");
    expect(after.lockedBy).toBeNull();
    expect(after.retryCount).toBe(0);
  }, 60_000);
});
