/**
 * ReportPreviewSurface — the one place that decides what feeds the rendered report.
 *
 * `ReportExportPanel` is the renderer; this is the wiring from the workspace view-model
 * into it. It exists because the panel is now mounted TWICE in the composer:
 *
 *   - `ReportLivePreviewColumn`, the column at the right edge (the owner's three-column
 *     decision of 2026-11-01);
 *   - the "Report / Layout / Export" accordion section under Recommendation, added on
 *     2026-11-20 when he asked for the same preview there too — "in laptop or small
 *     screen scrolling is better view" — because on a 1366x768 laptop that section is
 *     507px tall and held exactly one child, the film strip.
 *
 * Both mounts go through this component so they cannot drift. Divergence is not
 * hypothetical: a prop added for the column only would make the section's preview show
 * different paper than the one he exports, and the section is what he reads before
 * printing.
 *
 * Two instances cost one fetch, not two: the panel's server-preview query is a
 * react-query key derived from the same props, so the second observer shares the cache
 * entry the first one created.
 *
 * `onCollapseColumn` is deliberately absent on the embedded mount. Folding the column is
 * a layout action belonging to the column; a copy that sat inside the accordion and
 * offered to collapse something off-screen would be a dead button.
 */
import ReportExportPanel from "@/components/radiology/ReportExportPanel";
import { BROWSER_DICOMWEB_BASE } from "@/lib/browserDicomWeb";
import type { RadiologyWorkspaceVm } from "./types";

export function ReportPreviewSurface({
  vm,
  onCollapseColumn,
}: {
  vm: RadiologyWorkspaceVm;
  onCollapseColumn?: () => void;
}) {
  const {
    canonicalDemography,
    draftId,
    exportingPdf,
    exportingWord,
    findingsProvenance,
    findingsText,
    focusReportField,
    frozenKeyImages,
    handleExportPdf,
    handleExportWord,
    handlePrintLikeFinal,
    headingCase,
    imageRefs,
    impressionProvenance,
    impressionStyle,
    impressionText,
    linkedReportId,
    signedReport,
    printShareCount,
    livePrintBodyHtml,
    presentationTemplates,
    previewHtml,
    printFormat,
    printFormatLocked,
    printingLikeFinal,
    reportLayout,
    saveDraft,
    sectionSpacing,
    setHeadingCase,
    setImpressionStyle,
    setPreviewLayoutOverride,
    setSectionSpacing,
    setShowLetterpadHeader,
    showLetterpadHeader,
    stepPrintFormat,
  } = vm;

  return (
    <ReportExportPanel
      onCollapseColumn={onCollapseColumn}
      draftId={draftId ?? null}
      linkedReportId={linkedReportId}
      linkedReportSigned={signedReport.state === "signed"}
      printShareCount={printShareCount}
      previewHtml={previewHtml}
      reportLayout={reportLayout}
      clinicActiveLayout={presentationTemplates?.active?.standard}
      onLayoutChange={setPreviewLayoutOverride}
      headingCase={headingCase}
      onHeadingCaseChange={setHeadingCase}
      sectionSpacing={sectionSpacing}
      onSectionSpacingChange={setSectionSpacing}
      impressionStyle={impressionStyle}
      onImpressionStyleChange={setImpressionStyle}
      onExportWord={handleExportWord}
      onExportPdf={handleExportPdf}
      onPrintLikeFinal={handlePrintLikeFinal}
      onEditSection={focusReportField}
      exportingWord={exportingWord}
      exportingPdf={exportingPdf}
      printingLikeFinal={printingLikeFinal}
      disabled={false}
      imageRefs={imageRefs}
      frozenKeyImages={frozenKeyImages}
      dicomWebBase={BROWSER_DICOMWEB_BASE}
      showLetterpadHeader={showLetterpadHeader}
      onShowLetterpadHeaderChange={setShowLetterpadHeader}
      printFormat={printFormat}
      printFormatLocked={printFormatLocked}
      onPrintFormatStep={stepPrintFormat}
      livePrintBodyHtml={livePrintBodyHtml}
      findingsText={findingsText}
      impressionText={impressionText}
      findingsProvenance={findingsProvenance}
      impressionProvenance={impressionProvenance}
      demography={{
        patientName: canonicalDemography.patientName,
        age: canonicalDemography.age,
        sex: canonicalDemography.sex,
        referringDoctor: canonicalDemography.referringDoctor,
        studyDate: canonicalDemography.studyDate,
        // The letterpad patch rebuilds the whole demography table — without the
        // identifiers it drops the UHID/ACCESSION row the server HTML (and the
        // durable PDF) prints, and the on-screen preview stops matching Print.
        uhid: canonicalDemography.uhid,
        patientId: canonicalDemography.patientId,
        accessionNumber: canonicalDemography.accessionNumber,
        // P1-1/P2-5 — the corrections reach the patched STUDY | DOB row and
        // the fallback header, matching the server render.
        studyDescription: canonicalDemography.studyDescription,
        dateOfBirth: canonicalDemography.dateOfBirth,
      }}
      onEnsureDraftSaved={() => saveDraft({ silent: true })}
    />
  );
}
