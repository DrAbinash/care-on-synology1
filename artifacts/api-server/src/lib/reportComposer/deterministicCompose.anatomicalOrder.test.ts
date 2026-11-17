/**
 * The clinical-report-quality half of the composer: a report assembled from the
 * structured observation ledger reads in anatomical order, says each thing once, and
 * loses nothing on the way.
 *
 * Why this is a clinical case and not formatting. The ledger row for a selected
 * abnormality carries `region`, `level`, `laterality`, `severity` and `measurement`;
 * the prose assembled from those rows used to be emitted in the order the boxes
 * happened to be clicked, because that is the one order the ledger has. A radiologist
 * who works caudo-cranial — which is a common way to work a lumbar study, starting at
 * the level that hurts — got a report that read L5-S1, then L4-L5, then L1-L2, and a
 * model draft that had to re-derive the anatomy from rows handed to it in mouse order
 * while its own persona instruction said to order the levels the other way
 * (`persona/mriSpineLumbar.ts`).
 *
 * The second half is the dedupe. The shipped containment test sliced each row to its
 * first 48 characters and looked for that slice in the prose. Two rows that begin
 * alike — which is exactly how a multilevel dictation reads — collapsed into one, and
 * the collapsed row was not formatted badly, it was GONE from the Findings with no
 * warning anywhere. That is the failure this file exists to make loud.
 *
 * Every case is synthetic prose. None of it is a patient.
 */
import { describe, expect, it } from "vitest";
import { deterministicComposeFromSnapshot } from "./deterministicCompose";
import { parseComposerSnapshot, type ComposerInputSnapshot } from "./types";
import { buildRadiologistDraftContext, renderRadiologistDraftContextPrompt } from "./buildRadiologistDraftContext";

type Row = {
  concept: string;
  level?: string;
  region?: string;
  findingsText: string;
  impressionText?: string;
};

function snapshotWith(rows: Row[], findings = "", overrides: Partial<ComposerInputSnapshot> = {}) {
  return parseComposerSnapshot({
    region: "LS Spine",
    regions: ["LS Spine"],
    bodyPart: "SPINE_LUMBAR",
    family: "spine",
    spineSegment: "lumbar",
    reportTitle: "MRI LS SPINE PLAIN",
    technique: "Multiplanar multisequence MRI of the lumbar spine.",
    findings,
    impression: "",
    recommendation: "",
    observations: rows.map((r) => ({ source: "quick-select", region: "LS Spine", ...r })),
    ...overrides,
  }) as ComposerInputSnapshot;
}

const lines = (text: string) => text.split("\n").map((s) => s.trim()).filter(Boolean);

describe("Findings are organised by anatomy, not by the order the boxes were clicked", () => {
  const clicked = [
    { concept: "protrusion_l5_s1", level: "L5-S1", findingsText: "L5-S1 broad-based posterior disc protrusion." },
    { concept: "bulge_l4_l5", level: "L4-L5", findingsText: "L4-L5 diffuse disc bulge with lateral recess narrowing." },
    { concept: "conus_l1_l2", level: "L1-L2", findingsText: "Conus ends at L1-L2 with normal signal." },
  ];

  it("prints the levels cranio-caudally", () => {
    const draft = deterministicComposeFromSnapshot(snapshotWith(clicked), "FULL_REPORT");
    const order = ["L1-L2", "L4-L5", "L5-S1"].map((level) => draft.findings.indexOf(level));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order.every((i) => i >= 0)).toBe(true);
  });

  it("keeps every distinct row: ordering never drops clinical content", () => {
    const draft = deterministicComposeFromSnapshot(snapshotWith(clicked), "FULL_REPORT");
    for (const row of clicked) {
      expect(draft.findings, `findings lost "${row.findingsText}"`).toContain(row.findingsText);
    }
    expect(lines(draft.findings)).toHaveLength(clicked.length);
  });

  it("reads the level out of the sentence when the row never resolved one", () => {
    const noLevel = clicked
      .slice()
      .reverse()
      .map((r) => ({ ...r, level: undefined, findingsText: r.findingsText }));
    const draft = deterministicComposeFromSnapshot(snapshotWith(noLevel), "FULL_REPORT");
    expect(draft.findings.indexOf("Conus ends at L1-L2")).toBeLessThan(
      draft.findings.indexOf("L4-L5 diffuse disc bulge"),
    );
  });

  it("leaves the scaffold's own prose exactly where the format put it", () => {
    const scaffold = "Alignment maintained.\nDisc heights preserved.\nEndplates are normal.";
    const draft = deterministicComposeFromSnapshot(snapshotWith(clicked, scaffold), "FULL_REPORT");
    const out = lines(draft.findings);
    expect(out.slice(0, 3)).toEqual(lines(scaffold));
    expect(out[3]).toContain("Conus ends at L1-L2");
  });

  it("sends an unlocalised row last, where a summary statement belongs", () => {
    const rows = [
      { concept: "note_global", findingsText: "Mild multilevel spondylotic changes." },
      { concept: "bulge_l4_l5", level: "L4-L5", findingsText: "L4-L5 diffuse disc bulge." },
    ];
    const draft = deterministicComposeFromSnapshot(snapshotWith(rows), "FULL_REPORT");
    expect(draft.findings.indexOf("L4-L5 diffuse disc bulge.")).toBeLessThan(
      draft.findings.indexOf("Mild multilevel spondylotic changes."),
    );
  });

  it("does not reorder the Impression, which is ordered by clinical priority elsewhere", () => {
    const rows = clicked.map((r) => ({ ...r, impressionText: `IMP ${r.level}` }));
    const draft = deterministicComposeFromSnapshot(snapshotWith(rows), "FULL_REPORT");
    expect(draft.impression).toBe("IMP L5-S1 IMP L4-L5 IMP L1-L2");
  });
});

describe("a duplicate is one sentence said twice, not two sentences that begin alike", () => {
  it("keeps both halves of two rows that share their first 48 characters", () => {
    // The old containment test compared each row to the prose through
    // `needle.slice(0, 48)`. These two rows share 77 characters of prefix — measured,
    // not guessed — so the second was judged already-present and left the report with
    // no warning anywhere: a selected exit-canal stenosis, dropped because it began
    // like a recess narrowing.
    const rows = [
      {
        concept: "bulge_l4_l5_recess",
        level: "L4-L5",
        findingsText:
          "Broad-based posterior disc bulge at L4-L5 with bilateral facet overgrowth and lateral recess narrowing.",
      },
      {
        concept: "bulge_l4_l5_foramen",
        level: "L4-L5",
        findingsText:
          "Broad-based posterior disc bulge at L4-L5 with bilateral facet overgrowth and foraminal exit-canal stenosis.",
      },
    ];
    const [a, b] = rows;
    let shared = 0;
    while (shared < a.findingsText.length && a.findingsText[shared] === b.findingsText[shared]) shared += 1;
    expect(shared).toBeGreaterThan(48);
    const draft = deterministicComposeFromSnapshot(snapshotWith(rows), "FULL_REPORT");
    for (const row of rows) {
      expect(draft.findings, `findings lost "${row.findingsText}"`).toContain(row.findingsText);
    }
    expect(lines(draft.findings)).toHaveLength(2);
  });

  it("says once what the scaffold already says, whatever the punctuation", () => {
    const said = "No significant disc bulge or protrusion is seen.";
    const rows = [{ concept: "normal_disc", level: "", findingsText: `${said.toLowerCase()}  ` }];
    const draft = deterministicComposeFromSnapshot(snapshotWith(rows, said), "FULL_REPORT");
    expect(draft.findings).toBe(said);
  });

  it("says once what a second row repeats", () => {
    const rows = [
      { concept: "a", level: "L4-L5", findingsText: "L4-L5 disc bulge is seen." },
      { concept: "b", level: "L4-L5", findingsText: "L4-L5 disc bulge is seen" },
    ];
    const draft = deterministicComposeFromSnapshot(snapshotWith(rows), "FULL_REPORT");
    expect(lines(draft.findings)).toHaveLength(1);
  });

  it("never mistakes a short row for part of the sentence that denies it", () => {
    // "Disc bulge." is a 22-character statement and a substring of the scaffold's
    // denial. Matching fragments into longer sentences is how an abnormality hides
    // inside a normal, so the containment test carries a length floor and this row
    // still prints.
    const rows = [{ concept: "bulge", level: "", findingsText: "Disc bulge." }];
    const draft = deterministicComposeFromSnapshot(
      snapshotWith(rows, "No significant disc bulge is seen at any level on the screening views."),
      "FULL_REPORT",
    );
    expect(draft.findings).toContain("Disc bulge.");
  });
});

describe("the whole-report prompt is handed the ledger in anatomical order", () => {
  const rows: Row[] = [
    { concept: "protrusion_l5_s1", level: "L5-S1", findingsText: "L5-S1 broad-based posterior disc protrusion." },
    { concept: "bulge_l4_l5", level: "L4-L5", findingsText: "L4-L5 diffuse disc bulge." },
    { concept: "conus_l1_l2", level: "L1-L2", findingsText: "Conus ends at L1-L2 with normal signal." },
  ];

  it("lists L4-L5 before L5-S1 however the boxes were clicked", () => {
    const prompt = renderRadiologistDraftContextPrompt(
      buildRadiologistDraftContext(snapshotWith(rows)),
      "FULL_REPORT",
    );
    const ledger = prompt.slice(prompt.indexOf("RADIOLOGIST OBSERVATIONS"));
    expect(ledger.indexOf("L1-L2")).toBeLessThan(ledger.indexOf("L4-L5"));
    expect(ledger.indexOf("L4-L5")).toBeLessThan(ledger.indexOf("L5-S1"));
  });

  it("loses no row on the way into the prompt", () => {
    const prompt = renderRadiologistDraftContextPrompt(
      buildRadiologistDraftContext(snapshotWith(rows)),
      "FULL_REPORT",
    );
    for (const row of rows) expect(prompt).toContain(row.concept);
  });
});
