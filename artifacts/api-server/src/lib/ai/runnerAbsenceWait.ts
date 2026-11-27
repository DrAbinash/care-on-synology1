/**
 * Pure planning for the GPU/context clean-runner unload wait.
 *
 * Zero imports on purpose: the self-test's unload leg is decided here so it can be
 * tested without Ollama, a database, or a network.
 *
 * The measured fault this replaces: `POST /api/generate {keep_alive:0}` answered 200
 * and the runner stayed resident for the whole fixed 20 s wait, because the server's
 * own `expires_at` was ~4 minutes ahead. The leg therefore hard-stopped before it sent
 * a request, on every run, and the residency/context evidence was unobtainable.
 */

/** What the server reported about the runner we are trying to evict. */
export interface RunnerResidency {
  contextLength: number | null;
  sizeVramBytes: number | null;
  /** Raw `expires_at` as the server printed it (ISO-8601 with an offset). */
  expiresAt: string | null;
}

/** Which clock the wait was measured against. */
export type RunnerWaitSource = "fixed" | "runner-expires-at";

/**
 * An expiry-aware wait is unbounded in principle, so it is capped. The ceiling is the
 * clinic's own keep_alive (5 minutes, measured) plus slack, because a runner refreshed at
 * the instant of the unload is exactly that far out — a smaller cap would reproduce the
 * fault this fixes. The wait costs nothing but a 500 ms `/api/ps` GET.
 */
export const RUNNER_EXPIRY_WAIT_CEILING_MS = 330_000;
/** Servers round their own timers; a few seconds of slack avoids a last-moment miss. */
export const RUNNER_EXPIRY_GRACE_MS = 5_000;

/** Milliseconds since the epoch for a server-reported expiry, or null if unreadable/past. */
export function parseExpiryMs(expiresAt: string | null, nowMs: number): number | null {
  if (!expiresAt) return null;
  const ms = Date.parse(expiresAt);
  if (!Number.isFinite(ms)) return null;
  return ms > nowMs ? ms : null;
}

export function planRunnerAbsenceWait(opts: {
  residency: RunnerResidency | null;
  nowMs: number;
  fixedTimeoutMs: number;
  ceilingMs?: number;
  graceMs?: number;
}): { timeoutMs: number; source: RunnerWaitSource } {
  const expiresMs = opts.residency ? parseExpiryMs(opts.residency.expiresAt, opts.nowMs) : null;
  if (expiresMs === null) return { timeoutMs: opts.fixedTimeoutMs, source: "fixed" };
  const ceilingMs = opts.ceilingMs ?? RUNNER_EXPIRY_WAIT_CEILING_MS;
  const graceMs = opts.graceMs ?? RUNNER_EXPIRY_GRACE_MS;
  const untilExpiry = expiresMs + graceMs - opts.nowMs;
  // A server that already forgot to expire the runner is not worth waiting on: the
  // fixed budget stands, and the outcome is reported as a failure with its reason.
  if (untilExpiry > ceilingMs) return { timeoutMs: ceilingMs, source: "runner-expires-at" };
  return {
    timeoutMs: Math.max(opts.fixedTimeoutMs, untilExpiry),
    source: "runner-expires-at",
  };
}

/**
 * What the wait actually ended with. `resident-matching-ctx` is the one non-cleared
 * state a probe may legitimately run in: the KV cache already loaded is exactly the
 * size the probe asked for, so the measurement is still the measurement.
 */
export type RunnerDisposition =
  | "absent"
  | "resident-matching-ctx"
  | "resident-other-ctx"
  | "resident-unknown-ctx"
  | "ps-unreadable";

export function classifyRunnerDisposition(opts: {
  absent: boolean;
  psOk: boolean;
  residency: RunnerResidency | null;
  requestedNumCtx: number | null;
}): RunnerDisposition {
  if (opts.absent) return "absent";
  // Nothing could be read, so nothing can be vouched for — fail closed.
  if (!opts.psOk || !opts.residency) return "ps-unreadable";
  if (opts.residency.contextLength === null || opts.requestedNumCtx === null) {
    return "resident-unknown-ctx";
  }
  return opts.residency.contextLength === Math.floor(opts.requestedNumCtx)
    ? "resident-matching-ctx"
    : "resident-other-ctx";
}

/** True when this residency invalidates the probe rather than merely explaining it. */
export function isRunnerContamination(disposition: RunnerDisposition): boolean {
  return disposition !== "absent" && disposition !== "resident-matching-ctx";
}

/** MiB as the server's own figure, or `?` — never a guessed number. */
export function formatResidencyMiB(sizeVramBytes: number | null): string {
  return sizeVramBytes === null ? "?" : String(Math.round(sizeVramBytes / (1024 * 1024)));
}
