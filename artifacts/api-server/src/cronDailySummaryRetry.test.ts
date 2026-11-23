import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

// Wiring pin for the daily-summary retry rule.
//
// Why a pin and not a behaviour test: the rule itself is fully behavioural in
// `lib/dailySummaryBackoffPure.test.ts`, including a 1,440-tick replay of a day. What that file
// cannot see is whether `cron.ts` actually consults it. The only door to the scheduled path is
// `startCronScheduler()`, which registers 26 cron jobs and starts three job consumers with their own
// intervals, so driving the real tick here would mean mocking half the server to observe one `if`.
// These assertions pin the three properties that a missing or reordered wire would break, in the
// order they must appear.
//
// The defect being kept out (measured on the clinic NAS 2026-11-23): both configured slots stayed
// eligible all day because the persisted stamp is only written by a successful send, so the
// one-minute catch-up tick re-sent 2 slots x 1,440 ticks = 2,880 times a day against a Gmail login
// that has answered `535-5.7.8 Username and Password not accepted` since ~17 Nov.

const cronSource = readFileSync(path.resolve(__dirname, "cron.ts"), "utf8");

/** The body of `scheduleDaily`, up to the closing of its `cron.schedule` callback. */
function scheduleDailyBody(source: string): string {
  const start = source.indexOf("function scheduleDaily()");
  expect(start, "scheduleDaily must exist in cron.ts").toBeGreaterThan(-1);
  const end = source.indexOf("// Films that arrive before their bill", start);
  expect(end, "the end of scheduleDaily must be findable").toBeGreaterThan(start);
  return source.slice(start, end);
}

describe("cron.ts daily-summary retry wiring", () => {
  const body = scheduleDailyBody(cronSource);
  const gateAt = body.indexOf("summaryAttemptGate(state, Date.now())");
  const skipAt = body.indexOf("if (!gate.run) continue;");
  const sendAt = body.indexOf("await fireDailySummary({");

  it("consults the retry gate before it sends", () => {
    expect(gateAt).toBeGreaterThan(-1);
    expect(sendAt).toBeGreaterThan(gateAt);
  });

  it("skips the tick outright while a slot is inside its window — no aggregation, no SMTP, no log", () => {
    expect(skipAt).toBeGreaterThan(gateAt);
    expect(skipAt).toBeLessThan(sendAt);
  });

  it("hands the send the per-attempt logging decision instead of printing every repeat", () => {
    expect(body).toContain("logFailure: gate.logThisAttempt");
  });

  it("advances the window from the returned state and clears it on a send", () => {
    expect(body).toContain("afterSummaryFailure(state, Date.now())");
    expect(body).toContain("summaryBackoffs.delete(time)");
  });

  it("keeps the manual door ungated: runDailySummary never passes a slot, so no window applies", () => {
    const start = cronSource.indexOf("export async function runDailySummary");
    expect(start, "the manual door must exist in cron.ts").toBeGreaterThan(-1);
    // The wrapper ends where fireDailySummary begins, so this is exactly the manual call — a fixed
    // character window here would silently include or exclude its argument list.
    const end = cronSource.indexOf("async function fireDailySummary", start);
    expect(end).toBeGreaterThan(start);
    const manual = cronSource.slice(start, end);
    expect(manual).toContain("scheduled: false");
    expect(manual).not.toContain("logFailure");
    expect(manual).not.toContain("summaryAttemptGate");
  });
});
