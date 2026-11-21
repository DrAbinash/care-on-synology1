import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ERP_SRC = resolve(__dirname, "..");

const workspacePage = readFileSync(resolve(ERP_SRC, "pages/RadiologyReportingWorkspace.tsx"), "utf8");
/** Phase 4: clinical UI + shell hold demography + editor JSX. */
const clinicalUi = readFileSync(
  resolve(ERP_SRC, "hooks/radiology-workspace/useWorkspaceClinicalUi.tsx"),
  "utf8",
);
const reportCanvas = readFileSync(
  resolve(ERP_SRC, "components/radiology/workspace/ReportCanvas.tsx"),
  "utf8",
);
const topBar = readFileSync(
  resolve(ERP_SRC, "components/radiology/workspace/WorkspaceTopBar.tsx"),
  "utf8",
);
const overlays = readFileSync(
  resolve(ERP_SRC, "components/radiology/workspace/WorkspaceOverlays.tsx"),
  "utf8",
);
// The live preview column is part of the reporting surface since 2026-11-01: it is what
// mounts the rendered report and its export controls, which used to sit in the canvas.
// Since 2026-11-20 the section copy mounts the same surface, so the props — canonical
// demography included — moved there; this blob must read the surface too, or the column
// alone stops mentioning canonicalDemography and this contract goes red on a refactor
// that changed nothing about what the preview prints.
const previewColumn = readFileSync(
  resolve(ERP_SRC, "components/radiology/workspace/ReportLivePreviewColumn.tsx"),
  "utf8",
);
const previewSurface = readFileSync(
  resolve(ERP_SRC, "components/radiology/workspace/ReportPreviewSurface.tsx"),
  "utf8",
);

const workspace = `${workspacePage}\n${clinicalUi}\n${reportCanvas}\n${topBar}\n${overlays}\n${previewColumn}\n${previewSurface}`;
/** Phase 2: combination/protocol mergeField lives in useVoiceReporting. */
const voiceReporting = readFileSync(
  resolve(ERP_SRC, "hooks/radiology-workspace/useVoiceReporting.ts"),
  "utf8",
);
/** Phase 3: saveDraft / finalize live in dedicated hooks. */
const draftPersistence = readFileSync(
  resolve(ERP_SRC, "hooks/radiology-workspace/useDraftPersistence.ts"),
  "utf8",
);
const studyFinalize = readFileSync(
  resolve(ERP_SRC, "hooks/radiology-workspace/useStudyFinalize.ts"),
  "utf8",
);
const workspaceTree = `${workspace}\n${voiceReporting}\n${draftPersistence}\n${studyFinalize}`;

describe("RadiologyReportingWorkspace — consolidation contracts", () => {
  it("uses the canonical report demography model", () => {
    expect(workspace).toContain("mergeReportDemography");
    expect(workspace).toContain("resolveDisplayAge");
    expect(workspace).toContain("canonicalDemography");
  });

  it("renders exactly one visible Technique editor", () => {
    // The editor, not any element carrying the prop: the Technique section also
    // mounts a Quick Select strip for its section (`field="technique"`), and a
    // strip offers sentences while an editor is where the report's technique is
    // typed. Counting the prop alone made a legitimate second surface look like
    // a duplicate editor.
    const matches = workspace.match(/<FindingsEditor\s+field="technique"/g) ?? [];
    expect(matches.length).toBe(1);
  });

  it("marks the technique editor as canonical", () => {
    expect(workspace).toContain('data-testid="canonical-technique-editor"');
  });

  it("keeps the demography card as the first editor section", () => {
    const demographyIdx = workspace.indexOf("<ReportDemographyCard");
    const techniqueIdx = workspace.indexOf('data-testid="canonical-technique-editor"');
    const findingsIdx = workspace.indexOf('field="findings"');
    expect(demographyIdx).toBeGreaterThan(-1);
    expect(demographyIdx).toBeLessThan(techniqueIdx);
    expect(techniqueIdx).toBeLessThan(findingsIdx);
  });

  it("Preview + PDF export consume canonicalDemography", () => {
    expect(workspace).toMatch(/patientName:\s*canonicalDemography\.patientName/);
    expect(workspace).toMatch(/age:\s*canonicalDemography\.age/);
    expect(workspace).toMatch(/sex:\s*canonicalDemography\.sex/);
  });

  it("uses shared mergeField for Quick Findings / protocol / companion (provenance)", () => {
    expect(workspaceTree).toContain('mergeField("findings"');
    expect(workspaceTree).toContain('"quick-findings"');
    expect(workspaceTree).toContain('"protocol"');
    expect(workspaceTree).toContain('"companion"');
    expect(workspaceTree).toContain('"structured-template"');
    expect(workspace).toContain("StructuredFormatPanel");
    expect(workspaceTree).not.toContain("mergeReportFieldContent(");
    expect(workspaceTree).not.toContain("mergeBlock(");
    expect(workspaceTree).not.toContain("mergeImpression(");
  });

  it("does not auto-merge structured impression candidates; Accept does", () => {
    const applyStart = workspace.indexOf("const applyStructuredGeneration");
    const applyEnd = workspace.indexOf("const scheduleStructuredApply");
    expect(applyStart).toBeGreaterThan(-1);
    expect(applyEnd).toBeGreaterThan(applyStart);
    const applyBody = workspace.slice(applyStart, applyEnd);
    expect(applyBody).not.toContain('mergeField("impression"');
    expect(applyBody).not.toContain("structured-template-candidate");
    expect(workspace).toContain("onAcceptImpression");
    expect(workspace).toMatch(
      /mergeField\("impression",\s*\w+,\s*"structured-template-candidate"\)/,
    );
  });

  it("avoids unstable zustand selector fallback for technique provenance (React #185)", () => {
    expect(workspace).toContain("EMPTY_FIELD_PROVENANCE");
    expect(workspace).not.toMatch(/fieldProvenance\.technique\s*\?\?\s*\{\}/);
  });
});

const findingsEditor = readFileSync(
  resolve(ERP_SRC, "components/radiology/zai-workspace/findings-editor.tsx"),
  "utf8",
);
const previewHtml = readFileSync(resolve(ERP_SRC, "lib/radiologyReportPreviewHtml.ts"), "utf8");

describe("Provenance visualization — editor + screen-only preview", () => {
  it("FindingsEditor renders provenance legend/map as editor-only", () => {
    expect(findingsEditor).toContain('data-editor-only="provenance"');
    expect(findingsEditor).toContain("provenance-legend");
    expect(findingsEditor).toContain("formatProvenanceHover");
  });

  it("useWorkspaceSelector uses shallow equality (React #185 guard)", () => {
    const store = readFileSync(resolve(__dirname, "zai-workspace/store.ts"), "utf8");
    expect(store).toContain("useShallow(selector)");
    expect(store).toContain("export const EMPTY_FIELD_PROVENANCE");
  });

  it("FindingsEditor avoids unstable zustand selector fallback (React #185)", () => {
    expect(findingsEditor).toContain("EMPTY_FIELD_PROVENANCE");
    expect(findingsEditor).not.toMatch(/fieldProvenance\[field\]\s*\?\?\s*\{\}/);
  });

  it("preview HTML builder supports screen-only provenance tinting (stripped at print)", () => {
    expect(previewHtml).toContain("PROVENANCE_PREVIEW_CSS");
    expect(previewHtml).toContain("findingsProvenance");
    expect(previewHtml).toContain("preview-provenance-legend");
    expect(previewHtml).toContain("@media print");
    expect(previewHtml).toContain("preview only — not printed");
    expect(previewHtml).toMatch(
      /@media print[\s\S]*\.preview-provenance-legend[\s\S]*display:\s*none\s*!important/,
    );
  });
});

const structuredPanel = readFileSync(
  resolve(ERP_SRC, "components/radiology/StructuredFormatPanel.tsx"),
  "utf8",
);

describe("Structured impression candidates stay in the tray", () => {
  it("exposes Accept / Edit / Ignore without auto-inserting", () => {
    expect(structuredPanel).toContain("onAcceptImpression");
    expect(structuredPanel).toContain("structured-impression-candidates");
    expect(structuredPanel).toContain("data-testid={`structured-impression-accept-${i}`}");
    expect(structuredPanel).toContain("data-testid={`structured-impression-edit-${i}`}");
    expect(structuredPanel).toContain("data-testid={`structured-impression-ignore-${i}`}");
    expect(structuredPanel).toMatch(/>\s*Accept\s*</);
    expect(structuredPanel).toMatch(/>\s*Ignore\s*</);
  });
});

describe("Save/finalize payloads — provenance never persisted", () => {
  it("saveDraft posts plain clinical fields only (no fieldProvenance)", () => {
    // Locator only — the assertions below are about the payload that follows.
    // Stops short of the type argument so it keeps finding the call however the
    // response type is written.
    const saveIdx = workspaceTree.indexOf("() => saveRadiologyDraft<");
    expect(saveIdx).toBeGreaterThan(-1);
    const slice = workspaceTree.slice(saveIdx, saveIdx + 500);
    // Live store snapshot (editor-isolation) — plain strings, never provenance maps.
    expect(slice).toContain("rawFindings: live.findingsText");
    expect(slice).toContain("technique: live.techniqueText");
    expect(slice).not.toContain("fieldProvenance");
  });

  it("finalize validation uses plain field strings only", () => {
    // Searched in the finalize hook, not in `workspaceTree`: the clinical UI also
    // calls `validateReport({` and is concatenated first, so an anchor on the call
    // alone would find that one. The anchor used to be the variable the result was
    // assigned to, which disambiguated by spelling — and broke the day the
    // gauntlet began merging a second source of advisory issues into it. The fact
    // pinned here did not change: plain live field strings, never provenance maps.
    const valIdx = studyFinalize.indexOf("validateReport({");
    expect(valIdx).toBeGreaterThan(-1);
    const slice = studyFinalize.slice(valIdx, valIdx + 200);
    expect(slice).toContain("findings: live.findingsText");
    expect(slice).not.toContain("fieldProvenance");
  });
});
