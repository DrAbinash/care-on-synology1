/**
 * Circuit-breaker + timeout — pure logic (Phase P2 / Gate G7).
 * No DB. Unit-tested directly. The DB wrappers live in circuitBreaker.ts.
 */
export type CircuitState = "closed" | "open";

export interface CircuitOptions {
  /** consecutive failures (most-recent-first) that trip the breaker */
  threshold?: number;
  /** how many recent probes to consider */
  window?: number;
}

/** Decide the circuit state from recent probes (most-recent-first). */
export function computeCircuitState(
  recentProbes: Array<{ isSuccess: boolean }>,
  opts: CircuitOptions = {},
): CircuitState {
  const threshold = opts.threshold ?? 3;
  const window = opts.window ?? Math.max(threshold, 5);
  const probes = recentProbes.slice(0, window);
  if (probes.length < threshold) return "closed"; // not enough signal to trip
  let consecutiveFailures = 0;
  for (const p of probes) {
    if (p.isSuccess) break;
    consecutiveFailures++;
  }
  return consecutiveFailures >= threshold ? "open" : "closed";
}

/**
 * A probe speaks to a provider's CURRENT state only while it is recent.
 *
 * The clinic's `ai_provider_health_logs` held exactly four rows, all `is_success = false`,
 * all from 20 Aug 2026. Read unbounded, they kept `ollama` open for 100 days — and because an
 * open breaker skips the very attempt that would write a fresh row, nothing could close it.
 * A row that cannot attest to now must read as "not enough signal", not as "provider down".
 */
export const CIRCUIT_PROBE_MAX_AGE_MS = 10 * 60 * 1000;

/** Newest-first probes young enough to count, as `computeCircuitState` expects them. */
export function selectCurrentProbes<T extends { isSuccess: boolean; createdAt?: Date | string | null }>(
  probes: T[],
  now: number = Date.now(),
  maxAgeMs: number = CIRCUIT_PROBE_MAX_AGE_MS,
): T[] {
  return probes.filter((p) => {
    const raw = p.createdAt;
    const at = raw instanceof Date ? raw.getTime() : raw == null ? Number.NaN : Date.parse(String(raw));
    return Number.isFinite(at) && now - at <= maxAgeMs;
  });
}

/** Run a promise with a timeout, rejecting if it overruns. */
export async function withTimeout<T>(p: Promise<T>, ms: number, label = "operation"): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}
