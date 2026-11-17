/**
 * What a whole-report draft left out, and whether anybody is told.
 *
 * `detectDroppedObservations` has refused to run on `FULL_REPORT` since it was written,
 * for a reason that holds for the scaffold: a report being composed from observations
 * restructures prose, and demanding every sentence reappear would fail every honest
 * draft. `omittedTemplateAnatomy` covers the format's normals. Nothing covered the
 * abnormalities the radiologist SELECTED, so an eighteen-sentence report and a
 * three-sentence one validated identically — and the three-sentence one could simply
 * stop mentioning the exit-canal stenosis he had clicked.
 *
 * This file is both halves of that rule: the alarm must ring when a selected finding
 * vanishes, and it must not ring on the reports the repo itself calls ideal. The second
 * half is the one that matters — an advisory nobody trusts is an advisory nobody reads,
 * and the failure this class of validator is known for is the alarm on a normal report.
 *
 * Every case is synthetic prose. None of it is a patient.
 */
import { describe, expect, it } from "vitest";
import {
  unrepresentedSelectedObservations,
  validateComposerOutput,
} from "./validateOutput";
import { parseComposerSnapshot, type ComposerInputSnapshot } from "./types";
import { deterministicComposeFromSnapshot } from "./deterministicCompose";
import {
  CASE_A_IDEAL,
  CASE_E_IDEAL,
  CLINICAL_CASES,
  brainStudy,
  draft,
  lsStudy,
} from "../../testSupport/textToReportCases";

const labels = (snapshot: ComposerInputSnapshot, out: ReturnType<typeof deterministicComposeFromSnapshot>) =>
  unrepresentedSelectedObservations(snapshot, out);

/**
 * The ERP's level blocks write `level: region.label` onto every observation they emit
 * (`MriLumbarLevelBlock.tsx:147`), so a spine row arrives at the composer named to its
 * level; `dictated()` here models the prose only. Attaching the level restates what the
 * client actually sends, and it is the difference between a warning that reads "disc
 * signal" across a five-level report and one that reads which level went missing.
 */
const atLevels = (
  study: ReturnType<typeof lsStudy>,
  levels: Record<string, string>,
): ReturnType<typeof lsStudy> => ({
  ...study,
  observations: study.observations.map((o) =>
    o.concept && levels[o.concept] ? { ...o, level: levels[o.concept] } : o,
  ),
});

describe("the alarm stays silent on a faithful draft", () => {
  // The repo's own hand-written ideal answers for five clinical cases. A warning raised
  // against one of these is a false positive by construction, which is why they are the
  // control rather than a fixture invented to agree with the rule.
  for (const c of CLINICAL_CASES) {
    it(`case ${c.id} — ${c.name}`, () => {
      expect(labels(parseComposerSnapshot(c.study), c.ideal)).toEqual([]);
    });
  }

  it("a spanning row restated without its level label is still credited", () => {
    // The measured false positive. `MriLumbarLevelBlock` stamps `level` on every row it
    // emits, including the whole-segment ones, so "Loss of lumbar lordosis." arrives with
    // `level: "L1-S1"` — and prose that says "lumbar" instead of "L1-S1" is the report
    // being written, not the finding being dropped. An advisory that rang on this would
    // ring on most spine reports, and the clinic would learn to ignore it.
    const snapshot = parseComposerSnapshot(
      atLevels(
        lsStudy([
          ["alignment", "Loss of lumbar lordosis."],
          ["disc_signal", "L5-S1: Intervertebral disc shows desiccation."],
          ["disc_contour", "L5-S1: Diffuse posterior disc bulge."],
        ]),
        { alignment: "L1-S1", disc_signal: "L5-S1", disc_contour: "L5-S1" },
      ),
    );
    const faithful = draft({
      findings: [
        "Loss of lumbar lordosis.",
        "Intervertebral disc shows desiccation with diffuse posterior disc bulge at L5-S1.",
      ].join("\n"),
      impression: "Loss of lumbar lordosis with L5-S1 disc desiccation and diffuse posterior disc bulge.",
    });
    expect(labels(snapshot, faithful)).toEqual([]);
  });

  it("three selected rows folded into one sentence are covered by that sentence", () => {
    const snapshot = parseComposerSnapshot(
      lsStudy([
        ["disc_signal", "L5-S1: Intervertebral disc shows desiccation."],
        ["disc_contour", "L5-S1: Diffuse posterior disc bulge."],
        ["canal", "L5-S1: Spinal canal is narrowed."],
      ]),
    );
    const folded = draft({
      findings: "L5-S1: Disc desiccation with diffuse posterior disc bulge and canal narrowing.",
      impression: "L5-S1 disc degenerative change with canal narrowing.",
    });
    expect(labels(snapshot, folded)).toEqual([]);
  });

  it("a normal the report retired on purpose is never named", () => {
    // The scaffold's "No restricted diffusion is seen on DWI/ADC." is contradicted by
    // the dictated row, `retireDeclaredBaselines` takes it out, and the deterministic
    // draft therefore does not contain it. That is the intended outcome, not a loss —
    // so the provenance split has to hold here too, or every abnormal report on the
    // clinic's one-click normal format would open with a warning.
    const snapshot = parseComposerSnapshot(
      brainStudy([
        ["diffusion", "Restricted diffusion in the right basal ganglia, with corresponding low signal on ADC."],
      ]),
    );
    const composed = deterministicComposeFromSnapshot(snapshot, "FULL_REPORT");
    expect(composed.findings).not.toContain("No restricted diffusion is seen on DWI/ADC.");
    expect(labels(snapshot, composed)).toEqual([]);
  });
});

describe("the deterministic arm never raises its own alarm", () => {
  // It assembles Findings out of exactly these rows, so any hit is the rule disagreeing
  // with the code it audits — one of the two is wrong and neither may ship quietly.
  for (const c of CLINICAL_CASES) {
    it(`case ${c.id}`, () => {
      const snapshot = parseComposerSnapshot(c.study);
      expect(labels(snapshot, deterministicComposeFromSnapshot(snapshot, "FULL_REPORT"))).toEqual([]);
    });
  }
});

describe("a selected finding the draft does not state is named", () => {
  it("names the one row that went missing, and only that one", () => {
    const snapshot = parseComposerSnapshot(
      atLevels(
        lsStudy([
          ["alignment", "Loss of lumbar lordosis."],
          ["disc_signal", "L5-S1: Intervertebral disc shows desiccation."],
          ["disc_contour", "L5-S1: Diffuse posterior disc bulge."],
        ]),
        { alignment: "L1-S1", disc_signal: "L5-S1", disc_contour: "L5-S1" },
      ),
    );
    const lost = draft({
      findings: CASE_E_IDEAL.findings.replace(
        "Intervertebral disc shows desiccation with diffuse posterior disc bulge.",
        "Diffuse posterior disc bulge.",
      ),
      impression: "Loss of lumbar lordosis. Diffuse posterior disc bulge at L5-S1.",
    });
    expect(lost.findings).not.toContain("desiccation");
    const hits = labels(snapshot, lost);
    expect(hits).toEqual(["disc signal (L5-S1)"]);
  });

  it("the case-A report that forgets the white matter change is caught", () => {
    const caseA = CLINICAL_CASES.find((c) => c.id === "A")!;
    const snapshot = parseComposerSnapshot(caseA.study);
    const short = draft({
      findings: CASE_A_IDEAL.findings
        .split("\n")
        .filter((line) => !line.includes("hyperintense foci"))
        .join("\n"),
      impression: "Acute infarct in the right basal ganglia.",
    });
    expect(labels(snapshot, short)).toEqual(["white matter"]);
  });

  it("says so in the review box without withholding the draft", () => {
    const caseA = CLINICAL_CASES.find((c) => c.id === "A")!;
    const snapshot = parseComposerSnapshot(caseA.study);
    const short = draft({
      findings: "Restricted diffusion in the right basal ganglia, with low signal on ADC.",
      impression: "Acute infarct in the right basal ganglia.",
    });
    const result = validateComposerOutput(snapshot, short, { kind: "FULL_REPORT" });
    const line = result.warnings.find((w) => w.startsWith("Selected findings that are not in this draft:"));
    expect(line, JSON.stringify(result.warnings)).toBeDefined();
    expect(line).toContain("white matter");
    expect(line).toContain("ventricles");
    // Advisory, never an error: discarding the draft would delete every finding it does
    // carry in order to punish a restructure the validator can only guess about.
    expect(result.errors).not.toContain("observation_dropped");
    expect(result.conservation).toBeUndefined();
  });

  it("a sentence about a different level does not credit the row", () => {
    // The one licence the level-blind reading must never grant. "Diffuse posterior disc
    // bulge at L3-L4." is a true statement about L3-L4 and a silence about the L5-S1
    // bulge he selected; crediting it would let a wrong-level report read as faithful,
    // which is worse than the omission the rule exists to catch.
    //
    // The level therefore has to come from the column alone, with no "L5-S1:" in the
    // prose. That is not a contrived shape — it is what a level block emits, since the
    // level is structured data and the sentence is the finding. It is also the only shape
    // this guard can be tested on: when the row's own text names the level, the shipped
    // pairing already demands it, so it refuses the wrong-level sentence by itself and the
    // reading below never runs. An earlier draft of this test wrote the prose as
    // "L5-S1: Diffuse posterior disc bulge.", passed, and proved nothing.
    const snapshot = parseComposerSnapshot(
      atLevels(lsStudy([["disc_contour", "Diffuse posterior disc bulge is seen."]]), {
        disc_contour: "L5-S1",
      }),
    );
    const wrongLevel = draft({
      findings: "Diffuse posterior disc bulge is seen at L3-L4.",
      impression: "Diffuse posterior disc bulge at L3-L4.",
    });
    expect(labels(snapshot, wrongLevel)).toEqual(["disc contour (L5-S1)"]);

    // The same content with no level claimed at all is credited — which is the whole
    // point of the reading, and the pair is what pins the clause rather than the rule.
    const unlevelled = draft({
      findings: "Diffuse posterior disc bulge is seen.",
      impression: "Diffuse posterior disc bulge.",
    });
    expect(labels(snapshot, unlevelled)).toEqual([]);
  });

  it("does not run on the kinds that already have a hard rule for this", () => {
    const caseA = CLINICAL_CASES.find((c) => c.id === "A")!;
    const snapshot = parseComposerSnapshot(caseA.study);
    // A PROFESSIONALIZE keeps his prose and may fold a sentence; that path is
    // `detectDroppedObservations`'s, which errors. The advisory must not double up.
    expect(
      validateComposerOutput(snapshot, CASE_A_IDEAL, { kind: "PROFESSIONALIZE" }).warnings.some((w) =>
        w.startsWith("Selected findings that are not in this draft:"),
      ),
    ).toBe(false);
  });
});
