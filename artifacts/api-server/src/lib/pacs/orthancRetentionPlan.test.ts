/**
 * The ERP-side retention planner must agree with the sidecar that deletes.
 *
 * `build_plan` in care-pacs/orthanc-retention/orthanc_retention.py is the
 * authority: it orders by Orthanc `LastUpdate` (arrival), stops at the first study
 * inside the protected window, and defers everything younger. This file pins the
 * TypeScript port against that behaviour with frozen clocks, because an
 * independently written "what would be deleted" view is worse than none — the
 * admin arms the real purge from what this says.
 *
 * Known, immaterial difference from Python: `Math.round` rounds half up,
 * `round(x, 1)` rounds half to even. It only moves the displayed `ageMinutes` of a
 * study sitting exactly 0.05 min off a minute boundary, and never the victim set,
 * which is decided by ordering and counts.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildRetentionPlan,
  collectRetentionCandidates,
  evaluateRetentionPolicy,
  parseOrthancLastUpdate,
  shapeRetentionPreview,
  type RetentionCandidate,
} from "./orthancRetentionPlan";

const NOW = new Date(2026, 10, 20, 12, 0, 0, 0);

function minutesAgo(minutes: number): Date {
  return new Date(NOW.getTime() - minutes * 60_000);
}

/** `n` studies arriving `spacingMinutes` apart, index 0 the OLDEST arrival. */
function arrivals(n: number, spacingMinutes = 10): RetentionCandidate[] {
  return Array.from({ length: n }, (_, i) => ({
    studyId: `s${i}`,
    uid: `1.2.826.0.1.3680043.10.${i}`,
    lastUpdate: minutesAgo((n - i) * spacingMinutes),
  }));
}

describe("parseOrthancLastUpdate", () => {
  it("reads a naive Orthanc timestamp as local wall-clock time", () => {
    // The sidecar compares naive LastUpdate against naive now(). Parsing as UTC
    // here would shift every age by the machine's offset from UTC and quietly
    // move the protected-window boundary.
    expect(parseOrthancLastUpdate("20261120T134512.500")).toEqual(
      new Date(2026, 10, 20, 13, 45, 12, 500),
    );
  });

  it("accepts the whole-second form and rejects junk", () => {
    expect(parseOrthancLastUpdate("20261120T134512")).toEqual(
      new Date(2026, 10, 20, 13, 45, 12, 0),
    );
    expect(parseOrthancLastUpdate("")).toBeNull();
    expect(parseOrthancLastUpdate(null)).toBeNull();
    expect(parseOrthancLastUpdate("not a date")).toBeNull();
  });
});

describe("buildRetentionPlan — mirrors the sidecar", () => {
  it("reports not armed at or below the trigger, and deletes nothing", () => {
    const plan = buildRetentionPlan(arrivals(400), {
      count: 400, keepStudies: 500, cleanupTrigger: 520, minAgeMinutes: 60, now: NOW,
    });
    expect(plan.armed).toBe(false);
    expect(plan.victims).toHaveLength(0);
    expect(plan.needToDelete).toBe(0);
    expect(plan.wouldRemain).toBe(400);
    expect(plan.reason).toBe("400 studies at or below trigger 520");
  });

  it("takes exactly count minus keep, oldest arrival first", () => {
    const plan = buildRetentionPlan(arrivals(1000), {
      count: 1000, keepStudies: 500, cleanupTrigger: 520, minAgeMinutes: 60, now: NOW,
    });
    expect(plan.armed).toBe(true);
    expect(plan.needToDelete).toBe(500);
    expect(plan.victims).toHaveLength(500);
    expect(plan.wouldRemain).toBe(500);
    expect(plan.deferred).toHaveLength(0);
    expect(plan.victims[0].studyId).toBe("s0");
    expect(plan.victims[499].studyId).toBe("s499");
    expect(plan.victims[0].reason).toBe("oldest LastUpdate, store is over keep=500");
  });

  it("defers the whole tail at the first study inside the protected window", () => {
    const entries: RetentionCandidate[] = [
      ...arrivals(2, 600),
      { studyId: "fresh", uid: "u.fresh", lastUpdate: minutesAgo(10) },
      { studyId: "fresher", uid: "u.fresher", lastUpdate: minutesAgo(2) },
    ];
    const plan = buildRetentionPlan(entries, {
      count: 4, keepStudies: 1, cleanupTrigger: 2, minAgeMinutes: 60, now: NOW,
    });
    // needToDelete is 3, but the deleter breaks at "fresh", so only 2 go and both
    // remaining studies are named as deferred rather than quietly dropped.
    expect(plan.needToDelete).toBe(3);
    expect(plan.victims.map((v) => v.studyId)).toEqual(["s0", "s1"]);
    expect(plan.deferred.map((v) => v.studyId)).toEqual(["fresh", "fresher"]);
    expect(plan.deferred[0].reason).toBe("protected: under 60min old");
    expect(plan.wouldRemain).toBe(2);
  });

  it("orders by arrival, not by StudyDate", () => {
    // The clinically newer study arrived first, so arming deletes it. This is the
    // property the admin has to see before trusting the switch.
    const entries: RetentionCandidate[] = [
      { studyId: "arrived-first", uid: "u.newer-content", lastUpdate: minutesAgo(10_000) },
      { studyId: "arrived-later", uid: "u.older-content", lastUpdate: minutesAgo(5_000) },
    ];
    const plan = buildRetentionPlan(entries, {
      count: 2, keepStudies: 1, cleanupTrigger: 1, minAgeMinutes: 60, now: NOW,
    });
    expect(plan.victims.map((v) => v.studyId)).toEqual(["arrived-first"]);
  });

  it("never deletes more than the studies it could read", () => {
    // count is the whole store; a study with an unreadable LastUpdate is skipped by
    // the sidecar too, so victims come up short of needToDelete and nothing is
    // invented for the unreadable remainder.
    const plan = buildRetentionPlan(arrivals(3, 600), {
      count: 1000, keepStudies: 500, cleanupTrigger: 520, minAgeMinutes: 60, now: NOW,
    });
    expect(plan.needToDelete).toBe(500);
    expect(plan.victims).toHaveLength(3);
    expect(plan.wouldRemain).toBe(997);
  });

  it("does not reorder the caller's array", () => {
    const entries: RetentionCandidate[] = [
      { studyId: "new", uid: "u1", lastUpdate: minutesAgo(1) },
      { studyId: "old", uid: "u2", lastUpdate: minutesAgo(900) },
    ];
    buildRetentionPlan(entries, {
      count: 2, keepStudies: 1, cleanupTrigger: 1, minAgeMinutes: 60, now: NOW,
    });
    expect(entries.map((e) => e.studyId)).toEqual(["new", "old"]);
  });
});

describe("evaluateRetentionPolicy — the single deletion gate", () => {
  it("stays unarmed on a bare switch with no numbers ever written", () => {
    const state = evaluateRetentionPolicy({ orthanc_auto_retention_enabled: "true" });
    expect(state).toEqual({
      enabled: false, keepStudies: 0, cleanupTrigger: 0, policyConfigured: false, dryRun: true,
    });
  });

  it("arms only above a usable pair, and only an explicit false leaves preview", () => {
    const armed = {
      orthanc_auto_retention_enabled: "true",
      orthanc_retention_keep_studies: "1200",
      orthanc_retention_cleanup_trigger: "1400",
    };
    expect(evaluateRetentionPolicy(armed)).toMatchObject({ enabled: true, policyConfigured: true, dryRun: true });
    expect(evaluateRetentionPolicy({ ...armed, orthanc_retention_preview_only: "false" }))
      .toMatchObject({ enabled: true, dryRun: false });
    // "false" is the only value that lets it delete; a typo keeps the safety on.
    expect(evaluateRetentionPolicy({ ...armed, orthanc_retention_preview_only: "FALSE" }).dryRun).toBe(true);
    expect(evaluateRetentionPolicy({ ...armed, orthanc_retention_cleanup_trigger: "1200" }))
      .toMatchObject({ enabled: false, policyConfigured: false, keepStudies: 0 });
  });
});

describe("collectRetentionCandidates", () => {
  const savedInternal = process.env.ORTHANC_INTERNAL_URL;
  const savedPlain = process.env.ORTHANC_URL;

  afterEach(() => {
    vi.unstubAllGlobals();
    process.env.ORTHANC_INTERNAL_URL = savedInternal;
    process.env.ORTHANC_URL = savedPlain;
  });

  function stubOrthanc(responses: Record<string, unknown>) {
    return vi.fn(async (input: unknown) => {
      const path = String(input).replace(/^https?:\/\/[^/]+/, "");
      const body = responses[path];
      if (body === undefined) {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      return { ok: true, status: 200, json: async () => body };
    });
  }

  it("refuses rather than guessing when no Orthanc is configured", async () => {
    delete process.env.ORTHANC_INTERNAL_URL;
    delete process.env.ORTHANC_URL;
    const swept = await collectRetentionCandidates();
    expect(swept.error).toMatch(/not configured/);
    expect(swept.count).toBe(0);
  });

  it("counts the store, skips unreadable arrivals, and says so", async () => {
    process.env.ORTHANC_INTERNAL_URL = "http://orthanc.test:8042";
    delete process.env.ORTHANC_URL;
    vi.stubGlobal("fetch", stubOrthanc({
      "/studies": ["a", "b", "c"],
      "/studies/a": { LastUpdate: "20260101T000000", MainDicomTags: { StudyInstanceUID: "u.a" } },
      "/studies/b": { MainDicomTags: {} },
      "/studies/c": { LastUpdate: "20260103T000000", MainDicomTags: { StudyInstanceUID: "u.c" } },
    }));

    const swept = await collectRetentionCandidates();
    expect(swept.error).toBeUndefined();
    // count is the whole store; only two studies have a usable arrival time.
    expect(swept.count).toBe(3);
    expect(swept.candidates.map((c) => c.studyId).sort()).toEqual(["a", "c"]);
    expect(swept.skipped).toBe(1);
    expect(swept.partial).toBe(false);
  });

  it("says partial instead of pretending it looked at everything", async () => {
    process.env.ORTHANC_INTERNAL_URL = "http://orthanc.test:8042";
    delete process.env.ORTHANC_URL;
    const ids = Array.from({ length: 5 }, (_, i) => `s${i}`);
    const responses: Record<string, unknown> = { "/studies": ids };
    for (const id of ids) responses[`/studies/${id}`] = { LastUpdate: "20260101T000000", MainDicomTags: {} };
    vi.stubGlobal("fetch", stubOrthanc(responses));

    const swept = await collectRetentionCandidates({ max: 2 });
    expect(swept.count).toBe(5);
    expect(swept.partial).toBe(true);
    expect(swept.candidates).toHaveLength(2);
    // The un-inspected studies count toward the shortfall so the UI can name it.
    expect(swept.skipped).toBe(3);
  });

  it("surfaces a failing /studies call instead of previewing an empty store", async () => {
    // "0 studies" would read as "arming deletes nothing", which is the one wrong
    // answer this endpoint must never give.
    process.env.ORTHANC_INTERNAL_URL = "http://orthanc.test:8042";
    delete process.env.ORTHANC_URL;
    vi.stubGlobal("fetch", stubOrthanc({}));
    const swept = await collectRetentionCandidates();
    expect(swept.error).toMatch(/404/);
    expect(swept.count).toBe(0);
  });
});

describe("shapeRetentionPreview", () => {
  it("reports totals that survive truncation to the sample", () => {
    const swept = { count: 30, candidates: arrivals(30), skipped: 0, partial: false, elapsedMs: 12 };
    const shaped = shapeRetentionPreview(
      {
        keep: 10,
        trigger: 20,
        minAgeMinutes: 60,
        numberSource: "pacs_settings",
        numbersFromStore: { keepStudies: "10", cleanupTrigger: "20" },
      },
      { enabled: true, dryRun: true, policyConfigured: true },
      swept,
    );
    expect(shaped.plan.victimsTotal).toBe(20);
    expect(shaped.plan.victimsSample).toHaveLength(20);
    expect(shaped.plan.wouldRemain).toBe(10);
    // The newest study that goes is the line arming draws.
    expect(shaped.plan.arrivalCut).toBe(swept.candidates[19].lastUpdate.toISOString());
    expect(shaped.inspected).toBe(30);
    expect(shaped.policy.dryRun).toBe(true);
  });

  it("has no arrival cut when nothing would be deleted", () => {
    const shaped = shapeRetentionPreview(
      {
        keep: 500,
        trigger: 520,
        minAgeMinutes: 60,
        numberSource: "request",
        numbersFromStore: { keepStudies: null, cleanupTrigger: null },
      },
      { enabled: false, dryRun: true, policyConfigured: false },
      { count: 30, candidates: arrivals(30), skipped: 0, partial: false, elapsedMs: 4 },
    );
    expect(shaped.plan.armed).toBe(false);
    expect(shaped.plan.arrivalCut).toBeNull();
    expect(shaped.numberSource).toBe("request");
  });
});
