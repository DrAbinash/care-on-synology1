/**
 * Owner decision 2026-11-01, part 1 — the reporting scope a disagreement has to earn.
 *
 *   "The confirmed examination actually performed takes precedence over the billing
 *    label when selecting the reporting format … Where billing, worklist and acquisition
 *    descriptions disagree, preserve the billed identity and ask the radiologist to
 *    confirm the reporting scope. Do not alter billing records automatically."
 *
 * Filed from production worklist row 12326: booked `MRI Brain`, acquired
 * `MRI BRAIN + CX SCR`, signed as a brain examination with no word about the cervical
 * spine. `combinedExaminationRegions.test.ts` pins the resolver's arithmetic; this file
 * pins what the workspace does with it — that it asks, that asking writes nothing, and
 * that Confirming produces ONE report covering BOTH examinations with the performed
 * examination owning the format.
 *
 * Only the server catalogue is mocked. The hook, React's effects, the region policy, the
 * technique merge and the store all run their real code, same as the ADR-004 suite.
 */
import { act, createElement, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  useReportingStudySetup,
  type StudySetupSetters,
  type UseReportingStudySetupArgs,
} from "./useReportingStudySetup";
import { useWorkspace } from "@/lib/zai-workspace/store";
import { emptyClinicalState } from "@/lib/zai-workspace/clinicalStateReset";
import type { QuickFinding } from "@/components/radiology/QuickFindingsPanel";
import { parseQuestions } from "@/lib/structuredFindings";
import { quickFindingPatch } from "@/lib/zai-workspace/quickSelectTilePayload";
import type { QuickSelectParameterValues } from "@/lib/zai-workspace/quickSelectParameterContract";

vi.mock("@tanstack/react-query", () => {
  const tabs = [
    { id: 1, name: "Brain", isActive: true, sortOrder: 0 },
    { id: 2, name: "Cervical Spine", isActive: true, sortOrder: 1 },
  ];
  const catalog = {
    tabs, findings: [], measurements: [], clinicalHistory: [],
    protocols: [
      { id: 1, studyTabId: 1, studyType: "Brain", name: "MRI Brain", modality: "MR",
        techniqueText: "Multiplanar T1W, T2W and FLAIR brain acquisition.",
        recommendationText: "", normalText: "", checklistJson: "[]", requiredMeasurements: "",
        isActive: true, isDefault: true, isGoldStandard: false, sortOrder: 0 },
      { id: 2, studyTabId: 2, studyType: "Cervical Spine", name: "MRI Cervical Spine", modality: "MR",
        techniqueText: "Sagittal T2W and STIR cervical spine acquisition.",
        recommendationText: "", normalText: "", checklistJson: "[]", requiredMeasurements: "",
        isActive: true, isDefault: true, isGoldStandard: false, sortOrder: 1 },
    ],
  };
  return { useQuery: ({ queryKey }: { queryKey: string[] }) => ({
    data: queryKey[0] === "radiology-quick-select" ? catalog : [],
  }) };
});

const STUDY_A = 92001;
const STUDY_B = 92002;
const COMBINED_DESCRIPTION = "MRI BRAIN + CX SCR";

const initialStore = useWorkspace.getState();
let root: Root;
let current: ReturnType<typeof useReportingStudySetup>;

const setters: StudySetupSetters = {
  setTechnique: vi.fn(), setFindings: vi.fn(), setImpression: vi.fn(),
  setRecommendation: vi.fn(), setClinicalHistory: vi.fn(),
  mergeTechnique: (text, source) => useWorkspace.getState().mergeField("technique", text, source),
  mergeFindings: vi.fn(), mergeImpression: vi.fn(), mergeRecommendation: vi.fn(),
  setTechniqueIfEmpty: vi.fn(), setFindingsIfEmpty: vi.fn(),
  setImpressionIfEmpty: vi.fn(), setRecommendationIfEmpty: vi.fn(),
  replaceTechnique: (text, source) => useWorkspace.getState().replaceField("technique", text, source),
  replaceFindings: vi.fn(), replaceImpression: vi.fn(), replaceRecommendation: vi.fn(),
  stampApprovedNormal: vi.fn(),
  readFields: () => {
    const s = useWorkspace.getState();
    return {
      technique: s.techniqueText, findings: s.findingsText, impression: s.impressionText,
      recommendation: s.recommendationText, clinicalHistory: s.clinicalHistoryText,
    };
  },
  readTechniqueProvenance: () => useWorkspace.getState().fieldProvenance.technique ?? {},
};

function Harness({ args, beforeEffects }: { args: UseReportingStudySetupArgs; beforeEffects?: () => void }) {
  current = useReportingStudySetup(args);
  useLayoutEffect(() => { beforeEffects?.(); }, [beforeEffects]);
  return null;
}

function render(
  studyId: number | null,
  opts: { disabled?: boolean; billed?: string; acquired?: string | null; beforeEffects?: () => void } = {},
) {
  act(() => root.render(createElement(Harness, {
    args: {
      studyId,
      disabled: opts.disabled ?? false,
      modality: "MR",
      studyDescription: opts.acquired === undefined ? COMBINED_DESCRIPTION : opts.acquired,
      billedTestName: opts.billed ?? "MRI Brain",
      isLoadingExistingDraft: false,
      draftHydrated: true,
      existingDraft: null,
      setters,
    },
    beforeEffects: opts.beforeEffects,
  })));
}

function openStudy(studyId: number) {
  useWorkspace.setState({
    ...emptyClinicalState(),
    activeStudyId: String(studyId),
    clinicalHistoryText: `Headache for three weeks. (synthetic study ${studyId})`,
  });
}

function reportSnapshot() {
  const s = useWorkspace.getState();
  return structuredClone({
    activeStudyId: s.activeStudyId,
    narrative: setters.readFields(),
    ledger: s.appliedPathologyPatches,
    transitions: s.regionTransitions,
    undo: s.patchUndoStack,
    isFinalized: s.isFinalized,
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("No network in hook tests")));
  const document = { nodeType: 9, activeElement: null, addEventListener() {}, removeEventListener() {} };
  const window = Object.assign(new EventTarget(), { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", window);
  root = createRoot({
    nodeType: 1, tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document, addEventListener() {}, removeEventListener() {},
  } as unknown as HTMLElement);
  useWorkspace.setState(initialStore, true);
  openStudy(STUDY_A);
  render(STUDY_A);
});

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useWorkspace.setState(initialStore, true);
});

describe("structured Quick Select observation metadata", () => {
  it("saves original dialog inputs and hydrates them after remount even if the catalog changed", () => {
    const finding: QuickFinding = {
      id: 336, studyType: "Brain", label: "Midline shift", concept: "midline",
      anatomicalSection: "Midline", conflictGroup: "midline shift", baselineReplaces: "",
      findingText: "Midline shift of {measurement} mm to the {side}[ with {mass_effect}].",
      impressionText: "Midline shift of {measurement} mm to the {side}.",
      techniqueText: "", recommendationText: "Clinical correlation.",
      icdCode: null, tags: "", suggests: "", properties: "", category: null,
      sortOrder: 0, isActive: true,
      questionsJson: JSON.stringify([
        { key: "measurement", label: "Shift (mm)", type: "text", required: true },
        { key: "side", label: "Direction", options: ["left", "right"], required: true },
        { key: "mass_effect", label: "Mass effect", options: ["None", "subfalcine herniation"] },
      ]),
    };
    const values = { measurement: "6", side: "left", mass_effect: "None" };
    const toggle = vi.fn((box: QuickFinding, selected: boolean, params?: QuickSelectParameterValues) => {
      expect(selected).toBe(true);
      const patch = quickFindingPatch(box, { region: "Brain" }, params);
      expect(useWorkspace.getState().applyComposerFinding({ ...patch, editingId: patch.id })).toBe("applied");
    });
    act(() => current.handleFindingClick(finding, new Set(), toggle));
    act(() => current.applyStructuredDialog(values, new Set(), toggle));
    expect(toggle).toHaveBeenCalledTimes(1);
    const patched = toggle.mock.calls[0][0];
    expect(patched.findingText).toBe("Midline shift of 6 mm to the left.");
    expect(patched.structuredInput).toMatchObject({
      catalogKey: "qf-336", label: finding.label,
      questions: parseQuestions(finding.questionsJson), values,
      templates: {
        anatomicalSection: finding.anatomicalSection,
        findingText: finding.findingText,
        impressionText: finding.impressionText,
        techniqueText: finding.techniqueText,
        recommendationText: finding.recommendationText,
      },
    });
    expect(patched.structuredInput?.values).not.toBe(values);
    const saved = JSON.parse(JSON.stringify(useWorkspace.getState().serializeObservationLedger()));

    // Discard all hook refs; the saved observation is the only answer source on reopen.
    act(() => root.render(null));
    useWorkspace.setState({ appliedPathologyPatches: [] });
    expect(useWorkspace.getState().hydrateObservationLedger(saved).ok).toBe(true);
    render(STUDY_A);
    act(() => current.handleFindingClick({
      ...finding, label: "Changed catalog label", findingText: "Changed catalog wording.", questionsJson: "[]",
    }, new Set([finding.id]), toggle));
    const reopened = current.structuredDialog!;
    expect(reopened.editing).toBe(true);
    expect(reopened.finding.findingText).toBe(finding.findingText);
    expect(reopened.finding.label).toBe(finding.label);
    expect(parseQuestions(reopened.finding.questionsJson)).toEqual(parseQuestions(finding.questionsJson));
    expect(current.structuredDialogInitial(reopened)).toEqual(values);
    expect(toggle, "opening the saved dialog must not remove/reapply its observation").toHaveBeenCalledTimes(1);
    const before = useWorkspace.getState().appliedPathologyPatches[0]!;
    act(() => current.applyStructuredDialog({ ...values, measurement: "8" }, new Set([finding.id]), toggle));
    expect(toggle).toHaveBeenCalledTimes(2);
    expect(toggle.mock.calls.every(([, selected]) => selected)).toBe(true);
    const after = useWorkspace.getState().appliedPathologyPatches[0]!;
    expect(after.id).toBe(before.id);
    expect(after.observation?.createdAt).toBe(before.observation?.createdAt);
    expect(after.observation?.structuredInput?.values.measurement).toBe("8");
    expect(useWorkspace.getState().findingsText).toContain("8 mm");
    expect(useWorkspace.getState().findingsText).not.toContain("6 mm");
    act(() => useWorkspace.getState().undoLastPatch());
    expect(useWorkspace.getState().appliedPathologyPatches[0]?.observation?.structuredInput?.values.measurement).toBe("6");
    act(() => current.handleFindingClick(finding, new Set([finding.id]), toggle));
    const refused = vi.fn(() => "refused" as const);
    act(() => current.applyStructuredDialog({ ...values, measurement: "9" }, new Set([finding.id]), refused));
    expect(current.structuredDialog).not.toBeNull();
    expect(current.structuredDialogInitial(current.structuredDialog!)).toEqual(values);
    expect(useWorkspace.getState().findingsText).toContain("6 mm");
  });
});

describe("a combined examination the bill does not name is asked about", () => {
  it("asks, and the report is still the billed examination until he answers", () => {
    expect(current.pendingScopeConfirmation?.proposal).toMatchObject({
      billedRegions: ["Brain"],
      performedRegions: ["Brain", "Cervical Spine"],
      addedRegions: ["Cervical Spine"],
      proposedRegions: ["Brain", "Cervical Spine"],
    });
    // The billed identity is preserved: nothing is written on the way to the question.
    expect(current.studyRegions).toEqual(["Brain"]);
    expect(current.regionOverrides).toBeNull();
    expect(setters.replaceFindings).not.toHaveBeenCalled();
  });

  it("Confirm covers both examinations in ONE report, and the performed primary owns it", () => {
    act(() => current.confirmReportingScope());

    expect(current.regionOverrides).toEqual(["Brain", "Cervical Spine"]);
    expect(current.studyRegions).toEqual(["Brain", "Cervical Spine"]);
    expect(current.matchedStudyRegion, "the primary examination chooses the report format").toBe("Brain");
    // One combined title, so one report and one signature — not a second study.
    expect(current.testName).toBe("MRI BRAIN WITH CERVICAL SPINE");
    const technique = useWorkspace.getState().techniqueText;
    expect(technique).toContain("brain acquisition");
    expect(technique, "the technique of both examinations, as the owner asked").toContain("cervical spine acquisition");
    expect(current.pendingScopeConfirmation).toBeNull();
  });

  it("the performed examination outranks the billing label on confirm", () => {
    // Booked as the cervical screen, acquired as brain plus cervical spine. The bill
    // keeps its identity while the question is open, and the examination that was
    // actually performed chooses the format once he has confirmed it.
    openStudy(STUDY_B);
    render(STUDY_B, { billed: "MRI CERVICAL SPINE" });
    expect(current.matchedStudyRegion).toBe("Cervical Spine");
    expect(current.pendingScopeConfirmation?.proposal.addedRegions).toEqual(["Brain"]);

    act(() => current.confirmReportingScope());
    expect(current.studyRegions).toEqual(["Brain", "Cervical Spine"]);
    expect(current.matchedStudyRegion).toBe("Brain");
  });

  it("Dismiss keeps the billed scope, writes nothing, and does not ask again", () => {
    const before = reportSnapshot();
    act(() => current.dismissReportingScope());

    expect(reportSnapshot()).toEqual(before);
    expect(current.studyRegions).toEqual(["Brain"]);
    expect(current.regionOverrides).toBeNull();
    expect(current.pendingScopeConfirmation).toBeNull();

    // The same disagreement is still there on the next render — an answer is an answer.
    render(STUDY_A);
    expect(current.pendingScopeConfirmation).toBeNull();
  });

  it("a study the radiologist has already regioned is not asked", () => {
    act(() => current.selectPrimaryRegion("Brain"));
    expect(current.regionOverrides).toEqual(["Brain"]);
    expect(current.pendingScopeConfirmation, "his own choice is the answer to the question").toBeNull();
  });

  it("a console that is locked out is not asked", () => {
    openStudy(STUDY_B);
    render(STUDY_B, { disabled: true });
    expect(current.pendingScopeConfirmation).toBeNull();
  });

  it("asks nothing when the two readings name the same examination", () => {
    openStudy(STUDY_B);
    render(STUDY_B, { billed: "MRI BRAIN + CX SCR" });
    expect(current.pendingScopeConfirmation).toBeNull();
    expect(current.studyRegions).toEqual(["Brain", "Cervical Spine"]);
  });

  it("asks nothing when an ambiguous acquisition name resolves no examination", () => {
    // "Do not infer an additional examination from an ambiguous DICOM series name
    // alone." A protocol label is not an examination name, and it must not widen a
    // report or interrupt the radiologist with a question CARE cannot answer.
    for (const ambiguous of ["MRI", "3D T2 SPACE", "PROTOCOL 7", null]) {
      openStudy(STUDY_B);
      render(STUDY_B, { acquired: ambiguous });
      expect(current.pendingScopeConfirmation, `“${ambiguous}” must not ask`).toBeNull();
      expect(current.studyRegions).toEqual(["Brain"]);
    }
  });

  it("A's retained Confirm cannot widen B's report", () => {
    const stale = current.confirmReportingScope;
    openStudy(STUDY_B);
    render(STUDY_B, { billed: "MRI Brain" });
    const before = reportSnapshot();

    act(stale);
    expect(reportSnapshot()).toEqual(before);
    expect(current.regionOverrides, "B is still unanswered, and A's answer is not B's").toBeNull();
    expect(current.studyRegions).toEqual(["Brain"]);
  });

  it("B's strip is B's own: opening a second patient does not inherit A's answer", () => {
    act(() => current.dismissReportingScope());
    openStudy(STUDY_B);
    render(STUDY_B, { billed: "MRI Brain" });
    expect(current.pendingScopeConfirmation?.proposal.addedRegions).toEqual(["Cervical Spine"]);
    act(() => current.confirmReportingScope());
    expect(current.studyRegions).toEqual(["Brain", "Cervical Spine"]);
  });
});
