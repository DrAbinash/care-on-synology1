import { describe, expect, it } from "vitest";
import {
  compareOvernightWorklistRows,
  formatRelativeAgo,
  OVERNIGHT_STATUS_STYLE,
  overnightStatusMatches,
  type OvernightAiPayload,
  type OvernightDisplayStatus,
} from "./overnightAiDraft";

function ai(status: OvernightDisplayStatus, jobId: number, queuePosition: number | null): OvernightAiPayload {
  return {
    displayStatus: status,
    jobId,
    jobStatus: "pending",
    queuedAt: "t",
    startedAt: null,
    completedAt: null,
    lastAttemptAt: null,
    attemptCount: 0,
    lastError: null,
    queuePosition,
    stale: false,
    canCancel: false,
    canRetry: false,
  };
}

describe("overnight AI worklist formatters", () => {
  it("formats queue age without promising a completion time", () => {
    const now = new Date("2026-08-17T12:00:00Z").getTime();
    expect(formatRelativeAgo("2026-08-17T11:42:00Z", now)).toBe("18 min ago");
  });

  it("status chips group RETRYING with queued, STUCK with error, and isolate EMPTY/QUARANTINED", () => {
    expect(overnightStatusMatches("RETRYING", "queued")).toBe(true);
    expect(overnightStatusMatches("STUCK", "error")).toBe(true);
    expect(overnightStatusMatches("RUNNING", "queued")).toBe(false);
    expect(overnightStatusMatches("EMPTY", "empty")).toBe(true);
    expect(overnightStatusMatches("EMPTY", "ready")).toBe(false);
    expect(overnightStatusMatches("QUARANTINED", "quarantined")).toBe(true);
    expect(overnightStatusMatches("QUARANTINED", "ready")).toBe(false);
  });

  it("a gate-refused row is not a queued promise: HELD/OUT_OF_WINDOW stay out of the queued chip", () => {
    expect(overnightStatusMatches("HELD", "queued")).toBe(false);
    expect(overnightStatusMatches("OUT_OF_WINDOW", "queued")).toBe(false);
    expect(overnightStatusMatches("HELD", "all")).toBe(true);
    expect(overnightStatusMatches("OUT_OF_WINDOW", "error")).toBe(false);
    expect(OVERNIGHT_STATUS_STYLE["HELD"]).toBeTruthy();
    expect(OVERNIGHT_STATUS_STYLE["OUT_OF_WINDOW"]).toBeTruthy();
  });

  it("sorts stalled rows with the queue group, FIFO by queue position", () => {
    const rows = [
      { overnightAi: ai("HELD", 10, null) },
      { overnightAi: ai("QUEUED", 30, 1) },
      { overnightAi: ai("OUT_OF_WINDOW", 20, null) },
    ];
    const sorted = [...rows].sort(compareOvernightWorklistRows);
    // queue position 1 wins; the two positionless stalled rows follow in
    // insertion order (stable sort ties).
    expect(sorted.map((r) => r.overnightAi!.displayStatus)).toEqual(["QUEUED", "HELD", "OUT_OF_WINDOW"]);
  });
});
