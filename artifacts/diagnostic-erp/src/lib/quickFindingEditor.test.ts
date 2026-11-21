/**
 * The two decisions the Quick Select pencil now makes visible: what goes to the
 * clinic catalog, and what goes into this report only.
 *
 * `quickFindingLibraryPayload` is where an "Update existing" or "Save as new"
 * press decides the study-tab scope and which columns survive, and
 * `quickFindingReportDraft` is where "Apply to this report" decides what the
 * report sees. Both used to be inline in the editor, where neither could be run
 * without a browser — and the scope line in particular had one behaviour that
 * was wrong on its face: `selectedStudyTabId ?? finding?.studyTabId ?? byName?.id`
 * meant the region OPEN IN THE WORKSPACE won over the region the radiologist had
 * just chosen in the dialog, and could re-parent a Brain box under Cervical
 * Spine while the dropdown said Brain.
 */
import { describe, expect, it } from "vitest";
import {
  quickFindingLibraryPayload,
  quickFindingReportDraft,
} from "./quickFindingEditor";
import type { QuickFinding, QuickStudyTab } from "@/components/radiology/QuickFindingsPanel";

const TABS: QuickStudyTab[] = [
  { id: 4, name: "Brain", sortOrder: 0, isActive: true, techniqueText: "", normalText: "" },
  { id: 3, name: "Cervical Spine", sortOrder: 1, isActive: true, techniqueText: "", normalText: "" },
];

const BOX: QuickFinding = {
  id: 77,
  studyType: "Brain",
  studyTabId: 4,
  label: "Midline shift",
  findingText: "There is midline shift of {size} mm.",
  impressionText: "Midline shift of {size} mm.",
  techniqueText: "",
  recommendationText: "",
  icdCode: "G93.9",
  tags: "shift",
  suggests: "",
  properties: "",
  category: "abnormal",
  anatomicalSection: "Brain",
  conflictGroup: "midline shift",
  baselineReplaces: "",
  concept: "midline-shift",
  field: "findings",
  mnemonic: "SHIFT",
  scopeModality: "MR",
  parentId: 12,
  sonKind: "grade",
  questionsJson: JSON.stringify([{ key: "size", label: "Size (mm)", type: "text", options: [], default: "", required: true, sortOrder: 0 }]),
  sortOrder: 5,
  isActive: true,
  provenance: "your-version",
};

const EDIT = {
  studyType: "Brain",
  label: "Midline shift",
  findingText: "There is midline shift of {size} mm to the {side}.",
  impressionText: "Midline shift of {size} mm.",
  techniqueText: "",
  recommendationText: "",
  anatomicalSection: "Brain",
  conflictGroup: "midline shift",
  baselineReplaces: "",
  tags: "shift",
};

describe("Quick Select save-for-reuse payload", () => {
  it("scopes an update by the study type chosen in the dialog", () => {
    const payload = quickFindingLibraryPayload(BOX, { ...EDIT, studyType: "Cervical Spine" }, TABS);
    expect(payload.studyType).toBe("Cervical Spine");
    expect(payload.studyTabId).toBe(3);
  });

  it("leaves the tab unscoped rather than filing a box under the wrong region", () => {
    const payload = quickFindingLibraryPayload(BOX, { ...EDIT, studyType: "New Region" }, TABS);
    expect(payload.studyTabId).toBeUndefined();
  });

  it("carries the columns the editor does not show, so an update cannot silently drop them", () => {
    const payload = quickFindingLibraryPayload(BOX, EDIT, TABS);
    expect(payload.questionsJson).toBe(BOX.questionsJson);
    expect(payload.concept).toBe("midline-shift");
    expect(payload.icdCode).toBe("G93.9");
    expect(payload.category).toBe("abnormal");
    expect(payload.field).toBe("findings");
    expect(payload.mnemonic).toBe("SHIFT");
    expect(payload.scopeModality).toBe("MR");
    expect(payload.parentId).toBe(12);
    expect(payload.sonKind).toBe("grade");
    expect(payload.sortOrder).toBe(5);
    expect(payload.isActive).toBe(true);
  });

  it("sends the edited wording, not the catalog wording", () => {
    expect(quickFindingLibraryPayload(BOX, EDIT, TABS).findingText).toBe(EDIT.findingText);
  });

  it("keeps factory columns out of the request", () => {
    const payload = quickFindingLibraryPayload(BOX, EDIT, TABS) as Record<string, unknown>;
    expect(payload).not.toHaveProperty("factoryKey");
    expect(payload).not.toHaveProperty("factoryDefinition");
    expect(payload).not.toHaveProperty("customizedAt");
    expect(payload).not.toHaveProperty("provenance");
    expect(payload).not.toHaveProperty("id");
  });

  it("names a copy so it cannot collide with the button it was made from", () => {
    const copy = quickFindingLibraryPayload(BOX, EDIT, TABS, "findings", true);
    expect(copy.label).toBe("Midline shift (copy)");
    expect(copy.questionsJson).toBe(BOX.questionsJson);
    expect(copy.concept).toBe("midline-shift");
  });

  it("honours a label the radiologist retyped for the copy", () => {
    const copy = quickFindingLibraryPayload(BOX, { ...EDIT, label: "  Right-to-left shift  " }, TABS, "findings", true);
    expect(copy.label).toBe("Right-to-left shift");
  });

  it("files a brand-new box under the section that opened the editor", () => {
    const created = quickFindingLibraryPayload(null, { ...EDIT, label: "New box" }, TABS, "impression");
    expect(created.field).toBe("impression");
    expect(created.label).toBe("New box");
    expect(created.questionsJson).toBe("[]");
    expect(created.isActive).toBe(true);
  });
});

describe("Quick Select apply-to-report draft", () => {
  const questions = JSON.parse(BOX.questionsJson);

  it("sends the edited template and keeps the answers already given", () => {
    const saved = {
      catalogKey: "qf-77",
      label: "Midline shift",
      questions,
      values: { size: "6" },
      templates: {
        anatomicalSection: "Brain",
        findingText: BOX.findingText,
        impressionText: BOX.impressionText,
        techniqueText: "",
        recommendationText: "",
      },
    };
    const draft = quickFindingReportDraft({ ...BOX, ...EDIT }, saved);
    expect(draft.structuredInput?.templates.findingText).toBe(EDIT.findingText);
    expect(draft.structuredInput?.values).toEqual({ size: "6" });
    expect(draft.structuredInput?.questions).toEqual(questions);
    expect(draft.structuredInput?.catalogKey).toBe("qf-77");
  });

  it("opens an edited box with no history unanswered, so no other patient's number is inherited", () => {
    const draft = quickFindingReportDraft({ ...BOX, ...EDIT });
    expect(draft.structuredInput?.values).toEqual({});
    expect(draft.structuredInput?.catalogKey).toBe("qf-77");
  });

  it("keeps an unsaved box's questions as questions rather than baking its answers in", () => {
    const draft = quickFindingReportDraft({ ...BOX, id: 9007771234, ...EDIT });
    expect(draft.questionsJson).toBe(BOX.questionsJson);
    expect(draft.findingText).toContain("{size}");
    expect(draft.structuredInput?.catalogKey).toBe("qf-9007771234");
  });
});
