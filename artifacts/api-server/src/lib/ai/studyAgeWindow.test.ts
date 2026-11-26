import { describe, expect, it } from "vitest";
import {
  isStudyInAgeWindow,
  parseStudyAgeWindow,
  resolveStudyAgeBounds,
  selectReprocessAdmissions,
} from "./studyAgeWindow";

/** 2026-08-17 10:00 IST = 2026-08-17 04:30 UTC */
const NOW = new Date("2026-08-17T04:30:00.000Z");

describe("study age windows", () => {
  it("does not treat Today and Last 24 hours as the same", () => {
    const yesterdayEveningIst = new Date("2026-08-16T16:30:00.000Z"); // 22:00 IST Aug 16
    expect(isStudyInAgeWindow({
      window: "today",
      createdAt: yesterdayEveningIst,
      now: NOW,
    })).toBe(false);
    expect(isStudyInAgeWindow({
      window: "last_24h",
      createdAt: yesterdayEveningIst,
      now: NOW,
    })).toBe(true);
  });

  it("includes a study from this IST calendar day in Today", () => {
    const thisMorning = new Date("2026-08-17T00:30:00.000Z"); // 06:00 IST Aug 17
    expect(isStudyInAgeWindow({
      window: "today",
      createdAt: thisMorning,
      now: NOW,
    })).toBe(true);
  });

  it("uses DICOM study date for Today when present", () => {
    expect(isStudyInAgeWindow({
      window: "today",
      studyDate: "20260817",
      createdAt: new Date("2026-08-16T01:00:00.000Z"),
      now: NOW,
    })).toBe(true);
    expect(isStudyInAgeWindow({
      window: "today",
      studyDate: "2026-08-16",
      createdAt: NOW,
      now: NOW,
    })).toBe(false);
  });

  it("applies rolling 48h / 3d / 7d from now", () => {
    const h47 = new Date(NOW.getTime() - 47 * 3600_000);
    const h49 = new Date(NOW.getTime() - 49 * 3600_000);
    const d6 = new Date(NOW.getTime() - 6 * 24 * 3600_000);
    const d8 = new Date(NOW.getTime() - 8 * 24 * 3600_000);
    expect(isStudyInAgeWindow({ window: "last_48h", createdAt: h47, now: NOW })).toBe(true);
    expect(isStudyInAgeWindow({ window: "last_48h", createdAt: h49, now: NOW })).toBe(false);
    expect(isStudyInAgeWindow({ window: "last_3d", createdAt: h49, now: NOW })).toBe(true);
    expect(isStudyInAgeWindow({ window: "last_7d", createdAt: d6, now: NOW })).toBe(true);
    expect(isStudyInAgeWindow({ window: "last_7d", createdAt: d8, now: NOW })).toBe(false);
  });

  it("all / unknown windows do not filter", () => {
    expect(parseStudyAgeWindow("nope")).toBe("all");
    expect(isStudyInAgeWindow({ window: "all", createdAt: new Date(0), now: NOW })).toBe(true);
  });

  it("custom range is inclusive of the end calendar day", () => {
    const bounds = resolveStudyAgeBounds({
      window: "custom",
      customFrom: "2026-08-16",
      customTo: "2026-08-16",
      now: NOW,
    });
    expect(isStudyInAgeWindow({
      window: "custom",
      studyDate: "2026-08-16",
      now: NOW,
      customFrom: "2026-08-16",
      customTo: "2026-08-16",
    })).toBe(true);
    expect(bounds.from?.toISOString()).toBe("2026-08-15T18:30:00.000Z");
  });
});

/**
 * The weekly reprocess sweep used to enqueue every manifest it saw, whatever the
 * operator's Study age window said, so it kept admitting work the overnight drain
 * is not allowed to claim — the backlog grew while the worker correctly idled.
 */
describe("selectReprocessAdmissions — the reprocess door", () => {
  it("refuses studies outside the window and counts them", () => {
    const rows = [
      { uid: "1.2.3.fresh", createdAt: new Date(NOW.getTime() - 6 * 3600_000) },
      { uid: "1.2.3.old-a", createdAt: new Date(NOW.getTime() - 98 * 24 * 3600_000) },
      { uid: "1.2.3.old-b", createdAt: new Date(NOW.getTime() - 97 * 24 * 3600_000) },
    ];
    expect(selectReprocessAdmissions(rows, { window: "last_48h", now: NOW })).toEqual({
      uids: ["1.2.3.fresh"],
      considered: 3,
      refusedByAgeWindow: 2,
    });
  });

  it("judges a study by the manifest row the sweep sorts first, not by its oldest revision", () => {
    // runScheduledReprocessing selects ORDER BY created_at DESC, so the newest
    // manifest row per study is the first one seen.
    const redone = { uid: "1.2.3.x", createdAt: new Date(NOW.getTime() - 3600_000) };
    const stale = { uid: "1.2.3.x", createdAt: new Date(NOW.getTime() - 98 * 24 * 3600_000) };
    expect(selectReprocessAdmissions([redone, stale], { window: "last_7d", now: NOW })).toEqual({
      uids: ["1.2.3.x"],
      considered: 1,
      refusedByAgeWindow: 0,
    });
    expect(selectReprocessAdmissions([stale, redone], { window: "last_7d", now: NOW }).uids).toEqual([]);
  });

  it("window=all re-enqueues every distinct study and skips nothing", () => {
    const epoch = new Date(0);
    const r = selectReprocessAdmissions(
      [
        { uid: "1.2.3.a", createdAt: epoch },
        { uid: "1.2.3.a", createdAt: epoch },
        { uid: "1.2.3.b", createdAt: epoch },
      ],
      { window: "all", now: NOW },
    );
    expect(r).toEqual({ uids: ["1.2.3.a", "1.2.3.b"], considered: 2, refusedByAgeWindow: 0 });
  });

  it("honours the custom bounds it is handed", () => {
    const r = selectReprocessAdmissions(
      [
        { uid: "1.2.3.march", createdAt: new Date("2026-03-10T06:00:00.000Z") },
        { uid: "1.2.3.april", createdAt: new Date("2026-04-10T06:00:00.000Z") },
      ],
      { window: "custom", customFrom: "2026-03-01", customTo: "2026-03-31", now: NOW },
    );
    expect(r.uids).toEqual(["1.2.3.march"]);
    expect(r).toEqual({ uids: ["1.2.3.march"], considered: 2, refusedByAgeWindow: 1 });
  });
});
