/**
 * Source contracts for the composer-chain audit round — pins that keep the
 * audited fixes wired the way they were shipped:
 *
 *   DEMOGRAPHY  the patient master is fetched for the OPEN study even when the
 *              reading-queue filter hides its row (deep link); a blank DICOM
 *              sex no longer blocks the master's gender.
 *   TEST LINK   every billed-name read consults the by-id detail row after the
 *              queue row (bootstrap, Start Report, instant report, Quick
 *              Normal, format control, abnormal strip, booked-name export).
 *   NAME OF TEST  finalize never stores the bare word "Report" while a detail
 *              description, a billed name or the on-screen title exists.
 *   PRINT       the command palette hides Print for a signed study, and the
 *              print-like-final URL carries the per-report typography.
 *
 * Behaviour-level contracts for the pure halves (billedNameFromWorklistRow,
 * alignRecommendationToObservations, buildLivePrintBodyHtml, buildFindingsText)
 * live in their own test files next to each module.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");

const CLINICAL_UI = "hooks/radiology-workspace/useWorkspaceClinicalUi.tsx";
const FINALIZE = "hooks/radiology-workspace/useStudyFinalize.ts";
const EXPORT_SHARE = "hooks/radiology-workspace/useWorkspaceExportShare.ts";
const OVERLAYS = "components/radiology/workspace/WorkspaceOverlays.tsx";
const CANVAS = "components/radiology/workspace/ReportCanvas.tsx";
const LINK_DIALOG = "components/radiology/LinkStudyDialog.tsx";
const ALIGNER = "lib/impressionRecommendationWiring.ts";
const LIFECYCLE = "lib/radiologyReportLifecycle.ts";

/**
 * The text of one `useMemo` declaration, bounded by its own closing `}, [`
 * rather than by a byte count. The windows this file used to slice with were
 * tuned to the block as it stood the day they were written: P3-4 added a
 * study-scoping guard inside `canonicalDemography`, the memo grew from 3,347 to
 * 4,473 characters, and `slice(at, at + 2200)` quietly stopped containing the
 * sex chain — a green suite reading a truncated block. A bounded slice is the
 * assertion: if the anchor or its close moves, these expects fail loudly.
 */
function memoBody(src: string, decl: string): string {
  const at = src.indexOf(decl);
  expect(at, `anchor missing: ${decl}`).toBeGreaterThan(-1);
  const end = src.indexOf("\n  }, [", at);
  expect(end, `unterminated useMemo: ${decl}`).toBeGreaterThan(at);
  return src.slice(at, end);
}

describe("composer audit — DEMOGRAPHY: the master is fetched for the open study", () => {
  const src = read(CLINICAL_UI);

  it("1. patient-master query keys on the detail row's patientId first, queue row second", () => {
    // The by-id detail read survives the reading-queue filter; the queue row
    // does not. Keying the master fetch on the queue row alone made a
    // deep-linked study print the stale DICOM age tag the master outranks.
    const at = src.indexOf("const masterPatientId");
    expect(at).toBeGreaterThan(-1);
    const block = src.slice(at, at + 900);
    expect(block).toContain("worklistDetailQ.data?.patientId ?? workflow.currentRow?.patientId");
    expect(block).not.toContain("workflow.currentRow!.patientId");
  });

  it("2. the demography sex chain is blank-safe — an empty DICOM sex falls through to the master", () => {
    const block = memoBody(src, "const canonicalDemography = useMemo");
    // The server stores "" for a blank DICOM PatientSex; a ?? chain would
    // stop there and never reach the patient master's gender.
    expect(block).toContain("[detail?.sex, row?.sex, master?.gender]");
    expect(block).toContain("find(Boolean)");
    expect(block).not.toContain("sex: detail?.sex ?? row?.sex ?? master?.gender");
  });
});

describe("composer audit — TEST LINK: billed name consults the by-id detail row", () => {
  const src = read(CLINICAL_UI);
  const canvas = read(CANVAS);

  it("3. all three hook call sites pass the detail row to the billed-name reader", () => {
    const withDetail = src.match(/billedNameFromWorklistRow\(workflow\.currentRow, worklistDetailQ\.data\)/g) ?? [];
    expect(withDetail.length).toBe(3);
    // And no queue-row-only read is left in the hook.
    expect(src).not.toContain("billedNameFromWorklistRow(workflow.currentRow)");
  });

  it("4. ReportCanvas passes the detail row at Quick Normal and the format control", () => {
    const withDetail = canvas.match(/billedNameFromWorklistRow\(workflow\.currentRow, worklistDetailQ\.data\)/g) ?? [];
    expect(withDetail.length).toBeGreaterThanOrEqual(2);
    expect(canvas).not.toContain("billedNameFromWorklistRow(workflow.currentRow)");
    // The abnormal-format strip's billedTestName/studyDescription props also
    // survive a hidden queue row.
    const stripAt = canvas.indexOf("<MriAbnormalFormatStrip");
    const strip = canvas.slice(stripAt, stripAt + 950);
    expect(strip).toContain("worklistDetailQ.data?.testName");
    expect(strip).toContain("worklistDetailQ.data?.studyDescription");
  });

  it("5. bookedStudyNameForExport falls back to the detail row (scope note survives deep links)", () => {
    const at = src.indexOf("const bookedStudyNameForExport");
    expect(at).toBeGreaterThan(-1);
    const block = src.slice(at, at + 700);
    expect(block).toContain("worklistDetailQ.data?.testName");
    expect(block).toContain("worklistDetailQ.data?.studyDescription");
  });
});

describe("composer audit — NAME OF TEST: finalize title never degrades to 'Report' while a name exists", () => {
  const finalize = read(FINALIZE);
  const src = read(CLINICAL_UI);

  it("6. useStudyFinalize accepts a titleFallback and uses it before the bare word", () => {
    expect(finalize).toContain("titleFallback");
    const at = finalize.indexOf("const primaryStudyTitle");
    expect(at).toBeGreaterThan(-1);
    const block = finalize.slice(at, at + 500);
    // The study's own DICOM description, from the resolved open-study identity.
    // This used to be `workflow.currentRow?.studyDescription`, which the
    // reading-queue filter can take away — see `openStudyIdentity.ts`.
    expect(block).toContain("openIdentity.studyDescription");
    expect(block).toContain("opts.titleFallback");
    expect(block.indexOf("opts.titleFallback")).toBeLessThan(block.indexOf('"Report"'));
  });

  it("7. the caller feeds the fallback from the detail row, then the applied format's title", () => {
    const at = src.indexOf("titleFallback:");
    expect(at).toBeGreaterThan(-1);
    const block = src.slice(at, at + 500);
    expect(block).toContain("worklistDetailQ.data?.studyDescription");
    expect(block).toContain("appliedFormatReportTitle");
  });
});

describe("composer audit — PRINT: the palette respects the signed artifact; typography reaches the URL", () => {
  const overlays = read(OVERLAYS);
  const share = read(EXPORT_SHARE);

  it("8. the command palette's Print stays wired after signing — the handler routes the document (U23)", () => {
    const at = overlays.indexOf("onPrintReport=");
    expect(at).toBeGreaterThan(-1);
    const block = overlays.slice(at, at + 200);
    // U23 — the palette's Print entry is always wired: the old affordance gate
    // (linkedReportId ? undefined : …) made the entry vanish after signing.
    // The signed-artifact routing lives inside runPrintLikeFinal
    // (useWorkspaceExportShare), which refuses to live-merge over a signed artifact
    // (pinned in reportPrintRoute.test.ts, "a signed report prints the artifact that was
    // signed"), so the entry can stay available for a linked study.
    expect(block).not.toMatch(/linkedReportId\s*\?\s*undefined\s*:/);
    expect(block).toContain("handlePrintLikeFinal");
  });

  it("9. the print-like-final URL carries the per-report typography adjustment", () => {
    const at = share.indexOf("autoPrint=true");
    expect(at).toBeGreaterThan(-1);
    const block = share.slice(at - 300, at + 300);
    expect(block).toContain("printFormatQuery(printFormatRef.current)");
  });
});

describe("composer audit — TEST LINK: the same-patient link guard works without a queue row", () => {
  const overlays = read(OVERLAYS);
  const dialog = read(LINK_DIALOG);

  it("10. the link dialog's currentPatientId falls back to the detail row", () => {
    const at = overlays.indexOf("currentPatientId=");
    expect(at).toBeGreaterThan(-1);
    const block = overlays.slice(at, at + 200);
    expect(block).toContain("worklistDetailQ.data?.patientId");
  });

  it("11. the dialog says out loud when the patient cannot be verified", () => {
    expect(dialog).toContain('data-testid="link-study-patient-unknown"');
  });
});

describe("composer audit — RECOMMENDATION: a deleted advice sentence stays deleted", () => {
  it("12. the aligner refuses protected patches exactly like the impression side does", () => {
    const src = read(ALIGNER);
    expect(src).toContain("protected?: boolean");
    expect(src).toContain("if (patch.stale || patch.protected) continue;");
  });
});

// ─── Audit round 2 (PR #1156): bill-desk linkage → demography → name of test
// → impression → recommendation → OHIF image attachment in print → print ────

const EXPORT_PANEL = "components/radiology/ReportExportPanel.tsx";
const OHIF_BRIDGE_HOOK = "hooks/radiology-workspace/useOhifViewerBridge.ts";
const OHIF_BRIDGE_LIB = "lib/ohifViewerBridge.ts";
const MULTI_STUDY = "lib/multiStudyReport.ts";

describe("composer audit 2 — PRINT: the preview of a signed report is the signed artifact", () => {
  it("13. ReportExportPanel's server-preview merge passes authorizedArtifact for a signed report", () => {
    const panel = read(EXPORT_PANEL);
    const at = panel.indexOf("finalizePrintPreviewHtml(raw, {");
    expect(at).toBeGreaterThan(-1);
    const block = panel.slice(at, at + 900);
    expect(block).toContain("authorizedArtifact");
    // X-9 — the gate is the report's own signed state, not "has a report
    // row": an unsigned finalized row may be merged, matching the print door.
    expect(block).toMatch(/authorizedArtifact:\s*linkedReportSigned === true/);
    // The flag itself is the signed state, never the row's existence — and it is set
    // once, in the surface both preview mounts share.
    const surface = read("components/radiology/workspace/ReportPreviewSurface.tsx");
    expect(surface).toContain('linkedReportSigned={signedReport.state === "signed"}');
  });
});

describe("composer audit 2 — IMAGE ATTACHMENT: no silent drops from the OHIF bridge", () => {
  it("14. the bridge context can create a draft and report a dropped key image", () => {
    const lib = read(OHIF_BRIDGE_LIB);
    expect(lib).toContain("ensureDraft?:");
    expect(lib).toContain("onKeyImageDropped?:");
    // The no-draft branch tries the ensure path before reporting the drop.
    const at = lib.indexOf("let draftId = ctx.draftId;");
    expect(at).toBeGreaterThan(-1);
    const block = lib.slice(at, at + 400);
    expect(block).toContain("ctx.ensureDraft");
    expect(block).toContain('"no_draft"');
  });

  it("15. the hook wires ensureDraft + the drop toast into the subscription", () => {
    const hook = read(OHIF_BRIDGE_HOOK);
    const at = hook.indexOf("return subscribeCareOhifBridge({");
    expect(at).toBeGreaterThan(-1);
    // Bound by the end of the subscription call, not a character budget. A fixed
    // 1800-char window stopped covering the wiring the moment a callback was added,
    // so it failed on a change that strengthened exactly what it meant to protect.
    const end = hook.indexOf("\n    });", at);
    expect(end).toBeGreaterThan(at);
    const block = hook.slice(at, end);
    expect(block).toContain("ensureDraft");
    expect(block).toContain("onKeyImageDropped");
    expect(block).toContain("onMeasurementDropped");
  });
});

describe("composer audit 2 — IMPRESSION/findings: linked studies never collapse into one block", () => {
  it("16. duplicate section titles are disambiguated at split time, not silently merged", () => {
    const lib = read(MULTI_STUDY);
    // The occurrence counter that makes the second same-titled study its own
    // block and numbers it "(2)".
    expect(lib).toContain("disambiguateSectionTitles");
    // Legacy documents with two identical bare headers route occurrence-wise.
    expect(lib).toContain("baseHits");
  });
});

describe("composer audit 2 — BILL LINKAGE: a linked study that did not finalize stays in the queue", () => {
  it("17. markCompleted for the linked study is gated on the linked flip's own outcome", () => {
    const finalize = read(FINALIZE);
    const at = finalize.indexOf("if (linkedForFinalize?.studyId)");
    expect(at).toBeGreaterThan(-1);
    const block = finalize.slice(at, at + 700);
    expect(block).toContain("linkedMarkError");
  });
});

describe("composer audit 2 — DEMOGRAPHY/NAME OF TEST: the billed name reaches the card and the fallback chain is blank-safe", () => {
  it("18. the demography erp bag passes the billed test name (Study line fallback)", () => {
    const src = read(CLINICAL_UI);
    expect(memoBody(src, "const canonicalDemography = useMemo")).toContain("testName:");
  });

  it("19. titleFallback is blank-safe and follows the ONE canonical precedence", () => {
    const src = read(CLINICAL_UI);
    const at = src.indexOf("titleFallback:");
    const block = src.slice(at, at + 800);
    // resolveCanonicalStudyTitle (billed → DICOM → format title): "" in one
    // authority must not shadow the next — the helper trims and falls through.
    expect(block).toContain("resolveCanonicalStudyTitle");
    // The billed name outranks the DICOM description (one rule, every door).
    expect(block.indexOf("testName")).toBeLessThan(block.indexOf("studyDescription"));
    expect(block).not.toMatch(/titleFallback:\s*\n?\s*worklistDetailQ\.data\?\.(studyDescription|testName)\s*\?\?/);
  });
});

/**
 * The size a report is signed at travels on THREE wires, and a break in any one
 * of them reproduces the clinic's own complaint — one page unsigned, two signed —
 * without failing any behavioural test, because each wire looks fine alone. The
 * lifecycle test proves the POST body carries the steps; these pins prove the two
 * hops that fill it, which is where the value used to die with the preview URL.
 */
describe("composer audit 2 — SIGN: the approved typography reaches the signing event", () => {
  it("20. the finalize payload reads the steps at press time instead of remembering them", () => {
    const src = read(FINALIZE);
    expect(src).toContain("printFormat: getPrintFormat?.() ?? null");
  });

  it("21. the workspace hands that reader to the gate and feeds it the live value", () => {
    const src = read(CLINICAL_UI);
    // The ref exists because `useStudyFinalize` is constructed before the hook
    // that owns the steps — a plain value here would be the render's, not the
    // press's, and an un-written ref would be a reader of nothing.
    expect(src).toContain("getPrintFormat,");
    expect(src).toContain("printFormatForSignRef.current = printFormat;");
    expect(src).toContain("() => printFormatForSignRef.current");
  });

  it("22. the sign POST carries the steps only when there is a size to record", () => {
    const src = read(LIFECYCLE);
    const at = src.indexOf("const approvedSize");
    expect(at, "approvedSize is gone: the signing event stopped recording a size").toBeGreaterThan(-1);
    expect(src.slice(at, at + 200)).toContain("hasPrintFormatAdjustment(printFormat)");
    // Ordered rather than windowed: what matters is that the POST spreads the
    // value the guard computed, and the block between them is prose.
    const spread = src.indexOf("...(approvedSize ?? {})", at);
    expect(spread, "the sign body no longer spreads the approved size").toBeGreaterThan(at);
  });
});
