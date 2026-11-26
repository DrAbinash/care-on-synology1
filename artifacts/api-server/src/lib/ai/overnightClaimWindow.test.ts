/**
 * Pure tests for the ONE claim rule the overnight drain enforces.
 *
 * The bug these pin is structural, not arithmetic: the Study age window used to be
 * applied only by the night-batch preview/run, while the claim SQL looked at nothing
 * but the legacy cutover hold. Un-pausing (or releasing) therefore replayed every row
 * the queue had ever accumulated. So the tests below assert that the window is part of
 * the SAME predicate the hold is, and that a count taken under the window cannot
 * describe an excluded row as claimable.
 *
 * These check the pure bucket twin and the SHAPE of the generated SQL. That the SQL
 * and the buckets agree on real rows is proven against Postgres in
 * radiologyJobs.claim.request.test.ts.
 */
import { describe, expect, it } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  buildOvernightClaimSql,
  classifyOvernightClaimBucket,
  describeOvernightClaimWindow,
  resolveOvernightClaimWindow,
} from "./overnightClaimWindow";
import { DEFAULT_OVERNIGHT_OPS, isJobHeldByLegacyBacklog, parseOvernightOpsJson } from "./overnightOpsControls";
import { isInstantInStudyAgeWindow, resolveStudyAgeBounds } from "./studyAgeWindow";

const CUT = new Date("2026-08-21T12:00:00.000Z");
const NOW = new Date("2026-08-24T12:00:00.000Z");
const AGE_48H = new Date("2026-08-22T12:00:00.000Z");

function ops(over: Record<string, unknown> = {}) {
  return parseOvernightOpsJson({ ...DEFAULT_OVERNIGHT_OPS, ...over });
}

function win(studyAgeWindow: string, over: Record<string, unknown> = {}) {
  return resolveOvernightClaimWindow({ ops: ops(over), studyAgeWindow, now: NOW });
}

const HELD = { legacyHoldBefore: CUT.toISOString(), legacyHoldExplicitlyReleased: false };

const dialect = new PgDialect();

/** Render a fragment the way the Postgres driver would, so the test reads the SQL
 *  Postgres actually receives instead of a re-implementation of the rule. */
function render(fragment: ReturnType<typeof buildOvernightClaimSql>): { text: string; params: string[] } {
  const q = dialect.sqlToQuery(fragment);
  const stamps = (q.params ?? []).map((p) =>
    p instanceof Date ? p.toISOString() : String(p),
  );
  return { text: q.sql, params: stamps };
}

describe("resolveOvernightClaimWindow", () => {
  it("window=all with no hold adds NOTHING to the claim SQL", () => {
    const w = win("all");
    expect(w.ageFrom).toBeNull();
    expect(w.holdBefore).toBeNull();
    expect(render(buildOvernightClaimSql(w))).toEqual({ text: "", params: [] });
    expect(render(buildOvernightClaimSql(null)).text).toBe("");
    expect(render(buildOvernightClaimSql(undefined)).text).toBe("");
  });

  it("composes the cutover hold and the rolling window into one predicate", () => {
    const w = win("last_48h", HELD);
    expect(w.holdBefore?.toISOString()).toBe(CUT.toISOString());
    expect(w.ageFrom?.toISOString()).toBe(AGE_48H.toISOString());
    const { text, params } = render(buildOvernightClaimSql(w));
    // both bounds reach Postgres as bound parameters, never string-interpolated
    expect(params.filter((p) => /\d{4}-\d{2}-\d{2}T/.test(p)).sort())
      .toEqual([AGE_48H.toISOString(), CUT.toISOString()].sort());
    expect(text).toContain("q.created_at >=");
  });

  it("window=all keeps the hold-only predicate (no invented age bound)", () => {
    const w = win("all", HELD);
    expect(w.ageFrom).toBeNull();
    const { params } = render(buildOvernightClaimSql(w));
    expect(params.filter((p) => /\d{4}-\d{2}-\d{2}T/.test(p))).toEqual([CUT.toISOString()]);
  });

  it("an explicit release_all clears the hold but NOT the window", () => {
    const w = win("last_24h", { ...HELD, legacyHoldExplicitlyReleased: true });
    expect(w.holdBefore).toBeNull();
    expect(w.ageFrom?.toISOString())
      .toBe(new Date(NOW.getTime() - 24 * 3600_000).toISOString());
    // release_all alone must not widen the drain to the whole backlog
    expect(classifyOvernightClaimBucket(w, { id: 1, createdAt: "2026-08-19T00:00:00.000Z" }))
      .toBe("out_of_window");
  });

  it("custom with no bounds is unbounded, matching the batch preview", () => {
    const w = win("custom");
    expect(w.window).toBe("custom");
    expect(w.ageFrom).toBeNull();
    expect(render(buildOvernightClaimSql(w)).text).toBe("");
  });

  it("an allowlisted id is bound into the SQL as an id, and still gates the rest", () => {
    const w = win("last_48h", { ...HELD, legacyReleasedJobIds: [4376] });
    const { params } = render(buildOvernightClaimSql(w));
    expect(params).toContain("4376");
    expect(classifyOvernightClaimBucket(w, { id: 4376, createdAt: "2026-08-19T00:00:00.000Z" }))
      .toBe("eligible");
    expect(classifyOvernightClaimBucket(w, { id: 4377, createdAt: "2026-08-19T00:00:00.000Z" }))
      .toBe("held_legacy");
  });
});

describe("classifyOvernightClaimBucket", () => {
  const w = win("last_48h", HELD);

  it("splits pre-cutover, post-cutover-but-stale and claimable", () => {
    expect(classifyOvernightClaimBucket(w, { id: 1, createdAt: "2026-08-20T00:00:00.000Z" }))
      .toBe("held_legacy");
    expect(classifyOvernightClaimBucket(w, { id: 2, createdAt: "2026-08-21T18:00:00.000Z" }))
      .toBe("out_of_window");
    expect(classifyOvernightClaimBucket(w, { id: 3, createdAt: "2026-08-24T11:59:00.000Z" }))
      .toBe("eligible");
  });

  it("the hold outranks the window, so a pre-cutover row is counted once", () => {
    // CUT is also older than the 48h floor — it must read as HELD, not as window noise.
    expect(classifyOvernightClaimBucket(w, { id: 4, createdAt: "2026-08-21T11:59:00.000Z" }))
      .toBe("held_legacy");
  });

  it("agrees with the hold rule the settings screen already uses", () => {
    // Independent oracle: isJobHeldByLegacyBacklog is the pre-existing hold decision,
    // tested on its own. The new bucket function must not invent a second one.
    const stamps = [
      "2026-08-01T00:00:00.000Z",
      "2026-08-21T11:59:00.000Z",
      CUT.toISOString(),
      "2026-08-21T18:00:00.000Z",
      "2026-08-24T11:00:00.000Z",
    ];
    for (const over of [
      {},
      HELD,
      { ...HELD, legacyHoldExplicitlyReleased: true },
      { ...HELD, legacyReleasedJobIds: [3] },
    ]) {
      const o = ops(over);
      for (const studyAgeWindow of ["all", "last_24h", "last_48h", "last_7d"]) {
        const w2 = resolveOvernightClaimWindow({ ops: o, studyAgeWindow, now: NOW });
        for (const id of [3, 7]) {
          for (const createdAt of stamps) {
            const held = isJobHeldByLegacyBacklog(o, { id, createdAt });
            const bucket = classifyOvernightClaimBucket(w2, { id, createdAt });
            expect(bucket === "held_legacy", JSON.stringify({ over, studyAgeWindow, id, createdAt }))
              .toBe(held);
          }
        }
      }
    }
  });

  it("applies the window's lower bound, and only that, on the row's own instant", () => {
    // Independent oracle for the age half: resolveStudyAgeBounds is the same bounds
    // the night-batch preview uses. The claim deliberately ignores the UPPER bound —
    // "Today" rolls at midnight, and an upper bound would strand in-window work.
    const w2 = win("last_48h");
    const bounds = resolveStudyAgeBounds({ window: "last_48h", now: NOW });
    for (const createdAt of ["2026-08-01T00:00:00.000Z", "2026-08-22T11:59:00.000Z", AGE_48H.toISOString(), "2026-08-24T11:00:00.000Z"]) {
      const inAgeWindow = isInstantInStudyAgeWindow(new Date(createdAt), bounds);
      expect(classifyOvernightClaimBucket(w2, { id: 1, createdAt }))
        .toBe(inAgeWindow ? "eligible" : "out_of_window");
    }
    // the documented lower-bound-only choice, pinned against the bounds helper
    const future = new Date(NOW.getTime() + 3600_000).toISOString();
    expect(isInstantInStudyAgeWindow(new Date(future), bounds)).toBe(false);
    expect(classifyOvernightClaimBucket(w2, { id: 2, createdAt: future })).toBe("eligible");
  });

  it("an allowlisted id is claimable even when both gates exclude it", () => {
    const w2 = win("last_48h", { ...HELD, legacyReleasedJobIds: [77] });
    expect(classifyOvernightClaimBucket(w2, { id: 77, createdAt: "2026-08-01T00:00:00.000Z" }))
      .toBe("eligible");
    expect(isJobHeldByLegacyBacklog(ops({ ...HELD, legacyReleasedJobIds: [77] }), { id: 77, createdAt: "2026-08-01T00:00:00.000Z" }))
      .toBe(false);
  });

  it("the production shape: 26 rows in window, thousands outside it", () => {
    // 2026-11-26 census: the release_all that was feared would replay 2,472 rows
    // across 225 studies. Under last_48h with the hold released, none of the old
    // rows are eligible — the drain claims only what arrived in the window.
    const w2 = win("last_48h", { ...HELD, legacyHoldExplicitlyReleased: true });
    const backlog = Array.from({ length: 2472 }, (_, i) => ({
      id: 1000 + i,
      // all of it older than the 48h floor: Aug 10 – Aug 21, i.e. pre-cutover era
      createdAt: new Date(Date.UTC(2026, 7, 10, 6) + (i % 12) * 86400_000).toISOString(),
    }));
    const fresh = Array.from({ length: 26 }, (_, i) => ({
      id: 90000 + i,
      createdAt: new Date(NOW.getTime() - i * 3600_000).toISOString(),
    }));
    const all = [...backlog, ...fresh];
    const counts = { eligible: 0, held_legacy: 0, out_of_window: 0 };
    for (const row of all) counts[classifyOvernightClaimBucket(w2, row)]++;
    expect(counts.held_legacy).toBe(0);
    expect(counts.eligible).toBe(26);
    expect(counts.out_of_window).toBe(2472);
  });
});

describe("describeOvernightClaimWindow", () => {
  it("names the window and its floor so every surface can say WHY nothing is claimable", () => {
    const label = describeOvernightClaimWindow(win("last_48h", HELD));
    expect(label).toContain("last_48h");
    expect(label).toContain(AGE_48H.toISOString());
    expect(describeOvernightClaimWindow(win("all"))).toBe("study age window all");
  });
});
