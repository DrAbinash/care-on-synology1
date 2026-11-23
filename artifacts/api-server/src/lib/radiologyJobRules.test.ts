import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  computeBackoffMs, decideFailure, isStaleRunning, decideDeadLetterRetry,
  CLAIMABLE_STATUSES, DEAD_LETTER_STATUS, DEFAULT_STALE_RUNNING_MS, resolveStaleRunningMs,
} from "./radiologyJobRules";

// Ticket BEND-1 Phase 3 — durable job transition rules, pure.

const NOW = new Date("2026-07-11T10:00:00Z");
const HERE = dirname(fileURLToPath(import.meta.url));

describe("bounded retries with backoff", () => {
  it("backoff grows exponentially and is hard-capped (no tight loops, no runaway waits)", () => {
    expect(computeBackoffMs(1)).toBe(2 * 60_000);
    expect(computeBackoffMs(2)).toBe(4 * 60_000);
    expect(computeBackoffMs(6)).toBe(64 * 60_000);
    expect(computeBackoffMs(50)).toBe(64 * 60_000); // capped
  });

  it("failures retry until maxRetries, then dead-letter — NEVER infinite", () => {
    const first = decideFailure({ retryCount: 0, maxRetries: 3, now: NOW });
    expect(first).toEqual({ status: "retrying", retryCount: 1, nextRetryAt: new Date(NOW.getTime() + computeBackoffMs(1)) });
    const second = decideFailure({ retryCount: 1, maxRetries: 3, now: NOW });
    expect(second.status).toBe("retrying");
    const final = decideFailure({ retryCount: 2, maxRetries: 3, now: NOW });
    expect(final).toEqual({ status: "abandoned", retryCount: 3, nextRetryAt: null });
    expect(final.status).toBe(DEAD_LETTER_STATUS);
  });

  it("no-DICOM retries longer while images may still be transferring to Orthanc", () => {
    const err = "no DICOM instances found for study (not yet arrived / not stable)";
    let retryCount = 0;
    let status = "retrying";
    while (status === "retrying" && retryCount < 10) {
      const next = decideFailure({ retryCount, maxRetries: 5, now: NOW, error: err });
      status = next.status;
      retryCount = next.retryCount;
    }
    expect(retryCount).toBe(5);
    expect(status).toBe("abandoned");
    const badPayload = decideFailure({
      retryCount: 0, maxRetries: 5, now: NOW,
      error: "invalid payload: studyInstanceUid required",
    });
    expect(badPayload.status).toBe("abandoned");
  });
});

describe("worker-restart safety", () => {
  it("running jobs with stale (or missing) locks are requeued; fresh locks are not", () => {
    expect(isStaleRunning({ status: "running", lockedAt: new Date(NOW.getTime() - 11 * 60_000), now: NOW })).toBe(true);
    expect(isStaleRunning({ status: "running", lockedAt: new Date(NOW.getTime() - 60_000), now: NOW })).toBe(false);
    expect(isStaleRunning({ status: "running", lockedAt: null, now: NOW })).toBe(true); // corrupt claim
    expect(isStaleRunning({ status: "pending", lockedAt: null, now: NOW })).toBe(false);
    expect(isStaleRunning({ status: "success", lockedAt: new Date(0), now: NOW })).toBe(false);
  });

  it("a type with its own window outlives the default without changing anyone else's", () => {
    // The window is a silence detector, so most types keep the short default and
    // only measured long jobs are widened — and the widening lives in rules.ts,
    // where none of the three draining ticks can forget to pass it.
    expect(DEFAULT_STALE_RUNNING_MS).toBe(10 * 60_000);
    expect(resolveStaleRunningMs("radiology_pacs_rearchive")).toBe(DEFAULT_STALE_RUNNING_MS);
    expect(resolveStaleRunningMs("radiology_restore_verify")).toBe(4 * 60 * 60_000);
    // An explicit caller override still wins over the built-in.
    expect(resolveStaleRunningMs("radiology_restore_verify", { radiology_restore_verify: 90_000 })).toBe(90_000);
    expect(resolveStaleRunningMs("some_other_type", {}, 90_000)).toBe(90_000);
    // Same job, wider window: a 33 min attempt that is still writing is not
    // "dead"; only silence is. That distinction was missing on 2026-11-23.
    const lockedAt = new Date(NOW.getTime() - 33 * 60_000);
    expect(isStaleRunning({ status: "running", lockedAt, now: NOW, staleMs: DEFAULT_STALE_RUNNING_MS })).toBe(true);
    expect(isStaleRunning({
      status: "running", lockedAt, now: NOW,
      staleMs: resolveStaleRunningMs("radiology_restore_verify"),
    })).toBe(false);
  });

  it("the long-runner window is keyed by the job id the runner actually claims", () => {
    // Drift here silently reinstates the duplicate-restore storm, so pin the
    // spelling against both places that declare it.
    const handlersSrc = readFileSync(join(HERE, "radiologyJobHandlers.ts"), "utf8");
    const opsSrc = readFileSync(join(HERE, "..", "routes", "radiology-ops.ts"), "utf8");
    expect(handlersSrc).toContain('export const RESTORE_VERIFY_JOB = "radiology_restore_verify"');
    expect(opsSrc).toContain('operationType: "radiology_restore_verify"');
  });
});

describe("claim + dead-letter rules", () => {
  it("only pending/retrying are claimable — success/abandoned/running never re-run", () => {
    expect([...CLAIMABLE_STATUSES].sort()).toEqual(["pending", "retrying"]);
  });

  it("manual dead-letter retry: abandoned/failed → retrying due now; others refused", () => {
    expect(decideDeadLetterRetry("abandoned", NOW)).toEqual({ status: "retrying", nextRetryAt: NOW });
    expect(decideDeadLetterRetry("failed", NOW)).toEqual({ status: "retrying", nextRetryAt: NOW });
    expect(decideDeadLetterRetry("running", NOW)).toBeNull();
    expect(decideDeadLetterRetry("success", NOW)).toBeNull();
    expect(decideDeadLetterRetry("pending", NOW)).toBeNull();
  });
});
