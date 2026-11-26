import { describe, expect, it, beforeEach } from "vitest";
import {
  deriveRadiologyJobConsumerHealth,
  getRadiologyJobConsumerHeartbeat,
  markRadiologyJobConsumerRegistered,
  recordRadiologyJobCronTick,
  resetRadiologyJobConsumerHeartbeatForTests,
} from "./radiologyJobConsumerHeartbeat";

const emptyOpts = { queueDepth: 0, running: 0, nightWindow: true };

describe("radiology job consumer heartbeat", () => {
  beforeEach(() => {
    resetRadiologyJobConsumerHeartbeatForTests();
  });

  it("is STOPPED until the consumer is registered", () => {
    const r = deriveRadiologyJobConsumerHealth(getRadiologyJobConsumerHeartbeat(), emptyOpts);
    expect(r.status).toBe("STOPPED");
    expect(r.detail).toMatch(/not registered/i);
  });

  it("is HEALTHY after register before the first tick", () => {
    markRadiologyJobConsumerRegistered(new Date("2026-08-17T20:00:00Z"));
    const r = deriveRadiologyJobConsumerHealth(getRadiologyJobConsumerHeartbeat(), {
      ...emptyOpts,
      now: new Date("2026-08-17T20:00:30Z"),
    });
    expect(r.status).toBe("HEALTHY");
  });

  it("is STOPPED if registered but never polled past the stale window", () => {
    markRadiologyJobConsumerRegistered(new Date("2026-08-17T20:00:00Z"));
    const r = deriveRadiologyJobConsumerHealth(getRadiologyJobConsumerHeartbeat(), {
      ...emptyOpts,
      now: new Date("2026-08-17T20:03:00Z"),
    });
    expect(r.status).toBe("STOPPED");
    expect(r.detail).toMatch(/never polled/i);
  });

  it("is STALE when the last poll is older than 2.5 minutes", () => {
    markRadiologyJobConsumerRegistered(new Date("2026-08-17T20:00:00Z"));
    recordRadiologyJobCronTick({
      at: new Date("2026-08-17T20:00:00Z"),
      peak: false,
      aiBlocked: false,
      dueAi: 4,
      ran: 0,
    });
    const r = deriveRadiologyJobConsumerHealth(getRadiologyJobConsumerHeartbeat(), {
      queueDepth: 4,
      running: 0,
      nightWindow: true,
      now: new Date("2026-08-17T20:03:00Z"),
    });
    expect(r.status).toBe("STALE");
  });

  it("is PEAK_HOLD during clinic peak with a queue and no running job", () => {
    markRadiologyJobConsumerRegistered(new Date("2026-08-17T20:00:00Z"));
    recordRadiologyJobCronTick({
      at: new Date("2026-08-17T20:01:00Z"),
      peak: true,
      aiBlocked: true,
      dueAi: 20,
      ran: 0,
    });
    const r = deriveRadiologyJobConsumerHealth(getRadiologyJobConsumerHeartbeat(), {
      queueDepth: 20,
      running: 0,
      nightWindow: true,
      now: new Date("2026-08-17T20:01:10Z"),
    });
    expect(r.status).toBe("PEAK_HOLD");
  });

  it("is STARVED when a live night poll sees eligible due AI jobs but running=0", () => {
    markRadiologyJobConsumerRegistered(new Date("2026-08-17T20:00:00Z"));
    recordRadiologyJobCronTick({
      at: new Date("2026-08-17T20:01:00Z"),
      peak: false,
      aiBlocked: false,
      dueAi: 20,
      ran: 0,
    });
    const r = deriveRadiologyJobConsumerHealth(getRadiologyJobConsumerHeartbeat(), {
      queueDepth: 3693,
      running: 0,
      nightWindow: true,
      eligibleDueAi: 20,
      heldLegacyDue: 0,
      now: new Date("2026-08-17T20:01:10Z"),
    });
    expect(r.status).toBe("STARVED");
    expect(r.detail).toMatch(/eligible/i);
  });

  it("is HELD_LEGACY (not STARVED) when only pre-cutover held jobs remain", () => {
    markRadiologyJobConsumerRegistered(new Date("2026-08-17T20:00:00Z"));
    recordRadiologyJobCronTick({
      at: new Date("2026-08-17T20:01:00Z"),
      peak: false,
      aiBlocked: false,
      dueAi: 0,
      ran: 0,
    });
    const r = deriveRadiologyJobConsumerHealth(getRadiologyJobConsumerHeartbeat(), {
      queueDepth: 2455,
      running: 0,
      nightWindow: true,
      eligibleDueAi: 0,
      heldLegacyDue: 2455,
      now: new Date("2026-08-17T20:01:10Z"),
    });
    expect(r.status).toBe("HELD_LEGACY");
  });

  /**
   * The mirror hole of the held case: 2,472 due rows sit behind the operator's own
   * Study age window. The queue reads full and the worker reads idle, so "STARVED —
   * redeploy" is the wrong verdict and "HEALTHY" hides the backlog entirely.
   */
  it("is OUT_OF_WINDOW (not STARVED, not HEALTHY) when the age window excludes every due row", () => {
    markRadiologyJobConsumerRegistered(new Date("2026-08-17T20:00:00Z"));
    recordRadiologyJobCronTick({
      at: new Date("2026-08-17T20:01:00Z"),
      peak: false,
      aiBlocked: false,
      dueAi: 0,
      ran: 0,
    });
    const r = deriveRadiologyJobConsumerHealth(getRadiologyJobConsumerHeartbeat(), {
      queueDepth: 2472,
      running: 0,
      nightWindow: true,
      eligibleDueAi: 0,
      heldLegacyDue: 0,
      outOfWindowDue: 2472,
      claimWindowLabel: "study age window last_48h (since 2026-08-15T20:01:10.000Z)",
      now: new Date("2026-08-17T20:01:10Z"),
    });
    expect(r.status).toBe("OUT_OF_WINDOW");
    expect(r.detail).toMatch(/last_48h/);
    expect(r.detail).toMatch(/widen the window/i);
  });

  it("reports HELD_LEGACY rather than OUT_OF_WINDOW when both gates exclude the same rows", () => {
    // A pre-cutover row is trivially older than any rolling window too. Counting it
    // as window noise would hide the release action that actually applies.
    markRadiologyJobConsumerRegistered(new Date("2026-08-17T20:00:00Z"));
    recordRadiologyJobCronTick({
      at: new Date("2026-08-17T20:01:00Z"),
      peak: false,
      aiBlocked: false,
      dueAi: 0,
      ran: 0,
    });
    const r = deriveRadiologyJobConsumerHealth(getRadiologyJobConsumerHeartbeat(), {
      queueDepth: 2472,
      running: 0,
      nightWindow: true,
      eligibleDueAi: 0,
      heldLegacyDue: 2446,
      outOfWindowDue: 26,
      now: new Date("2026-08-17T20:01:10Z"),
    });
    expect(r.status).toBe("HELD_LEGACY");
  });

  it("stays STARVED when rows ARE claimable, however many sit outside the window", () => {
    markRadiologyJobConsumerRegistered(new Date("2026-08-17T20:00:00Z"));
    recordRadiologyJobCronTick({
      at: new Date("2026-08-17T20:01:00Z"),
      peak: false,
      aiBlocked: false,
      dueAi: 3,
      ran: 0,
    });
    const r = deriveRadiologyJobConsumerHealth(getRadiologyJobConsumerHeartbeat(), {
      queueDepth: 2475,
      running: 0,
      nightWindow: true,
      eligibleDueAi: 3,
      heldLegacyDue: 0,
      outOfWindowDue: 2472,
      now: new Date("2026-08-17T20:01:10Z"),
    });
    expect(r.status).toBe("STARVED");
  });

  /**
   * The pause return path stamps the heartbeat, so the tick is fresh and this
   * used to fall through to HEALTHY with 2,456 jobs waiting. Production 26 Nov:
   * the panel had to invent "STALE" and demand a redeploy that could not help.
   */
  it("names an operator pause instead of calling it HEALTHY", () => {
    markRadiologyJobConsumerRegistered(new Date("2026-08-17T20:00:00Z"));
    recordRadiologyJobCronTick({
      at: new Date("2026-08-17T20:01:00Z"),
      peak: false,
      aiBlocked: true,
      dueAi: 0,
      ran: 0,
      skipped: "overnight_paused",
    });
    const r = deriveRadiologyJobConsumerHealth(getRadiologyJobConsumerHeartbeat(), {
      queueDepth: 2456,
      running: 0,
      nightWindow: true,
      eligibleDueAi: 0,
      now: new Date("2026-08-17T20:01:10Z"),
    });
    expect(r.status).toBe("PAUSED");
    expect(r.detail).toMatch(/paused by the operator/i);
  });

  it("does not hide a dead timer behind the pause", () => {
    // A paused drain must still tick every 60s. If it stopped ticking, the latch
    // or the timer is broken and PAUSED would be the comforting wrong answer.
    markRadiologyJobConsumerRegistered(new Date("2026-08-17T20:00:00Z"));
    recordRadiologyJobCronTick({
      at: new Date("2026-08-17T20:00:00Z"),
      peak: false,
      aiBlocked: true,
      dueAi: 0,
      ran: 0,
      skipped: "overnight_paused",
    });
    const r = deriveRadiologyJobConsumerHealth(getRadiologyJobConsumerHeartbeat(), {
      queueDepth: 2456,
      running: 0,
      nightWindow: true,
      now: new Date("2026-08-17T20:04:00Z"),
    });
    expect(r.status).toBe("STALE");
  });

  it("reports OPS_UNREADABLE for the fail-closed hold, which is not operator intent", () => {
    markRadiologyJobConsumerRegistered(new Date("2026-08-17T20:00:00Z"));
    recordRadiologyJobCronTick({
      at: new Date("2026-08-17T20:01:00Z"),
      peak: false,
      aiBlocked: true,
      dueAi: 0,
      ran: 0,
      skipped: "ops_unreadable_fail_closed",
    });
    const r = deriveRadiologyJobConsumerHealth(getRadiologyJobConsumerHeartbeat(), {
      queueDepth: 2456,
      running: 0,
      nightWindow: true,
      now: new Date("2026-08-17T20:01:10Z"),
    });
    expect(r.status).toBe("OPS_UNREADABLE");
    expect(r.detail).toMatch(/fail-closed/i);
  });

  /**
   * Un-pausing has to show up as fast as the drain resumes it. If a later tick
   * left the pause reason set, the panel would keep saying PAUSED over a lane
   * that is already claiming jobs.
   */
  it("drops the pause reason as soon as a tick reaches the claim path", () => {
    markRadiologyJobConsumerRegistered(new Date("2026-08-17T20:00:00Z"));
    recordRadiologyJobCronTick({
      at: new Date("2026-08-17T20:01:00Z"),
      peak: false,
      aiBlocked: true,
      dueAi: 0,
      ran: 0,
      skipped: "overnight_paused",
    });
    expect(getRadiologyJobConsumerHeartbeat().lastSkippedReason).toBe("overnight_paused");
    recordRadiologyJobCronTick({
      at: new Date("2026-08-17T20:02:00Z"),
      peak: false,
      aiBlocked: false,
      dueAi: 3,
      ran: 1,
      claimedJobId: 4412,
      claimedType: "ai_shadow_pipeline",
      outcome: "success",
      skipped: null,
    });
    expect(getRadiologyJobConsumerHeartbeat().lastSkippedReason).toBeNull();
    const r = deriveRadiologyJobConsumerHealth(getRadiologyJobConsumerHeartbeat(), {
      queueDepth: 2455,
      running: 0,
      nightWindow: true,
      now: new Date("2026-08-17T20:02:10Z"),
    });
    expect(r.status).toBe("HEALTHY");
  });

  it("is HEALTHY when lastRan>0 even if due jobs remain (short fail is still progress)", () => {
    markRadiologyJobConsumerRegistered(new Date("2026-08-17T20:00:00Z"));
    recordRadiologyJobCronTick({
      at: new Date("2026-08-17T20:01:00Z"),
      peak: false,
      aiBlocked: false,
      dueAi: 20,
      ran: 1,
      claimedJobId: 99,
      claimedType: "ai_shadow_pipeline",
      outcome: "retrying",
    });
    const r = deriveRadiologyJobConsumerHealth(getRadiologyJobConsumerHeartbeat(), {
      queueDepth: 3576,
      running: 0,
      nightWindow: true,
      now: new Date("2026-08-17T20:01:10Z"),
    });
    expect(r.status).toBe("HEALTHY");
  });

  it("is HEALTHY while a job is running even if the wrapping tick is older than 2.5 min", () => {
    markRadiologyJobConsumerRegistered(new Date("2026-08-17T20:00:00Z"));
    recordRadiologyJobCronTick({
      at: new Date("2026-08-17T20:00:00Z"),
      peak: false,
      aiBlocked: false,
      dueAi: 20,
      ran: 0,
    });
    const r = deriveRadiologyJobConsumerHealth(getRadiologyJobConsumerHeartbeat(), {
      queueDepth: 20,
      running: 1,
      nightWindow: true,
      now: new Date("2026-08-17T20:05:00Z"),
    });
    expect(r.status).toBe("HEALTHY");
  });

  it("does not call ENABLE_SCHEDULERS + staleRunning=0 a healthy worker", () => {
    // Regression: getOvernightDiagnostics used to report worker:"healthy"
    // whenever ENABLE_SCHEDULERS was on and staleRunning===0, even with
    // pending=3693 / running=0 and no tick. Unregistered must be STOPPED.
    process.env.ENABLE_SCHEDULERS = "1";
    const r = deriveRadiologyJobConsumerHealth(getRadiologyJobConsumerHeartbeat(), {
      queueDepth: 3693,
      running: 0,
      nightWindow: true,
    });
    expect(r.status).toBe("STOPPED");
  });
});
