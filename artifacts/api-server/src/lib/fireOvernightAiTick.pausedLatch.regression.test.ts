/**
 * Regression: an operator pause of the overnight lane must not latch the
 * drain's re-entrancy flag.
 *
 * Measured in production 2026-11-26: `ai_scheduler_config.overnight_ops_json`
 * carried `paused=true` ("OVERNIGHT AI PAUSED — operator"), and the consumer
 * heartbeat was frozen at the boot's very first poll — 23,324 s old — because
 * the paused return left the tick through a `try` whose only handler is a
 * `catch`, so `overnightAiTickInFlight` was never cleared and every later tick
 * answered `skipped:"in_flight"` before stamping the heartbeat. The drain was
 * un-revivable without a container restart, and the diagnostics panel reported
 * it as a dead worker that had to be redeployed.
 *
 * The two early exits that used to bypass the reset are both covered here:
 * the operator pause and the fail-closed-on-unreadable-ops path.
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import { hasDatabaseUrl } from "../testSupport/apiTestApp";

const dbAvailable = hasDatabaseUrl();

describe.skipIf(!dbAvailable)("fireOvernightAiTick × operator pause (in-flight latch)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("a second paused tick still runs the drain body instead of returning in_flight", async () => {
    const clinical = await import("./ai/clinicalConfigService");
    const visionCfg = await import("./ai/overnightVisionConfig");
    const peak = await import("./clinicPeakHours");
    const heartbeat = await import("./radiologyJobConsumerHeartbeat");
    const { fireOvernightAiTick } = await import("../cron");

    heartbeat.resetRadiologyJobConsumerHeartbeatForTests();
    heartbeat.markRadiologyJobConsumerRegistered(new Date());
    vi.spyOn(peak, "isClinicPeakHours").mockReturnValue(false);
    vi.spyOn(clinical, "getSchedulerConfig").mockResolvedValue({
      ...clinical.DEFAULT_SCHEDULER,
      maxConcurrentJobs: 1,
    });
    vi.spyOn(visionCfg, "getOvernightVisionInferenceOptions").mockResolvedValue({
      policy: { overnightPaused: true },
    } as never);

    const first = await fireOvernightAiTick();
    expect(first.skipped).toBe("overnight_paused");
    expect(heartbeat.getRadiologyJobConsumerHeartbeat().lastCronTickAt).not.toBeNull();

    // The 60 s timer and the minute cron both call this again with no jobId.
    const second = await fireOvernightAiTick();
    expect(second.skipped).toBe("overnight_paused");
    const third = await fireOvernightAiTick();
    expect(third.skipped).toBe("overnight_paused");
  });

  test("the fail-closed-on-unreadable-ops exit releases the flag too", async () => {
    const clinical = await import("./ai/clinicalConfigService");
    const visionCfg = await import("./ai/overnightVisionConfig");
    const peak = await import("./clinicPeakHours");
    const heartbeat = await import("./radiologyJobConsumerHeartbeat");
    const { fireOvernightAiTick } = await import("../cron");

    heartbeat.resetRadiologyJobConsumerHeartbeatForTests();
    heartbeat.markRadiologyJobConsumerRegistered(new Date());
    vi.spyOn(peak, "isClinicPeakHours").mockReturnValue(false);
    vi.spyOn(clinical, "getSchedulerConfig").mockResolvedValue({
      ...clinical.DEFAULT_SCHEDULER,
      maxConcurrentJobs: 1,
    });
    vi.spyOn(visionCfg, "getOvernightVisionInferenceOptions").mockRejectedValue(
      new Error("config read failed"),
    );

    const first = await fireOvernightAiTick();
    expect(first.skipped).toBe("ops_unreadable_fail_closed");
    const second = await fireOvernightAiTick();
    expect(second.skipped).toBe("ops_unreadable_fail_closed");
  });
});
