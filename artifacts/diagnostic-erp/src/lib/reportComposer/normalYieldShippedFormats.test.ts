/**
 * normalYieldShippedFormats.test.ts — the registry arm of the normal-withdrawal
 * reading may not make a shipped normal report assert an abnormality.
 *
 * `statesAbnormalImpressionText` answers one question for the whole product: is an
 * abnormality on the page right now, such that the system-owned "Normal study."
 * conclusion must yield? It was answered by the bolding classifier alone, and that
 * vocabulary keys on named cues — so a report whose only abnormal statement was
 * "Restricted diffusion in the left frontal cortex…" kept its whole-examination normal
 * printed two lines below it. The shared clinical registry names that sentence, so it
 * joined the reading.
 *
 * Joining it is the one NEW licence in this module to withdraw a normal, and the
 * failure class it buys is the one every contradiction validator here is already known
 * for: an alarm on a normal report. So the bound is measured over the library the
 * clinic actually ships rather than argued — every format tagged `normal`, applied the
 * way Start Report applies it, and read by the predicate as the page stands. The
 * ungated arm scored one hit in 26: `CT Brain — Normal`, whose Findings line "Pineal and
 * choroid plexus calcifications, normal for age." is a normal statement the registry's
 * comma-bounded window cannot see past. That is why the arm is granted only to sentences
 * that say nothing normal, and why this file asserts both halves — silence on the
 * shipped normals, and a DWI finding typed into one of them still arming. An assertion
 * that only proves quietness would pass on a rule that never fires at all.
 *
 * Every string here is the clinic's own canned template prose or synthetic typing. None
 * of it is a patient.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkspace } from "@/lib/zai-workspace/store";
import { DEFAULT_REPORT_FORMATS as FORMATS } from "@/lib/zai-workspace/report-formats-library";
import { buildReportingStudyContext } from "@/lib/reportingStudyContext";
import { emptyViewerMeasurementsState } from "@/lib/structuredViewerMeasurements";
import { defaultLumbarNumbering } from "@/lib/mriSpineNumbering";
import { defaultSpineSequences } from "@/lib/mriSpineSequences";
import { defaultScreeningState } from "@/lib/mriSpineScreening";
import { defaultVascularTechnique } from "@/lib/mriBrainVascularTechnique";
import { reportAssertsAbnormality } from "@/lib/conceptCanon/normalImpression";

const S = () => useWorkspace.getState();

/** The library's own body-part label is not a reporting region name. */
const REGION_BY_BODY_PART: Record<string, string> = {
  Brain: "Brain", "LS Spine": "LS Spine", "Cervical Spine": "Cervical Spine",
  "Dorsal Spine": "Dorsal Spine", "Dorso-Lumbar Spine": "Dorso-Lumbar Spine",
  "Whole Spine": "Whole Spine", Knee: "Knee", Chest: "Chest", PNS: "PNS",
  Abdomen: "Abdomen", OB: "OB", Breast: "Breast",
};

function reset(region: string, modality: string, description: string) {
  useWorkspace.setState({
    reportFormats: FORMATS,
    reportingContext: buildReportingStudyContext({
      modality, studyDescription: description, regions: [region], source: "billed",
    }),
    findingsText: "", impressionText: "", recommendationText: "", techniqueText: "",
    clinicalHistoryText: "", fieldProvenance: {}, appliedPathologyPatches: [],
    impressionNeedsRefresh: false, impressionBasis: null, impressionDependencyReasons: [],
    lastPatchSnapshot: null, confirmOverwriteOpen: false,
    pendingPathologyPatch: null, voiceComposerObservations: [], voiceComposerTranscriptHistory: [],
    patchUndoStack: [], patchRedoStack: [], pendingFormatIds: [], pendingFormatRegion: null,
    impressionOrderFrozen: false, startingCanvasBaseline: null, selectedFormatIds: [], isFinalized: false,
    structuredViewerMeasurements: emptyViewerMeasurementsState(), canalApProvenance: {},
    regionTransitions: [], lumbarNumbering: defaultLumbarNumbering(),
    sequencesAvailable: defaultSpineSequences(), screening: defaultScreeningState(),
    vascularTechnique: defaultVascularTechnique(), linkedStudy: null,
    appliedPatternMarkers: [], activeStudyId: null,
    appliedFormatName: null, appliedFormatReportTitle: null,
  });
}

const page = () => ({ findings: S().findingsText, impression: S().impressionText });

const NORMAL_FORMATS = FORMATS.filter((f) => f.diagnosisTags.includes("normal"));

describe("a shipped normal format is never read as an abnormality by the yield", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("applies every normal in the library and names any that asserts an abnormality", () => {
    // The premise, so a library edit that drops the normals cannot silently empty this
    // test. 26 as measured, and the shape of the corpus is the point, not the number.
    expect(NORMAL_FORMATS.length).toBeGreaterThanOrEqual(20);

    const firing: string[] = [];
    for (const f of NORMAL_FORMATS) {
      reset(REGION_BY_BODY_PART[f.bodyPart] ?? f.bodyPart, f.modality, f.reportTitle ?? f.name);
      S().applyFormatById(f.id, { regionChoice: "automatic" });
      const s = S();
      // Nothing has been clicked or typed, so the only abnormality this reading can find
      // is one the format's own prose supplies — which is what this file is about.
      expect(s.appliedFormatName, `${f.name}: the apply must have landed`).toBe(f.name);
      if (reportAssertsAbnormality(s.appliedPathologyPatches, page())) {
        firing.push(f.name);
      }
    }
    expect(firing, `normal formats whose own prose asserted an abnormality`).toEqual([]);
  });

  it("still arms the moment a diffusion finding is typed into one of them", () => {
    // The other half of the bound: the gate that quiets "calcifications, normal for age"
    // must not quiet the abnormality this change exists to catch.
    const brain = FORMATS.find((f) => f.name === "MRI Brain — Standard Normal")!;
    reset("Brain", "MR", "MRI Brain Plain");
    S().applyFormatById(brain.id, { regionChoice: "automatic" });
    expect(reportAssertsAbnormality(S().appliedPathologyPatches, page())).toBe(false);

    S().setField("findings", `${S().findingsText}
Restricted diffusion in the left frontal cortex, with corresponding low signal on ADC.`);
    expect(reportAssertsAbnormality(S().appliedPathologyPatches, page())).toBe(true);
  });

  it("the CT brain normal's own calcification sentence is the reason the arm is gated", () => {
    // Pinned as a case, not only as a corpus count: this is the sentence the ungated arm
    // read as an abnormality, and the sentence a radiologist would call a normal.
    const ct = FORMATS.find((f) => f.name === "CT Brain — Normal")!;
    expect(ct.findings).toContain("Pineal and choroid plexus calcifications, normal for age.");
    reset("Brain", "CT", "CT BRAIN NON CONTRAST");
    S().applyFormatById(ct.id, { regionChoice: "automatic" });
    expect(S().appliedFormatName).toBe("CT Brain — Normal");
    expect(reportAssertsAbnormality(S().appliedPathologyPatches, page())).toBe(false);
  });
});
