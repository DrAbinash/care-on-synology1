import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/fetchApi";
import { provenanceFromText } from "@/lib/reportFieldMerge";
import { buildReportingStudyContext } from "@/lib/reportingStudyContext";
import { CLINICAL_RESET_FIELDS, emptyClinicalState } from "./clinicalStateReset";
import { setFormatApplyBridge } from "./formatApplyBridge";
import { DEFAULT_REPORT_FORMATS, readLocalFormatsCache, saveFormats } from "./report-formats-library";
import { canUpdateReportFormat, prepareFormatDraft, structuredFormatUpdateUnavailable, updateReportFormatOnServer } from "./reportFormatsApi";
import { validateBaselineManifest } from "./fullReportBaseline";
import { structuredTemplateToNormalFormat, type StructuredNormalRow } from "./structuredNormalFormats";
import { useWorkspace } from "./store";
import type { ReportFormat, Study } from "./types";

vi.mock("@/lib/fetchApi", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const source: ReportFormat = {
  id: "42", name: "Clinic brain", modality: "MR", bodyPart: "Brain", diagnosisTags: ["normal"],
  clinicalHistory: "Source history", technique: "Source technique", findings: "Source findings", impression: "Source impression",
  recommendation: "Source advice", reportTitle: "Source heading", protocolScope: "Plain", isCommon: false,
  favorite: true, custom: true, usageCount: 7, createdAt: "2026-01-01", updatedAt: "2026-01-01",
};
const study = (id: string) => ({ id, modality: "MR", bodyPart: "Brain", studyDescription: "Study heading", patient: { name: "Not a format", id: "patient" } } as Study);
function clinicalState() {
  const state = useWorkspace.getState();
  return structuredClone(Object.fromEntries(CLINICAL_RESET_FIELDS
    .filter((key) => !["saveAsFormatDialogOpen", "formatEditorSession", "pendingPreparedFormat"].includes(key))
    .map((key) => [key, state[key]])));
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
let cache: Map<string, string>;
beforeEach(() => {
  vi.resetAllMocks();
  cache = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => cache.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => cache.set(key, value)),
    removeItem: (key: string) => cache.delete(key),
  });
  useWorkspace.setState({
    ...emptyClinicalState(), activeStudyId: "a", studies: [study("a"), study("b")],
    reportFormats: [structuredClone(source)], structuredNormalRows: [], formatEditorSession: null,
    saveAsFormatDialogOpen: false, pendingPreparedFormat: null,
    reportingContext: buildReportingStudyContext({ modality: "MR", studyDescription: "MRI brain", regions: ["Brain"], source: "auto" }),
  });
  saveFormats([source]);
  vi.mocked(api.post).mockResolvedValue({});
});
afterEach(() => { setFormatApplyBridge(null); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("format draft library save boundaries", () => {
  it("pencil seeds the selected format; Save current explicitly snapshots only clinical fields", () => {
    useWorkspace.setState({ findingsText: "Current report, not the format", techniqueText: "Current technique" });
    useWorkspace.getState().openSaveAsFormatDialog(source);
    expect(useWorkspace.getState().formatEditorSession?.initial.findings).toBe(source.findings);
    useWorkspace.getState().openSaveAsFormatDialog();
    const draft = useWorkspace.getState().formatEditorSession!.initial;
    expect(draft.findings).toBe("Current report, not the format");
    expect(draft.technique).toBe("Current technique");
    expect(draft).not.toHaveProperty("patient");
    expect(draft).not.toHaveProperty("images");
  });

  it.each(["create", "update"] as const)("%s awaits acknowledgement and keeps library/cache/report/dialog unchanged on failure", async (mode) => {
    useWorkspace.setState({ findingsText: "Manual clinical work", impressionText: "Manual conclusion" });
    useWorkspace.getState().openSaveAsFormatDialog(source);
    const before = clinicalState();
    const session = useWorkspace.getState().formatEditorSession;
    const library = useWorkspace.getState().reportFormats;
    const beforeCache = new Map(cache);
    const pending = deferred<ReportFormat>();
    vi.mocked(mode === "create" ? api.post : api.put).mockReturnValueOnce(pending.promise);
    const input = { ...source, findings: "Entered draft remains with caller" };
    const request = useWorkspace.getState().saveAsFormat(input, { mode, source });
    expect(useWorkspace.getState().reportFormats).toBe(library);
    expect(cache).toEqual(beforeCache);
    const rejected = expect(request).rejects.toThrow("403 Not authorized");
    pending.reject(new Error("403 Not authorized"));
    await rejected;
    expect(useWorkspace.getState().formatEditorSession).toBe(session);
    expect(useWorkspace.getState().saveAsFormatDialogOpen).toBe(true);
    expect(useWorkspace.getState().reportFormats).toBe(library);
    expect(cache).toEqual(beforeCache);
    expect(clinicalState()).toEqual(before);
    expect(input.findings).toBe("Entered draft remains with caller");
  });

  it("Save as new strips the source identity and accepts a fresh server identity without clinical writes", async () => {
    useWorkspace.setState({ findingsText: "Keep patient work", impressionText: "Keep conclusion" });
    useWorkspace.getState().openSaveAsFormatDialog(source);
    const before = clinicalState();
    vi.mocked(api.post).mockResolvedValueOnce({ ...source, id: "99", name: "Copy", findings: "Copy body", usageCount: 0 });
    await useWorkspace.getState().saveAsFormat({ ...source, name: "Copy", findings: "Copy body" }, { mode: "create", source });
    const [url, payload] = vi.mocked(api.post).mock.calls[0]!;
    expect(url).toBe("/api/radiology/report-formats");
    expect(payload).not.toHaveProperty("id");
    expect(payload).not.toHaveProperty("structuredTemplateId");
    expect(useWorkspace.getState().reportFormats.map((f) => f.id)).toEqual(["42", "99"]);
    expect(useWorkspace.getState().reportFormats[0]).toEqual(source);
    expect(readLocalFormatsCache().map((f) => f.id)).toEqual(["42", "99"]);
    expect(clinicalState()).toEqual(before);
    expect(useWorkspace.getState().saveAsFormatDialogOpen).toBe(false);
  });

  it("Update replaces only the acknowledged library row and preserves relevant metadata", async () => {
    useWorkspace.setState({ findingsText: "Keep report", isFinalized: true });
    const before = clinicalState();
    const input = { ...source, findings: "Edited reusable findings" };
    vi.mocked(api.put).mockResolvedValueOnce({ ...input, favorite: undefined, updatedAt: "2026-02-01" });
    await useWorkspace.getState().saveAsFormat(input, { mode: "update", source });
    expect(api.put).toHaveBeenCalledWith("/api/radiology/report-formats/42", expect.objectContaining({ findings: input.findings, baselineManifest: null }));
    expect(api.post).not.toHaveBeenCalled();
    expect(useWorkspace.getState().reportFormats).toHaveLength(1);
    expect(useWorkspace.getState().reportFormats[0]).toMatchObject({ id: "42", favorite: true, findings: input.findings });
    expect(clinicalState()).toEqual(before);
  });

  it("pending save may update the library after switching studies but cannot apply or close the next draft", async () => {
    useWorkspace.getState().openSaveAsFormatDialog(source);
    const pending = deferred<ReportFormat>();
    vi.mocked(api.post).mockReturnValueOnce(pending.promise);
    const request = useWorkspace.getState().saveAsFormat(source);
    useWorkspace.setState({ activeStudyId: "b", findingsText: "Study B findings" });
    expect(useWorkspace.getState().formatEditorSession).toBeNull();
    expect(useWorkspace.getState().saveAsFormatDialogOpen).toBe(false);
    useWorkspace.getState().openSaveAsFormatDialog(source);
    const sessionB = useWorkspace.getState().formatEditorSession;
    const before = clinicalState();
    pending.resolve({ ...source, id: "99" });
    await request;
    expect(clinicalState()).toEqual(before);
    expect(useWorkspace.getState().formatEditorSession).toBe(sessionB);
    expect(useWorkspace.getState().saveAsFormatDialogOpen).toBe(true);
  });

  it("unsynced built-ins and synthetic structured ids never go to report-formats PUT", async () => {
    const builtin = { ...source, id: "builtin-brain" };
    expect(canUpdateReportFormat(builtin)).toBe(false);
    await expect(updateReportFormatOnServer(builtin, builtin)).rejects.toThrow("saved through its source");
    const structured = { ...source, id: "structured:71", structuredTemplateId: 71 };
    expect(canUpdateReportFormat(structured)).toBe(true);
    await expect(updateReportFormatOnServer(structured, structured)).rejects.toThrow("saved through its source");
    expect(api.put).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });
});

describe("edited report-only apply uses the existing confirmation machinery", () => {
  function apply(format: ReportFormat = { ...source, findings: "Edited for report only" }, studyId = "a") {
    useWorkspace.getState().applySelectedFormats({ preparedFormat: { studyId, format } });
  }
  it("applies all edited clinical fields on a blank report without ANY library/cache/API change", () => {
    const library = useWorkspace.getState().reportFormats;
    const beforeCache = new Map(cache);
    apply();
    const state = useWorkspace.getState();
    expect(state.findingsText).toBe("Edited for report only");
    expect(state.techniqueText).toBe(source.technique);
    expect(state.impressionText).toBe(source.impression);
    expect(state.recommendationText).toBe(source.recommendation);
    expect(state.clinicalHistoryText).toBe(source.clinicalHistory);
    expect(state.appliedFormatReportTitle).toBe(source.reportTitle);
    expect(state.reportFormats).toBe(library);
    expect(state.pendingPreparedFormat).toBeNull();
    expect(cache).toEqual(beforeCache);
    expect(api.post).not.toHaveBeenCalled();
    expect(api.put).not.toHaveBeenCalled();
  });
  it("holds manual content and region changes until confirmation, then uses the captured draft, not the library", () => {
    const applyRegion = vi.fn();
    setFormatApplyBridge({ availableRegions: () => ["Brain", "LS Spine"], currentRegion: () => "Brain", applyReportingRegion: applyRegion });
    useWorkspace.setState({ findingsText: "Manual findings", fieldProvenance: { findings: provenanceFromText("Manual findings", "manual") } });
    const edited = { ...source, bodyPart: "LS Spine", findings: "Edited spine draft" };
    apply(edited);
    expect(useWorkspace.getState().findingsText).toBe("Manual findings");
    expect(useWorkspace.getState().confirmOverwriteOpen).toBe(true);
    expect(useWorkspace.getState().pendingFormatOverwrite?.confirmingSections).toContain("findings");
    expect(useWorkspace.getState().pendingFormatRegion).toBe("LS Spine");
    expect(applyRegion).not.toHaveBeenCalled();
    edited.findings = "Mutation after click";
    useWorkspace.getState().confirmOverwriteAndApply();
    expect(useWorkspace.getState().findingsText).toBe("Edited spine draft");
    expect(applyRegion).toHaveBeenCalledWith("LS Spine");
    expect(useWorkspace.getState().reportFormats).toEqual([source]);
    expect(api.post).not.toHaveBeenCalled();
  });
  it("a spine alias is filed under the canonical region on every route the draft takes", async () => {
    // The region a format is stored under is the key its own study looks it up by.
    // "C Spine" written verbatim makes the format invisible to the Cervical study
    // that produced it, and grows one library row per spelling of the same thing.
    expect(prepareFormatDraft({ ...source, bodyPart: "C Spine" }).bodyPart).toBe("Cervical Spine");
    expect(prepareFormatDraft({ ...source, bodyPart: "Lumbar Spine" }).bodyPart).toBe("LS Spine");
    expect(prepareFormatDraft({ ...source, bodyPart: "Brain" }).bodyPart).toBe("Brain");
    setFormatApplyBridge({
      availableRegions: () => ["Brain", "Cervical Spine"],
      currentRegion: () => "Brain",
      applyReportingRegion: vi.fn(),
    });
    // Manual wording holds the apply for confirmation, which is where the region
    // the dialog is about to switch to is decided.
    useWorkspace.setState({ findingsText: "Manual findings", fieldProvenance: { findings: provenanceFromText("Manual findings", "manual") } });
    apply({ ...source, bodyPart: "C Spine" });
    expect(useWorkspace.getState().pendingFormatRegion).toBe("Cervical Spine");
    expect(useWorkspace.getState().pendingPreparedFormat?.format.bodyPart).toBe("Cervical Spine");
    vi.mocked(api.post).mockResolvedValueOnce({ ...source, id: "99", bodyPart: "Cervical Spine" });
    await useWorkspace.getState().saveAsFormat({ ...source, bodyPart: "C Spine" }, { mode: "create" });
    expect(vi.mocked(api.post).mock.calls[0]![1]).toMatchObject({ bodyPart: "Cervical Spine" });
  });
  it("cancel preserves the entire report and discards the prepared snapshot", () => {
    useWorkspace.setState({ findingsText: "Manual findings" });
    const before = clinicalState();
    apply();
    useWorkspace.getState().cancelOverwrite();
    expect(clinicalState()).toEqual(before);
    expect(useWorkspace.getState().pendingPreparedFormat).toBeNull();
  });
  it("signed reports refuse both initial apply and a confirmation armed before signing", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    useWorkspace.setState({ isFinalized: true });
    const before = clinicalState();
    apply();
    expect(clinicalState()).toEqual(before);
    useWorkspace.setState({ isFinalized: false, findingsText: "Manual findings" });
    apply();
    useWorkspace.setState({ isFinalized: true });
    useWorkspace.getState().confirmOverwriteAndApply();
    expect(useWorkspace.getState().findingsText).toBe("Manual findings");
    expect(useWorkspace.getState().pendingPreparedFormat).toBeNull();
    expect(api.post).not.toHaveBeenCalled();
  });
  it("wrong-study callbacks and A-B-A confirmation reuse cannot write", () => {
    useWorkspace.setState({ findingsText: "Manual findings" });
    const before = clinicalState();
    apply(source, "b");
    expect(clinicalState()).toEqual(before);
    apply();
    useWorkspace.setState({ activeStudyId: "b", findingsText: "B findings" });
    useWorkspace.setState({ activeStudyId: "a" });
    expect(useWorkspace.getState().pendingPreparedFormat).toBeNull();
    useWorkspace.getState().confirmOverwriteAndApply();
    expect(useWorkspace.getState().findingsText).toBe("B findings");
  });
});

describe("ownership and structured source editing", () => {
  it("drops only invalid normal ownership and clears stale technique fragments", async () => {
    const owned = DEFAULT_REPORT_FORMATS.find((f) => f.name === "MRI LS Spine — Standard Normal")!;
    const entry = owned.baselineManifest!.observations.find((e) => e.field === "findings")!;
    const input = { ...owned, [entry.field]: owned[entry.field].replace(entry.renderedText, "Edited narrative."), technique: "Edited acquisition" };
    const draft = prepareFormatDraft(input, owned);
    expect(draft.baselineManifest?.observations.some((e) => e.id === entry.id)).toBe(false);
    expect(draft.baselineManifest!.observations.length).toBeGreaterThan(0);
    expect(validateBaselineManifest(draft).ok).toBe(true);
    expect(draft.techniqueFragments).toBeUndefined();
    const changedRegion = prepareFormatDraft({ ...owned, bodyPart: "Brain" }, owned);
    expect(changedRegion.baselineManifest).toBeUndefined();
    const removed = prepareFormatDraft({ ...owned, findings: "Edited findings", impression: "Edited impression" }, owned);
    vi.mocked(api.put).mockResolvedValueOnce({ ...source, ...removed, id: "42" });
    await updateReportFormatOnServer({ ...owned, id: "42" }, removed);
    expect(api.put).toHaveBeenCalledWith("/api/radiology/report-formats/42", expect.objectContaining({ baselineManifest: null }));
  });

  const row = {
    id: 71, templateName: "Clinic source", modality: "MRI", bodyPart: "BRAIN", studyType: "PLAIN",
    sectionsJson: JSON.stringify({ technique: "Source technique", recommendation: "Advice", findingsItems: [{ label: "Anatomy", normal: "Original section" }], extra: "preserve" }),
    defaultFindings: "Source findings", defaultImpression: "Source impression", isActive: true, isDefault: true,
    formatVersion: 3, previousVersions: "[]", macrosJson: "[1]", tags: "keep source tags",
  } satisfies StructuredNormalRow & Record<string, unknown>;
  it("structured Update PATCHes the actual source and retains schema metadata without a clinical or report-formats write", async () => {
    const format = structuredTemplateToNormalFormat(row, "2026")!;
    useWorkspace.getState().ingestStructuredNormalFormats([row]);
    useWorkspace.getState().openSaveAsFormatDialog(format);
    const before = clinicalState();
    const beforeCache = new Map(cache);
    vi.mocked(api.get).mockResolvedValueOnce(row);
    vi.mocked(api.patch).mockImplementationOnce(async (_url, payload) => ({ ...row, ...(payload as object) }));
    await useWorkspace.getState().saveAsFormat({ ...format, technique: "Edited source technique", findings: "Edited source findings" }, { mode: "update", source: format });
    expect(api.get).toHaveBeenCalledWith("/api/radiology/structured-report-templates/71");
    const [url, payload] = vi.mocked(api.patch).mock.calls[0]!;
    expect(url).toBe("/api/radiology/structured-report-templates/71");
    const data = payload as Record<string, unknown>;
    expect(JSON.parse(data.sectionsJson as string)).toMatchObject({ extra: "preserve", findingsItems: [{ label: "Anatomy", normal: "Original section" }], technique: "Edited source technique" });
    expect(data.formatVersion).toBe(4);
    expect(data).not.toHaveProperty("macrosJson");
    expect(data).not.toHaveProperty("isDefault");
    expect(data).not.toHaveProperty("tags");
    expect(api.put).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
    expect(useWorkspace.getState().reportFormats.find((f) => f.id === "structured:71")?.findings).toBe("Edited source findings");
    expect(clinicalState()).toEqual(before);
    expect(cache).toEqual(beforeCache);
  });
  it("structured permission failure leaves source, draft and report unchanged and never silently forks", async () => {
    const format = structuredTemplateToNormalFormat(row, "2026")!;
    useWorkspace.getState().ingestStructuredNormalFormats([row]);
    useWorkspace.getState().openSaveAsFormatDialog(format);
    const before = clinicalState();
    const library = useWorkspace.getState().reportFormats;
    const session = useWorkspace.getState().formatEditorSession;
    vi.mocked(api.get).mockResolvedValueOnce(row);
    vi.mocked(api.patch).mockRejectedValueOnce(new Error("403 Not authorized"));
    await expect(useWorkspace.getState().saveAsFormat(format, { mode: "update", source: format })).rejects.toThrow("403");
    expect(useWorkspace.getState().reportFormats).toBe(library);
    expect(useWorkspace.getState().formatEditorSession).toBe(session);
    expect(clinicalState()).toEqual(before);
    expect(api.post).not.toHaveBeenCalled();
    expect(api.put).not.toHaveBeenCalled();
  });
  it("Save as new from a structured source creates a fresh report-format identity without editing the source", async () => {
    const format = structuredTemplateToNormalFormat(row, "2026")!;
    useWorkspace.getState().ingestStructuredNormalFormats([row]);
    const before = clinicalState();
    vi.mocked(api.post).mockResolvedValueOnce({ ...source, id: "100", name: "Independent copy" });
    await useWorkspace.getState().saveAsFormat({ ...format, name: "Independent copy" }, { mode: "create", source: format });
    const payload = vi.mocked(api.post).mock.calls[0]![1];
    expect(payload).not.toHaveProperty("id");
    expect(payload).not.toHaveProperty("structuredTemplateId");
    expect(api.patch).not.toHaveBeenCalled();
    expect(api.put).not.toHaveBeenCalled();
    expect(useWorkspace.getState().structuredNormalRows).toEqual([row]);
    expect(useWorkspace.getState().reportFormats.find((f) => f.id === "100")).not.toHaveProperty("structuredTemplateId");
    expect(clinicalState()).toEqual(before);
  });
  it("unsupported structured fields offer report-only/new, not a false successful update", () => {
    const format = structuredTemplateToNormalFormat(row, "2026")!;
    expect(structuredFormatUpdateUnavailable({ ...format, clinicalHistory: "New history" })).toMatch(/Apply to this report or Save as new/);
    expect(structuredFormatUpdateUnavailable(format)).toBeNull();
  });
});
