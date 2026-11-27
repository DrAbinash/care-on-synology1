/**
 * The Print Preview typography adjustment — per report, relative to Settings.
 *
 * WHY THIS EXISTS. The preview toolbar already had a "Font S/M/L" button, and the
 * workspace already kept a `bodyFontSize` choice. Neither reached a report: the
 * preview iframe is server-rendered HTML fetched from
 * `/api/patient-reports/:id/print`, and that URL was built from the template and the
 * impression style only. Pressing the button changed React state, the button label
 * changed, and the document did not. The same three-way choice also fed
 * `buildDocumentHtml`, which is the BILL and VOUCHER printer — so the name promised
 * "PDF / print layout" while the value went to a different document family entirely.
 * This module replaces that dead control with one that is honoured by the server, in
 * the single place where a style row becomes CSS.
 *
 * Steps are RELATIVE, and the base is the clinic's own Style settings: the owner's
 * rule is "Settings as the default, report-specific adjustments without changing
 * global settings or other reports". An absolute choice would have to be persisted
 * somewhere to survive a reload, and the only place it was persisted before was one
 * localStorage key shared by every report on the workstation.
 */

export type PrintFormatAdjustment = { fontSizeSteps: number; spacingSteps: number };

export const NO_PRINT_FORMAT_ADJUSTMENT: PrintFormatAdjustment = { fontSizeSteps: 0, spacingSteps: 0 };

/** Must match MAX_FORMAT_STEPS on the server; the server clamps anyway. */
export const MAX_PRINT_FORMAT_STEPS = 4;

export type FormatField = "fontSize" | "spacing";

function clampStep(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(-MAX_PRINT_FORMAT_STEPS, Math.min(MAX_PRINT_FORMAT_STEPS, Math.round(n)));
}

export function adjustPrintFormat(
  current: PrintFormatAdjustment,
  field: FormatField,
  delta: number,
): PrintFormatAdjustment {
  if (field === "fontSize") {
    return { ...current, fontSizeSteps: clampStep(current.fontSizeSteps + delta) };
  }
  return { ...current, spacingSteps: clampStep(current.spacingSteps + delta) };
}

export function hasPrintFormatAdjustment(a: PrintFormatAdjustment | null | undefined): boolean {
  return !!a && (a.fontSizeSteps !== 0 || a.spacingSteps !== 0);
}

/** Query fragment for the server doors. Empty when nothing was adjusted, so a report
 *  nobody touched is served by exactly the URL it was served by before. */
export function printFormatQuery(a: PrintFormatAdjustment | null | undefined): string {
  if (!hasPrintFormatAdjustment(a)) return "";
  const { fontSizeSteps, spacingSteps } = a as PrintFormatAdjustment;
  const parts = [`fontSizeSteps=${fontSizeSteps}`, `spacingSteps=${spacingSteps}`];
  return `&${parts.join("&")}`;
}

/**
 * The adjustment belongs to ONE report. The reporting workspace is reused when the
 * radiologist opens the next study, so state that is not keyed travels with it — and
 * a size chosen to fit yesterday's lumbar spine must not silently apply to today's
 * brain. An unkeyed or mismatched read is no adjustment at all.
 */
export function adjustmentForReport(
  reportKey: string | null | undefined,
  stored: { key: string; adjustment: PrintFormatAdjustment } | null | undefined,
): PrintFormatAdjustment {
  if (!reportKey || !stored || stored.key !== reportKey) return NO_PRINT_FORMAT_ADJUSTMENT;
  return stored.adjustment;
}

/** What the report is identified by for this purpose: its row, else the draft, else
 *  the study. Null only when nothing is open yet. */
export function formatReportKey(input: {
  linkedReportId?: number | null;
  draftId?: number | string | null;
  studyId?: number | string | null;
}): string | null {
  if (input.linkedReportId) return `report-${input.linkedReportId}`;
  if (input.draftId) return `draft-${input.draftId}`;
  if (input.studyId) return `study-${input.studyId}`;
  return null;
}

/**
 * The same steps, stated in Word's units, for the .docx door.
 *
 * WHY THIS EXISTS. The Word export fetches the print HTML with these steps on the
 * query string, so the page it is built FROM is already the approved size — and then
 * discards that, because the .docx is assembled from parsed blocks with their own
 * literals. Measured 27 Nov on produced bytes: a sheet built at no steps and a sheet
 * built at Font +4 / Spacing +4 came out with byte-identical `document.xml`, and the
 * body text measured 12 pt in real Word either way. So the radiologist who pressed
 * the steppers to fit a report on one page exported a Word file at the clinic
 * default — the document he prints from is not the document he approved.
 *
 * The arithmetic is the server's, read off the print page rather than guessed.
 * Measured 27 Nov in Chromium on the letter-pad surface, at the clinic's default
 * Style row, for every construct the .docx parser can receive — 0 steps vs +4:
 * - Font: one step is one CSS px, and it lands on the BODY prose only
 *   (`13.33px → 17.33px`). The section headings (12px), the study title (16px),
 *   the measurements table (11px), the closing line (11px), the signature block
 *   (10px), the captions (6.5px) and the footer chrome hold their size through the
 *   whole range, so they hold it here too. 1 px = 0.75 pt = 1.5 half-points, so
 *   +4 is exactly the +3 pt the page shows.
 * - Spacing, line rate: one step is 3 px on the gaps inside the body column
 *   (`8px → 20px`), which Word's 120-twips-for-8px base restates as 45 twips.
 *   Reaches the prose paragraphs, list items and `.section-heading` below gap.
 * - Spacing, section rate: one step is 4 px, and on this surface exactly ONE
 *   element takes it as a top gap — the KEY IMAGES heading (`12px → 28px`), which
 *   sits outside the body column, where `.body div { margin-top: 0 }` cannot
 *   outrank it the way it outranks every `.section-heading` inside. 60 twips.
 *   Both rates on that one heading are what makes the totals meet: the page adds
 *   +12px from the paragraph above and +16px of its own, 28px = 420 twips, and
 *   Word with `gap(120)` above plus `sectionGap(0)` here adds exactly 420.
 * - What does NOT move, measured: the study title's own gap (`margin-bottom: 0` at
 *   both ends), the banner callouts the template renders above the content area
 *   (`.critical` 12px, `.reporting-scope-note` 8px — both flat, because they are
 *   outside `.body`; only a copy inside the body column would step), the
 *   measurements table cells, the closing statement, the signature lines, the
 *   captions and the footer.
 *
 * Nothing is emitted when both steps are zero, which is what keeps a report nobody
 * resized byte-identical to the file the same code produced before this existed.
 * The line-height ratio the page shifts (1.45 → 1.65) is deliberately NOT carried:
 * Word's own single spacing is not the page's 1.45, so setting it would jump the
 * sheet at the first press instead of stepping it — that gap is an absolute-parity
 * question, not a ± one.
 */

/** The .docx body prose size the clinic has always got at no steps: 24 hp = 12 pt. */
export const WORD_BODY_SIZE_HP = 24;

const HP_PER_FONT_STEP = 1.5;
const TWIPS_PER_SPACING_STEP = 45;
const TWIPS_PER_SECTION_SPACING_STEP = 60;

/** @returns the body prose size in half-points; the base untouched at no steps. */
export function wordBodySizeHp(
  a: PrintFormatAdjustment | null | undefined,
  baseHp: number = WORD_BODY_SIZE_HP,
): number {
  if (!hasPrintFormatAdjustment(a)) return baseHp;
  return Math.max(1, Math.round(baseHp + (a as PrintFormatAdjustment).fontSizeSteps * HP_PER_FONT_STEP));
}

/** @returns a paragraph/heading gap in twips, stepped the way the page steps it. */
export function wordGapTwips(
  baseTwips: number,
  a: PrintFormatAdjustment | null | undefined,
): number {
  if (!hasPrintFormatAdjustment(a)) return baseTwips;
  return Math.max(0, baseTwips + (a as PrintFormatAdjustment).spacingSteps * TWIPS_PER_SPACING_STEP);
}

/** The section rate — 4 px a step, not 3. Floored at zero because the one place it
 *  is used starts there: the page can take a negative top gap, while a Word
 *  paragraph pulled above the one before it would collide. */
export function wordSectionGapTwips(
  baseTwips: number,
  a: PrintFormatAdjustment | null | undefined,
): number {
  if (!hasPrintFormatAdjustment(a)) return baseTwips;
  return Math.max(0, baseTwips + (a as PrintFormatAdjustment).spacingSteps * TWIPS_PER_SECTION_SPACING_STEP);
}
