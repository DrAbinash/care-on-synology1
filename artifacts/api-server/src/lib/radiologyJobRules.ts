/**
 * radiologyJobRules.ts — Ticket BEND-1 Phase 3, pure.
 *
 * State rules for the durable radiology job runner over dicom_retry_queue.
 * The table already had retry columns (retry_count, max_retries,
 * next_retry_at, status pending|retrying|success|failed|abandoned) but no
 * worker; BEND-1 adds "running" plus lock/idempotency columns and THESE
 * transition rules, exhaustively unit-tested.
 */

export type RadiologyJobStatus =
  | "pending" | "retrying" | "running" | "success" | "failed" | "abandoned";

/** Statuses a worker may claim (with next_retry_at due). */
export const CLAIMABLE_STATUSES: ReadonlySet<RadiologyJobStatus> = new Set(["pending", "retrying"]);

/** Dead-letter = abandoned: retries exhausted, visible, never auto-retried. */
export const DEAD_LETTER_STATUS: RadiologyJobStatus = "abandoned";

/** How long a RUNNING row may go without refreshing its lock stamp before the
 *  runner treats it as belonging to a dead worker. A live attempt refreshes
 *  `locked_at` while its handler runs (radiologyJobs.startJobHeartbeat), so this
 *  window measures SILENCE, not job duration — which is what lets it stay short
 *  without cutting long jobs off. */
export const DEFAULT_STALE_RUNNING_MS = 10 * 60_000;

/** Types measured to run longer than the default window, with the window each
 *  one needs. Keep this HERE rather than at the call sites: three different
 *  ticks drain `radiology_restore_verify` (the minute consumer, the ops-tick
 *  endpoint and an explicit canary), and a policy any of them can forget to
 *  pass is a policy that will be forgotten.
 *
 *  radiology_restore_verify — a full decrypt + restore of the ~1.1 GB dump.
 *  Measured on the NAS 2026-11-23: 26–33 min uncontended, 118.8 min when the
 *  box was already busy. With the 10 min window applied blindly the same row
 *  was requeued every tick while its earlier attempt was still working, and
 *  since reclaim does not consume the retry budget nothing bounded the copies:
 *  one admin click became ten concurrent restores, 7.1 GB of throwaway
 *  databases and 11 GB of decrypted dumps in the container's /tmp. */
const LONG_RUNNING_JOB_STALE_MS: Record<string, number> = {
  radiology_restore_verify: 4 * 60 * 60_000,
};

/** Resolve the stale window for one operation type: an explicit per-caller
 *  override, then the measured long-runners, then the default. */
export function resolveStaleRunningMs(
  operationType: string,
  byType: Record<string, number> = {},
  fallback = DEFAULT_STALE_RUNNING_MS,
): number {
  return byType[operationType] ?? LONG_RUNNING_JOB_STALE_MS[operationType] ?? fallback;
}

/** Exponential backoff with a hard cap — never a tight retry loop. */
export function computeBackoffMs(retryCount: number): number {
  const base = 60_000; // 1 minute
  const capped = Math.min(retryCount, 6); // 2^6 → max 64 min
  return base * 2 ** capped;
}

/** Failures that will not succeed on retry (bad payload, or DICOM never arriving). */
export function isPermanentShadowFailure(error: string): boolean {
  const e = error.toLowerCase();
  return e.includes("invalid payload: studyinstanceuid required")
    || e.includes("no dicom instances found")
    || e.includes("gpu_out_of_memory")
    || e.includes("context_budget_exceeded")
    || e.includes("overnight ai paused");
}

/** After a failed attempt: bounded retries, then dead-letter. NEVER an
 *  infinite retry — maxRetries is a hard ceiling.
 *  Permanently invalid studies stop quickly so they cannot occupy the single
 *  AI claim slot for hours while tonight's MRI waits.
 *  Deterministic resource failures (GPU OOM / context budget) abandon immediately
 *  — they must not enter the ordinary retry loop unchanged. */
export function decideFailure(args: {
  retryCount: number;   // attempts already recorded BEFORE this failure
  maxRetries: number;
  now: Date;
  error?: string | null;
}): { status: RadiologyJobStatus; retryCount: number; nextRetryAt: Date | null } {
  const retryCount = args.retryCount + 1;
  const err = args.error ?? "";
  if (/GPU_OUT_OF_MEMORY|CONTEXT_BUDGET_EXCEEDED|OVERNIGHT AI PAUSED/i.test(err)) {
    return { status: "abandoned", retryCount, nextRetryAt: null };
  }
  // RIS-010 DECISIONS 2 and 6 — two archive outcomes that an automatic retry can only make worse.
  //   PACS_ARCHIVE_REFUSED: there is no finalized signed report for this examination. Retrying uploads
  //     the same nothing; it stays dead-lettered and visible until a radiologist signs something.
  //   ARCHIVE_ACCEPTED_BUT_UNRECORDED: Orthanc already has the object and the ERP could not finish
  //     writing it. A blind retry is exactly the duplicate document Decision 3 forbids, so a human
  //     reconciles it — the instance id is in the job's own detail and in radiology_audit_log.
  // An archive that merely lost the study advisory lock (ARCHIVE_IN_PROGRESS) is NOT in this class: the
  // other run may finish, so ordinary backoff is the right answer.
  if (/PACS_ARCHIVE_REFUSED|ARCHIVE_ACCEPTED_BUT_UNRECORDED/i.test(err)) {
    return { status: "abandoned", retryCount, nextRetryAt: null };
  }
  const ceiling = /invalid payload: studyinstanceuid required/i.test(err)
    ? 1
    : /no dicom instances found/i.test(err)
      ? Math.min(8, Math.max(3, args.maxRetries))
      : Math.max(1, args.maxRetries);
  if (retryCount >= ceiling) {
    return { status: "abandoned", retryCount, nextRetryAt: null };
  }
  return {
    status: "retrying",
    retryCount,
    nextRetryAt: new Date(args.now.getTime() + computeBackoffMs(retryCount)),
  };
}

/** A "running" job whose lock stamp has gone quiet for longer than the stale
 *  window belongs to a worker that died/restarted — requeue it. A live handler
 *  keeps its stamp fresh, so this never fires mid-job. Handlers must therefore
 *  be idempotent; external-send handlers re-check their subject's state before
 *  acting (see radiologyJobHandlers), so a requeue never double-sends. */
export function isStaleRunning(args: {
  status: RadiologyJobStatus;
  lockedAt: Date | null;
  now: Date;
  staleMs?: number;
}): boolean {
  if (args.status !== "running") return false;
  if (!args.lockedAt) return true; // running without a lock stamp is corrupt → requeue
  return args.now.getTime() - args.lockedAt.getTime() > (args.staleMs ?? DEFAULT_STALE_RUNNING_MS);
}

/** Manual dead-letter retry (repair tool): abandoned → retrying, due now. */
export function decideDeadLetterRetry(current: RadiologyJobStatus, now: Date):
  { status: RadiologyJobStatus; nextRetryAt: Date } | null {
  if (current !== "abandoned" && current !== "failed") return null;
  return { status: "retrying", nextRetryAt: now };
}
