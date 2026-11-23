import { describe, expect, it } from "vitest";
import {
  NEVER_ATTEMPTED,
  SUMMARY_BACKOFF_BASE_MS,
  SUMMARY_BACKOFF_MAX_MS,
  afterSummaryFailure,
  afterSummarySuccess,
  isLoggedAttempt,
  retryDelayMs,
  suppressedSinceLastLog,
  summaryAttemptGate,
  type SlotBackoff,
} from "./dailySummaryBackoffPure";

const TICK_MS = 60_000;
const TICKS_PER_DAY = 24 * 60;

/**
 * The scheduler's own loop, replayed. `sentToday` stands in for the persisted
 * `daily_summary_last_sent_slots` stamp, which is the OTHER half of the eligibility rule and is
 * what this file deliberately does not reimplement: a success ends the slot's day, and only a
 * success may do that.
 */
function replayDay(
  ticks: number = TICKS_PER_DAY,
  succeedOnAttempt: number = Infinity,
) {
  let state: SlotBackoff = NEVER_ATTEMPTED;
  let sentToday = false;
  const attempts: number[] = [];
  const logged: number[] = [];
  for (let tick = 0; tick < ticks; tick += 1) {
    const nowMs = tick * TICK_MS;
    if (sentToday) continue;
    const gate = summaryAttemptGate(state, nowMs);
    if (!gate.run) continue;
    attempts.push(gate.attemptNumber);
    if (gate.logThisAttempt) logged.push(gate.attemptNumber);
    if (gate.attemptNumber === succeedOnAttempt) {
      sentToday = true;
      state = afterSummarySuccess();
    } else {
      state = afterSummaryFailure(state, nowMs);
    }
  }
  return { attempts, logged, finalState: state, sentToday };
}

describe("daily summary retry backoff", () => {
  it("attempts a slot that has never been tried, on the very first tick", () => {
    const gate = summaryAttemptGate(NEVER_ATTEMPTED, 0);
    expect(gate).toEqual({ run: true, attemptNumber: 1, logThisAttempt: true });
  });

  it("waits out the window a failure just opened, and runs the instant it expires", () => {
    const afterFirst = afterSummaryFailure(NEVER_ATTEMPTED, 0);
    expect(afterFirst.failures).toBe(1);
    expect(afterFirst.nextAttemptAtMs).toBe(SUMMARY_BACKOFF_BASE_MS);
    expect(summaryAttemptGate(afterFirst, SUMMARY_BACKOFF_BASE_MS - 1).run).toBe(false);
    expect(summaryAttemptGate(afterFirst, SUMMARY_BACKOFF_BASE_MS).run).toBe(true);
  });

  it("doubles each wait and caps it at one hour, so a repaired credential is picked up within the hour", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map(retryDelayMs)).toEqual([
      60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000,
      SUMMARY_BACKOFF_MAX_MS, SUMMARY_BACKOFF_MAX_MS,
    ]);
  });

  it("prints only attempts 1, 2, 4, 8, 16 … and stays silent in between", () => {
    expect([0, 1, 2, 3, 4, 5, 8, 16, 17].map(isLoggedAttempt)).toEqual([
      false, true, true, false, true, false, true, true, false,
    ]);
    expect(suppressedSinceLastLog(1)).toBe(0);
    expect(suppressedSinceLastLog(2)).toBe(0);
    expect(suppressedSinceLastLog(4)).toBe(1);
    expect(suppressedSinceLastLog(8)).toBe(3);
    expect(suppressedSinceLastLog(16)).toBe(7);
    expect(suppressedSinceLastLog(7)).toBe(0);
  });

  it("replaces the state instead of mutating the caller's copy", () => {
    const before = { failures: 3, nextAttemptAtMs: 999 };
    afterSummaryFailure(before, 1_000);
    expect(before).toEqual({ failures: 3, nextAttemptAtMs: 999 });
  });

  it("holds one eligible slot back without holding a slot that has not failed", () => {
    const failing = afterSummaryFailure(NEVER_ATTEMPTED, 0);
    const fresh = NEVER_ATTEMPTED;
    expect(summaryAttemptGate(failing, TICK_MS / 2).run).toBe(false);
    expect(summaryAttemptGate(fresh, TICK_MS / 2).run).toBe(true);
  });

  // The defect this file exists for, stated as a number. Without the gate an eligible slot re-fires
  // on all 1,440 ticks of a day; the production row carries two such slots, which is the measured
  // 2 attempts/minute = 2,880 Gmail auth failures and full-day aggregations per day. Simulated here
  // 23 Nov against the same tick spacing the container printed at :01 and :03: 29 attempts, 5 lines.
  it("reduces a permanently-failing slot from 1,440 attempts a day to 29, in 5 log lines", () => {
    const { attempts, logged, sentToday } = replayDay();
    expect(attempts.length).toBe(29);
    expect(logged).toEqual([1, 2, 4, 8, 16]);
    expect(sentToday).toBe(false);
  });

  it("still sends exactly once the day the transport recovers, and then stops", () => {
    const { attempts, sentToday } = replayDay(TICKS_PER_DAY, 3);
    expect(attempts).toEqual([1, 2, 3]);
    expect(sentToday).toBe(true);
  });

  it("clears the window on success so tomorrow's first slot is not delayed by today's failures", () => {
    const { finalState } = replayDay(TICKS_PER_DAY, 3);
    expect(finalState).toBe(NEVER_ATTEMPTED);
    expect(summaryAttemptGate(finalState, 40 * TICK_MS).run).toBe(true);
  });

  it("clears the window on success so the next slot occurrence is not delayed by the old failures", () => {
    const failed = afterSummaryFailure(afterSummaryFailure(NEVER_ATTEMPTED, 0), TICK_MS);
    expect(summaryAttemptGate(failed, 2 * TICK_MS).run).toBe(false);
    const cleared = afterSummarySuccess();
    expect(summaryAttemptGate(cleared, 2 * TICK_MS).run).toBe(true);
  });
});
