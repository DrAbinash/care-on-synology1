import { describe, expect, it } from "vitest";
import {
  ARRIVAL_BUDGET_MS,
  describeArrival,
  formatWaited,
  judgeArrival,
} from "./aiDraftArrival";

const AT_PRESS = { jobId: 7, waitedMs: 0, pollErrors: 0 };

describe("judgeArrival: what a poll result means", () => {
  it("calls a first draft on an empty panel an arrival", () => {
    expect(judgeArrival({ shownDraftId: null, fetchedDraftId: 4182, elapsedMs: 20_000 })).toEqual({ kind: "arrived" });
  });

  it("calls a different draft an arrival when nothing was on screen, even if it is an old row", () => {
    // The panel showed nothing because `GET /api/ai/draft` 204s only when the study has
    // no draft row at all, so ANY id here is news the radiologist pressed for.
    expect(judgeArrival({ shownDraftId: null, fetchedDraftId: 1, elapsedMs: ARRIVAL_BUDGET_MS + 1 }).kind).toBe("arrived");
  });

  it("reports a changed draft id as a newer version, not as news to swap in", () => {
    expect(judgeArrival({ shownDraftId: 4182, fetchedDraftId: 4210, elapsedMs: 20_000 })).toEqual({ kind: "newer_version" });
  });

  it("keeps waiting when the poll returns the draft that is already open", () => {
    expect(judgeArrival({ shownDraftId: 4182, fetchedDraftId: 4182, elapsedMs: 40_000 })).toEqual({ kind: "waiting" });
  });

  it("keeps waiting while a draft has not landed and the budget holds", () => {
    expect(judgeArrival({ shownDraftId: null, fetchedDraftId: null, elapsedMs: ARRIVAL_BUDGET_MS - 1 })).toEqual({ kind: "waiting" });
  });

  it("expires at the budget, inclusive", () => {
    expect(judgeArrival({ shownDraftId: null, fetchedDraftId: null, elapsedMs: ARRIVAL_BUDGET_MS })).toEqual({ kind: "expired" });
    expect(judgeArrival({ shownDraftId: 4182, fetchedDraftId: 4182, elapsedMs: ARRIVAL_BUDGET_MS + 60_000 })).toEqual({ kind: "expired" });
  });

  it("prefers news over the deadline on the final poll", () => {
    // A draft that lands at 5 min 01 s is the press being honoured, not the watch timing out.
    expect(judgeArrival({ shownDraftId: null, fetchedDraftId: 9, elapsedMs: ARRIVAL_BUDGET_MS + 1_000 }).kind).toBe("arrived");
    expect(judgeArrival({ shownDraftId: 9, fetchedDraftId: 10, elapsedMs: ARRIVAL_BUDGET_MS + 1_000 }).kind).toBe("newer_version");
  });
});

describe("formatWaited", () => {
  it("prints seconds under a minute and never a negative", () => {
    expect(formatWaited(0)).toBe("0 s");
    expect(formatWaited(40_000)).toBe("40 s");
    expect(formatWaited(-5_000)).toBe("0 s");
  });

  it("drops a zero seconds remainder and keeps a non-zero one", () => {
    expect(formatWaited(60_000)).toBe("1 min");
    expect(formatWaited(80_000)).toBe("1 min 20 s");
    expect(formatWaited(300_000)).toBe("5 min");
  });
});

describe("describeArrival: the sentences the panel shows", () => {
  it("names the job the watch is following", () => {
    expect(describeArrival({ kind: "waiting" }, AT_PRESS)).toBe(
      "Waiting for the AI draft (job #7). The queue claims one film at a time, once a minute.",
    );
  });

  it("carries the waited reading once the watch has been running", () => {
    expect(describeArrival({ kind: "waiting" }, { ...AT_PRESS, waitedMs: 80_000 })).toBe(
      "Waiting for the AI draft (job #7) — 1 min 20 s so far. The queue claims one film at a time, once a minute.",
    );
  });

  it("omits the job tail when the server did not answer with an id", () => {
    expect(describeArrival({ kind: "arrived" }, { jobId: null })).toBe("The AI draft has arrived. Review it below.");
  });

  it("says a newer draft was NOT swapped in, and why", () => {
    const line = describeArrival({ kind: "newer_version" }, AT_PRESS);
    expect(line).toContain("A newer AI draft for this film has arrived (job #7), while a draft is already open.");
    expect(line).toContain("Nothing was swapped");
    expect(line).toContain("would clear which findings you have already accepted");
  });

  it("admits what it cannot see instead of inventing an outcome", () => {
    const line = describeArrival({ kind: "expired" }, { jobId: 7, waitedMs: ARRIVAL_BUDGET_MS });
    expect(line).toBe(
      "Still no AI draft 5 min after that press (job #7). This panel cannot see whether the pipeline is"
      + " running, deferred to the night batch, or failed."
      + " Switch to another film and back to check again.",
    );
    // The recovery it names is the one the panel actually performs: a study switch re-runs
    // `loadDraft()`, so "switch and back" is a door that opens rather than a consolation.
    expect(line).toContain("Switch to another film and back");
  });

  it("does not claim the job is still queued, which `GET /api/ai/draft` cannot show", () => {
    // A 204 is the same answer for "queued and running" and "the pipeline gave up", so the
    // panel must not read its own silence as a statement about the queue. The blind sentence
    // is the live subject here: the withdrawn clause used to sit in front of it.
    for (const hasDraft of [false, true]) {
      const line = describeArrival({ kind: "expired" }, { jobId: 7, waitedMs: ARRIVAL_BUDGET_MS, hasDraft });
      expect(line).toContain("This panel cannot see whether the pipeline is running");
      expect(line).not.toMatch(/stays queued|still queued|is queued|not queued/i);
    }
  });

  it("counts the checks that never reached the server", () => {
    expect(describeArrival({ kind: "waiting" }, { jobId: 7, pollErrors: 1 })).toContain("1 check did not reach the server.");
    expect(describeArrival({ kind: "waiting" }, { jobId: 7, pollErrors: 3 })).toContain("3 checks did not reach the server.");
    expect(describeArrival({ kind: "arrived" }, { jobId: 7, pollErrors: 0 })).not.toMatch(/did not reach/);
  });

  it("asks for a NEWER draft when one is already open", () => {
    // "Waiting for the AI draft" above an older draft reads as if the panel had lost it.
    expect(describeArrival({ kind: "waiting" }, { jobId: 7, hasDraft: true })).toBe(
      "Waiting for a newer AI draft (job #7). The one on screen stays open; the queue claims one film at a time, once a minute.",
    );
    expect(describeArrival({ kind: "waiting" }, { jobId: 7, hasDraft: false })).not.toContain("newer");
  });

  it("never says there is no draft while a draft is on the screen", () => {
    const line = describeArrival({ kind: "expired" }, { jobId: 7, waitedMs: ARRIVAL_BUDGET_MS, hasDraft: true });
    expect(line).toBe(
      "No newer AI draft has arrived 5 min after that press (job #7). The draft on screen is the latest the"
      + " server has returned for this film. This panel cannot see whether the pipeline is running, deferred to"
      + " the night batch, or failed. Switch to another film and back to check again.",
    );
    expect(line).not.toMatch(/Still no AI draft/i);
  });

  it("never promises a time the draft will arrive", () => {
    for (const verdict of [
      { kind: "waiting" }, { kind: "arrived" }, { kind: "newer_version" }, { kind: "expired" },
    ] as const) {
      for (const hasDraft of [false, true]) {
        const line = describeArrival(verdict, { jobId: 7, waitedMs: 90_000, pollErrors: 1, hasDraft });
        expect(line).not.toMatch(/within|should arrive|expect it|soon/i);
        expect(line).not.toMatch(/\s{2}/);
        expect(line.endsWith(".")).toBe(true);
      }
    }
  });
});
