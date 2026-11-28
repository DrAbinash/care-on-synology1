/**
 * A Findings macro applied through the variable-popover Expand button must flag
 * the Impression for refresh exactly as a hand-typed Findings edit does.
 *
 * The popover's Expand calls `applyMacroWithValues` DIRECTLY
 * (macro-prompt-popover.tsx), not `setField`. `setField` derives the Impression
 * dependency after a Findings write; before this fix `applyMacroWithValues` only
 * scheduled `recomputeCopilot` (the critical-finding detector), so a Findings
 * variable-macro changed the findings and left the Conclusion unflagged — the
 * silent contradiction the derive exists to catch. Measured from an identical
 * reconciled start: the same new Findings sentence set the stale flag through
 * setField but not through the popover.
 *
 * The instant-expand (no-variable) path already worked because setField derives
 * after delegating to applyMacroWithValues; that path must stay single-derive and
 * keep its "never-reconciled" label on a report nobody has summarised yet.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useWorkspace } from "./store";
import { emptyClinicalState } from "./clinicalStateReset";
import { DEFAULT_QUICK_SELECT_TILES, type QuickSelectTile } from "./quick-select-library";
import { quickSelectTilePatch } from "./quickSelectTileFixture";
import { buildReportingStudyContext } from "@/lib/reportingStudyContext";
import { DEFAULT_REPORT_FORMATS } from "./report-formats-library";
import { emptyViewerMeasurementsState } from "@/lib/structuredViewerMeasurements";
import { defaultLumbarNumbering } from "@/lib/mriSpineNumbering";
import { defaultSpineSequences } from "@/lib/mriSpineSequences";
import { defaultScreeningState } from "@/lib/mriSpineScreening";
import { defaultVascularTechnique } from "@/lib/mriBrainVascularTechnique";
import { DEFAULT_SNIPPET_MACROS } from "./snippet-macros-library";
import type { SnippetMacro } from "./types";

const STUDY = "syn-macro-impression-refresh";
const S = () => useWorkspace.getState();
const lsCtx = () => buildReportingStudyContext({
  modality: "MR", studyDescription: "MRI LS Spine Plain", regions: ["LS Spine"], source: "auto",
});
const tile = (label: string): QuickSelectTile => {
  const found = DEFAULT_QUICK_SELECT_TILES.find((t) => t.label === label);
  if (!found) throw new Error(`no shipped tile labelled ${label}`);
  return found;
};

function openSyntheticStudy(region = "LS Spine") {
  useWorkspace.setState({
    ...emptyClinicalState(),
    reportFormats: DEFAULT_REPORT_FORMATS,
    reportingContext: buildReportingStudyContext({
      modality: "MR", studyDescription: `MRI ${region}`, regions: [region], source: "auto",
    }),
    studies: [{ id: STUDY, patient: { name: "SYNTHETIC PATIENT", sex: "M" }, modality: "MR" }],
    activeStudyId: STUDY,
    completedStudyIds: new Set<string>(),
    structuredViewerMeasurements: emptyViewerMeasurementsState(),
    lumbarNumbering: defaultLumbarNumbering(),
    sequencesAvailable: defaultSpineSequences(),
    screening: defaultScreeningState(),
    vascularTechnique: defaultVascularTechnique(),
    canalApProvenance: {},
    snippetMacros: DEFAULT_SNIPPET_MACROS,
  } as never);
}

const variableMacro: SnippetMacro = {
  id: "macro-refresh-var",
  trigger: "cyst",
  label: "Tarlov cyst",
  template: "Small incidental Tarlov cyst at {level}, typed by the radiologist.",
  variables: [{ name: "level", label: "Level", default: "S2" }],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

function armFindingsMacro() {
  const text = S().findingsText;
  useWorkspace.setState({ findingsText: `${text}\n:cyst` } as never);
  S().setActiveMacroPrompt({ macro: variableMacro, field: "findings", startPos: text.length + 1 });
}

/** A complete normal composed, an abnormality applied — a reconciled report. */
function reconciledStart() {
  expect(S().composeInstantReport(lsCtx(), false).action).toBe("compose");
  expect(S().applyPathologyOverlay(quickSelectTilePatch(tile("Facet arthropathy L4-L5"), "findings"))).toBe("applied");
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }));
  openSyntheticStudy();
});

describe("a Findings variable-macro flags the Impression through the popover path", () => {
  it("sets the stale flag when the macro adds a new Findings sentence", () => {
    reconciledStart();
    expect(S().impressionNeedsRefresh).toBe(false);

    armFindingsMacro();
    S().applyMacroWithValues({ level: "S2" });

    expect(S().findingsText).toContain("Tarlov cyst at S2");
    expect(S().impressionNeedsRefresh).toBe(true);
    expect(S().impressionDependencyReasons).toContain("findings-changed");
  });

  it("produces the same stale decision as typing the identical sentence", () => {
    reconciledStart();
    const startFindings = S().findingsText;
    const startImpression = S().impressionText;

    armFindingsMacro();
    S().applyMacroWithValues({ level: "S2" });
    const macroNeeds = S().impressionNeedsRefresh;

    // Reset to the identical reconciled start, then the free-form typing door.
    useWorkspace.setState({
      findingsText: startFindings,
      impressionText: startImpression,
      impressionNeedsRefresh: false,
      impressionBasis: null,
    } as never);
    S().setField("findings", `${startFindings}\nSmall incidental Tarlov cyst at S2, typed by the radiologist.`, { source: "manual" });

    expect(macroNeeds).toBe(S().impressionNeedsRefresh);
    expect(macroNeeds).toBe(true);
  });

  it("does not flag a reconciled report when the macro is a suppressed duplicate", () => {
    reconciledStart();
    // Put the macro's own sentence in the findings first, reconciled, so the
    // expansion collapses to a no-op and the findings signature does not move.
    S().setField("findings", `${S().findingsText}\nSmall incidental Tarlov cyst at S2, typed by the radiologist.`, { source: "manual" });
    S().markImpressionReviewed();
    expect(S().impressionNeedsRefresh).toBe(false);

    armFindingsMacro();
    S().applyMacroWithValues({ level: "S2" });

    // The findings text is unchanged (only the trigger consumed), so the reviewed
    // pairing still stands.
    expect(S().impressionNeedsRefresh).toBe(false);
  });
});

describe("the instant-expand path stays single-derive", () => {
  it("still flags the Conclusion and keeps the never-reconciled label on a fresh report", () => {
    openSyntheticStudy("Brain");
    // No compose, no prior basis: a fresh report nobody has summarised.
    expect(S().impressionBasis).toBeNull();
    S().setField("findings", "No acute infarct. :bmicro");

    expect(S().findingsText).toContain("mineral deposition");
    expect(S().impressionNeedsRefresh).toBe(true);
    expect(S().impressionDependencyReasons).toContain("never-reconciled");
    expect(S().impressionDependencyReasons).not.toContain("findings-changed");
  });
});