import { describe, it, expect } from "vitest";
import { doctorLabel, historyEntries, diagnosisEntries, splitLines, redeliverySummary } from "./referralDisplay";

// Every input below is the literal string CARE holds for the 2026-11-27 HOPE
// referral for a synthetic UHID, taken from the printed prescription it came from.

describe("doctorLabel", () => {
  it("does not stack a second title on a name that already carries one", () => {
    // The bug on screen: "Dr Dr. Q. Example (NEUROSURGEON)".
    expect(doctorLabel("Dr. Q. Example")).toBe("Dr. Q. Example");
    expect(doctorLabel("Dr Rao")).toBe("Dr Rao");
  });

  it("still supplies the title when HOPE sends a bare name", () => {
    expect(doctorLabel("Q. Example")).toBe("Dr Q. Example");
  });

  it("has something to show for a referral with no doctor recorded", () => {
    expect(doctorLabel(null)).toBe("—");
    expect(doctorLabel("   ")).toBe("—");
  });

  it("leaves a name whose first word merely starts like a title alone", () => {
    expect(doctorLabel("DRAVIDA SASTRY")).toBe("Dr DRAVIDA SASTRY");
    expect(doctorLabel("NAGESH RAO")).toBe("Dr NAGESH RAO");
  });
});

describe("historyEntries", () => {
  it("keeps the complaints HOPE wrote on separate lines separate", () => {
    expect(historyEntries("Headache\nRadiculopathy\nGhabrahat")).toEqual([
      "Headache",
      "Radiculopathy",
      "Ghabrahat",
    ]);
  });

  it("does not invent boundaries in a sentence that is genuinely one line", () => {
    expect(historyEntries("Headache Radiculopathy Ghabrahat")).toEqual([
      "Headache Radiculopathy Ghabrahat",
    ]);
  });

  it("is empty rather than an empty string when there is no history", () => {
    expect(historyEntries("")).toEqual([]);
    expect(historyEntries(null)).toEqual([]);
  });
});

describe("diagnosisEntries", () => {
  it("splits two ICD entries run together by a collapsed newline", () => {
    expect(diagnosisEntries("R51.9 — Headache, unspecified G43.9 — Migraine, unspecified")).toEqual([
      "R51.9 — Headache, unspecified",
      "G43.9 — Migraine, unspecified",
    ]);
  });

  it("splits on the newline HOPE actually sends", () => {
    expect(diagnosisEntries("R51.9 — Headache, unspecified\nG43.9 — Migraine, unspecified")).toEqual([
      "R51.9 — Headache, unspecified",
      "G43.9 — Migraine, unspecified",
    ]);
  });

  it("leaves a single diagnosis whole instead of splitting it in two", () => {
    expect(diagnosisEntries("R51.9 — Headache, unspecified")).toEqual([
      "R51.9 — Headache, unspecified",
    ]);
  });

  it("leaves prose without a code shape whole", () => {
    expect(diagnosisEntries("ABDOMINAL PAIN — for two weeks")).toEqual([
      "ABDOMINAL PAIN — for two weeks",
    ]);
  });

  it("accepts a dotted sub-category and an ASCII dash", () => {
    expect(diagnosisEntries("I10 - Essential hypertension E11.9 - Type 2 diabetes")).toEqual([
      "I10 - Essential hypertension",
      "E11.9 - Type 2 diabetes",
    ]);
  });
});

describe("splitLines", () => {
  it("drops blank lines between entries", () => {
    expect(splitLines("a\n\n \nb\r\n")).toEqual(["a", "b"]);
  });
});

describe("redeliverySummary", () => {
  const ev = (eventType: string, payload: unknown = null) => ({ eventType, payload });

  it("says nothing happened when there is no re-delivery", () => {
    expect(redeliverySummary([])).toEqual({ added: 0, withdrawn: [], refused: [] });
    expect(redeliverySummary(null)).toEqual({ added: 0, withdrawn: [], refused: [] });
    expect(redeliverySummary([ev("referral.received"), ev("referral.item_count_mismatch", { expectedItemCount: 8 })]))
      .toEqual({ added: 0, withdrawn: [], refused: [] });
  });

  it("reads the payload keys the receiver actually writes", () => {
    // Pinned against services/integration/referralIngest.ts: `added`, `withdrawn`
    // on the reconcile event and `wouldAdd` on the refusal. A key renamed on
    // either side would otherwise leave the banner permanently blank.
    const summary = redeliverySummary([
      ev("referral.redelivery_reconciled", { added: 4, addedNames: ["2D ECHO"], withdrawn: ["ECG"], storedItemCount: 8 }),
    ]);
    expect(summary).toEqual({ added: 4, withdrawn: ["ECG"], refused: [] });
  });

  it("adds up every re-delivery, because the trail arrives newest first", () => {
    const summary = redeliverySummary([
      ev("referral.redelivery_reconciled", { added: 3, withdrawn: ["USG KUB"] }),
      ev("referral.received"),
      ev("referral.redelivery_reconciled", { added: 4, withdrawn: ["USG KUB", "ECG"] }),
    ]);
    expect(summary.added).toBe(7);
    // A line withdrawn twice is reported once.
    expect(summary.withdrawn).toEqual(["USG KUB", "ECG"]);
  });

  it("keeps a refusal separate from an addition", () => {
    const summary = redeliverySummary([
      ev("referral.redelivery_refused", { wouldAdd: ["BONE DENSITOMETRY", "CT HEAD"] }),
    ]);
    expect(summary.added).toBe(0);
    expect(summary.refused).toEqual(["BONE DENSITOMETRY", "CT HEAD"]);
  });

  it("does not invent a count from a malformed payload", () => {
    expect(redeliverySummary([ev("referral.redelivery_reconciled", { added: "x" })]).added).toBe(0);
    expect(redeliverySummary([ev("referral.redelivery_reconciled")]).added).toBe(0);
    expect(redeliverySummary([ev("referral.redelivery_reconciled", { added: -3 })]).added).toBe(0);
  });
});
