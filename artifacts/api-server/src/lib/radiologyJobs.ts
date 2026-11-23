/**
 * radiologyJobs.ts — Ticket BEND-1 Phase 3: durable job execution.
 *
 * Reuses the EXISTING dicom_retry_queue table (it already had operation_type,
 * retry_count, max_retries, next_retry_at and a status vocabulary — but no
 * worker ever drained it). BEND-1 adds payload/idempotency/lock columns and
 * this runner:
 *
 *   enqueue (idempotent) → claim (FOR UPDATE SKIP LOCKED, → running)
 *   → handler → success | bounded retry with backoff | abandoned (dead-letter)
 *
 * Restart safety: a worker that dies leaves its job "running"; the next tick
 * requeues stale running jobs. Handlers are idempotent and re-check their
 * subject's state before any EXTERNAL send, so a requeue never double-sends.
 * The runner claims ONLY operation types it has handlers for — it never
 * touches the pre-existing manual DICOM retry entries.
 */

import { db } from "@workspace/db";
import { dicomRetryQueueTable } from "@workspace/db/schema";
import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import {
  CLAIMABLE_STATUSES, decideFailure, decideDeadLetterRetry, isStaleRunning,
  resolveStaleRunningMs, DEFAULT_STALE_RUNNING_MS,
  type RadiologyJobStatus,
} from "./radiologyJobRules";

export interface RadiologyJobRow {
  id: number;
  operationType: string;
  entityType: string;
  entityId: number | null;
  payload: unknown;
  retryCount: number;
  maxRetries: number;
  status: string;
  idempotencyKey: string | null;
}

export type RadiologyJobHandler = (job: RadiologyJobRow) => Promise<{ ok: boolean; detail?: string }>;

export type RadiologyClaimStrategy = "fifo" | "overnight_ai";

export interface RadiologyTickOpts {
  workerId?: string;
  maxJobs?: number;
  concurrencyByType?: Record<string, number>;
  /** fifo = oldest id (legacy). overnight_ai = skip superseded duplicates, prefer fresh 48h jobs. */
  claimStrategy?: RadiologyClaimStrategy;
  /** Claim this row only (canary). Must still be pending/retrying. */
  jobId?: number;
  /** Canary: prefer newest eligible job. Ignored when jobId is set. */
  preferNewest?: boolean;
  /**
   * When set (and jobId is not), overnight_ai claims only jobs with
   * created_at >= holdBefore OR id in releasedJobIds. Explicit jobId bypasses.
   */
  legacyHold?: { holdBefore: string; releasedJobIds: number[] } | null;
  /** Per-operation-type stale windows for the reclaim pass (see DEFAULT_STALE_RUNNING_MS). */
  staleMsByType?: Record<string, number>;
  /** Fallback stale window for types not listed in staleMsByType. */
  staleMs?: number;
  /** How often a live handler refreshes its lock stamp. Tests shorten it. */
  heartbeatMs?: number;
}

/** Idempotent enqueue: the same idempotency key never creates a second job.
 *  Returns the job id (existing or new). */
export async function enqueueRadiologyJob(args: {
  operationType: string;
  entityType: string;
  entityId?: number | null;
  payload?: unknown;
  idempotencyKey: string;
  maxRetries?: number;
}): Promise<{ id: number; created: boolean }> {
  const inserted = await db
    .insert(dicomRetryQueueTable)
    .values({
      operationType: args.operationType,
      entityType: args.entityType,
      entityId: args.entityId ?? null,
      payload: args.payload ?? null,
      idempotencyKey: args.idempotencyKey,
      maxRetries: args.maxRetries ?? 5,
      status: "pending",
      nextRetryAt: new Date(),
    })
    .onConflictDoNothing({ target: dicomRetryQueueTable.idempotencyKey })
    .returning({ id: dicomRetryQueueTable.id });
  if (inserted.length > 0) return { id: inserted[0].id, created: true };
  const [existing] = await db
    .select({ id: dicomRetryQueueTable.id })
    .from(dicomRetryQueueTable)
    .where(eq(dicomRetryQueueTable.idempotencyKey, args.idempotencyKey))
    .limit(1);
  return { id: existing?.id ?? -1, created: false };
}

/** Requeue running jobs whose lock went stale (worker died/restarted).
 *  A live handler refreshes its lock stamp (startJobHeartbeat), so a long job
 *  is never reclaimed merely for taking a long time; `staleMsByType` only
 *  widens the window for types that may legitimately go quiet. */
export async function requeueStaleRunningJobs(
  handledTypes: string[],
  opts: { staleMsByType?: Record<string, number>; staleMs?: number } = {},
): Promise<number> {
  const now = new Date();
  const byType = opts.staleMsByType ?? {};
  const fallback = opts.staleMs ?? DEFAULT_STALE_RUNNING_MS;
  const rows = await db
    .select({
      id: dicomRetryQueueTable.id,
      lockedAt: dicomRetryQueueTable.lockedAt,
      status: dicomRetryQueueTable.status,
      operationType: dicomRetryQueueTable.operationType,
    })
    .from(dicomRetryQueueTable)
    .where(and(eq(dicomRetryQueueTable.status, "running"), inArray(dicomRetryQueueTable.operationType, handledTypes)));
  const stale = rows.filter((r) =>
    isStaleRunning({
      status: r.status as RadiologyJobStatus,
      lockedAt: r.lockedAt,
      now,
      staleMs: resolveStaleRunningMs(r.operationType, byType, fallback),
    }));
  if (stale.length === 0) return 0;
  await db
    .update(dicomRetryQueueTable)
    .set({ status: "retrying", lockedBy: null, lockedAt: null, nextRetryAt: now, updatedAt: now })
    .where(inArray(dicomRetryQueueTable.id, stale.map((r) => r.id)));
  return stale.length;
}

function executeRows<T>(res: unknown): T[] {
  const withRows = res as { rows?: T[] };
  if (Array.isArray(withRows.rows)) return withRows.rows;
  return Array.isArray(res) ? (res as T[]) : [];
}

/** Claim the next due job of the handled types — FOR UPDATE SKIP LOCKED so
 *  concurrent workers/restarts never claim the same row twice. */
async function claimNextJob(
  workerId: string,
  handledTypes: string[],
  opts: Pick<RadiologyTickOpts, "claimStrategy" | "jobId" | "preferNewest" | "legacyHold"> = {},
): Promise<RadiologyJobRow | null> {
  if (handledTypes.length === 0) return null;
  return db.transaction(async (tx) => {
    let claimedId: number | null = null;
    if (opts.jobId != null) {
      const res = await tx.execute(sql`
        SELECT id FROM dicom_retry_queue
        WHERE id = ${opts.jobId}
          AND status IN ('pending', 'retrying')
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      `);
      claimedId = executeRows<{ id: number }>(res)[0]?.id ?? null;
    } else if (opts.claimStrategy === "overnight_ai") {
      const newest = opts.preferNewest === true;
      const hold = opts.legacyHold ?? null;
      const legacyHoldSql = hold
        ? (() => {
            const holdBefore = new Date(hold.holdBefore);
            const released = hold.releasedJobIds;
            const releasedSql =
              released.length === 0
                ? sql`false`
                : sql`q.id IN (${sql.join(
                    released.map((id) => sql`${id}`),
                    sql`, `,
                  )})`;
            return sql`AND (q.created_at >= ${holdBefore} OR (${releasedSql}))`;
          })()
        : sql``;
      const res = await tx.execute(sql`
        SELECT q.id FROM dicom_retry_queue q
        WHERE q.status IN ('pending', 'retrying')
          AND q.operation_type IN (${sql.join(handledTypes.map((t) => sql`${t}`), sql`, `)})
          AND (q.next_retry_at IS NULL OR q.next_retry_at <= NOW())
          ${legacyHoldSql}
          AND (
            q.payload->>'studyInstanceUid' IS NULL
            OR NOT EXISTS (
              SELECT 1 FROM dicom_retry_queue n
              WHERE n.operation_type = q.operation_type
                AND n.status IN ('pending', 'retrying', 'running')
                AND n.payload->>'studyInstanceUid' = q.payload->>'studyInstanceUid'
                AND n.id > q.id
            )
          )
        ORDER BY
          CASE
            WHEN q.retry_count = 0 AND q.created_at > NOW() - INTERVAL '48 hours' THEN 0
            WHEN q.retry_count = 0 THEN 1
            ELSE 2
          END,
          CASE WHEN ${newest} THEN q.id END DESC NULLS LAST,
          q.id ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      `);
      claimedId = executeRows<{ id: number }>(res)[0]?.id ?? null;
    } else {
      const [picked] = await tx
        .select({ id: dicomRetryQueueTable.id })
        .from(dicomRetryQueueTable)
        .where(and(
          inArray(dicomRetryQueueTable.status, [...CLAIMABLE_STATUSES]),
          inArray(dicomRetryQueueTable.operationType, handledTypes),
          or(isNull(dicomRetryQueueTable.nextRetryAt), lte(dicomRetryQueueTable.nextRetryAt, new Date())),
        ))
        .orderBy(asc(dicomRetryQueueTable.id))
        .limit(1)
        .for("update", { skipLocked: true });
      claimedId = picked?.id ?? null;
    }
    if (claimedId == null) return null;
    const [row] = await tx.select().from(dicomRetryQueueTable).where(eq(dicomRetryQueueTable.id, claimedId)).limit(1);
    if (!row) return null;
    const now = new Date();
    await tx
      .update(dicomRetryQueueTable)
      .set({
        status: "running",
        lockedBy: workerId,
        lockedAt: now,
        startedAt: row.startedAt ?? now,
        lastAttemptedAt: now,
        updatedAt: now,
      })
      .where(eq(dicomRetryQueueTable.id, row.id));
    return {
      id: row.id,
      operationType: row.operationType,
      entityType: row.entityType,
      entityId: row.entityId,
      payload: row.payload,
      retryCount: row.retryCount,
      maxRetries: row.maxRetries,
      status: "running",
      idempotencyKey: row.idempotencyKey,
    };
  });
}

/** Keep a claimed row's lock stamp fresh while its handler runs.
 *
 *  The stale-reclaim pass decides whether a worker is dead by looking at how
 *  long `locked_at` has gone unrefreshed. Without a heartbeat that window is
 *  effectively a maximum RUNTIME, and reclaiming a row whose attempt is still
 *  executing starts a second copy of the same work — while the requeue path
 *  never consumes the retry budget, so nothing bounds how many copies appear.
 *  Measured on the NAS 2026-11-23: one restore-verification click (a ~33 min
 *  job) was requeued every 10 min and became ten concurrent restores.
 *
 *  Scoped to this worker's own RUNNING row, so a claim that has already been
 *  taken over is never re-locked by the attempt that lost it.
 *
 *  `maxAgeMs` bounds the lease: past that age the beat stops, so a handler wedged
 *  inside a process that is still alive becomes reclaimable again instead of
 *  holding its row until restart. Callers pass the type's own stale window,
 *  which is the ceiling that already applied before the heartbeat existed. */
function startJobHeartbeat(
  id: number,
  workerId: string,
  intervalMs: number,
  maxAgeMs: number,
): () => void {
  const deadline = Date.now() + maxAgeMs;
  const timer = setInterval(() => {
    if (Date.now() >= deadline) {
      stop();
      return;
    }
    void (async () => {
      try {
        await db
          .update(dicomRetryQueueTable)
          .set({ lockedAt: new Date() })
          .where(and(
            eq(dicomRetryQueueTable.id, id),
            eq(dicomRetryQueueTable.lockedBy, workerId),
            eq(dicomRetryQueueTable.status, "running"),
          ));
      } catch {
        // A missed beat only shortens how long the next reclaim waits to notice;
        // it must never fault the job that is busy working.
      }
    })();
  }, intervalMs);
  timer.unref?.();
  const stop = () => clearInterval(timer);
  return stop;
}

/** Write the terminal SUCCESS state, but only if this worker still owns the
 *  row. Returns false when the row had already been requeued or completed by
 *  another attempt — an attempt that finished late must not re-stamp a row it
 *  no longer holds. */
async function completeJob(id: number, workerId: string, detail?: string): Promise<boolean> {
  const now = new Date();
  const updated = await db
    .update(dicomRetryQueueTable)
    .set({
      status: "success", completedAt: now, resolvedAt: now,
      lockedBy: null, lockedAt: null, updatedAt: now,
      ...(detail ? { errorDetailsJson: null, failureReason: detail.slice(0, 500) } : {}),
    })
    .where(and(
      eq(dicomRetryQueueTable.id, id),
      eq(dicomRetryQueueTable.lockedBy, workerId),
      eq(dicomRetryQueueTable.status, "running"),
    ))
    .returning({ id: dicomRetryQueueTable.id });
  return updated.length > 0;
}

/** Write the failure decision, but only if this worker still owns the row.
 *  `job.retryCount` is the count read at claim time; a late attempt therefore
 *  cannot reset a row another attempt already advanced or terminated. */
async function failJob(
  job: RadiologyJobRow,
  workerId: string,
  error: string,
): Promise<{ status: RadiologyJobStatus; wrote: boolean }> {
  const now = new Date();
  const next = decideFailure({ retryCount: job.retryCount, maxRetries: job.maxRetries, now, error });
  const updated = await db
    .update(dicomRetryQueueTable)
    .set({
      status: next.status,
      retryCount: next.retryCount,
      nextRetryAt: next.nextRetryAt,
      failureReason: error.slice(0, 500),
      lockedBy: null, lockedAt: null, updatedAt: now,
    })
    .where(and(
      eq(dicomRetryQueueTable.id, job.id),
      eq(dicomRetryQueueTable.lockedBy, workerId),
      eq(dicomRetryQueueTable.status, "running"),
    ))
    .returning({ id: dicomRetryQueueTable.id });
  return { status: next.status, wrote: updated.length > 0 };
}

/** One worker tick: requeue stale claims, then run up to maxJobs due jobs.
 *  Returns what happened (used by cron, the ops tick endpoint and tests).
 *
 *  concurrencyByType: optional per-operationType ceiling on concurrently RUNNING
 *  jobs (e.g. ai_shadow_pipeline → 1). When the ceiling is already hit, that
 *  type is skipped for this tick so a failed/completed job releases the slot
 *  and the next study can start on a later tick — never blocks other job types.
 */
export async function runRadiologyJobTick(
  handlers: Record<string, RadiologyJobHandler>,
  opts: RadiologyTickOpts = {},
): Promise<{ requeuedStale: number; ran: Array<{ id: number; operationType: string; outcome: string }> }> {
  const handledTypes = Object.keys(handlers);
  if (handledTypes.length === 0) return { requeuedStale: 0, ran: [] };
  const workerId = opts.workerId ?? `api-${process.pid}`;
  const requeuedStale = await requeueStaleRunningJobs(handledTypes, {
    staleMsByType: opts.staleMsByType,
    staleMs: opts.staleMs,
  });
  const ran: Array<{ id: number; operationType: string; outcome: string }> = [];
  const maxJobs = opts.maxJobs ?? 5;
  const concurrencyByType = opts.concurrencyByType ?? {};
  const claimOpts = {
    claimStrategy: opts.claimStrategy,
    jobId: opts.jobId,
    preferNewest: opts.preferNewest,
    legacyHold: opts.jobId != null ? null : opts.legacyHold ?? null,
  };

  // Pre-compute which types are at capacity so we don't claim them.
  const blockedTypes = new Set<string>();
  for (const [op, limit] of Object.entries(concurrencyByType)) {
    if (limit <= 0) { blockedTypes.add(op); continue; }
    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(dicomRetryQueueTable)
      .where(and(
        eq(dicomRetryQueueTable.operationType, op),
        eq(dicomRetryQueueTable.status, "running"),
      ));
    if ((row?.count ?? 0) >= limit) blockedTypes.add(op);
  }

  const claimableTypes = handledTypes.filter((t) => !blockedTypes.has(t));
  if (claimableTypes.length === 0) return { requeuedStale, ran };

  for (let i = 0; i < maxJobs; i++) {
    // Re-check AI concurrency mid-tick so we never start two shadow jobs in one loop.
    const stillClaimable = claimableTypes.filter((t) => {
      const lim = concurrencyByType[t];
      if (lim == null) return true;
      const startedThisTick = ran.filter((r) => r.operationType === t).length;
      return startedThisTick < lim;
    });
    if (stillClaimable.length === 0) break;

    const job = await claimNextJob(workerId, stillClaimable, claimOpts);
    if (!job) break;
    // Explicit canary id is single-shot.
    if (opts.jobId != null) claimOpts.jobId = undefined;

    // If this op has a concurrency ceiling and we somehow claimed past it, abandon claim.
    const lim = concurrencyByType[job.operationType];
    if (lim != null) {
      const [row] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(dicomRetryQueueTable)
        .where(and(
          eq(dicomRetryQueueTable.operationType, job.operationType),
          eq(dicomRetryQueueTable.status, "running"),
        ));
      // count includes the job we just claimed
      if ((row?.count ?? 1) > lim) {
        await db
          .update(dicomRetryQueueTable)
          .set({
            status: "pending",
            lockedBy: null,
            lockedAt: null,
            nextRetryAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(dicomRetryQueueTable.id, job.id));
        break;
      }
    }

    try {
      const staleWindowMs = resolveStaleRunningMs(
        job.operationType,
        opts.staleMsByType ?? {},
        opts.staleMs ?? DEFAULT_STALE_RUNNING_MS,
      );
      const stopHeartbeat = startJobHeartbeat(
        job.id,
        workerId,
        opts.heartbeatMs ?? 60_000,
        staleWindowMs,
      );
      try {
        const result = await handlers[job.operationType](job);
        if (result.ok) {
          const wrote = await completeJob(job.id, workerId, result.detail);
          ran.push({ id: job.id, operationType: job.operationType, outcome: wrote ? "success" : "stale_attempt" });
        } else {
          const failed = await failJob(job, workerId, result.detail ?? "handler reported failure");
          ran.push({
            id: job.id,
            operationType: job.operationType,
            outcome: failed.wrote ? failed.status : "stale_attempt",
          });
        }
      } finally {
        stopHeartbeat();
      }
    } catch (err) {
      const failed = await failJob(job, workerId, err instanceof Error ? err.message : String(err));
      ran.push({ id: job.id, operationType: job.operationType, outcome: failed.wrote ? failed.status : "stale_attempt" });
    }
  }
  return { requeuedStale, ran };
}

/** Dead-letter visibility (abandoned = retries exhausted). */
export async function listDeadLetterJobs(handledTypes?: string[]): Promise<Array<Record<string, unknown>>> {
  const rows = await db
    .select()
    .from(dicomRetryQueueTable)
    .where(and(
      eq(dicomRetryQueueTable.status, "abandoned"),
      ...(handledTypes ? [inArray(dicomRetryQueueTable.operationType, handledTypes)] : []),
    ))
    .orderBy(asc(dicomRetryQueueTable.id));
  return rows.map((r) => ({
    id: r.id, operationType: r.operationType, entityType: r.entityType, entityId: r.entityId,
    retryCount: r.retryCount, maxRetries: r.maxRetries, failureReason: r.failureReason,
    createdAt: r.createdAt, lastAttemptedAt: r.lastAttemptedAt,
  }));
}

/** Repair action: make a dead/failed job retryable again (due immediately). */
export async function markJobRetryable(id: number): Promise<boolean> {
  const [row] = await db.select({ status: dicomRetryQueueTable.status }).from(dicomRetryQueueTable).where(eq(dicomRetryQueueTable.id, id));
  if (!row) return false;
  const next = decideDeadLetterRetry(row.status as RadiologyJobStatus, new Date());
  if (!next) return false;
  await db
    .update(dicomRetryQueueTable)
    .set({ status: next.status, nextRetryAt: next.nextRetryAt, retryCount: 0, updatedAt: new Date() })
    .where(eq(dicomRetryQueueTable.id, id));
  return true;
}

/** Count claimable (pending/retrying and due) jobs of one operation type. */
export async function countDueJobs(operationType: string, now = new Date()): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(dicomRetryQueueTable)
    .where(and(
      eq(dicomRetryQueueTable.operationType, operationType),
      inArray(dicomRetryQueueTable.status, [...CLAIMABLE_STATUSES]),
      or(isNull(dicomRetryQueueTable.nextRetryAt), lte(dicomRetryQueueTable.nextRetryAt, now)),
    ));
  return row?.count ?? 0;
}

/** Backlog counts for the ops health endpoint. */
export async function jobBacklogCounts(handledTypes: string[]): Promise<{ pending: number; running: number; deadLetter: number }> {
  const rows = await db
    .select({ status: dicomRetryQueueTable.status, count: sql<number>`count(*)::int` })
    .from(dicomRetryQueueTable)
    .where(inArray(dicomRetryQueueTable.operationType, handledTypes))
    .groupBy(dicomRetryQueueTable.status);
  const get = (s: string) => rows.find((r) => r.status === s)?.count ?? 0;
  return { pending: get("pending") + get("retrying"), running: get("running"), deadLetter: get("abandoned") };
}

export async function getRadiologyJobById(id: number): Promise<{
  id: number;
  operationType: string;
  status: string;
  retryCount: number;
  failureReason: string | null;
  payload: unknown;
  idempotencyKey: string | null;
  nextRetryAt: Date | null;
} | null> {
  const [row] = await db
    .select({
      id: dicomRetryQueueTable.id,
      operationType: dicomRetryQueueTable.operationType,
      status: dicomRetryQueueTable.status,
      retryCount: dicomRetryQueueTable.retryCount,
      failureReason: dicomRetryQueueTable.failureReason,
      payload: dicomRetryQueueTable.payload,
      idempotencyKey: dicomRetryQueueTable.idempotencyKey,
      nextRetryAt: dicomRetryQueueTable.nextRetryAt,
    })
    .from(dicomRetryQueueTable)
    .where(eq(dicomRetryQueueTable.id, id))
    .limit(1);
  return row ?? null;
}

/** Read-only preview of which overnight AI row the next claim would take. Does not lock. */
export async function peekOvernightAiClaim(opts: {
  preferNewest?: boolean;
  jobId?: number;
  legacyHold?: { holdBefore: string; releasedJobIds: number[] } | null;
} = {}): Promise<{
  id: number;
  status: string;
  retryCount: number;
  modality: string | null;
  studyInstanceUid: string | null;
  idempotencyKey: string | null;
  createdAt: Date | null;
} | null> {
  if (opts.jobId != null) {
    const row = await getRadiologyJobById(opts.jobId);
    if (!row) return null;
    const payload = (row.payload ?? {}) as { studyInstanceUid?: string; modality?: string };
    return {
      id: row.id,
      status: row.status,
      retryCount: row.retryCount,
      modality: payload.modality ?? null,
      studyInstanceUid: payload.studyInstanceUid ?? null,
      idempotencyKey: row.idempotencyKey,
      createdAt: null,
    };
  }
  const newest = opts.preferNewest === true;
  const hold = opts.legacyHold ?? null;
  const legacyHoldSql = hold
    ? (() => {
        const holdBefore = new Date(hold.holdBefore);
        const released = hold.releasedJobIds;
        const releasedSql =
          released.length === 0
            ? sql`false`
            : sql`q.id IN (${sql.join(
                released.map((id) => sql`${id}`),
                sql`, `,
              )})`;
        return sql`AND (q.created_at >= ${holdBefore} OR (${releasedSql}))`;
      })()
    : sql``;
  const res = await db.execute(sql`
    SELECT q.id, q.status, q.retry_count AS "retryCount",
           q.payload->>'modality' AS modality,
           q.payload->>'studyInstanceUid' AS "studyInstanceUid",
           q.idempotency_key AS "idempotencyKey",
           q.created_at AS "createdAt"
    FROM dicom_retry_queue q
    WHERE q.status IN ('pending', 'retrying')
      AND q.operation_type = 'ai_shadow_pipeline'
      AND (q.next_retry_at IS NULL OR q.next_retry_at <= NOW())
      ${legacyHoldSql}
      AND (
        q.payload->>'studyInstanceUid' IS NULL
        OR NOT EXISTS (
          SELECT 1 FROM dicom_retry_queue n
          WHERE n.operation_type = q.operation_type
            AND n.status IN ('pending', 'retrying', 'running')
            AND n.payload->>'studyInstanceUid' = q.payload->>'studyInstanceUid'
            AND n.id > q.id
        )
      )
    ORDER BY
      CASE
        WHEN q.retry_count = 0 AND q.created_at > NOW() - INTERVAL '48 hours' THEN 0
        WHEN q.retry_count = 0 THEN 1
        ELSE 2
      END,
      CASE WHEN ${newest} THEN q.id END DESC NULLS LAST,
      q.id ASC
    LIMIT 1
  `);
  return executeRows<{
    id: number;
    status: string;
    retryCount: number;
    modality: string | null;
    studyInstanceUid: string | null;
    idempotencyKey: string | null;
    createdAt: Date | null;
  }>(res)[0] ?? null;
}
