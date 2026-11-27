/**
 * Unified Radiology Report PDF Generator — Care Diagnostics letter-pad layout.
 *
 * Matches the clinic's pre-printed letterhead style: logo + CARE DIAGNOSTICS
 * header, two-column patient block (no "Patient Demographics" label), centered
 * underlined study title, bold/underlined section headings, right-aligned
 * signature (doctor name in red), blue services bar, and medico-legal disclaimer.
 *
 * Fonts stay slightly smaller than typical Word output so a full MRI report
 * fits one A4 page while keeping readable line spacing.
 */

import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";
import { CARE_LETTERHEAD_LOGO_DATA_URL, CARE_LETTERHEAD_LOGO_SIZE } from "./careLetterheadLogo";
import { parseFindingsDocument } from "./findingsDocument";
import { isAbnormalFindingsLine } from "./abnormalEmphasis";
import { normalizeImpressionBullet, techniqueSectionText } from "./radiologyReportPreviewHtml";
import {
  CARE_LETTERPAD_PREPRINTED_FOOT_TOP_MM,
  resolveCareLetterpadChrome,
  parseMeasurementMm,
  parseMeasurementPt,
  type CareLetterpadChrome,
} from "./careLetterpadChrome";
import { parseInlineEmphasis } from "@workspace/report-quality";
import { resolveDoctorDegreeFromCatalog } from "./reportDemography";
import { pdfBodySizePt, pdfGapMm, type PrintFormatAdjustment } from "./reportPrintFormat";

export type PrintSettings = {
  paperSize: "A4" | "A5" | "Letter";
  orientation: "portrait" | "landscape";
  fontSize: "small" | "medium" | "large";
  fontFamily: "helvetica" | "times";
  margins: {
    top: number;
    bottom: number;
    left: number;
    right: number;
  };
  header: {
    enabled: boolean;
    title: string;
    logo: string | null;
    showDate: boolean;
  };
  footer: {
    enabled: boolean;
    disclaimer: string;
    showPageNumber: boolean;
    /** Dark blue services strip under the signature (letter-pad style). */
    servicesBar: string;
  };
  watermark: string;
  watermarkOpacity: number;
  layout: Array<"patientBox" | "clinicalHistory" | "technique" | "comparison" | "measurements" | "findings" | "keyImages" | "impression" | "recommendation">;
  /** Defaults to `numbered`, the layout this generator has always printed. */
  impressionStyle?: "bulleted" | "numbered" | "plain";
  show: {
    patientBox: boolean;
    clinicalHistory: boolean;
    technique: boolean;
    comparison: boolean;
    measurements: boolean;
    findings: boolean;
    keyImages: boolean;
    impression: boolean;
    recommendation: boolean;
  };
  signature: {
    enabled: boolean;
    name: string;
    qualification: string;
    registrationNo: string;
    imageDataUrl: string | null;
    showQualification: boolean;
    showRegistrationNo: boolean;
  };
};

const DEFAULT_SERVICES_ROW1 =
  "MULTI SLICE CT SCAN  |  3D/4D ULTRA SOUND  |  COLOUR DOPPLER  |  MAMMOGRAPHY  |  ECHO  |  DIGITAL X-RAY  |  ECG/EEG";
const DEFAULT_SERVICES_ROW2 =
  "PATHOLAB  |  OPG  |  TMT  |  NCV/EMG  |  ELASTOGRAPHY/FIBROSCAN  |  UPPER GI ENDOSCOPY  |  HSG  |  BARIUM STUDY  |  TVS";

export const DEFAULT_PRINT_SETTINGS: PrintSettings = {
  paperSize: "A4",
  orientation: "portrait",
  fontSize: "medium",
  fontFamily: "helvetica",
  // Tight letter-pad margins — blue services bar + disclaimer sit near the page edge.
  margins: { top: 4, bottom: 14, left: 8, right: 8 },
  header: {
    enabled: true,
    title: "CARE DIAGNOSTICS",
    logo: null,
    showDate: true,
  },
  footer: {
    enabled: true,
    disclaimer:
      "Radiological diagnosis is not always conclusive & often vary with clinical course of the disease or response to treatment. This report is not for medico-legal purpose.",
    showPageNumber: false,
    servicesBar: `${DEFAULT_SERVICES_ROW1}\n${DEFAULT_SERVICES_ROW2}`,
  },
  watermark: "",
  watermarkOpacity: 0.1,
  layout: ["patientBox", "clinicalHistory", "technique", "comparison", "measurements", "findings", "impression", "recommendation", "keyImages"],
  impressionStyle: "numbered",
  show: {
    patientBox: true,
    clinicalHistory: true,
    technique: true,
    comparison: true,
    measurements: true,
    findings: true,
    keyImages: false,
    impression: true,
    recommendation: true,
  },
  signature: {
    enabled: true,
    name: "Dr. Sugandha Priyadarshini",
    qualification: "MD (Radiodiagnosis & Medical Imaging)",
    registrationNo: "",
    imageDataUrl: null,
    showQualification: true,
    showRegistrationNo: false,
  },
};

export function loadPrintSettings(): PrintSettings {
  try {
    const raw = localStorage.getItem("radiology_print_settings");
    if (!raw) return { ...DEFAULT_PRINT_SETTINGS, footer: { ...DEFAULT_PRINT_SETTINGS.footer }, header: { ...DEFAULT_PRINT_SETTINGS.header }, show: { ...DEFAULT_PRINT_SETTINGS.show }, signature: { ...DEFAULT_PRINT_SETTINGS.signature }, margins: { ...DEFAULT_PRINT_SETTINGS.margins } };
    const parsed = JSON.parse(raw) as Partial<PrintSettings>;
    // The saved signature block is taken as configured. It used to be rewritten
    // whenever the name matched a particular person, so a second radiologist could
    // fill in Print Settings correctly and still download reports bearing someone
    // else's name. DEFAULT_PRINT_SETTINGS already carries the clinic's radiologist
    // for a browser that has configured nothing.
    const signature = { ...DEFAULT_PRINT_SETTINGS.signature, ...(parsed.signature ?? {}) };
    return {
      ...DEFAULT_PRINT_SETTINGS,
      ...parsed,
      margins: { ...DEFAULT_PRINT_SETTINGS.margins, ...(parsed.margins ?? {}) },
      header: { ...DEFAULT_PRINT_SETTINGS.header, ...(parsed.header ?? {}) },
      footer: { ...DEFAULT_PRINT_SETTINGS.footer, ...(parsed.footer ?? {}) },
      show: { ...DEFAULT_PRINT_SETTINGS.show, ...(parsed.show ?? {}) },
      signature,
      layout: parsed.layout ?? DEFAULT_PRINT_SETTINGS.layout,
    };
  } catch {
    // X-8 — a deep copy, same as the no-stored-settings branch: returning the
    // shared module-level object let a caller's mutations corrupt the defaults
    // for the whole session (and persist them later as if user-chosen).
    return {
      ...DEFAULT_PRINT_SETTINGS,
      footer: { ...DEFAULT_PRINT_SETTINGS.footer },
      header: { ...DEFAULT_PRINT_SETTINGS.header },
      show: { ...DEFAULT_PRINT_SETTINGS.show },
      signature: { ...DEFAULT_PRINT_SETTINGS.signature },
      margins: { ...DEFAULT_PRINT_SETTINGS.margins },
    };
  }
}

export function savePrintSettings(settings: PrintSettings): void {
  localStorage.setItem("radiology_print_settings", JSON.stringify(settings));
}

export type PrintClinic = {
  name?: string | null;
  tagline?: string | null;
  address?: string | null;
  phone?: string | null;
  email?: string | null;
  website?: string | null;
  logoDataUrl?: string | null;
} | null;

export type ReportData = {
  patientName?: string;
  age?: string;
  sex?: string;
  accessionNumber?: string;
  /** The patient's UHID / master index number, when the record has one. */
  uhid?: string;
  studyDate?: string;
  referringDoctor?: string;
  modality?: string;
  bodyPart?: string;
  /** P1-1/P2-5 — the patient's date of birth (a demography-card correction
   *  wins over the master record before it reaches here). Prints in the
   *  letterpad identity row beside STUDY. */
  dateOfBirth?: string;
  /** P1-1/P2-5 — the effective study description (a radiologist correction
   *  wins over the booked/catalogue description). Prints in the letterpad
   *  identity row beside DOB, so the PDF agrees with the server's print. */
  studyDescription?: string;
  clinicalHistory?: string;
  findings?: string;
  impression?: string;
  recommendation?: string;
  /**
   * The owner's mandatory closing statement, for the radiology doors only. Passed in
   * by the caller (see `radiologyReportPdfExport.ts`), never invented here: this
   * generator also prints echo, fetal and Doppler documents that are not radiology
   * reports and must not acquire the sentence. Rendered after every report section and
   * before the signature, which is where the server's print document puts it, so the
   * paper and this PDF agree about it not being the radiologist's advice.
   */
  closingStatement?: string;
  technique?: string;
  comparison?: string;
  measurements?: Array<{ label: string; value: string }>;
  /**
   * Key images for the rail. A bare data URL is still accepted because that is
   * what the non-radiology pages have always passed; the reporting workspace
   * passes the stored record, whose caption is the radiologist's own words.
   */
  keyImages?: Array<string | ReportKeyImage>;
  reportTitle?: string;
  /**
   * The region this report documents, when the radiologist recorded a different
   * one (ADR-004). Produced by `reportedScopeNote()` in `@workspace/report-quality`
   * — the same function the server's print document uses, so the paper and the
   * PDF cannot state different anatomy for one study. Absent unless a transition
   * was recorded, and the booked title above it is never changed by it.
   */
  reportingScopeNote?: string;
  printedBy?: string;
  /**
   * The person this report's OWN authorization record names (`patient_reports`
   * .signatureId resolved through the `signatures` table), supplied by the caller when
   * the PDF is of a finalized radiology report. Before it, door 2 printed whoever this
   * browser had configured in Print Settings even on a signed report, so the name that
   * left with the patient could be a doctor who never signed it. Nothing here decides
   * authorization — it draws what the record already says.
   */
  signerOfRecord?: ReportSignerOfRecord | null;
  /** True when nothing has authorized this document — a draft, or a finalized row whose
   *  auto-sign declined. No name, designation or signature image is printed for it. */
  unsigned?: boolean;
};

/** The signature block as the authorization record holds it. */
export type ReportSignerOfRecord = {
  name: string;
  qualification?: string | null;
  registrationNo?: string | null;
  imageDataUrl?: string | null;
};

/** One frozen key image as the rail needs it: pixels, plus a caption if one exists. */
export interface ReportKeyImage {
  src: string;
  caption?: string | null;
  /**
   * The stored attachment's own identity. Only a cell whose pixels could not be
   * read needs it, but then it is the whole point: the warning has to name which
   * attachment is missing, and an image silently absent from a signed-looking PDF
   * names nothing at all.
   */
  attachmentId?: number | null;
  sopInstanceUid?: string | null;
  /**
   * A frame number is part of a picture's identity: an 8-frame object is 8
   * different pictures, and the frozen/reference dedupe rules (server
   * imageIdentityKey and its client mirror reportImageIdentityKey) treat
   * SOP + frame as the unit. Optional because plain single-frame captures
   * have always travelled without it — absent and null mean the same thing.
   */
  frameNumber?: number | null;
}

/**
 * 1×1 slate-grey pixel, drawn at the port's size where a key image exists in the
 * record but its bytes could not be read. The alternative — skipping the cell — is
 * what made a 14-image study export 5 images with no trace of the other 9.
 */
const KEY_IMAGE_PLACEHOLDER = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN49OIDAAVqAru/zcVKAAAAAElFTkSuQmCC";

interface KeyImageCell {
  src: string;
  caption: string;
  attachmentId: number | null;
  sopInstanceUid: string | null;
  /** True when the record holds an attachment but no readable pixels. */
  unreadable: boolean;
}

function normalizeKeyImages(list: ReportData["keyImages"]): KeyImageCell[] {
  // An attachment with no pixels is KEPT: it is drawn as a placeholder and named
  // in the integrity line. Dropping it here was one of the two ways the Download
  // PDF lost images without saying so.
  return (list ?? []).map((img) => {
    const rec = typeof img === "string" ? { src: img } : img;
    return {
      src: rec.src ?? "",
      caption: (typeof img === "string" ? "" : img.caption ?? "").trim(),
      attachmentId: typeof img === "string" ? null : img.attachmentId ?? null,
      sopInstanceUid: typeof img === "string" ? null : img.sopInstanceUid ?? null,
      unreadable: !rec.src,
    };
  });
}

/** Slightly compact sizes so a full MRI report fits one A4 page with air between lines. */
const FONT_SIZES = {
  small: { body: 8.5, heading: 9.5, title: 11.5, patient: 9, header: 16, footer: 7, disclaimer: 6.5, line: 3.6 },
  medium: { body: 9.5, heading: 10.5, title: 12.5, patient: 9.5, header: 17, footer: 7.5, disclaimer: 7, line: 4.0 },
  large: { body: 10.5, heading: 11.5, title: 13.5, patient: 10.5, header: 18, footer: 8, disclaimer: 7.5, line: 4.4 },
};

const CARE_LETTER_COLORS: Array<[number, number, number]> = [
  [220, 38, 38],   // C — red (brand bubble letter)
  [22, 163, 74],   // A — green
  [37, 99, 235],   // R — blue
  [249, 115, 22],  // E — orange
];

/**
 * Read the three shapes a study date arrives in: `2026-10-04` from the ERP,
 * `20261004` from DICOM, and `04/10/2026` typed into the Demography card at the top
 * of the Reporting Workspace — which is a free-text field, and DD/MM/YYYY is how
 * every report he reads displays the date. Returns null for anything that would
 * have to be guessed, including a date that does not exist on the calendar.
 */
function readStudyDate(raw: string): { y: number; m: number; d: number } | null {
  const typed = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw);
  if (typed) return asRealDate(Number(typed[3]), Number(typed[2]), Number(typed[1]));
  // Slashed and not DD/MM/YYYY: refuse rather than pick an order.
  if (raw.includes("/")) return null;
  const digits = raw.replace(/\D/g, "");
  if (digits.length >= 8) return asRealDate(Number(digits.slice(0, 4)), Number(digits.slice(4, 6)), Number(digits.slice(6, 8)));
  if (/[\s,-]/.test(raw)) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      return { y: parsed.getFullYear(), m: parsed.getMonth() + 1, d: parsed.getDate() };
    }
  }
  return null;
}

/** Year/month/day as written, or null when no such day exists. */
function asRealDate(y: number, m: number, d: number): { y: number; m: number; d: number } | null {
  // A study date outside this window is a misread, not history.
  if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const probe = new Date(y, m - 1, d);
  if (probe.getFullYear() !== y || probe.getMonth() !== m - 1 || probe.getDate() !== d) return null;
  return { y, m, d };
}

/**
 * The DATE line of the letter-pad header, DD/MM/YYYY.
 *
 * The signed document renders its own copy server-side
 * (`reportPresentation.formatReportDateShort`) and the two must agree —
 * `reportStudyDate.test.ts` runs both over the same inputs, so an edit on one side
 * fails on the other. Exported for that test and for nothing else.
 */
export function formatReportDateShort(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  const read = readStudyDate(trimmed);
  if (!read) return trimmed;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(read.d)}/${pad(read.m)}/${read.y}`;
}

function ageSexLine(age?: string, sex?: string): string {
  const a = (age || "").trim();
  const s = (sex || "").trim().toUpperCase();
  if (a && s) return `${a} / ${s}`;
  return a || s || "";
}

/**
 * A gap in millimetres, restated for the report's ± Spacing steps —
 * `pdfGapMm` bound to one format, so a drawing helper can step the gaps it owns
 * without learning what a step is worth. The identity version is what every
 * caller without a format gets, which is what keeps a document nobody resized
 * on the same paper it has always been on.
 */
type Stepper = (baseMm: number) => number;

function drawSectionHeading(
  doc: jsPDF,
  text: string,
  x: number,
  y: number,
  font: string,
  size: number,
  /** Steps the gap below this heading. Measured on the print page, the
   *  `.section-heading` below gap is one of the gaps the Spacing stepper moves,
   *  so it is stepped through the same closure the body uses. The identity
   *  default keeps every caller that has no format holding the old paper. */
  gap: Stepper = (base) => base,
): number {
  doc.setFont(font, "bold");
  doc.setFontSize(size);
  doc.setTextColor(0, 0, 0);
  doc.text(text, x, y);
  const w = doc.getTextWidth(text);
  doc.setDrawColor(0);
  doc.setLineWidth(0.35);
  doc.line(x, y + 0.7, x + w, y + 0.7);
  return y + size * 0.42 + gap(1.2);
}

function drawWrappedBody(
  doc: jsPDF,
  text: string,
  x: number,
  y: number,
  maxW: number,
  font: string,
  size: number,
  lineH: number,
  contentBottom?: number,
  ensureSpace?: (currentY: number, needed: number) => number,
): number {
  doc.setFont(font, "normal");
  doc.setFontSize(size);
  doc.setTextColor(20, 20, 20);
  const lines = doc.splitTextToSize(text, maxW) as string[];
  for (const line of lines) {
    // If pagination parameters provided, check space before each line
    if (contentBottom !== undefined && ensureSpace) {
      y = ensureSpace(y, lineH);
    }
    doc.text(line, x, y);
    y += lineH;
  }
  return y;
}

/** Findings may contain "LABEL: body" lines — bold the label like the letter pad.
 *  Also supports **bold** markdown spans and preserves s/o style slashes.
 *
 *  Headings authored on their own line ("Alignment:") and `|`-delimited tables
 *  (per-level canal diameters) come from the same document model the print and
 *  preview surfaces read, so the downloaded PDF shows the same structure the
 *  radiologist saw on screen instead of a wall of text.
 *
 *  Block-aware pagination: each logical block (heading, table, or paragraph)
 *  is checked against contentBottom before rendering. If insufficient space
 *  remains, a page break is triggered so blocks never overlap the signature
 *  or footer. */
function drawFindingsBlock(
  doc: jsPDF,
  findings: string,
  x: number,
  y: number,
  maxW: number,
  font: string,
  bodySize: number,
  lineH: number,
  contentBottom: number,
  ensureSpace: (currentY: number, needed: number) => number,
  onNewPage?: () => void,
  /** Steps every after-gap this block owns. Identity default: a caller with no
   *  format keeps the paper it has always printed. */
  gap: Stepper = (base) => base,
): number {
  const normalized = normalizeReportPlainText(findings);
  const blocks = parseFindingsDocument(normalized);
  
  // Professional radiology report spacing:
  // - 6-8 pt (2.1-2.8mm) before anatomical subheadings
  // - 4-6 pt (1.4-2.1mm) between independent observations
  // - Keep headings with their associated content
  // Only the AFTER gap steps, and that is the page's own rule rather than a
  // judgement call: measured 27 Nov, `.body div { margin-top: 0 !important }`
  // annihilates every top gap inside the body column, so the separation one
  // paragraph gets from the next on paper is entirely the previous paragraph's
  // margin-bottom — which steps at 3 px. A PDF that stepped both sides of that
  // same join would grow it at 6 px a step, twice the preview.
  const HEADING_SPACE_BEFORE = lineH * 0.7;  // ~2.8mm for medium (6-8pt target)
  const PARA_SPACE_AFTER = gap(lineH * 0.5); // ~2.0mm for medium (4-6pt target)
  
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const nextBlock = i < blocks.length - 1 ? blocks[i + 1] : null;
    
    if (block.kind === "heading") {
      // Add spacing before heading (except for first block)
      if (i > 0) {
        y += HEADING_SPACE_BEFORE;
      }
      // Reserve space for heading + at least one paragraph line to avoid orphaned headings
      // If next block is a paragraph, reserve space for heading + first few lines
      let reserveHeight = lineH * 1.2;  // heading itself
      if (nextBlock && nextBlock.kind === "para") {
        // Estimate first paragraph height (at least 2 lines)
        reserveHeight += lineH * 2.5;
      }
      y = ensureSpace(y, reserveHeight);
      
      doc.setFont(font, "bold");
      doc.setFontSize(bodySize);
      doc.setTextColor(30, 27, 75);
      doc.text(block.text, x, y);
      y += lineH;
      y += gap(lineH * 0.25);  // Small space after heading before content
      continue;
    }
    if (block.kind === "table") {
      // Estimate table height: header row + data rows + padding
      const tableHeight = (block.rows.length + 1) * lineH * 1.5 + lineH * 0.35;
      y = ensureSpace(y, tableHeight);
      y = drawFindingsTable(doc, block.header, block.rows, x, y, maxW, font, bodySize, lineH, onNewPage);
      y += PARA_SPACE_AFTER;
      continue;
    }
    // For paragraphs, use jsPDF's actual text wrapping to get accurate line count
    const paragraphs = block.text.split(/\n+/).map((p) => p.trim()).filter(Boolean);
    for (let pIdx = 0; pIdx < paragraphs.length; pIdx++) {
      const para = paragraphs[pIdx];
      // Use jsPDF's splitTextToSize for accurate line count (TASK 3 fix)
      doc.setFont(font, "normal");
      doc.setFontSize(bodySize);
      const lines = doc.splitTextToSize(emphasisPlain(para), maxW) as string[];
      const paraHeight = lines.length * lineH + PARA_SPACE_AFTER;
      y = ensureSpace(y, paraHeight);

      // The PDF half of the editor's colour: a line that asserts pathology is
      // drawn bold, a normal one is not, on every surface the report reaches.
      const emphatic = isAbnormalFindingsLine(para);
      const m = para.match(/^([A-Z][A-Z0-9 /&().-]{1,48}):\s*([\s\S]*)$/);
      if (m) {
        const label = `${m[1]}:`;
        const rest = m[2].trim();
        doc.setFont(font, "bold");
        doc.setFontSize(bodySize);
        doc.setTextColor(0, 0, 0);
        doc.text(label, x, y);
        const labelW = doc.getTextWidth(label) + 1.2;
        if (rest) {
          y = drawInlineMarkdown(doc, rest, x + labelW, y, Math.max(20, maxW - labelW), font, bodySize, lineH, x, emphatic);
        } else {
          y += lineH;
        }
      } else {
        y = drawInlineMarkdown(doc, para, x, y, maxW, font, bodySize, lineH, x, emphatic);
      }
      // Add spacing after paragraph (professional radiology spacing)
      y += PARA_SPACE_AFTER;
    }
  }
  return y;
}

/** Same table engine the MEASUREMENTS section already uses, so a canal
 *  diameter table looks like the rest of the letter-pad output and paginates
 *  on its own instead of running off the page. */
function drawFindingsTable(
  doc: jsPDF,
  header: string[],
  rows: string[][],
  x: number,
  y: number,
  maxW: number,
  font: string,
  size: number,
  lineH: number,
  onNewPage?: () => void,
): number {
  autoTable(doc, {
    startY: y,
    head: [header],
    body: rows,
    styles: { fontSize: size - 0.5, font, cellPadding: 1.1 },
    headStyles: { fillColor: [241, 245, 249], textColor: [0, 0, 0], fontStyle: "bold" },
    margin: { left: x, right: Math.max(4, doc.internal.pageSize.getWidth() - x - maxW) },
    // X-6 — autoTable breaks pages internally; without this hook the
    // continuation pages carried the services bar (drawn per page at the end)
    // but no letterpad chrome. Redraw it on every ADDED page only — page 1
    // already has it from the flow.
    didDrawPage: (data) => {
      if (data.pageNumber > 1) onNewPage?.();
    },
  });
  const finalY = (doc as unknown as { lastAutoTable?: { finalY?: number } }).lastAutoTable?.finalY;
  return typeof finalY === "number" && Number.isFinite(finalY) ? finalY + lineH * 0.4 : y + lineH * (rows.length + 1);
}

/**
 * Collapse text that was stored with a space between every letter
 * ("A d e t a i l e d" → "Adetailed"). Multi-space gaps are treated as
 * word boundaries so "A d e t a i l e d   c o n t r a s t" → "Adetailed contrast".
 * Processes each line independently so a normal first sentence does not block
 * collapse of a letter-spaced second sentence.
 */
export function collapseSpacedOutLetters(raw: string): string {
  return String(raw ?? "")
    .split("\n")
    .map((line) =>
      line
        .split(/ {2,}/)
        .map((chunk) => {
          const t = chunk.trim();
          if (!t) return "";
          const m = /^(?:[A-Za-z0-9]\s)+[A-Za-z0-9]([.,;:!?]*)$/.exec(t);
          if (m) {
            const punct = m[1] ?? "";
            return t.slice(0, t.length - punct.length).replace(/\s+/g, "") + punct;
          }
          return chunk;
        })
        .filter(Boolean)
        .join(" "),
    )
    .join("\n");
}

/** Normalize unicode slash lookalikes so "s/o" stays "s/o". */
export function normalizeReportPlainText(raw: string): string {
  // Collapse letter-spaced runs BEFORE squeezing multi-spaces — multi-space is
  // the word boundary in "A d e t a i l e d   c o n t r a s t".
  return collapseSpacedOutLetters(
    String(raw ?? "")
      .normalize("NFKC")
      .replace(/[\u2215\u2044\uFF0F]/g, "/") // ∕ ⁄ ／ → /
      .replace(/\u00A0/g, " "),
  ).replace(/[ \t]{2,}/g, " ").trim();
}

export type InlineSeg = { text: string; bold: boolean; underline: boolean };

/**
 * The PDF's share of the one word-level emphasis rule — `**bold**` and
 * `__underline__`, parsed once by `report-quality/src/text/inlineEmphasis.ts` and
 * drawn here in millimetres instead of tags.
 *
 * `baseBold` is the OTHER emphasis this renderer carries: a whole line the report
 * wants emphasised (an abnormal findings line — the PDF half of the colour the
 * editor shows). An explicit mark still wins inside it, and no mark ever removes
 * the base weight, so an abnormal line that underlines one word stays bold.
 */
export function parseInlineMarkdown(text: string, baseBold = false): InlineSeg[] {
  const segs = parseInlineEmphasis(text).map((s) => ({
    text: s.text,
    bold: s.bold || baseBold,
    underline: s.underline,
  }));
  return segs.length > 0 ? segs : [{ text, bold: baseBold, underline: false }];
}

/** The text as it will actually be drawn — the marks are formatting, not glyphs, so
 *  a width measured on the raw string reserves space for two asterisks that never
 *  reach the page and can push a marked line onto the next one for nothing. */
function emphasisPlain(text: string): string {
  return parseInlineEmphasis(text).map((s) => s.text).join("");
}

/** Draw a line with `**bold**` / `__underline__` spans; wraps at maxW, continuing
 *  at indentX. */
function drawInlineMarkdown(
  doc: jsPDF,
  text: string,
  x: number,
  y: number,
  maxW: number,
  font: string,
  bodySize: number,
  lineH: number,
  indentX: number,
  baseBold = false,
  /** Called for every line the run breaks into, so a caller that paginates can
   *  reserve the space before the line is drawn (`drawNumberedImpression`). */
  beforeLine?: (nextY: number) => number,
): number {
  const segs = parseInlineMarkdown(text, baseBold);
  let cx = x;
  let lineStartX = x;
  const lineMax = (start: number) => start === indentX ? maxW + (x - indentX) : maxW;
  const nextLine = (at: number) => (beforeLine ? beforeLine(at + lineH) : at + lineH);

  // jsPDF has no underline style, so the rule is ruled under the glyphs as they are
  // placed: an underlined run opens at its first character and is closed when the run
  // ends or when the line breaks beneath it. A space INSIDE a run is ruled too, so
  // `__mass effect__` is one line and not two.
  const ruleOffset = bodySize * 0.3528 * 0.24; // pt → mm, below the baseline
  let ruleFrom: number | null = null;
  const closeRule = () => {
    if (ruleFrom === null) return;
    doc.setDrawColor(0, 0, 0);
    doc.setLineWidth(0.12);
    doc.line(ruleFrom, y + ruleOffset, cx, y + ruleOffset);
    ruleFrom = null;
  };
  const openRule = () => {
    if (ruleFrom === null) ruleFrom = cx;
  };

  const emitWord = (word: string, seg: InlineSeg) => {
    doc.setFont(font, seg.bold ? "bold" : "normal");
    doc.setFontSize(bodySize);
    doc.setTextColor(0, 0, 0);
    const w = doc.getTextWidth(word);
    const avail = lineMax(lineStartX) - (cx - lineStartX);
    if (cx > lineStartX && w > avail + 0.01) {
      closeRule();
      y = nextLine(y);
      cx = indentX;
      lineStartX = indentX;
    }
    if (seg.underline) openRule();
    doc.text(word, cx, y);
    cx += w;
  };

  for (const seg of segs) {
    if (!seg.underline) closeRule();
    const parts = seg.text.split(/(\s+)/);
    for (const part of parts) {
      if (!part) continue;
      if (/^\s+$/.test(part)) {
        doc.setFont(font, seg.bold ? "bold" : "normal");
        const sw = doc.getTextWidth(part);
        if (cx - lineStartX + sw > lineMax(lineStartX) && cx > lineStartX) {
          closeRule();
          y = nextLine(y);
          cx = indentX;
          lineStartX = indentX;
        } else {
          if (seg.underline) openRule();
          doc.text(part, cx, y);
          cx += sw;
        }
      } else {
        emitWord(part, seg);
      }
    }
  }
  closeRule();
  return y + lineH;
}

function drawNumberedImpression(
  doc: jsPDF,
  impression: string,
  x: number,
  y: number,
  maxW: number,
  font: string,
  bodySize: number,
  lineH: number,
  contentBottom?: number,
  ensureSpace?: (currentY: number, needed: number) => number,
  /**
   * Which marker the clinic asked for. `numbered` is the default so a caller that
   * has no preference keeps the paper layout it has always printed; the reporting
   * workspace passes its saved preference so the PDF matches the screen and print.
   */
  style: "bulleted" | "numbered" | "plain" = "numbered",
  /** Steps the gap after each impression line — the page steps list-item and
   *  paragraph gaps. Identity default keeps the old paper. */
  gap: Stepper = (base) => base,
): number {
  // The shared bullet rule, not this file's own copy of it: the page and Word
  // strip `-`/`•`/`*` and require whitespace after a number, so the narrower
  // `\d+[.)]\s*` this function used drew "1. - Hepatic steatosis." beside the
  // page's "1. Hepatic steatosis." and turned a line opening with "2.5 cm" into
  // "5 cm".
  const items = impression
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map(normalizeImpressionBullet);
  if (items.length === 0) return y;

  // A plain impression is one paragraph, exactly as the HTML preview renders it.
  if (style === "plain") {
    const paragraph = items.join("; ");
    doc.setFont(font, "bold");
    doc.setFontSize(bodySize);
    const lines = doc.splitTextToSize(emphasisPlain(paragraph), maxW) as string[];
    if (contentBottom !== undefined && ensureSpace) {
      y = ensureSpace(y, lines.length * lineH + gap(lineH * 0.25));
    }
    // Through the same emphasis pass as the findings, because the impression is the
    // one field a radiologist most often marks up: it used to be drawn with plain
    // `doc.text`, so a `**word**` here printed its asterisks while the same report's
    // findings line bolded it and its Word sheet bolded it too.
    y = drawInlineMarkdown(
      doc, paragraph, x, y, maxW, font, bodySize, lineH, x, true,
      contentBottom !== undefined && ensureSpace ? (next) => ensureSpace(next, lineH) : undefined,
    );
    return y + gap(lineH * 0.25);
  }

  items.forEach((item, i) => {
    const prefix = style === "numbered" ? `${i + 1}. ` : "• ";
    // The impression is the clinical bottom line of the report, so it is set in
    // bold on the letter pad as well as on screen and in Word.
    doc.setFont(font, "bold");
    doc.setFontSize(bodySize);
    const prefixW = doc.getTextWidth(prefix);
    const lines = doc.splitTextToSize(emphasisPlain(item), maxW - prefixW) as string[];
    // Check space before each impression item
    if (contentBottom !== undefined && ensureSpace) {
      const itemHeight = lines.length * lineH + gap(lineH * 0.25);
      y = ensureSpace(y, itemHeight);
    }
    doc.text(prefix, x, y);
    y = drawInlineMarkdown(
      doc, item, x + prefixW, y, maxW - prefixW, font, bodySize, lineH, x + prefixW, true,
      contentBottom !== undefined && ensureSpace ? (next) => ensureSpace(next, lineH) : undefined,
    );
    y += gap(lineH * 0.25);
  });
  return y;
}

/** Shared metrics for every key-image surface: the rail and the continuation grid. */
const KEY_IMAGE = {
  framePad: 2.5,
  gap: 1.4,
  headingH: 5,
  square: 32,
  capSize: 5,
  capPad: 0.6,
  capLineH: 5 * 0.3528 * 1.25, // pt -> mm, with leading
};

/** The caption wrapped to the port's width — empty for an image nobody captioned. */
function keyImageCaptionLines(doc: jsPDF, caption: string, square: number, font: string): string[] {
  if (!caption) return [];
  doc.setFont(font, "normal");
  doc.setFontSize(KEY_IMAGE.capSize);
  return doc.splitTextToSize(caption, square - 1) as string[];
}

function keyImageCellHeight(doc: jsPDF, cell: KeyImageCell, square: number, font: string): number {
  const lines = keyImageCaptionLines(doc, cell.caption, square, font);
  return square + (lines.length ? lines.length * KEY_IMAGE.capLineH + KEY_IMAGE.capPad : 0);
}

/**
 * One key image: black square port, pixels letterboxed inside it so the study's
 * own aspect ratio survives, and the radiologist's caption directly beneath.
 * Returns the height consumed, excluding the gap to the next cell.
 *
 * `frame` is the navy panel the page-1 rail sits in — on the rail the caption is
 * white on navy, in the flow it is black on the page, so the ink is chosen here
 * rather than by the caller.
 */
function drawKeyImageCell(
  doc: jsPDF,
  cell: KeyImageCell,
  x: number,
  yTop: number,
  square: number,
  font: string,
  opts: { frame: boolean; ordinal: number },
): number {
  const ink: [number, number, number] = opts.frame ? [255, 255, 255] : [17, 17, 17];
  doc.setFillColor(0, 0, 0);
  doc.rect(x, yTop, square, square, "F");
  const pixels = cell.src || KEY_IMAGE_PLACEHOLDER;
  try {
    const ext = pixels.startsWith("data:image/jpeg") ? "JPEG" : "PNG";
    const props = doc.getImageProperties(pixels);
    const iw = Math.max(1, props.width);
    const ih = Math.max(1, props.height);
    const scale = Math.min(square / iw, square / ih);
    const dw = iw * scale;
    const dh = ih * scale;
    // Center DICOM pixels inside the square port (equal letterbox if needed).
    doc.addImage(pixels, ext, x + (square - dw) / 2, yTop + (square - dh) / 2, dw, dh);
  } catch {
    // The bytes themselves refused to decode. The cell still occupies its place,
    // and the label inside it names it, so a corrupt attachment cannot vanish.
    try {
      doc.addImage(KEY_IMAGE_PLACEHOLDER, "PNG", x, yTop, square, square);
    } catch { /* nothing more can be drawn here */ }
    cell.unreadable = true;
    cell.src = "";
  }
  // One label per failed cell, drawn here and nowhere else — a second string at
  // this coordinate would overprint it into an unreadable smear.
  if (!cell.src && cell.unreadable) {
    doc.setFont(font, "bold");
    doc.setFontSize(KEY_IMAGE.capSize);
    doc.setTextColor(...ink);
    doc.text(`KEY IMAGE #${opts.ordinal} COULD NOT BE READ`, x + 1.5, yTop + square / 2, {
      maxWidth: square - 3,
    });
  }
  let y = yTop + square;
  const lines = keyImageCaptionLines(doc, cell.caption, square, font);
  if (lines.length) {
    doc.setFont(font, "normal");
    doc.setFontSize(KEY_IMAGE.capSize);
    doc.setTextColor(...ink);
    doc.text(lines, x + 0.3, y + KEY_IMAGE.capLineH * 0.85, { maxWidth: square - 1 });
    y += lines.length * KEY_IMAGE.capLineH + KEY_IMAGE.capPad;
  }
  return y - yTop;
}

/**
 * Key images beside report text — extreme-right rail, square ports, equal frame
 * pad. Only the cells that fit on page 1 belong here; the caller receives the
 * count it drew and continues the rest below the report body. Returning that
 * number is the whole point: silently stopping at the page edge is what lost the
 * attachments the clinic had selected.
 */
function drawSideRailKeyImages(
  doc: jsPDF,
  images: KeyImageCell[],
  railX: number,
  railW: number,
  startY: number,
  contentBottom: number,
  font: string,
  headingSize: number,
): { bottomY: number; drawn: number } {
  if (images.length === 0 || railW <= 8) return { bottomY: startY, drawn: 0 };
  const framePad = KEY_IMAGE.framePad;
  const gap = KEY_IMAGE.gap;
  const headingH = KEY_IMAGE.headingH;
  const innerW = Math.max(10, railW - 2 * framePad);
  const avail = Math.max(20, contentBottom - startY - headingH - 2 * framePad);
  // Cap square for page fit, then shrink the navy panel to that square so
  // left/right framePad stay equal (no leftover blue band on the right).
  const square = Math.min(innerW, KEY_IMAGE.square);

  // A caption belongs BELOW its square, so it costs height that a uniform cell
  // count cannot see. Measured first, then the fit decision uses each real cell
  // height: a report with no captions occupies exactly the space it did before.
  const heights = images.map((cell) => keyImageCellHeight(doc, cell, square, font));

  const picked: number[] = [];
  let used = 0;
  for (let i = 0; i < images.length; i++) {
    const add = heights[i] + (picked.length ? gap : 0);
    if (used + add > avail && picked.length > 0) break;
    if (picked.length === 0 && add > avail) break;
    picked.push(i);
    used += add;
  }
  if (picked.length === 0) return { bottomY: startY, drawn: 0 };
  const stackH = headingH + used;
  const frameH = stackH + 2 * framePad;
  const panelW = square + 2 * framePad;
  const panelX = railX + Math.max(0, railW - panelW);

  doc.setFillColor(15, 23, 42); // #0f172a
  doc.roundedRect(panelX, startY, panelW, frameH, 1.2, 1.2, "F");
  doc.setDrawColor(59, 130, 246); // #3b82f6 accent edge
  doc.setLineWidth(0.35);
  doc.roundedRect(panelX, startY, panelW, frameH, 1.2, 1.2, "S");

  let imgY = startY + framePad;
  const imgX = panelX + framePad;
  doc.setFont(font, "bold");
  doc.setFontSize(headingSize - 0.5);
  doc.setTextColor(255, 255, 255);
  doc.text("KEY IMAGES", imgX, imgY + 3.2);
  imgY += headingH;
  for (const i of picked) {
    imgY += drawKeyImageCell(doc, images[i], imgX, imgY, square, font, {
      frame: true,
      ordinal: i + 1,
    }) + gap;
  }
  return { bottomY: startY + frameH, drawn: picked.length };
}

/**
 * The images that did not fit beside page 1's body, continued below the report in
 * rows of up to three, adding pages as needed. Same ports, same caption rule,
 * same order — so the attachment the radiologist put third is still third, and
 * the count on the page equals the count in the record.
 */
function drawContinuedKeyImages(
  doc: jsPDF,
  images: KeyImageCell[],
  ctx: {
    left: number;
    contentW: number;
    contentBottom: number;
    font: string;
    headingSize: number;
    firstOrdinal: number;
    /**
     * Returns the y this row must start at: the caller's flow position, or the top
     * of a fresh page when the row would otherwise run past the footer reserve.
     * The cursor is passed in rather than read from the closure because the grid
     * keeps its own y while it lays rows out.
     */
    ensureRoom: (needed: number, at: number) => number;
    /** Where the page-1 rail ends, so a full-width row cannot run under it. */
    railBottomY: number;
    onPage: () => number;
  },
  startY: number,
): { y: number; drawn: number } {
  if (images.length === 0) return { y: startY, drawn: 0 };
  const { framePad, gap, square: maxSquare, headingH } = KEY_IMAGE;
  const cols = Math.max(1, Math.min(3, Math.floor((ctx.contentW + gap) / (maxSquare + gap))));
  const square = Math.min(maxSquare, (ctx.contentW - (cols - 1) * gap) / cols);
  let y = startY;
  if (ctx.onPage() === 1) y = Math.max(y, ctx.railBottomY + 2);

  const rowHeight = (row: number[]) =>
    Math.max(...row.map((i) => keyImageCellHeight(doc, images[i], square, ctx.font)));

  let drawn = 0;
  for (let start = 0; start < images.length; start += cols) {
    const row = images.map((_, i) => i).slice(start, start + cols);
    const need = headingH + rowHeight(row) + framePad * 2;
    y = ctx.ensureRoom(start === 0 ? need + gap : need, y);
    if (start === 0) {
      doc.setFont(ctx.font, "bold");
      doc.setFontSize(ctx.headingSize);
      doc.setTextColor(17, 17, 17);
      doc.text("KEY IMAGES (CONTINUED)", ctx.left, y + headingH * 0.7);
      y += headingH;
    }
    let tallest = 0;
    row.forEach((i, col) => {
      const x = ctx.left + col * (square + gap);
      tallest = Math.max(
        tallest,
        drawKeyImageCell(doc, images[i], x, y + framePad, square, ctx.font, {
          frame: false,
          ordinal: ctx.firstOrdinal + i,
        }),
      );
      drawn += 1;
    });
    y += framePad + tallest + gap;
  }
  return { y, drawn };
}

export function generateReportPDF(
  report: ReportData,
  settings: PrintSettings,
  clinic: PrintClinic,
  opts?: {
    save?: boolean;
    letterhead?: CareLetterpadChrome;
    /** Settings → Doctors rows — used to resolve signature degree by name. */
    doctorsCatalog?: Array<{ name: string; degree?: string | null }>;
    /** Optional pre-created jsPDF instance (for testing with instrumented docs). */
    doc?: jsPDF;
    /**
     * The preview toolbar's per-report ± Font/Spacing steps. Absent or zero means
     * this document is drawn at exactly the bytes it was drawn at before the
     * steppers reached this door; the Style tier (`settings.fontSize`) stays the
     * base either way, because these steps are RELATIVE by design — see
     * {@link PrintFormatAdjustment}.
     */
    format?: PrintFormatAdjustment | null;
    /**
     * This document is printed on pre-printed CARE letter-pad paper: the sheet
     * already carries the clinic's name and address at the top and the
     * radiologist's name, her degree, the services bar and the disclaimer at the
     * bottom, so this door draws neither the identity nor the bar there.
     *
     * It is its own flag rather than `!settings.header.enabled` because that
     * toggle is the *station's* letterhead preference, shared by every document
     * this generator prints — echo, fetal, Doppler, the legacy radiology pages —
     * and a clinic that saves it OFF to save toner must not find its reports
     * unsigned. Only the radiology door, which owns the paper chip, sets this.
     * Same name and same meaning as the Word door's `physicalLetterpad`.
     */
    physicalLetterpad?: boolean;
  },
): jsPDF {
  const fmt = settings.paperSize;
  const sizes: Record<string, number[]> = {
    A4: [210, 297],
    A5: [148, 210],
    Letter: [216, 279],
  };
  const [w, h] = sizes[fmt] ?? sizes.A4;
  const isLand = settings.orientation === "landscape";
  const doc = opts?.doc ?? new jsPDF({
    unit: "mm",
    format: fmt.toLowerCase(),
    orientation: isLand ? "landscape" : "portrait",
  });

  const pageW = isLand ? h : w;
  const pageH = isLand ? w : h;
  const m = settings.margins;
  const contentW = pageW - m.left - m.right;
  const format = opts?.format ?? null;
  const fs = FONT_SIZES[settings.fontSize];
  const font = settings.fontFamily;
  // The ± Font steps reach ONE size here: the body prose. The print page applies
  // its font step to the `body, .body` rule alone, and every other construct on
  // the sheet — the section headings, the study title, the demography box, the
  // measurements table, the closing line, the signature block, the key-image
  // captions, the footer chrome — carries its own size, so they hold their
  // tier's number here too.
  const bodyPt = pdfBodySizePt(format, fs.body);
  // jsPDF lays a line out at the advance it is handed rather than deriving
  // leading from the glyphs, so `fs.line` cannot sit still while the prose grows:
  // the medium tier at Font +4 would draw 12.5pt lines 11.3pt apart and they
  // would print overlapping. Growing the advance by the factor the prose grew by
  // is what the page's unitless `line-height` does, so this carries that one
  // coupling — written as a delta FROM `fs.line`, so at no steps this is
  // bit-for-bit the number the tier carries.
  // The page's OTHER line-height rule is deliberately not carried: its Spacing
  // stepper lifts the ratio itself by 0.05 a step (`LINE_HEIGHT_STEP` in
  // institutionalReportStyle.ts), and `reportPrintFormat.ts` declined to restate
  // that for Word for the same reason it is not restated here — the press is for
  // the absolute gap steps, and most of the gaps below are `lineH` multiples, so
  // folding the ratio into this number would make each of them grow twice.
  const lineH = fs.line + ((bodyPt - fs.body) * fs.line) / fs.body;
  /** A block gap in mm — the page's measured 3 px per spacing step. */
  const gap = (baseMm: number): number => pdfGapMm(baseMm, format);
  doc.setFont(font);

  let y = m.top;

  const pad = resolveCareLetterpadChrome(opts?.letterhead);
  const addrPt = parseMeasurementPt(pad.addressFontSize) ?? 7.2;
  const logoMm = parseMeasurementMm(pad.logoHeight) ?? 22;

  const drawLetterPadChrome = (): number => {
    let cursor = m.top;
    if (settings.header.enabled) {
      const leftX = m.left;
      const rightX = pageW - m.right;
      let headerBottom = cursor;
      let logoDrawn = false;
      let logoH = logoMm;

      try {
        const aspect = CARE_LETTERHEAD_LOGO_SIZE.width / CARE_LETTERHEAD_LOGO_SIZE.height;
        logoH = logoMm;
        const logoW = Math.min(contentW * 0.52, logoH * aspect);
        // Prefer FAST compression — NONE can fail to embed on some jsPDF builds.
        doc.addImage(CARE_LETTERHEAD_LOGO_DATA_URL, "PNG", leftX, cursor, logoW, logoH, undefined, "FAST");
        headerBottom = cursor + logoH;
        logoDrawn = true;
      } catch {
        try {
          const aspect = CARE_LETTERHEAD_LOGO_SIZE.width / CARE_LETTERHEAD_LOGO_SIZE.height;
          logoH = logoMm;
          const logoW = Math.min(contentW * 0.52, logoH * aspect);
          doc.addImage(CARE_LETTERHEAD_LOGO_DATA_URL, "PNG", leftX, cursor, logoW, logoH);
          headerBottom = cursor + logoH;
          logoDrawn = true;
        } catch {
          logoDrawn = false;
        }
      }

      if (!logoDrawn) {
        doc.setFont(font, "bold");
        doc.setFontSize(18);
        const care = "CARE";
        let cx = leftX;
        const careY = cursor + 8;
        for (let i = 0; i < care.length; i++) {
          doc.setTextColor(...CARE_LETTER_COLORS[i]!);
          const ch = care[i]!;
          doc.text(ch, cx, careY);
          cx += doc.getTextWidth(ch);
        }
        doc.setFontSize(10);
        doc.setTextColor(15, 23, 70);
        doc.text("DIAGNOSTICS", leftX, careY + 5.5);
        headerBottom = careY + 8;
      }

      doc.setFont(font, "normal");
      doc.setFontSize(addrPt);
      doc.setTextColor(20, 20, 20);
      const addrLines = [pad.addressLine1, pad.addressLine2];
      let ay = cursor + 4;
      for (const line of addrLines) {
        doc.text(line, rightX, ay, { align: "right" });
        ay += 3.1;
      }
      const phones = `Phone: ${pad.phones}`;
      const email = `Email: ${pad.email}`;
      const website = pad.website;
      doc.setFontSize(addrPt);
      doc.text(phones, rightX, ay, { align: "right" });
      ay += 3.1;
      doc.text(email, rightX, ay, { align: "right" });
      ay += 3.1;
      doc.text(website, rightX, ay, { align: "right" });
      headerBottom = Math.max(headerBottom, ay);
      doc.setDrawColor(20);
      doc.setLineWidth(0.35);
      doc.line(leftX, headerBottom + 2, rightX, headerBottom + 2);
      cursor = headerBottom + 5.5;
    } else {
      cursor += 2;
    }

    if (settings.show.patientBox) {
      doc.setFontSize(fs.patient);
      doc.setTextColor(0, 0, 0);
      const leftX = m.left;
      const rightEdge = pageW - m.right; // extreme right — same edge as contact / key-image rail
      const name = (report.patientName || "").trim().toUpperCase();
      const refBy = (report.referringDoctor || "").trim().toUpperCase();
      const ageSex = ageSexLine(report.age, report.sex).toUpperCase();
      const dateStr = formatReportDateShort(report.studyDate);

      if (name) {
        doc.setFont(font, "bold");
        doc.text("NAME:", leftX, cursor);
        // Patient name always bold (clinic letter-pad convention).
        doc.setFont(font, "bold");
        doc.text(name, leftX + doc.getTextWidth("NAME: ") + 1, cursor, {
          maxWidth: Math.max(40, rightEdge - leftX - 55),
        });
      }

      if (ageSex) {
        doc.setFont(font, "bold");
        const full = `AGE/SEX: ${ageSex}`;
        doc.text(full, rightEdge, cursor, { align: "right" });
      }
      if (name || ageSex) cursor += lineH + 0.5;

      if (refBy) {
        doc.setFont(font, "bold");
        doc.text("REFD. BY:", leftX, cursor);
        doc.setFont(font, "bold");
        doc.text(refBy, leftX + doc.getTextWidth("REFD. BY: ") + 1, cursor, {
          maxWidth: Math.max(40, rightEdge - leftX - 45),
        });
      }

      if (settings.header.showDate !== false && dateStr) {
        doc.setFont(font, "bold");
        const full = `DATE: ${dateStr}`;
        doc.text(full, rightEdge, cursor, { align: "right" });
      }
      if (refBy || (settings.header.showDate !== false && dateStr)) cursor += lineH + 0.4;

      // The two identifiers that tie this sheet back to the study — a report with
      // no accession on it cannot be traced to the PACS study it describes. Only
      // a row the data can fill is drawn, so a study with neither prints no
      // labels rather than "ACCESSION:" followed by nothing. Nothing gates them by
      // setting: `header.showAccession` was a switch no code ever read, and a
      // traceability line is not a cosmetic option.
      const uhid = (report.uhid || "").trim();
      const accession = (report.accessionNumber || "").trim();
      if (uhid || accession) {
        doc.setFont(font, "bold");
        if (uhid) doc.text(`UHID: ${uhid.toUpperCase()}`, leftX, cursor, {
          maxWidth: Math.max(40, rightEdge - leftX - 55),
        });
        if (accession) {
          const full = `ACCESSION: ${accession.toUpperCase()}`;
          doc.text(full, rightEdge, cursor, { align: "right" });
        }
        cursor += lineH + 0.4;
      }
      // P1-1/P2-5 — STUDY | DOB row, mirroring the server letterpad's identity
      // block: the effective study description (a radiologist correction wins)
      // on the left, the date of birth on the right. Only a cell the data can
      // fill is drawn — a report with neither prints the block it printed before.
      const studyDesc = (report.studyDescription || "").trim();
      const dobStr = formatReportDateShort(report.dateOfBirth || "") || (report.dateOfBirth || "").trim();
      if (studyDesc || dobStr) {
        doc.setFont(font, "bold");
        // X-5 — the server letterpad uppercases the whole identity table and the
        // Word export uppercases its cells; the PDF printed mixed case, so the
        // same report's identity row read differently on the downloaded PDF vs
        // the printed page / Word copy.
        if (studyDesc) doc.text("STUDY:", leftX, cursor);
        if (studyDesc) {
          doc.setFont(font, "normal");
          doc.text(studyDesc.toUpperCase(), leftX + doc.getTextWidth("STUDY: ") + 1, cursor, {
            maxWidth: Math.max(40, rightEdge - leftX - 55),
          });
        }
        if (dobStr) {
          doc.setFont(font, "bold");
          doc.text(`DOB: ${dobStr.toUpperCase()}`, rightEdge, cursor, { align: "right" });
        }
        cursor += lineH + 0.4;
      }
      // Tight gap between the last demography row and the double rule under it.
      cursor += 0.6;

      doc.setDrawColor(0);
      doc.setLineWidth(0.55);
      doc.line(m.left, cursor, pageW - m.right, cursor);
      doc.setLineWidth(0.25);
      doc.line(m.left, cursor + 1.1, pageW - m.right, cursor + 1.1);
      // Clear space under the double rule so the study title baseline cannot
      // collide with the rules (title ink sits above the y baseline).
      cursor += 7.2;
    }
    return cursor;
  };

  y = drawLetterPadChrome();

  // Key-image rail starts just under AGE/SEX/DATE (demography), right column.
  // Capture before the study title so images hug the demography block.
  const demographyBottomY = y;
  const keyImageList = normalizeKeyImages(report.keyImages);
  const sideRail =
    keyImageList.length > 0 && settings.show.keyImages;
  const framePadMm = 2.5;
  const railImgW = 38;
  const railW = sideRail ? railImgW + 2 * framePadMm : 0;
  const railGap = 4;
  // Study title uses full width; body text narrows when a rail is present.
  const textW = sideRail ? Math.max(90, contentW - railW - railGap) : contentW;
  const railX = pageW - m.right - railW;
  let railBottomY = 0;

  // ── STUDY TITLE (centered, underlined) — left of rail when images exist ──
  const title = (report.reportTitle || "Radiology Report").trim().toUpperCase();
  doc.setFont(font, "bold");
  doc.setFontSize(fs.title);
  doc.setTextColor(0, 0, 0);
  // Title baseline after demography gap; center in the text column (not under rail).
  const titleCenterX = sideRail ? m.left + textW / 2 : pageW / 2;
  doc.text(title, titleCenterX, y, { align: "center", maxWidth: textW });
  const titleW = Math.min(doc.getTextWidth(title), textW);
  doc.setLineWidth(0.45);
  doc.line(titleCenterX - titleW / 2, y + 0.9, titleCenterX + titleW / 2, y + 0.9);
  y += lineH + 3.2;

  // ── DOCUMENTED REPORTING REGION, under the booked heading ──
  // Printed only when a region transition is on the record; a report nobody has
  // re-regioned exports exactly the bytes it always did.
  const scopeNote = (report.reportingScopeNote ?? "").trim();
  if (scopeNote) {
    doc.setFont(font, "italic");
    doc.setFontSize(fs.body - 1);
    doc.setTextColor(90, 90, 90);
    const scopeLines = doc.splitTextToSize(scopeNote, textW) as string[];
    doc.text(scopeLines, titleCenterX, y, { align: "center" });
    y += scopeLines.length * lineH * 0.7 + 1.2;
    doc.setFont(font, "normal");
    doc.setTextColor(0, 0, 0);
  }

  // Reserve a strip above the services bar for name + degree so signature
  // never orphans alone onto page 2 and never overlaps the KEY IMAGES rail.
  // X-7 — the reserve must match the block that actually prints: the same
  // three-way condition (ofRecord || unsigned || signature.enabled — a signed
  // switch-off still prints "NOT SIGNED" for an unsigned draft, which the old
  // `signature.enabled ? 12 : 0` never reserved for), and the height actually
  // drawn (the signature image is 36×14mm, not 12).
  const reservesSignature =
    Boolean(report.signerOfRecord) || Boolean(report.unsigned) || settings.signature.enabled;
  const SIG_RESERVE_MM = reservesSignature ? 14 : 0;
  // Services bar is parked near the page edge (barH 10 + discPad 4).
  const FOOTER_STACK_MM = 14;
  const contentBottom = pageH - FOOTER_STACK_MM - SIG_RESERVE_MM;

  // Draw KEY IMAGES on page 1 immediately (below demography / beside title+body).
  // Pixels that will not decode are found here, before anything is drawn, so the
  // integrity line at the top of the page can name every attachment that failed
  // rather than only the ones the loop happened to trip over.
  let railDrawn = 0;
  if (sideRail) {
    for (const cell of keyImageList) {
      if (!cell.src) continue;
      try {
        doc.getImageProperties(cell.src);
      } catch {
        cell.unreadable = true;
        cell.src = "";
      }
    }
    const unreadable = keyImageList.filter((c) => c.unreadable).length;
    if (unreadable > 0) {
      const which = keyImageList
        .map((c, i) => ({ c, ordinal: i + 1 }))
        .filter(({ c }) => c.unreadable)
        .map(({ c, ordinal }) =>
          `#${ordinal}${c.attachmentId != null ? ` (attachment ${c.attachmentId})` : ""}` +
          `${c.sopInstanceUid ? ` SOP ${c.sopInstanceUid}` : ""}`)
        .join("; ");
      doc.setFont(font, "bold");
      doc.setFontSize(fs.body - 0.5);
      doc.setTextColor(185, 28, 28);
      // Whether anyone captioned the failed attachments is a fact about the stored
      // rows, not a guess: a caption entered for an unreadable image is still
      // printed, so the line must not claim the opposite of what the page shows.
      const captioned = keyImageList.some((c) => c.unreadable && c.caption !== "");
      const warn =
        `INTEGRITY: ${unreadable} of ${keyImageList.length} key images could not be read ` +
        `and are shown as placeholders — ${which}.` +
        (captioned ? " Their captions are printed as entered." : " No caption has been written for them.");
      const warnLines = doc.splitTextToSize(warn, textW) as string[];
      doc.text(warnLines, m.left, y + lineH * 0.8);
      y += warnLines.length * lineH * 0.8 + lineH * 0.4;
      doc.setTextColor(0, 0, 0);
    }
    const rail = drawSideRailKeyImages(
      doc, keyImageList, railX, railW, demographyBottomY, contentBottom, font, fs.heading,
    );
    railBottomY = rail.bottomY;
    railDrawn = rail.drawn;
    // Body continues on page 1; the rail must not move the text cursor.
  }

  /** Page index (1-based) where the report body last drew — signature stays here. */
  let bodyPage = 1;

  /**
   * Move the layout cursor past a page break when the next block will not fit.
   * The caller's own cursor goes in and the new one comes back. Each renderer
   * keeps a local cursor the outer `y` knows nothing about, so returning the
   * closure's `y` hands back a stale position and overprints every following
   * line on top of it.
   */
  const ensureSpace = (currentY: number, needed: number): number => {
    if (currentY + needed > contentBottom) {
      doc.addPage();
      y = drawLetterPadChrome();
      bodyPage = doc.getNumberOfPages();
      return y;
    }
    return currentY;
  };
  /** Narrow beside rail on page 1; full width after page break. */
  const colW = () => (sideRail && bodyPage === 1 ? textW : contentW);

  for (const section of settings.layout) {
    if (!settings.show[section]) continue;
    if (section === "patientBox") continue; // already drawn above title

    switch (section) {
      case "clinicalHistory": {
        if (!report.clinicalHistory?.trim()) break;
        y = ensureSpace(y, 12);
        y = drawSectionHeading(doc, "CLINICAL HISTORY:", m.left, y, font, fs.heading, gap);
        y = drawWrappedBody(doc, normalizeReportPlainText(report.clinicalHistory.trim()), m.left, y, colW(), font, bodyPt, lineH, contentBottom, ensureSpace);
        y += gap(lineH * 0.55);
        break;
      }
      case "technique": {
        // Same rule as the printed page: a study with no recorded acquisition
        // technique says so, instead of the section disappearing from the PDF.
        // `settings.show.technique` still decides whether the section belongs to
        // this layout at all — that is a configuration choice, not an omission.
        const techniqueText = techniqueSectionText(report.technique);
        y = ensureSpace(y, 12);
        y = drawSectionHeading(doc, "TECHNIQUE:", m.left, y, font, fs.heading, gap);
        y = drawWrappedBody(doc, normalizeReportPlainText(techniqueText), m.left, y, colW(), font, bodyPt, lineH, contentBottom, ensureSpace);
        y += gap(lineH * 0.55);
        break;
      }
      case "comparison": {
        if (!report.comparison?.trim()) break;
        y = ensureSpace(y, 12);
        y = drawSectionHeading(doc, "COMPARISON:", m.left, y, font, fs.heading, gap);
        y = drawWrappedBody(doc, normalizeReportPlainText(report.comparison.trim()), m.left, y, colW(), font, bodyPt, lineH, contentBottom, ensureSpace);
        y += gap(lineH * 0.55);
        break;
      }
      case "measurements": {
        if (!report.measurements || report.measurements.length === 0) break;
        y = ensureSpace(y, 28);
        y = drawSectionHeading(doc, "MEASUREMENTS:", m.left, y, font, fs.heading, gap);
        autoTable(doc, {
          startY: y,
          head: [["Measurement", "Value"]],
          body: report.measurements.map((row) => [row.label, row.value]),
          styles: { fontSize: fs.body - 0.5, font, cellPadding: 1.1 },
          headStyles: { fillColor: [241, 245, 249], textColor: [0, 0, 0], fontStyle: "bold" },
          margin: {
            left: m.left,
            right: m.right + (sideRail && bodyPage === 1 ? railW + railGap : 0),
          },
          tableWidth: "auto",
          // X-6 — same rule as the findings table: autoTable's own page breaks
          // must redraw the letterpad chrome on every page it adds.
          didDrawPage: (data) => {
            if (data.pageNumber > 1) drawLetterPadChrome();
          },
        });
        y = ((doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? y + 20) + 3;
        break;
      }
      case "findings": {
        if (!report.findings?.trim()) break;
        y = ensureSpace(y, 16);
        y = drawSectionHeading(doc, "FINDINGS:", m.left, y, font, fs.heading, gap);
        y = drawFindingsBlock(doc, report.findings.trim(), m.left, y, colW(), font, bodyPt, lineH, contentBottom, ensureSpace, drawLetterPadChrome, gap);
        y += gap(lineH * 0.4);
        break;
      }
      case "keyImages": {
        // Side rail already drew what fitted beside page 1's body. Everything the
        // radiologist selected beyond that continues here, in order, adding pages
        // as needed — this used to be a no-op, which is how a 14-image study
        // exported 5 images with nothing on the page to say so.
        if (!sideRail) break;
        const rest = keyImageList.slice(railDrawn);
        if (rest.length === 0) break;
        // No gap is added here, and that is measured rather than assumed. The
        // print page steps ONE top gap at the wider 4 px rate — the KEY IMAGES
        // heading, the only banner-shaped element outside `.body`, where
        // `.body div { margin-top: 0 }` cannot outrank it. This door has no such
        // position: the rail fills to `contentBottom` whenever anything
        // overflows it, so the continuation's first row is placed by
        // `Math.max(y, railBottomY + 2)` and then by `ensureRoom`, both of which
        // overwrite the cursor. Measured on the instrumented renderer with 9
        // images: the continued heading draws at y = 56.100 mm at Spacing 0, 1,
        // 2 and 4 — a fresh page top, which no inter-block gap can move. Adding
        // `sectionGap()` here would be a line that changes nothing, so the
        // section rate is deliberately absent from this file; the in-column 3 px
        // rate is what reaches every gap the cursor actually owns.
        y = drawContinuedKeyImages(doc, rest, {
          left: m.left,
          contentW,
          contentBottom,
          font,
          headingSize: fs.heading,
          firstOrdinal: railDrawn + 1,
          railBottomY,
          onPage: () => bodyPage,
          ensureRoom: (needed, at) => {
            if (at + needed > contentBottom) {
              doc.addPage();
              y = drawLetterPadChrome();
              bodyPage = doc.getNumberOfPages();
              return y;
            }
            return at;
          },
        }, y).y;
        break;
      }
      case "impression": {
        if (!report.impression?.trim()) break;
        y = ensureSpace(y, 14);
        y = drawSectionHeading(doc, "IMPRESSION:", m.left, y, font, fs.heading, gap);
        y = drawNumberedImpression(doc, normalizeReportPlainText(report.impression.trim()), m.left, y, colW(), font, bodyPt, lineH, contentBottom, ensureSpace, settings.impressionStyle ?? "numbered", gap);
        y += gap(lineH * 0.4);
        break;
      }
      case "recommendation": {
        if (!report.recommendation?.trim()) break;
        y = ensureSpace(y, 12);
        y = drawSectionHeading(doc, "RECOMMENDATION:", m.left, y, font, fs.heading, gap);
        y = drawWrappedBody(doc, normalizeReportPlainText(report.recommendation.trim()), m.left, y, colW(), font, bodyPt, lineH, contentBottom, ensureSpace);
        y += gap(lineH * 0.4);
        break;
      }
    }
  }

  // The owner's mandatory closing statement, when the radiology door passed one. It
  // prints after every report section and before the signature — where the server's
  // print document puts it — so the paper reads it as the document's own sentence and
  // not as advice the radiologist authored. Empty here means a non-radiology document
  // (echo, fetal, Doppler), which must not acquire it.
  const closingStatement = (report.closingStatement ?? "").trim();
  if (closingStatement) {
    y = ensureSpace(y, lineH * 2);
    y += lineH * 0.4;
    doc.setFont(font, "italic");
    doc.setFontSize(fs.body - 1);
    doc.setTextColor(90, 90, 90);
    const closingLines = doc.splitTextToSize(closingStatement, colW()) as string[];
    doc.text(closingLines, m.left, y);
    y += closingLines.length * lineH * 0.7 + 1.2;
    doc.setFont(font, "normal");
    doc.setFontSize(fs.body);
    doc.setTextColor(0, 0, 0);
  }

  // Do not re-draw the rail or push body Y from railBottomY — that parked
  // images/impression overlaps onto page 2 in long reports.

  // ── SIGNATURE — flush right, immediately above the blue services bar.
  // Never flow under mid-page content beside the KEY IMAGES rail (that overlaps
  // the image stack). Never call ensureSpace here: that orphaned name/degree
  // onto a blank page 2.
  const ofRecord = report.signerOfRecord ?? null;
  // A document with an authorization on record, or a documented absence of one, is not
  // this browser's choice: `signature.enabled` is a private print preference and cannot
  // be allowed to hide the name a signed report was authorized under — or print one
  // where the record has none.
  if (ofRecord || report.unsigned || settings.signature.enabled) {
    // Three sources, one rule. A report that HAS an authorization on record prints that
    // person; a document nobody has authorized prints no person at all; a page with no
    // report row behind it — the non-radiology generators — keeps printing this
    // browser's configured signer, which is what it has always done.
    const sig: PrintSettings["signature"] | null = report.unsigned
      ? null
      : ofRecord
        ? {
            ...settings.signature,
            name: ofRecord.name,
            qualification: ofRecord.qualification?.trim() ?? "",
            registrationNo: ofRecord.registrationNo?.trim() ?? "",
            imageDataUrl: ofRecord.imageDataUrl ?? null,
            // The record's own facts print. This browser's show-toggles configure its
            // private signature block, not another doctor's authorization.
            showQualification: true,
            showRegistrationNo: true,
          }
        : { ...settings.signature };
    if (sig && !ofRecord) {
      // #1085's rule, kept for a block this browser configured: the designation the
      // clinic typed is the one printed, and Settings → Doctors is consulted only when
      // that field is empty — a contains-match on the signing name used to overwrite it,
      // so Print Settings showed one qualification and the PDF another. A recorded
      // signer brings its own qualification and goes through no name lookup at all.
      if (!sig.qualification?.trim()) {
        sig.qualification =
          resolveDoctorDegreeFromCatalog(sig.name, opts?.doctorsCatalog) || pad.credentials || "";
      }
    }

    doc.setPage(bodyPage);
    // Blue bar sits near the page bottom; signature stays just above it.
    const barH = 10;
    const discPad = 4; // mm reserved under the bar for the disclaimer line
    const footerTop = pageH - barH - discPad;
    const GAP_ABOVE_BAR_MM = 1.0;
    const sigRight = pageW - m.right;
    // Plain A4: the band's lower edge is the navy strip drawn under it.
    // Pre-printed pad paper: that strip, the disclaimer, the radiologist's name
    // and her degree are already on the sheet, so the strip this band used to sit
    // above is not drawn at all, and anchoring to it would drop the mark onto the
    // printed services bar. The pad's own foot ink starts 36.5 mm above the page
    // bottom (297 − 260.5, the printed name's CAPITALS on the owner's scan, not
    // its 264.3 mm baseline — the mark's box is drawn with its bottom edge on
    // this line, so a baseline here would land it inside the letters), and the
    // band stops 1.5 mm above that: 259.0 mm from the top edge, which is where
    // the print page's `CARE_LETTERPAD_PREPRINTED_FOOT_MM` reserve puts it too.
    const padPaper = opts?.physicalLetterpad === true;
    const bandBottom = padPaper
      ? pageH - (297 - CARE_LETTERPAD_PREPRINTED_FOOT_TOP_MM) - 1.5
      : footerTop - GAP_ABOVE_BAR_MM;

    if (!sig) {
      // Nothing authorized this document, so it says so where a name would have sat —
      // no designation, no registration number, no signature image, and none invented.
      doc.setFont(font, "bold");
      doc.setFontSize(fs.body - 0.5);
      doc.setTextColor(153, 27, 27);
      doc.text("NOT SIGNED", sigRight, bandBottom - lineH, { align: "right" });
      y = Math.max(y, bandBottom);
    } else {
      // Pre-printed pad paper: the band is the mark alone. The pad prints the
      // name and the degree it would otherwise repeat, and a record with no mark
      // contributes nothing rather than a typed identity over the printed one —
      // the same rule, from the same switch, as the print page's
      // `signaturesHtml` (api-server/src/lib/reportPresentation.ts).
      const markOnly = padPaper;
      const hasDetails = !markOnly && (
        (sig.showQualification && !!sig.qualification) ||
        (sig.showRegistrationNo && !!sig.registrationNo)
      );
      // Name + optional degree baselines; last line sits ~1.0mm above the blue bar.
      const textBlockH = markOnly ? 0 : lineH + (hasDetails ? lineH : 0);
      // X-7 — the image is drawn 36×14mm; reserving/advancing 12 left the name
      // baseline ~2mm inside the image's bottom edge. 14 matches what is drawn.
      const imageH = sig.imageDataUrl ? 14 : 0;
      let sigY = bandBottom - textBlockH - imageH;

      if (sig.imageDataUrl) {
        try {
          doc.addImage(sig.imageDataUrl, "PNG", sigRight - 54, sigY, 36, 14);
          sigY += 14;
        } catch { /* skip */ }
      }

      if (!markOnly) {
        doc.setFont(font, "bold");
        doc.setFontSize(fs.body + 0.5);
        doc.setTextColor(185, 28, 28);
        doc.text(sig.name, sigRight, sigY, { align: "right" });
        sigY += lineH;

        doc.setTextColor(20, 20, 20);
        doc.setFont(font, "normal");
        doc.setFontSize(fs.body - 0.5);
        const details: string[] = [];
        if (sig.showQualification && sig.qualification) details.push(sig.qualification);
        if (sig.showRegistrationNo && sig.registrationNo) details.push(`Reg. No: ${sig.registrationNo}`);
        if (details.length) {
          doc.text(details.join(", "), sigRight, sigY, { align: "right" });
          sigY += lineH;
        }
      }
      y = Math.max(y, sigY);
    }
  }

  // ── SERVICES BAR + DISCLAIMER (every page) — letter-pad two-row navy strip ──
  const pageCount = doc.getNumberOfPages();
  for (let i = 1; i <= pageCount; i++) {
    doc.setPage(i);
    const serviceLines = (pad.servicesRow1 && pad.servicesRow2
      ? `${pad.servicesRow1}\n${pad.servicesRow2}`
      : settings.footer.servicesBar || "")
      .split(/\n+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const barH = serviceLines.length > 1 ? 10 : 7;
    const discPad = 4;
    // Park the navy strip near the physical page bottom (signature rides above it).
    const barY = pageH - barH - discPad;
    if (settings.footer.enabled && serviceLines.length > 0) {
      // Same bar height; larger bold white type for print clarity on the navy strip.
      doc.setFillColor(10, 50, 130); // richer navy — prints clearer than near-black blue
      doc.rect(0, barY, pageW, barH, "F");
      doc.setFont(font, "bold");
      doc.setFontSize(serviceLines.length > 1 ? 7.0 : 7.5);
      doc.setTextColor(255, 255, 255);
      const rowGap = serviceLines.length > 1 ? 3.8 : 0;
      // Vertically center the two rows inside the fixed bar height.
      const startY = barY + (serviceLines.length > 1 ? 3.8 : 4.6);
      serviceLines.forEach((line, idx) => {
        doc.text(line, pageW / 2, startY + idx * rowGap, { align: "center", maxWidth: pageW - 5 });
      });
    }
    if (settings.footer.enabled && (pad.disclaimer || settings.footer.disclaimer)) {
      doc.setFont(font, "normal");
      doc.setFontSize(fs.disclaimer - 0.5);
      doc.setTextColor(30, 30, 30);
      const discY = barY + barH + 2.0;
      const discLines = doc.splitTextToSize(pad.disclaimer || settings.footer.disclaimer, contentW) as string[];
      doc.text(discLines.slice(0, 2), pageW / 2, discY, { align: "center" });
    }
    if (settings.footer.enabled && settings.footer.showPageNumber) {
      doc.setFont(font, "normal");
      doc.setFontSize(fs.disclaimer);
      doc.setTextColor(80, 80, 80);
      doc.text(`Page ${i} of ${pageCount}`, pageW - m.right, pageH - 3, { align: "right" });
    }
  }

  // ── WATERMARK ──
  // P2-3 — the Print-settings opacity slider is finally consumed: jsPDF's
  // setTextColor has no alpha, so the configured opacity is mapped onto the
  // grey level a white page shows through it (default 0.1 → the historical
  // 200,200,200; darker = more opaque). Values are clamped so the watermark can
  // neither disappear nor read as body text.
  if (settings.watermark) {
    const wmOpacity = Math.min(0.5, Math.max(0.02, Number.isFinite(settings.watermarkOpacity) ? settings.watermarkOpacity : 0.1));
    const grey = Math.round(Math.min(235, Math.max(120, 255 - wmOpacity * 550)));
    for (let i = 1; i <= pageCount; i++) {
      doc.setPage(i);
      doc.setFontSize(40);
      doc.setTextColor(grey, grey, grey);
      doc.setFont(font, "bold");
      doc.text(settings.watermark, pageW / 2, pageH / 2, { align: "center", angle: 45 });
      doc.setTextColor(0, 0, 0);
    }
  }

  const filename = (report.accessionNumber || report.patientName || "report")
    .replace(/[^a-zA-Z0-9\-_]/g, "_")
    .toLowerCase();
  if (opts?.save !== false) {
    doc.save(`${filename}.pdf`);
  }
  return doc;
}
