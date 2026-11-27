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
 *
 * ONE PATHWAY. As of 27 Nov these two numbers are the only way a size is chosen for
 * a report, from one control, on every door. What was removed to make that true:
 * the preview toolbar's "Spaced/Compact" chip. It sat beside the Spacing stepper and
 * meant the same thing — how much air is between the sections — while travelling on a
 * completely separate channel: a `sectionSpacing` React state in the workspace,
 * hydrated from report preferences on mount, passed ONLY to the client
 * `buildPreviewHtml` fallback (the preview when the server render is unavailable, and
 * the .docx built from that same fallback HTML). It was never put on the print URL and
 * never persisted — the preferences PUT that runs from this screen resends the value
 * it read. So it was a second, per-report gap axis — one binary 8 px jump (10 px →
 * 2 px between sections) on the degraded path only — while the real Spacing stepper
 * moves 3 px a press into every door, and the two disagreed whenever they were set
 * apart. The clinic-level choice still lives in report preferences and is still what
 * `Settings` means; the per-report choice is here alone.
 *
 * CORRECTION to the paragraph above, found while wiring the fallback to this
 * pathway (#1481) and stated here because the claim was published in #1480: the
 * chip did NOT reach the .docx. The Word parser walks the DOM by tag and class
 * (`parseReportHtmlToBlocks` / `parseInlineHtml` in `radiologyReportWordExport.ts`)
 * and never reads an inline `style` attribute, so a gap that lived only in CSS was
 * invisible to it — the sheet was sized by `wordGapTwips` from these steps, not by
 * whatever the fallback HTML said. The chip's reach was the fallback preview alone:
 * the on-screen document when the server render is unavailable. Everything else in
 * the paragraph stands, including the reason it was removed.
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

/**
 * The absolute form of the same write: the picker sends the step it shows, the
 * ± control sends a delta. Both land in the same field, under the same clamp,
 * in the same stored shape — which is the whole point. The doors read
 * `fontSizeSteps`/`spacingSteps` and nothing else, so a choice made in the
 * picker reaches the preview URL, the printed page, the frozen signed artifact,
 * the .docx and the draft PDF exactly as a stepper press does.
 */
export function setPrintFormatStep(
  current: PrintFormatAdjustment,
  field: FormatField,
  value: number,
): PrintFormatAdjustment {
  if (field === "fontSize") {
    return { ...current, fontSizeSteps: clampStep(value) };
  }
  return { ...current, spacingSteps: clampStep(value) };
}

/**
 * One font step is one CSS px of prose. Measured 27 Nov in Chromium on the
 * letter-pad body text across the whole range (`13.33px → 17.33px` at +4), and
 * restated per door by the helpers below (1 px = 0.75 pt = 1.5 Word half-points).
 *
 * Exported for the picker's labels, and exported as a DELTA rather than an
 * absolute point size on purpose: each door adds this to its own base — the print
 * page's prose, the .docx's 12 pt and the PDF's Style tier are not the same number
 * at zero steps, and they are the clinic's business, not this control's. A picker
 * that printed "11 pt" would be true on one door and a lie on the other three.
 * What IS identical on all four is how far the prose moves when it says +2.
 */
export const CSS_PX_PER_FONT_STEP = 1;

export type PrintFormatChoice = { steps: number; label: string; description: string };

function sizeChoice(steps: number): PrintFormatChoice {
  if (steps === 0) {
    return { steps, label: "Settings", description: "the size the clinic's Style settings give" };
  }
  const px = Math.abs(steps) * CSS_PX_PER_FONT_STEP;
  return {
    steps,
    label: steps > 0 ? `+${steps}` : `${steps}`,
    description: `${px} px ${steps > 0 ? "larger" : "smaller"} prose than the clinic's Style setting`,
  };
}

/** Every size the doors will accept, smallest first. `0` is labelled "Settings"
 *  because that is what it means — no deviation — not a size of its own. */
export const FONT_SIZE_CHOICES: readonly PrintFormatChoice[] = Array.from(
  { length: MAX_PRINT_FORMAT_STEPS * 2 + 1 },
  (_, i) => sizeChoice(i - MAX_PRINT_FORMAT_STEPS),
);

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

/**
 * The same steps again, this time in the units the client jsPDF door draws with.
 *
 * WHY THIS EXISTS. "Download PDF" on a DRAFT renders the report in the browser
 * through `reportPdfGenerator.ts`, and that generator sizes its prose from the
 * Style tier alone (`FONT_SIZES[settings.fontSize]`) — it has never read these
 * two steps. Measured 27 Nov on main: the preview toolbar's Font/Spacing steppers
 * reach the preview HTML (query string), the printed page, the signed artifact
 * (frozen at sign time, #1472) and now the .docx (#1474) — and reach this door
 * not at all. So a radiologist who pressed Font + to make a draft fit, looked at
 * a preview that grew, and downloaded a PDF that had not moved. This is the same
 * defect #1474 closed for Word, in the door the owner actually checks first: his
 * report of "the unsigned PDF is 1 page, the signed one is 2" was read off the
 * two files this function lays out.
 *
 * The rates are the ones measured above, restated in this renderer's units:
 * 1 CSS px is 0.75 pt (jsPDF sets font sizes in points), so one font step is
 * 0.75 pt; and 1 CSS px is 25.4/96 = 0.264583 mm, so the 3 px spacing step is
 * 0.79375 mm. What holds there holds here: headings, the study title, the
 * demography box, the measurements table, the closing line, the signature
 * block, the captions and the footer chrome keep the tier's size.
 *
 * The page's SECOND gap rate — 4 px on `.section-heading`/`.image-panel-heading`
 * `margin-top` — has no counterpart here, and no helper is offered for it. Inside
 * the body column `margin-top: 0 !important` kills that rate, so every in-column
 * join this file steps is already the 3 px after-gap; outside it, the one element
 * that takes it is the KEY IMAGES heading, and measured 27 Nov on this renderer's
 * own draw log, that block cannot be stepped: with 9 key images the continued
 * heading lands at y = 56.100 mm at Spacing 0, 1, 2 and 4 alike, because its row
 * is placed by `Math.max(y, railBottomY + 2)` and then by `ensureRoom`, either of
 * which overwrites the cursor with a page top. A gap added before them changes
 * nothing, so it is not added.
 *
 * The line ADVANCE is not a spacing-step target here either, same ruling as
 * Word: the page's 1.45 → 1.65 ratio shift is not carried. But unlike Word, this
 * renderer computes its own advance, so the advance has to follow the prose size
 * or lines collide at Font +4 — that coupling lives in `reportPdfGenerator.ts`
 * and is a font effect, not a spacing one.
 *
 * ONE CONSEQUENCE OF THAT COUPLING, stated rather than hidden. Most of this door's
 * block gaps are multiples of its own advance, so a Font press grows them; the page's
 * `margin-bottom` is an absolute 8 px and holds still under the same press. The two
 * doors therefore separate at Font ±, by design: freezing the PDF's gaps at their
 * base millimetres would put less than one line of prose between paragraphs at
 * Font +4, which is the collision the advance exists to prevent. What is stepped on
 * both sides identically is the SPACING press, and that is the control a radiologist
 * actually uses to make a report fit one sheet.
 */

/** 1 CSS px in pt: 0.75. One font step is one px of prose, so one step is 0.75 pt. */
const PT_PER_FONT_STEP = 0.75;

/** 1 CSS px in mm (25.4/96). One spacing step is 3 px of gap, so 3 × this. */
const MM_PER_CSS_PX = 25.4 / 96;
const MM_PER_SPACING_STEP = 3 * MM_PER_CSS_PX;

/** @returns the body prose size in pt; the tier's own size untouched at no steps. */
export function pdfBodySizePt(
  a: PrintFormatAdjustment | null | undefined,
  basePt: number,
): number {
  if (!hasPrintFormatAdjustment(a)) return basePt;
  return Math.max(1, basePt + (a as PrintFormatAdjustment).fontSizeSteps * PT_PER_FONT_STEP);
}

/** A block gap in mm — the 3 px rate. Floored at zero: the page can pull a gap
 *  negative at Spacing −4, a PDF whose next block starts above the last one
 *  would print overlapping lines. */
export function pdfGapMm(baseMm: number, a: PrintFormatAdjustment | null | undefined): number {
  if (!hasPrintFormatAdjustment(a)) return baseMm;
  return Math.max(0, baseMm + (a as PrintFormatAdjustment).spacingSteps * MM_PER_SPACING_STEP);
}

/**
 * The same steps again, this time in the units of the one CSS door that is not the
 * server: the client fallback preview.
 *
 * WHY THIS EXISTS. `buildPreviewHtml` (radiologyReportPreviewHtml.ts) is the
 * document the workspace draws when the server render is unavailable, and before
 * #1481 it sized its prose from a literal `13pt` and its gaps from a binary clinic
 * preference (`sectionSpacing` — 10 px/12 px spaced, 2 px/4 px compact). Neither
 * number read these steps, so the press that grew the server preview left this one
 * untouched: on the degraded path — the path a workstation is actually on when the
 * API is unreachable — Font and Spacing were dead controls again, which is the
 * exact defect this module was written to close. This makes it the fifth door on
 * the same pathway instead of a sixth size system.
 *
 * The rates are the SERVER's, read off `institutionalReportStyle.ts`
 * (`FONT_STEP_PX` 1, `GAP_STEP_PX` 3, `SECTION_GAP_STEP_PX` 4, `LINE_HEIGHT_STEP`
 * 0.05) rather than re-derived, because this door renders CSS the way the server
 * does and must not answer to a second arithmetic. They are restated here as
 * constants rather than imported: the ERP package cannot import from `@workspace/api-server`,
 * and a pinned test asserts the two agree.
 *
 * NOT FLOORED, unlike the Word and PDF doors. A CSS margin may legitimately go
 * negative and the server lets it (its 8 px line-gap base at Spacing −4 emits
 * −4 px); flooring here would make the fallback stop moving at the very press where
 * the page keeps moving, which is the disagreement this pathway exists to remove.
 *
 * The BASES still differ and that is correct: this door's prose is a literal 13 pt
 * while the letter-pad's is the clinic's Style tier (9/10/11 pt), so `Settings` is
 * not the same number on the two — the doctrine behind the picker's delta labels.
 * What is identical is how far the prose and the air move per press, which is what
 * the radiologist is using.
 */

const CSS_PX_PER_SPACING_STEP = 3;
const CSS_PX_PER_SECTION_SPACING_STEP = 4;
const CSS_LINE_HEIGHT_PER_SPACING_STEP = 0.05;

/** The stepped prose size as a CSS value. At no steps this returns the door's own
 *  literal untouched, which is what keeps a report nobody resized byte-identical.
 *  The sign is written out (`- 2px`, not `+-2px`), matching the server's rule. */
export function cssBodyFontSize(
  a: PrintFormatAdjustment | null | undefined,
  basePt: number,
): string {
  if (!hasPrintFormatAdjustment(a)) return `${basePt}pt`;
  const steps = (a as PrintFormatAdjustment).fontSizeSteps;
  if (!steps) return `${basePt}pt`;
  return `calc(${basePt}pt ${steps > 0 ? "+" : "-"} ${Math.abs(steps)}px)`;
}

/** A block gap in px — the 3 px line rate, added to this door's own base. */
export function cssGapPx(basePx: number, a: PrintFormatAdjustment | null | undefined): number {
  if (!hasPrintFormatAdjustment(a)) return basePx;
  return basePx + (a as PrintFormatAdjustment).spacingSteps * CSS_PX_PER_SPACING_STEP;
}

/** The 4 px section rate — the air above a heading that starts a new section. */
export function cssSectionGapPx(
  basePx: number,
  a: PrintFormatAdjustment | null | undefined,
): number {
  if (!hasPrintFormatAdjustment(a)) return basePx;
  return basePx + (a as PrintFormatAdjustment).spacingSteps * CSS_PX_PER_SECTION_SPACING_STEP;
}

/** The line advance, stepped the way the server steps it. Stated as a unitless
 *  ratio string because that is how both doors write it into CSS. */
export function cssLineHeight(
  baseRatio: number,
  a: PrintFormatAdjustment | null | undefined,
): string {
  if (!hasPrintFormatAdjustment(a)) return String(baseRatio);
  const steps = (a as PrintFormatAdjustment).spacingSteps;
  if (!steps) return String(baseRatio);
  return (baseRatio + steps * CSS_LINE_HEIGHT_PER_SPACING_STEP).toFixed(2);
}
