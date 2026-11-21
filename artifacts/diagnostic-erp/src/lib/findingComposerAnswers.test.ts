import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  additionalComposerQuestions,
  buildComposerCatalog,
  draftFromObservation,
  emptyComposerDraft,
  missingComposerAnswers,
  pendingFromComposerDraft,
  renderComposerPhrase,
  type ComposerCatalogEntry,
  type FindingComposerDraft,
} from "./findingComposerModel";
import { coerceStructuredFindingInput } from "./structuredFindings";
import { useWorkspace } from "./zai-workspace/store";

const lesion: ComposerCatalogEntry = {
  key: "qf-900301", catalogId: 900301, label: "Synthetic focal lesion",
  concept: null, conflictGroup: "synthetic focal lesion", anatomicalSection: "Brain lesion",
  baselineReplaces: "", supportsLaterality: false, properties: "",
  findingText: "A focal lesion in the {site} measures {size} mm.[ It shows {enhancement} enhancement.]",
  impressionText: "{size} mm lesion in the {site}.",
  techniqueText: "", recommendationText: "",
  questions: [
    { key: "site", label: "Site", type: "select", options: ["left frontal lobe", "right parietal lobe"], default: "left frontal lobe", required: true, sortOrder: 0 },
    { key: "size", label: "Size (mm)", type: "text", options: [], default: "10", required: false, sortOrder: 1 },
    { key: "enhancement", label: "Enhancement", type: "select", options: ["ring", "homogeneous"], default: "ring", required: false, sortOrder: 2 },
  ],
};
const initial = useWorkspace.getState();
const draftFor = (): FindingComposerDraft => ({
  ...emptyComposerDraft("Brain"), catalogKey: lesion.key, includeInImpression: true,
  answers: { site: "left frontal lobe", size: "12.5", enhancement: "" },
});
function apply(draft: FindingComposerDraft, entry = lesion) {
  return useWorkspace.getState().applyComposerFinding({
    ...pendingFromComposerDraft(draft, entry, renderComposerPhrase(draft, entry)),
    editingId: draft.editingId,
  });
}

beforeEach(() => {
  useWorkspace.setState({ ...initial, activeStudyId: "synthetic-answers", activeAnchor: null });
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({}) })));
});
afterEach(() => vi.unstubAllGlobals());

describe("complete structured finding answers", () => {
  it("does not turn catalog defaults into clinical answers", () => {
    const draft = { ...emptyComposerDraft("Brain"), catalogKey: lesion.key };
    const phrase = renderComposerPhrase(draft, lesion);
    expect(additionalComposerQuestions(lesion).map((q) => q.key)).toEqual(["site", "size", "enhancement"]);
    expect(phrase.values).toMatchObject({ site: "", size: "", enhancement: "" });
    expect(phrase.findings).not.toMatch(/left frontal|10|ring/);
    expect(missingComposerAnswers(draft, lesion)).toEqual(["Site", "Size (mm)"]);
  });

  it("requires a bare measurement, but not an omitted optional clause", () => {
    expect(missingComposerAnswers(draftFor(), lesion)).toEqual([]);
    expect(missingComposerAnswers({ ...draftFor(), answers: { site: "left frontal lobe" } }, lesion)).toEqual(["Size (mm)"]);
    const optional = { ...lesion, findingText: "Lesion in the {site}.[ It measures {size} mm.]", impressionText: "Lesion in the {site}." };
    expect(missingComposerAnswers({ ...draftFor(), answers: { site: "left frontal lobe" } }, optional)).toEqual([]);
  });

  it("refuses a saved choice absent from the displayed options", () => {
    expect(missingComposerAnswers({ ...draftFor(), answers: { site: "unknown site", size: "12" } }, lesion)).toContain("Site");
  });

  it("accepts cervical levels rather than the builtin lumbar question snapshot", () => {
    const entry = buildComposerCatalog([], "Cervical Spine").find((e) => e.key === "builtin-disc-bulge")!;
    const draft = { ...emptyComposerDraft("Cervical Spine"), level: "C5-C6", severity: "moderate", laterality: "left" };
    expect(missingComposerAnswers(draft, entry)).toEqual([]);
  });

  it("keeps selected dimensions in static catalog wording even when questions exist", () => {
    const builtin = buildComposerCatalog([], "LS Spine").find((e) => e.key === "builtin-disc-bulge")!;
    const entry = { ...builtin, findingText: "Disc bulge.", impressionText: "Disc bulge." };
    const draft = { ...emptyComposerDraft("LS Spine"), level: "L4-L5", severity: "moderate" };
    expect(renderComposerPhrase(draft, entry).findings).toBe("Moderate disc bulge at L4-L5.");
  });

  it("moves levels atomically and undo restores the old level and answers", () => {
    const entry = buildComposerCatalog([], "LS Spine").find((e) => e.key === "builtin-disc-bulge")!;
    const draft = { ...emptyComposerDraft("LS Spine"), catalogKey: entry.key, level: "L4-L5", severity: "moderate", laterality: "left", includeInImpression: true };
    expect(apply(draft, entry)).toBe("applied");
    const state = useWorkspace.getState();
    const row = state.appliedPathologyPatches[0]!;
    const editing = draftFromObservation(row, [], "LS Spine");
    expect(apply({ ...editing, level: "L5-S1" }, editing.entrySnapshot)).toBe("applied");
    expect(useWorkspace.getState().findingsText).not.toContain("L4-L5");
    expect(useWorkspace.getState().findingsText).toContain("L5-S1");
    useWorkspace.getState().undoLastPatch();
    expect(useWorkspace.getState().findingsText).toBe(state.findingsText);
    expect(useWorkspace.getState().impressionText).toBe(state.impressionText);
    expect(useWorkspace.getState().appliedPathologyPatches[0]?.observation?.structuredInput?.values.level).toBe("L4-L5");
  });

  it("uses the current canonical side after an explicit laterality change", () => {
    const entry = buildComposerCatalog([], "LS Spine").find((e) => e.key === "builtin-foraminal")!;
    const draft = { ...emptyComposerDraft("LS Spine"), catalogKey: entry.key, level: "L4-L5", severity: "moderate", laterality: "left" };
    apply(draft, entry);
    useWorkspace.getState().relateralizePatches("right");
    const reopened = draftFromObservation(useWorkspace.getState().appliedPathologyPatches[0]!, [], "LS Spine");
    expect(reopened.laterality).toBe("right");
    expect(renderComposerPhrase(reopened, reopened.entrySnapshot!).findings).toContain("right");
  });

  it("restores the catalog's displayed spelling of a normalized side", () => {
    const entry = { ...lesion, supportsLaterality: true, findingText: "A {side} lesion measures {size} mm.", questions: [
      ...lesion.questions,
      { key: "side", label: "Side", type: "select" as const, options: ["Left", "Right"], default: "", required: true, sortOrder: 3 },
    ] };
    apply({ ...draftFor(), laterality: "Left" }, entry);
    const reopened = draftFromObservation(useWorkspace.getState().appliedPathologyPatches[0]!, [], "Brain");
    expect(reopened.laterality).toBe("Left");
    expect(missingComposerAnswers(reopened, reopened.entrySnapshot!)).toEqual([]);
  });

  it("renders all four contributions, including static ancillary text", () => {
    const entry = { ...lesion, techniqueText: "Synthetic technique.", recommendationText: "Review the {site} lesion." };
    const rendered = renderComposerPhrase(draftFor(), entry);
    expect(rendered.findings).toContain("12.5 mm");
    expect(rendered.impression).toContain("12.5 mm");
    expect(rendered.recommendation).toBe("Review the left frontal lobe lesion.");
    expect(pendingFromComposerDraft(draftFor(), entry, rendered).sectionsOwned).toEqual(["findings", "impression", "technique", "recommendation"]);
    const staticEntry = { ...entry, questions: [], findingText: "Synthetic lesion.", impressionText: "Synthetic lesion." };
    expect(renderComposerPhrase(draftFor(), staticEntry).technique).toBe("Synthetic technique.");
  });

  it("saves the original template and answers, then restores them even after catalog replacement", () => {
    expect(apply(draftFor())).toBe("applied");
    const before = useWorkspace.getState();
    const id = before.appliedPathologyPatches[0]!.id;
    const saved = JSON.parse(JSON.stringify(before.serializeObservationLedger()));
    useWorkspace.setState({ appliedPathologyPatches: [], fieldProvenance: {} });
    expect(useWorkspace.getState().hydrateObservationLedger(saved).ok).toBe(true);
    const patch = useWorkspace.getState().appliedPathologyPatches[0]!;
    expect(patch.id).toBe(id);
    const draft = draftFromObservation(patch, [{ ...lesion, findingText: "Changed catalog text." }], "Brain");
    expect(draft.answers).toMatchObject(draftFor().answers!);
    expect(draft.entrySnapshot?.findingText).toBe(lesion.findingText);
    expect(renderComposerPhrase(draft, draft.entrySnapshot!).findings).toBe(before.findingsText.trim());
    expect(draftFromObservation(patch, [], "Brain").entrySnapshot).toBeDefined();
  });

  it("edits one row and both contributions without losing unrelated manual prose; undo restores answers", () => {
    useWorkspace.getState().setField("findings", "Radiologist note remains unchanged.");
    expect(apply(draftFor())).toBe("applied");
    const state = useWorkspace.getState();
    const patch = state.appliedPathologyPatches[0]!;
    const beforeText = state.findingsText;
    const draft = draftFromObservation(patch, [], "Brain");
    const updated = { ...draft, answers: { ...draft.answers, size: "18.2" } };
    expect(apply(updated, draft.entrySnapshot)).toBe("applied");
    const after = useWorkspace.getState();
    expect(after.appliedPathologyPatches).toHaveLength(1);
    expect(after.appliedPathologyPatches[0]!.id).toBe(patch.id);
    expect(after.findingsText).toContain("18.2 mm");
    expect(after.impressionText).toContain("18.2 mm");
    expect(after.findingsText).not.toContain("12.5");
    expect(after.impressionText).not.toContain("12.5");
    expect(after.findingsText).toContain("Radiologist note remains unchanged.");
    after.undoLastPatch();
    expect(useWorkspace.getState().findingsText).toBe(beforeText);
    expect(useWorkspace.getState().appliedPathologyPatches[0]!.observation?.structuredInput?.values.size).toBe("12.5");
  });

  it("retains the original heading position when a custom finding is edited", () => {
    apply(draftFor());
    const patch = useWorkspace.getState().appliedPathologyPatches[0]!;
    useWorkspace.setState({ findingsText: `Parenchyma:\n${patch.lastRendered.findings}\nScreening:\nUnrelated screening observation.` });
    const draft = draftFromObservation(patch, [], "Brain");
    expect(apply({ ...draft, answers: { ...draft.answers, size: "18.2" } }, draft.entrySnapshot)).toBe("applied");
    const text = useWorkspace.getState().findingsText;
    expect(text.indexOf("18.2 mm")).toBeGreaterThan(text.indexOf("Parenchyma:"));
    expect(text.indexOf("18.2 mm")).toBeLessThan(text.indexOf("Screening:"));
    expect(text).not.toContain("12.5");
    useWorkspace.getState().removeObservation(patch.id);
    expect(useWorkspace.getState().findingsText).not.toMatch(/12\.5|18\.2/);
  });

  it("does not replace identical wording under the opposite side's heading", () => {
    const entry = { ...lesion, supportsLaterality: true, anatomicalSection: "Kidney", findingText: "A cyst measures {size} mm.", impressionText: "" };
    apply({ ...draftFor(), laterality: "left" }, entry);
    const patch = useWorkspace.getState().appliedPathologyPatches[0]!;
    useWorkspace.setState({ findingsText: "Left Kidney:\nA cyst measures 12.5 mm.\nRight Kidney:\nA cyst measures 12.5 mm." });
    const draft = draftFromObservation(patch, [], "Brain");
    expect(apply({ ...draft, answers: { ...draft.answers, size: "18.2" } }, draft.entrySnapshot)).toBe("applied");
    expect(useWorkspace.getState().findingsText).toContain("Right Kidney:\nA cyst measures 12.5 mm.");
    expect(useWorkspace.getState().findingsText.indexOf("18.2")).toBeLessThan(useWorkspace.getState().findingsText.indexOf("Right Kidney:"));
  });

  it.each([true, false])("preserves creation-time evidence rather than the current viewer (anchor present: %s)", (anchored) => {
    const anchor = { studyInstanceUID: "synthetic-study", sopInstanceUID: "synthetic-image-a", capturedAt: "2026-01-01T00:00:00.000Z" };
    useWorkspace.setState({ activeAnchor: anchored ? anchor : null });
    const original = pendingFromComposerDraft(draftFor(), lesion, renderComposerPhrase(draftFor(), lesion));
    useWorkspace.getState().applyComposerFinding({ ...original, measurement: "12.5 mm" });
    const patch = useWorkspace.getState().appliedPathologyPatches[0]!;
    useWorkspace.setState({ activeAnchor: { ...anchor, sopInstanceUID: "synthetic-image-b" } });
    const draft = draftFromObservation(patch, [], "Brain");
    expect(apply({ ...draft, answers: { ...draft.answers, size: "18.2" } }, draft.entrySnapshot)).toBe("applied");
    const updated = useWorkspace.getState().appliedPathologyPatches[0]!;
    expect(updated.observation?.anchor).toEqual(patch.observation?.anchor);
    expect(updated.observation?.createdAt).toBe(patch.observation?.createdAt);
    expect(updated.observation?.measurement).toBe("12.5 mm");
  });

  it("refuses a hand-edited contribution without changing either report section", () => {
    apply(draftFor());
    const patch = useWorkspace.getState().appliedPathologyPatches[0]!;
    const manual = useWorkspace.getState().findingsText.replace("12.5 mm", "14 mm with irregular margins");
    useWorkspace.getState().setField("findings", manual);
    const draft = draftFromObservation(patch, [], "Brain");
    const result = apply({ ...draft, answers: { ...draft.answers, size: "18.2" } }, draft.entrySnapshot);
    expect(result).toBe("blocked");
    expect(useWorkspace.getState().findingsText).toBe(manual);
    expect(useWorkspace.getState().appliedPathologyPatches[0]!.observation?.structuredInput?.values.size).toBe("12.5");
  });

  it("updates generated Technique and Recommendation without appending their old values", () => {
    const entry = { ...lesion, techniqueText: "Synthetic targeted acquisition of the {site}.", recommendationText: "Review the {size} mm lesion." };
    apply(draftFor(), entry);
    const patch = useWorkspace.getState().appliedPathologyPatches[0]!;
    const draft = draftFromObservation(patch, [], "Brain");
    const next = { ...draft, answers: { ...draft.answers, site: "right parietal lobe", size: "18.2" } };
    expect(apply(next, draft.entrySnapshot)).toBe("applied");
    expect(useWorkspace.getState().techniqueText).toContain("right parietal lobe");
    expect(useWorkspace.getState().techniqueText).not.toContain("left frontal lobe");
    expect(useWorkspace.getState().recommendationText).toContain("18.2 mm");
    expect(useWorkspace.getState().recommendationText).not.toContain("12.5 mm");
  });

  it("does not consume similarly named custom questions as severity or laterality", () => {
    const entry = { ...lesion, questions: [
      { key: "signal_grade", label: "Signal grade", type: "text" as const, options: [], default: "mild", required: true, sortOrder: 0 },
      { key: "bedside", label: "Bedside note", type: "text" as const, options: [], default: "right", required: false, sortOrder: 1 },
    ], findingText: "Signal {signal_grade}.[ {bedside}]" };
    const draft = { ...draftFor(), answers: { signal_grade: "heterogeneous", bedside: "" } };
    expect(additionalComposerQuestions(entry)).toHaveLength(2);
    expect(renderComposerPhrase(draft, entry).findings).toContain("heterogeneous");
  });

  it("refuses a stale observation restored against changed report text", () => {
    apply(draftFor());
    const saved = JSON.parse(JSON.stringify(useWorkspace.getState().serializeObservationLedger()));
    useWorkspace.setState({ findingsText: "Different report text.", appliedPathologyPatches: [] });
    useWorkspace.getState().hydrateObservationLedger(saved);
    const patch = useWorkspace.getState().appliedPathologyPatches[0]!;
    const draft = draftFromObservation(patch, [], "Brain");
    expect(apply(draft, draft.entrySnapshot)).toBe("blocked");
    expect(useWorkspace.getState().findingsText).toBe("Different report text.");
  });

  it("removes generated text and metadata together", () => {
    apply(draftFor());
    const id = useWorkspace.getState().appliedPathologyPatches[0]!.id;
    useWorkspace.getState().removeObservation(id);
    expect(useWorkspace.getState().appliedPathologyPatches).toEqual([]);
    expect(useWorkspace.getState().findingsText).not.toContain("12.5");
    expect(useWorkspace.getState().impressionText).not.toContain("12.5");
  });

  it("does not substitute another catalog row for a retired catalog ID", () => {
    apply(draftFor());
    const patch = useWorkspace.getState().appliedPathologyPatches[0]!;
    const legacy = { ...patch, observation: { ...patch.observation!, structuredInput: undefined } };
    const unrelated = { ...lesion, catalogId: 999, key: "qf-999" };
    expect(draftFromObservation(legacy, [unrelated], "Brain").catalogKey).toBe("");
  });

  it("drops malformed optional saved input without losing the ledger", () => {
    expect(coerceStructuredFindingInput({ values: {}, templates: {} })).toBeUndefined();
    apply(draftFor());
    const saved = JSON.parse(JSON.stringify(useWorkspace.getState().serializeObservationLedger()));
    saved.patches[0].observation.structuredInput.values.size = 42;
    useWorkspace.getState().hydrateObservationLedger(saved);
    expect(useWorkspace.getState().appliedPathologyPatches).toHaveLength(1);
    expect(useWorkspace.getState().appliedPathologyPatches[0]!.observation?.structuredInput?.values.size).toBeUndefined();
  });
});
