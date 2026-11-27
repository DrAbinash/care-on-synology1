import { describe, expect, it } from "vitest";
import {
  classifyRunnerDisposition,
  formatResidencyMiB,
  isRunnerContamination,
  parseExpiryMs,
  planRunnerAbsenceWait,
  RUNNER_EXPIRY_WAIT_CEILING_MS,
  type RunnerResidency,
} from "./runnerAbsenceWait";

const NOW = Date.parse("2026-11-27T01:00:00.000Z");
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const residency = (partial: Partial<RunnerResidency> = {}): RunnerResidency => ({
  contextLength: 16384,
  sizeVramBytes: 6_850_000_000,
  expiresAt: null,
  ...partial,
});

// The fault these tests exist for was measured, not imagined: unload answered 200, the
// runner reported ctx=16384 / 6851MiB with an expires_at ~4 minutes ahead, and the leg's
// fixed 20 s budget gave up at 20.1 s — every run, producing no residency evidence at all
// while the panel still read healthy (26 Nov 16:44:59–16:45:20Z, selfTestId 255fae53).

describe("planRunnerAbsenceWait", () => {
  it("keeps the fixed budget when nothing reports an expiry", () => {
    expect(
      planRunnerAbsenceWait({ residency: null, nowMs: NOW, fixedTimeoutMs: 20_000 }),
    ).toEqual({ timeoutMs: 20_000, source: "fixed" });
    expect(
      planRunnerAbsenceWait({
        residency: residency({ expiresAt: null }),
        nowMs: NOW,
        fixedTimeoutMs: 20_000,
      }),
    ).toEqual({ timeoutMs: 20_000, source: "fixed" });
  });

  it("waits out the runner's own expiry instead of declaring it uncleared at 20 s", () => {
    const r = planRunnerAbsenceWait({
      residency: residency({ expiresAt: iso(200_000) }),
      nowMs: NOW,
      fixedTimeoutMs: 20_000,
    });
    expect(r.source).toBe("runner-expires-at");
    // The whole point: the budget now covers the server's timer plus its grace.
    expect(r.timeoutMs).toBe(205_000);
    expect(r.timeoutMs).toBeGreaterThan(20_000);
  });

  it("never waits longer than the ceiling, however far the expiry is", () => {
    const r = planRunnerAbsenceWait({
      residency: residency({ expiresAt: iso(3_600_000) }),
      nowMs: NOW,
      fixedTimeoutMs: 20_000,
    });
    expect(r).toEqual({ timeoutMs: RUNNER_EXPIRY_WAIT_CEILING_MS, source: "runner-expires-at" });
  });

  it("puts the ceiling above the clinic's own keep_alive, or it re-creates the fault", () => {
    // The expiry this must cover is a runner refreshed at the instant of the unload: the
    // clinic's keep_alive is 5 minutes, so a cap at or below 300 s would give up on exactly
    // the residency it exists to wait out. Pinned as a constant so lowering it is a decision.
    expect(RUNNER_EXPIRY_WAIT_CEILING_MS).toBe(330_000);
    expect(RUNNER_EXPIRY_WAIT_CEILING_MS).toBeGreaterThan(300_000);
    const freshKeepAlive = planRunnerAbsenceWait({
      residency: residency({ expiresAt: iso(300_000) }),
      nowMs: NOW,
      fixedTimeoutMs: 20_000,
    });
    expect(freshKeepAlive).toEqual({ timeoutMs: 305_000, source: "runner-expires-at" });
  });

  it("does not shrink below the fixed budget for an expiry that is about to pass", () => {
    const r = planRunnerAbsenceWait({
      residency: residency({ expiresAt: iso(400) }),
      nowMs: NOW,
      fixedTimeoutMs: 20_000,
    });
    expect(r).toEqual({ timeoutMs: 20_000, source: "runner-expires-at" });
  });

  it("treats an expiry the server already blew as no information", () => {
    expect(parseExpiryMs(iso(-1), NOW)).toBeNull();
    expect(parseExpiryMs("not a date", NOW)).toBeNull();
    expect(parseExpiryMs(null, NOW)).toBeNull();
    const r = planRunnerAbsenceWait({
      residency: residency({ expiresAt: iso(-5_000) }),
      nowMs: NOW,
      fixedTimeoutMs: 20_000,
    });
    expect(r).toEqual({ timeoutMs: 20_000, source: "fixed" });
  });

  it("honours an explicit ceiling and grace so the caller can bound a run", () => {
    const r = planRunnerAbsenceWait({
      residency: residency({ expiresAt: iso(10_000) }),
      nowMs: NOW,
      fixedTimeoutMs: 100,
      ceilingMs: 12_000,
      graceMs: 1_000,
    });
    expect(r).toEqual({ timeoutMs: 11_000, source: "runner-expires-at" });
  });
});

describe("classifyRunnerDisposition", () => {
  it("reads a confirmed absence as the clean case", () => {
    expect(
      classifyRunnerDisposition({ absent: true, psOk: true, residency: null, requestedNumCtx: 4096 }),
    ).toBe("absent");
  });

  it("proceeds when the resident runner is already at the requested ctx", () => {
    expect(
      classifyRunnerDisposition({
        absent: false,
        psOk: true,
        residency: residency({ contextLength: 4096 }),
        requestedNumCtx: 4096,
      }),
    ).toBe("resident-matching-ctx");
  });

  it("calls a different ctx contamination rather than a clearance", () => {
    expect(
      classifyRunnerDisposition({
        absent: false,
        psOk: true,
        residency: residency({ contextLength: 16384 }),
        requestedNumCtx: 4096,
      }),
    ).toBe("resident-other-ctx");
  });

  it("says so when the server reports no context length, instead of assuming a match", () => {
    expect(
      classifyRunnerDisposition({
        absent: false,
        psOk: true,
        residency: residency({ contextLength: null }),
        requestedNumCtx: 4096,
      }),
    ).toBe("resident-unknown-ctx");
    expect(
      classifyRunnerDisposition({
        absent: false,
        psOk: true,
        residency: residency({ contextLength: 4096 }),
        requestedNumCtx: null,
      }),
    ).toBe("resident-unknown-ctx");
  });

  it("fails closed when /api/ps could not be read at all", () => {
    expect(
      classifyRunnerDisposition({ absent: false, psOk: false, residency: null, requestedNumCtx: 4096 }),
    ).toBe("ps-unreadable");
    // Present but unattributable: the runner matched no name we could read.
    expect(
      classifyRunnerDisposition({ absent: false, psOk: true, residency: null, requestedNumCtx: 4096 }),
    ).toBe("ps-unreadable");
  });
});

describe("isRunnerContamination", () => {
  it("invalidates everything except an absence and an exact ctx match", () => {
    expect(isRunnerContamination("absent")).toBe(false);
    expect(isRunnerContamination("resident-matching-ctx")).toBe(false);
    for (const d of ["resident-other-ctx", "resident-unknown-ctx", "ps-unreadable"] as const) {
      expect(isRunnerContamination(d)).toBe(true);
    }
  });
});

describe("formatResidencyMiB", () => {
  it("prints the server's own figure, and a question mark instead of a zero", () => {
    expect(formatResidencyMiB(6_850_000_000)).toBe("6533");
    expect(formatResidencyMiB(0)).toBe("0");
    expect(formatResidencyMiB(null)).toBe("?");
  });
});
