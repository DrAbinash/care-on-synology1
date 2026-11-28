import { describe, it, expect } from "vitest";
import {
  CIRCUIT_PROBE_MAX_AGE_MS,
  computeCircuitState,
  selectCurrentProbes,
  withTimeout,
} from "./circuitLogic";

const fail = { isSuccess: false };
const ok = { isSuccess: true };

describe("circuit breaker logic (G7)", () => {
  it("stays closed without enough signal", () => {
    expect(computeCircuitState([fail, fail], { threshold: 3 })).toBe("closed");
  });

  it("opens after N consecutive recent failures", () => {
    expect(computeCircuitState([fail, fail, fail], { threshold: 3 })).toBe("open");
  });

  it("stays closed when a recent success breaks the failure streak", () => {
    expect(computeCircuitState([ok, fail, fail, fail], { threshold: 3 })).toBe("closed");
  });

  it("counts from the most-recent probe only", () => {
    expect(computeCircuitState([fail, fail, fail, ok, ok], { threshold: 3 })).toBe("open");
  });
});

describe("selectCurrentProbes — a stale probe is not a provider state (G7)", () => {
  const now = Date.parse("2026-11-27T13:00:00.000Z");

  it("drops the clinic's actual table, which is four failures from 20 Aug", () => {
    const august = ["16:02:37", "16:04:11", "16:06:36", "16:08:03"].map((t) => ({
      isSuccess: false,
      createdAt: new Date(`2026-08-20T${t}.000Z`),
    }));
    expect(selectCurrentProbes(august, now)).toEqual([]);
    // The point of dropping them: no current signal reads as "not enough signal", which is
    // closed. Unbounded, those four rows kept `ollama` open for 100 days and every overnight
    // draft with it, because the skip also suppressed the probe that could have closed it.
    expect(computeCircuitState(selectCurrentProbes(august, now))).toBe("closed");
  });

  it("keeps a young probe, drops one past the bound and one with no timestamp", () => {
    const fresh = { isSuccess: false, createdAt: new Date(now - 60_000) };
    const stale = { isSuccess: false, createdAt: new Date(now - CIRCUIT_PROBE_MAX_AGE_MS - 1) };
    expect(selectCurrentProbes([fresh, stale, { isSuccess: false }], now)).toEqual([fresh]);
  });

  it("accepts an ISO string stamp, because driver row shapes differ", () => {
    const row = { isSuccess: false, createdAt: new Date(now - 1000).toISOString() };
    expect(selectCurrentProbes([row], now)).toEqual([row]);
  });
});

describe("withTimeout (G7)", () => {
  it("resolves a fast promise", async () => {
    await expect(withTimeout(Promise.resolve(42), 1000)).resolves.toBe(42);
  });

  it("rejects when the promise overruns", async () => {
    const slow = new Promise((res) => setTimeout(res, 50));
    await expect(withTimeout(slow, 5, "slow-op")).rejects.toThrow(/timed out/);
  });
});
