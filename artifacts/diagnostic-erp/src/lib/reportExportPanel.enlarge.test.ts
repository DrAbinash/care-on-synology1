import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const src = readFileSync(
  resolve(__dirname, "../components/radiology/ReportExportPanel.tsx"),
  "utf8",
);

describe("ReportExportPanel — enlarge preview before finalize", () => {
  it("exposes a compact-preview enlarge control without a full-bleed overlay", () => {
    expect(src).toContain('data-testid="report-layout-preview-enlarge"');
    expect(src).toContain("Print Preview");
    // Full-bleed overlay over the preview steals wheel → parent column scrolls.
    expect(src).not.toMatch(
      /report-layout-preview-inline-scroll[\s\S]{0,500}absolute inset-0[\s\S]{0,200}report-layout-preview-enlarge/,
    );
  });

  it("opens a full-page dialog with the same preview HTML", () => {
    expect(src).toContain('data-testid="report-layout-preview-dialog"');
    expect(src).toContain('data-testid="report-layout-preview-enlarged"');
    expect(src).toContain("Review before finalize");
  });

  it("exposes a single labeled Print Preview in the header toolbar", () => {
    expect(src).toContain('data-testid="report-layout-preview-enlarge-header"');
    expect(src).toMatch(/report-layout-preview-enlarge-header[\s\S]{0,400}Print Preview/);
    // Duplicate labeled Print Preview in the Layout row was removed (issue #7).
    expect(src).not.toContain('data-testid="report-layout-preview-enlarge-btn"');
  });

  it("keeps an icon-only enlarge control on the compact preview", () => {
    expect(src).toContain('data-testid="report-layout-preview-enlarge"');
    expect(src).toContain('aria-label="Print Preview"');
  });

  it("exposes per-report ± typography controls that reach the preview URL", () => {
    // The stepper renders the id from a prop, so the ids to look for are the
    // ones the panel passes it.
    expect(src).toContain("data-testid={testId}");
    expect(src).toContain('testId="report-print-format-font"');
    expect(src).toContain('testId="report-print-format-spacing"');
    // ONE PATHWAY, ONE CONTROL PER AXIS. The size is chosen from a list that
    // writes the step absolutely; the gaps stay ± . Both write the same
    // `PrintFormatAdjustment` the four doors read, which is the only reason the
    // owner is asked to choose a size once rather than per output.
    expect(src).toMatch(/FormatSizePicker[\s\S]{0,160}label="Font"/);
    expect(src).toMatch(/FormatStepper[\s\S]{0,160}label="Spacing"/);
    expect(src).toContain('onPrintFormatSet?.("fontSize"');
    expect(src).toContain('onPrintFormatStep?.("spacing"');
    // The Spaced/Compact chip was a second per-report gap axis on a channel of its
    // own: a `sectionSpacing` state only the client fallback preview obeyed, never
    // sent to a door, never persisted. It is gone from this panel, and a re-add
    // fails here.
    expect(src).not.toContain("onSectionSpacingChange");
    expect(src).not.toContain("sectionSpacing");
    // The control is only real if the step travels on the URL the iframe is
    // fetched from — this component's whole defect was a button that changed a
    // label and nothing else.
    expect(src).toContain("printFormatQuery(printFormat)");
    expect(src).toContain("${formatQs}");
    // The S/M/L button this replaced cycled React state and wrote a
    // workstation-wide `radiology_print_settings` value that no report renderer
    // read; Print Settings dialog remains the only writer of that global.
    expect(src).not.toContain('data-testid="report-layout-font-size"');
    expect(src).not.toContain("onBodyFontSizeChange");
  });

  it("Print Preview enlarges the iframe and does not invoke Print like final", () => {
    expect(src).toContain("handlePrintPreviewOrEnlarge");
    expect(src).toMatch(/handlePrintPreviewOrEnlarge[\s\S]*?setEnlarged\(true\)/);
    // Regression: Print Preview previously called onPrintLikeFinal, so both
    // buttons produced the same auto-print window.
    expect(src).not.toMatch(
      /handlePrintPreviewOrEnlarge[\s\S]{0,200}onPrintLikeFinal/,
    );
  });

  it("keeps enlarged preview scroll on the outer pane (iframe does not eat wheel)", () => {
    expect(src).toContain('data-testid="report-layout-preview-scroll"');
    expect(src).toContain("overflow-y-auto");
    expect(src).toMatch(/report-layout-preview-enlarged[\s\S]{0,200}pointer-events-none|pointer-events-none[\s\S]{0,200}report-layout-preview-enlarged/);
    expect(src).toMatch(/width:\s*794/);
  });

  it("scrolls the compact Classic/Premium preview on an outer pane (not the iframe)", () => {
    expect(src).toContain('data-testid="report-layout-preview-inline-scroll"');
    expect(src).toMatch(
      /report-layout-preview-inline-scroll[\s\S]{0,160}overflow-y-scroll|overflow-y-scroll[\s\S]{0,160}report-layout-preview-inline-scroll/,
    );
    expect(src).toContain("inlineScrollRef");
    expect(src).toContain("measureIframeDocHeight");
    expect(src).toContain('onLoad={(e) => syncPreviewHeight');
    expect(src).toMatch(/addEventListener\("wheel"/);
    expect(src).toMatch(/passive:\s*false/);
    expect(src).toMatch(/el\.scrollTop \+= e\.deltaY/);
    expect(src).toContain("docHeightPx");
    expect(src).toContain("MIN_PREVIEW_PAGE_PX");
  });

  it("measures multi-page print HTML so the scrollbar reaches every page", () => {
    expect(src).toContain(".care-doc-page");
    expect(src).toContain("enlargedScrollRef");
  });

  it("supports preview section edit when onEditSection is wired", () => {
    expect(src).toContain('data-testid="report-preview-edit-sections"');
    expect(src).toContain("double-click to edit a section");
    expect(src).toContain("onEditSection");
  });

  it("double-click opens section picker when onEditSection is wired", () => {
    expect(src).toContain("onEditSection");
    expect(src).toContain("handlePreviewDoubleClick");
    expect(src).toContain('data-testid="report-preview-edit-sections"');
    expect(src).toMatch(/onDoubleClick=\{handlePreviewDoubleClick\}/);
    // Both compact and enlarged preview panes support double-click edit.
    expect(src).toMatch(/report-layout-preview-scroll[\s\S]{0,120}onDoubleClick=\{handlePreviewDoubleClick\}/);
  });

  it("merges live editor body into server print preview", () => {
    expect(src).toContain("finalizePrintPreviewHtml");
    expect(src).toContain("livePrintBodyHtml");
    expect(src).toContain("onEnsureDraftSaved");
  });

  it("exposes Finalize in the export toolbar and enlarged preview", () => {
    expect(src).toContain("onFinalize");
    expect(src).toContain('data-testid="report-layout-finalize-btn"');
    expect(src).toContain('data-testid="report-preview-finalize"');
  });
});
