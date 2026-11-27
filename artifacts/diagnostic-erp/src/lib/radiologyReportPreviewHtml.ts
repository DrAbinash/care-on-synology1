/**
 * radiologyReportPreviewHtml — canonical client-side report HTML used by
 * Preview, Word export, and (as a plain-text mirror) PDF findings.
 *
 * Ported from the former RadiologyReportingWorkspace monolith buildPreviewHtml so the
 * new modular workspace and Word converter share one source of truth.
 */
import type { ReportImageRef } from "./reportImageRefs";
import {
  buildClassicDemographyHeaderHtml,
  buildDemographyHeaderHtml,
  type ReportDemography,
} from "./reportDemography";
import {
  formatProvenanceHover,
  provenanceMapToSegments,
  provenanceVisualKind,
  type FieldProvenanceMap,
  type ProvenanceVisualKind,
} from "./reportFieldMerge";
import { parseFindingsDocument } from "./findingsDocument";
import { findingsMapToText } from "./findingsMapText";
import { isAbnormalFindingsLine } from "./abnormalEmphasis";
import {
  cssBodyFontSize,
  cssGapPx,
  cssLineHeight,
  cssSectionGapPx,
  type PrintFormatAdjustment,
} from "./reportPrintFormat";
import {
  RADIOLOGY_CLOSING_STATEMENT,
  RADIOLOGY_CLOSING_STATEMENT_CLASS,
  containsRadiologyClosingStatement,
  inlineEmphasisHtml,
} from "@workspace/report-quality";

/** The standing note that has closed this clinic's radiology documents all along.
 *  It rides with the owner's fixed statement and stays when he has written the
 *  statement himself, so suppressing the statement never suppresses the note. */
const RADIOLOGY_CLOSING_FOOTER_NOTE = "Report issued by authorized radiologist only.";

/**
 * Screen-only Preview provenance decoration.
 * Patient-facing print/PDF must not show legend, tint, or ownership chrome —
 * significant abnormal findings remain bold-only in clinical output.
 */
export const PROVENANCE_PREVIEW_CSS = `
@media screen {
  .preview-provenance-legend {
    font-size: 10px; color: #475569; margin: 0 0 8px; padding: 4px 8px;
    background: #f8fafc; border: 1px dashed #cbd5e1; border-radius: 4px;
  }
  .preview-provenance-legend span { margin-right: 10px; white-space: nowrap; }
  .prov-quick-select { color: #0369a1 !important; font-weight: 500; }
  .prov-quick-findings { color: #047857 !important; font-weight: 500; }
  .prov-template-a { color: #047857 !important; font-weight: 600; }
  .prov-template-b { color: #0369a1 !important; font-weight: 600; }
  .prov-merged { color: #b45309 !important; font-weight: 500; }
  .prov-structured { color: #4338ca !important; }
  .prov-structured-candidate { color: #7c3aed !important; font-style: italic; }
  .prov-other { color: #475569 !important; }
}
@media print {
  .preview-provenance-legend,
  .no-print {
    display: none !important;
  }
  .preview-prov {
    color: inherit !important;
    font-weight: inherit !important;
    font-style: inherit !important;
    background: transparent !important;
  }
}
`.trim();

export type ReportHeadingCase = "all_caps" | "title_case";
export type ReportSectionSpacing = "spaced" | "compact";
export type ReportImpressionStyle = "bulleted" | "numbered" | "plain";

export type PreviewFindingsItem = { normal: boolean; text: string };

export type BuildPreviewHtmlOpts = {
  patientName: string;
  age: string;
  sex: string;
  /** Clinic UHID for the classic header line — passed through by callers that
   *  have the canonical demography so the fallback preview matches the server
   *  letterpad, which prints UHID whenever the record has one. */
  uhid?: string | null;
  /** P1-1/P2-5 — the effective study description (a demography-card correction
   *  wins), so the fallback preview header prints the same STUDY the server
   *  letterpad prints instead of silently dropping the correction. */
  studyDescription?: string | null;
  /** P1-1/P2-5 — the patient's date of birth (a demography-card correction wins),
   *  printed in the fallback header's meta line beside the study date. */
  dateOfBirth?: string | null;
  accessionNumber: string;
  referringDoctor: string;
  studyDate: string;
  /** Classic = NAME/AGE/SEX/ACC lines; premium = two-column table header. */
  headerStyle?: "classic" | "table";
  studyName: string;
  technique: string;
  clinicalHistory: string;
  findingsMap: Record<string, PreviewFindingsItem>;
  rawFindings: string;
  useStructured: boolean;
  impression: string[];
  recommendation: string;
  imageRefs: Array<Pick<ReportImageRef, "displayOrder" | "description" | "isKeyImage"> | {
    displayOrder: number;
    description: string;
    isKeyImage?: boolean;
  }>;
  headingCase?: ReportHeadingCase;
  sectionSpacing?: ReportSectionSpacing;
  /**
   * The radiologist's per-report ± steps — the same two numbers that go on the
   * print URL, freeze into the signed artifact and size the .docx and the draft
   * PDF. `sectionSpacing` above is the clinic's Style-level base; this is the
   * deviation from it, and it is added on top rather than replacing it, so a
   * report on the compact setting stays compact at +2 and a report nobody resized
   * renders byte-identically to before. Absent (or both zero) means no deviation.
   */
  printFormat?: PrintFormatAdjustment | null;
  impressionStyle?: ReportImpressionStyle;
  /** Radiologist name + degree for editor preview only (PDF uses print settings). */
  signerLine?: string;
  /** Screen-only provenance tinting (not printed). */
  findingsProvenance?: FieldProvenanceMap;
  impressionProvenance?: FieldProvenanceMap;
  /**
   * X-4 — render the same `draft-watermark` markup the server letterpad draws
   * (`class="draft-watermark"`, identical styling), so a client-built preview
   * used as an export/print fallback can never masquerade as a final document
   * while the same draft's PDF carries the mark. The Word export parser reads
   * this exact class (P2-9) and turns it into the .docx draft watermark.
   */
  unsignedDraft?: boolean;
};

const PROV_CLASS: Record<ProvenanceVisualKind, string> = {
  manual: "",
  "quick-select": "prov-quick-select",
  "quick-findings": "prov-quick-findings",
  merged: "prov-merged",
  "template-a": "prov-template-a",
  "template-b": "prov-template-b",
  "structured-template": "prov-structured",
  "structured-candidate": "prov-structured-candidate",
  other: "prov-other",
};

/**
 * The screen preview's body writer: provenance tint, then the shared word-level
 * marks, then the caller's line breaks.
 *
 * Emphasis is folded per PROVENANCE SEGMENT, not across the whole text, because a
 * `**` pair that straddles two differently-sourced runs has no single span to carry
 * it. A segment split by an AI-template boundary can therefore show one literal
 * asterisk pair where the print page bolds the word — an editor-only blemish in a
 * run of text that is already colour-coded by origin, and the safe direction: the
 * mark never silently disappears from the screen while it prints.
 */
function htmlWithProvenance(text: string, provenance: FieldProvenanceMap | undefined): string {
  if (!provenance || Object.keys(provenance).length === 0) {
    return inlineEmphasisHtml(text, escHtml).replaceAll("\n", "<br/>");
  }
  return provenanceMapToSegments(text, provenance).map((seg) => {
    const kind = provenanceVisualKind(seg.sources);
    const cls = PROV_CLASS[kind];
    const inner = inlineEmphasisHtml(seg.text, escHtml);
    if (!cls) return inner;
    return `<span class="${cls} preview-prov" title="${escHtml(formatProvenanceHover(seg.sources))}">${inner}</span>`;
  }).join("<br/>");
}

export function escHtml(v: string): string {
  return String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Strip the list marker the radiologist typed so the document can add its own.
 *
 * The impression is a free-text textarea, so `1.`, `2)`, `-`, `•` and `*` arrive
 * inside the value, and every surface that draws the impression must remove them
 * ONCE — print page, screen preview, the Word file converted from that page and
 * the PDF. Until now the PDF generator carried its own copy of this rule
 * (`reportPdfGenerator.ts` stripped only `\d+[.)]\s*`), so for a dash-marked
 * point it drew "1. - Hepatic steatosis." while the page listed that same point
 * as "1. Hepatic steatosis.", and its `\s*` cut the "2." off a line that opens
 * with a measurement — "2.5 cm" reaching the paper as "5 cm". One exported rule,
 * because two spellings of it is how the surfaces start to disagree.
 *
 * The marker must be followed by whitespace, and a line whose whole content IS
 * a marker falls back to the untouched text: "-" alone is what was written, not
 * formatting.
 *
 * The server draft page keeps its own copy across the package boundary
 * (`api-server/src/lib/impressionFormatting.ts`) — the same rule, and the reason
 * four spellings of it could drift in the first place.
 */
export function normalizeImpressionBullet(text: string): string {
  const trimmed = text.trim();
  const stripped = trimmed.replace(/^\s*(?:\d+[\.\)]\s+|[-•*]\s+)/, "").trim();
  return stripped || trimmed;
}

export function fmtHeading(text: string, headingCase: ReportHeadingCase): string {
  if (headingCase === "all_caps") return text.toUpperCase();
  return text.replace(/\w\S*/g, (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
}

/**
 * What a printed report says for a Technique the examination never recorded.
 *
 * Both document surfaces used to skip the section entirely when the field was
 * blank (`radiologyReportPrintLiveMerge.ts:148` and `reportPdfGenerator.ts:1272`
 * each tested the trimmed text first), so an MRI could be signed and printed with
 * no statement of what was acquired at all — the paper was silent, and silence is
 * not an answer a referring doctor can act on. One exported string, because print
 * and PDF are the same document: two spellings of this sentence is how one surface
 * starts saying "Not recorded" while the other goes back to saying nothing.
 *
 * The screen editor deliberately keeps its own affordance (the region default
 * offered at `fewClicks.contract.test.ts:251`) instead of this sentence — a draft
 * still being written is not a document that has declared the technique missing.
 */
export const TECHNIQUE_NOT_RECORDED_TEXT = "Not recorded";

/** The Technique a document prints: the recorded text, or the named absence — never nothing. */
export function techniqueSectionText(raw: string | null | undefined): string {
  const text = (raw ?? "").trim();
  return text.length > 0 ? text : `${TECHNIQUE_NOT_RECORDED_TEXT}.`;
}

/**
 * Render findings as the document it actually is: sub-headings become section
 * headings, `|`-rows become a table, and everything else stays a paragraph.
 *
 * This is why it exists: a spine report authored as labelled sections used to
 * print as one run-on paragraph, because every non-structured path emitted a
 * single `<p>` for the whole findings field. See findingsDocument.ts for the
 * convention this reads.
 *
 * `renderBody` lets a caller keep its own paragraph treatment — the print path
 * passes the print body's markdown formatter, the preview passes provenance tinting.
 * The default escapes, folds the same `**bold**` / `__underline__` marks and breaks
 * lines, so a caller that only overrides the heading markup still shows the emphasis
 * the document will print.
 */
export function renderFindingsDocumentHtml(
  findingsText: string,
  opts: {
    headingCase?: ReportHeadingCase;
    /** CSS margin for paragraphs, so callers keep their spacing setting. */
    margin?: string;
    renderBody?: (text: string) => string;
    /** Sub-heading markup. The print surface has a `.section-heading`
     *  stylesheet; the preview and Word export carry inline styles only, so
     *  they must pass their own or the sub-headings arrive unstyled. */
    renderHeading?: (label: string) => string;
    /** Bold the lines that assert pathology. On by default: this is the printed
     *  half of the editor's colour, and every surface that renders a findings
     *  document is a surface that reaches paper. */
    emphasizeAbnormal?: boolean;
  } = {},
): string {
  const hc = opts.headingCase ?? "all_caps";
  const margin = opts.margin ?? "0 0 12px";
  const emphasize = opts.emphasizeAbnormal !== false;
  const renderBody = opts.renderBody
    ?? ((t: string) => inlineEmphasisHtml(t, escHtml).replaceAll("\n", "<br/>"));
  const renderHeading = opts.renderHeading
    ?? ((label: string) => `<div class="section-heading">${escHtml(label)}</div>`);
  const blocks = parseFindingsDocument(findingsText);
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.kind === "heading") {
      // Callers receive the label already case-normalised; escaping stays with
      // them because only they know what markup they are producing.
      const label = fmtHeading(b.text, hc);
      parts.push(renderHeading(label));
      continue;
    }
    if (b.kind === "para") {
      const lines = b.text.split("\n");
      const flags = lines.map((line) => emphasize && isAbnormalFindingsLine(line));
      if (flags.some(Boolean)) {
        // Bold per line, so a section that mixes a normal sentence with an
        // abnormal one still prints the normal sentence in plain type.
        const body = lines
          .map((line, i) => {
            const html = renderBody(line);
            return flags[i] ? `<strong>${html}</strong>` : html;
          })
          .join("<br/>");
        parts.push(`<p style="margin:${margin};">${body}</p>`);
        continue;
      }
      parts.push(`<p style="margin:${margin};">${renderBody(b.text)}</p>`);
      continue;
    }
    parts.push(renderFindingsTableHtml(b.header, b.rows));
  }
  return parts.join("\n");
}

function renderFindingsTableHtml(header: string[], rows: string[][]): string {
  // Inline styles, not just the class: this table reaches the screen preview,
  // Word export and the print surface, and only the print template is
  // guaranteed to carry a stylesheet.
  const th = (c: string) => `<th style="border:1px solid #cbd5e1;padding:4px 6px;text-align:left;background:#f1f5f9;">${escHtml(c)}</th>`;
  const td = (c: string) => `<td style="border:1px solid #cbd5e1;padding:4px 6px;text-align:left;">${escHtml(c)}</td>`;
  const head = header.map(th).join("");
  const body = rows
    .map((r) => `<tr>${header.map((_, i) => td(r[i] ?? "")).join("")}</tr>`)
    .join("");
  return `<table class="findings-table" style="border-collapse:collapse;width:100%;font-size:11px;margin:6px 0 12px;"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

/** This surface's own typography base, carried over verbatim from the literals the
 *  fallback has always drawn (`font-size:13pt` prose, `line-height:1.6`). It is NOT
 *  the letter-pad's base — that one is the clinic's Style tier, 9/10/11 pt — so a
 *  report reads at a different absolute size on the degraded path than it will on
 *  the server page. The ± steps are deliberately expressed as a delta rather than
 *  as an absolute for exactly that reason: the movement is identical on both doors,
 *  the starting point is this door's own business. */
const FALLBACK_PROSE_BASE_PT = 13;
const FALLBACK_LINE_HEIGHT_BASE = 1.6;

/** Build the same HTML the Preview pane and Word export use. */
export function buildPreviewHtml(opts: BuildPreviewHtmlOpts): string {
  const hc = opts.headingCase ?? "all_caps";
  const ss = opts.sectionSpacing ?? "spaced";
  /**
   * Two numbers per axis, in this order and for a reason: the clinic's own
   * preference sets the BASE (the same `spaced`/`compact` pair this surface has
   * always used), and the ± pathway steps from it at the server's rates — 3 px a
   * press on the line gap, 4 px on the section gap, 1 px of prose. `cssGapPx` and
   * its siblings return the base untouched when nothing was pressed, so the
   * report nobody resized is byte-for-byte the HTML this function built before.
   */
  const format = opts.printFormat;
  const sp = `${cssGapPx(ss === "compact" ? 2 : 10, format)}px`;
  const sp2 = `${cssSectionGapPx(ss === "compact" ? 4 : 12, format)}px`;
  const proseCss = cssBodyFontSize(format, FALLBACK_PROSE_BASE_PT);
  const lineHeightCss = cssLineHeight(FALLBACK_LINE_HEIGHT_BASE, format);

  const demography: ReportDemography = {
    patientName: opts.patientName,
    age: opts.age,
    sex: opts.sex,
    patientId: "",
    uhid: String(opts.uhid ?? "").trim(),
    accessionNumber: opts.accessionNumber,
    // P1-1/P2-5 — the corrections print on the fallback header too, not only on
    // the server render and the PDF.
    studyDescription: String(opts.studyDescription ?? "").trim(),
    studyDate: opts.studyDate,
    referringDoctor: opts.referringDoctor,
    dateOfBirth: String(opts.dateOfBirth ?? "").trim(),
  };
  const headerHtml = opts.headerStyle === "classic"
    ? buildClassicDemographyHeaderHtml(demography)
    : buildDemographyHeaderHtml(demography);

  let findingsHtml = "";
  // The same refusal the print body and the PDF text builder make (#1157's
  // stale-map rule): the map is only the document while it is still IN SYNC
  // with the freeform text — the sync is one-way, so the map stands still the
  // moment the radiologist types. A divergent map renders the TEXT, not the
  // scaffold; a map beside EMPTY text is the structured scaffold flow (the map
  // is the sole content) and still renders. This builder feeds the export
  // preview pane and the Word fallback, and printing the scaffold while the
  // editor shows typed sentences is the defect class the other two builders
  // already refuse.
  const structuredInSync = Boolean(
    opts.useStructured
    && opts.findingsMap
    && Object.keys(opts.findingsMap).length > 0
    && (!opts.rawFindings.trim() || findingsMapToText(opts.findingsMap) === opts.rawFindings),
  );
  if (structuredInSync) {
    findingsHtml = Object.entries(opts.findingsMap)
      .map(([label, item]) => {
        const raw = item.text.trim();
        const sentence = raw || (item.normal ? "Normal." : "—");
        const body = inlineEmphasisHtml(sentence, escHtml).replaceAll("\n", "<br/>");
        const bodyHtml = item.normal ? body : `<strong>${body}</strong>`;
        return `<p style="margin:${sp} 0;break-after:avoid-page;page-break-after:avoid;"><strong>${escHtml(fmtHeading(label, hc))}:</strong> ${bodyHtml}</p>`;
      })
      .join("\n");
  } else {
    if (!opts.rawFindings.trim()) {
      findingsHtml = `<p style="margin:0 0 ${sp};"><em style='color:#aaa;'>No findings entered.</em></p>`;
    } else {
      findingsHtml = renderFindingsDocumentHtml(opts.rawFindings, {
        headingCase: hc,
        margin: `0 0 ${sp}`,
        renderBody: (t) => htmlWithProvenance(t, opts.findingsProvenance),
        renderHeading: (label) =>
          `<p style="margin:${sp} 0 2px;font-size:12pt;"><u><strong>${escHtml(label)}</strong></u></p>`,
      });
    }
  }

  // Normalize first, then drop what is left empty. The reverse order kept a
  // whitespace-only line (which the textarea's own split hands over) as an
  // empty item: a numbered row with no text beside it, a "; " in plain style.
  const impressionBullets = opts.impression.map(normalizeImpressionBullet).filter(Boolean);
  let impressionHtml = "";
  if (impressionBullets.length > 0) {
    const ist = opts.impressionStyle ?? "bulleted";
    const impressionBody = htmlWithProvenance(
      impressionBullets.join("\n"),
      opts.impressionProvenance,
    );
    if (ist === "numbered") {
      impressionHtml = `<ol style="margin:4px 0 0 22px;padding:0;font-weight:700;">${impressionBullets.map((b) => {
        const seg = provenanceMapToSegments(b, opts.impressionProvenance ?? {})[0];
        const kind = seg ? provenanceVisualKind(seg.sources) : "manual";
        const cls = PROV_CLASS[kind];
        const inner = inlineEmphasisHtml(b, escHtml);
        const wrapped = cls ? `<span class="${cls} preview-prov">${inner}</span>` : inner;
        return `<li>${wrapped}</li>`;
      }).join("")}</ol>`;
    } else if (ist === "plain") {
      impressionHtml = `<p style="margin:4px 0;font-weight:700;">${impressionBody.replace(/<br\/>/g, "; ")}</p>`;
    } else {
      impressionHtml = `<ul style="margin:4px 0 0 18px;padding:0;font-weight:700;">${impressionBullets.map((b) => {
        const seg = provenanceMapToSegments(b, opts.impressionProvenance ?? {})[0];
        const kind = seg ? provenanceVisualKind(seg.sources) : "manual";
        const cls = PROV_CLASS[kind];
        const inner = inlineEmphasisHtml(b, escHtml);
        const wrapped = cls ? `<span class="${cls} preview-prov">${inner}</span>` : inner;
        return `<li>${wrapped}</li>`;
      }).join("")}</ul>`;
    }
  } else {
    impressionHtml = `<p style="margin:4px 0;color:#aaa;"><em>Draft impression — not verified.</em></p>`;
  }

  const provenanceLegend = (opts.findingsProvenance || opts.impressionProvenance)
    ? `<div class="preview-provenance-legend" style="font-size:10px;color:#475569;margin:0 0 8px;padding:4px 8px;background:#f8fafc;border:1px dashed #cbd5e1;border-radius:4px;">
      <span class="prov-template-a" style="color:#047857;font-weight:600;margin-right:8px;">● Format A</span>
      <span class="prov-template-b" style="color:#0369a1;font-weight:600;margin-right:8px;">● Format B</span>
      <span class="prov-quick-select" style="color:#0369a1;margin-right:8px;">● Quick Select</span>
      <span class="prov-quick-findings" style="color:#047857;margin-right:8px;">● Quick Findings</span>
      <em>(preview only — not printed)</em></div>
      <style>${PROVENANCE_PREVIEW_CSS}</style>`
    : "";

  const hStyle = (margin: string) => `margin:${margin};break-after:avoid-page;page-break-after:avoid;`;

  const orderedImageRefs = [...opts.imageRefs].sort((a, b) => a.displayOrder - b.displayOrder);
  const imagesHtml = orderedImageRefs.length > 0
    ? `<h3 style="${hStyle(`${sp2} 0 ${sp}`)}"><u>${fmtHeading("Key Images", hc)}</u></h3>
    <ul style="margin:4px 0 0 18px;padding:0;">${orderedImageRefs.map((img, i) => `<li>Image ${i + 1}${img.isKeyImage ? " (KEY)" : ""}: ${escHtml(img.description)}</li>`).join("")}</ul>`
    : "";

  /** Owner reporting policy (2026-10-27): this document closes with the fixed
   *  statement, once, in the footer — never inside the editable Recommendation
   *  section, so the line is visibly the document's standing statement and not
   *  advice credited to the radiologist. An empty Recommendations field still gets
   *  it. When his own advice already says it — typed by him or authored by his
   *  template — the footer does not say it a second time. */
  const closingFooterText = containsRadiologyClosingStatement(opts.recommendation)
    ? RADIOLOGY_CLOSING_FOOTER_NOTE
    : `${RADIOLOGY_CLOSING_STATEMENT} ${RADIOLOGY_CLOSING_FOOTER_NOTE}`;

  // X-4 — byte-identical to the server's draft watermark (reportPresentation.ts:
  // same class, same inline styling lifted from the server's print CSS), so every
  // consumer that recognizes the server's mark recognizes this one: the Word
  // export parser (P2-9) and the print path both read the class.
  const draftWatermarkHtml = opts.unsignedDraft
    ? `<div class="draft-watermark" aria-hidden="true" style="position:fixed;top:42%;left:0;right:0;text-align:center;transform:rotate(-28deg);font-size:64px;font-weight:900;color:rgba(30,64,175,0.12);letter-spacing:6px;z-index:9998;pointer-events:none;">DRAFT — NOT SIGNED</div>`
    : "";

  // What steps and what holds, and it is the server's own list rather than a new
  // one: measured 27 Nov on the letter-pad surface across the whole ±4 range, Font
  // lands on the BODY prose only — section headings (12 px), the study title
  // (16 px), the measurements table (11 px), the closing line (11 px), the
  // signature block (10 px) and the captions are flat. So here the four prose
  // sites above take `proseCss` and the 14 pt headings, the 16 pt study title, the
  // 11 pt closing line and the 13 pt signer line keep their size through the same
  // press. `margin:18px 0 0` on the signer is that same ruling: the measured
  // letter-pad signature block does not step, so neither does this one.
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:${proseCss};line-height:${lineHeightCss};color:#111;width:100%;margin:0 auto;">
    ${draftWatermarkHtml}
    ${provenanceLegend}
    ${headerHtml}
    <hr style="border:none;border-top:2.2px solid #000;border-bottom:0.9px solid #000;height:3.2px;margin:8px 0;" />
    <h2 style="text-align:center;text-decoration:underline;font-size:16pt;margin:10px 0;break-after:avoid-page;page-break-after:avoid;"><strong>${escHtml(opts.studyName)}</strong></h2>
    <h3 style="${hStyle(`${sp} 0 ${sp}`)}font-size:14pt;"><u>${fmtHeading("Technique", hc)}</u></h3>
    <p style="margin:0 0 ${sp};font-size:${proseCss};">${inlineEmphasisHtml(opts.technique, escHtml)}</p>
    ${opts.clinicalHistory ? `<h3 style="${hStyle(`${sp} 0 ${sp}`)}font-size:14pt;"><u>${fmtHeading("Clinical History", hc)}</u></h3><p style="margin:0 0 ${sp};font-size:${proseCss};">${inlineEmphasisHtml(opts.clinicalHistory, escHtml)}</p>` : ""}
    <hr style="border:none;border-top:2px solid #000;margin:8px 0;" />
    <h3 style="${hStyle(`${sp} 0 ${sp}`)}font-size:14pt;"><u>${fmtHeading("Findings / Observation", hc)}</u></h3>
    ${findingsHtml}
    ${imagesHtml}
    <h3 style="${hStyle(`${sp2} 0 ${sp}`)}font-size:14pt;"><u>${fmtHeading("Impression", hc)}</u></h3>
    ${impressionHtml}
    ${opts.recommendation?.trim() ? `<h3 style="${hStyle(`${sp2} 0 ${sp}`)}font-size:14pt;"><u>${fmtHeading("Recommendation", hc)}</u></h3>
    <p style="margin:0 0 ${sp};font-size:${proseCss};">${inlineEmphasisHtml(opts.recommendation.trim(), escHtml)}</p>` : ""}
    <hr style="border:none;border-top:1px solid #999;margin:${sp2} 0 4px;" />
    <p class="${RADIOLOGY_CLOSING_STATEMENT_CLASS}" style="font-size:11pt;color:#666;font-style:italic;margin:0;">${escHtml(closingFooterText)}</p>
    ${opts.signerLine ? `<p style="text-align:right;margin:18px 0 0;font-size:13pt;"><strong>${escHtml(opts.signerLine)}</strong></p>` : ""}
  </div>`.trim();
}

/** Friendlier toast copy for common Word/PDF export failures. */
export function formatReportExportError(err: unknown, kind: "Word" | "PDF"): string {
  const raw = err instanceof Error ? err.message : `Could not build the ${kind}`;
  if (/failed to fetch dynamically imported module|loading chunk|importing a module script failed/i.test(raw)) {
    return `${kind} export script could not load (stale page or tunnel error). Reload this page and try again.`;
  }
  if (/<!doctype|<html|cloudflare|tunnel error/i.test(raw)) {
    return "ERP server unreachable. Retry when the tunnel/NAS is up, or use LAN.";
  }
  return raw.length > 220 ? `${raw.slice(0, 220)}…` : raw;
}
