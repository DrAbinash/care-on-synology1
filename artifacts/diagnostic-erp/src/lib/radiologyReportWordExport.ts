/**
 * radiologyReportWordExport.ts — export the in-app radiology draft to .docx.
 *
 * The clinic does not generate radiology reports from this app — reports are
 * composed in Word and exported to PDF/DOCX outside it. Verified: every
 * finalize in RadiologyReportingWorkspace runs the "LEGACY path" (its own UI
 * says so — no ff_radiology_* structured-report flag is ever enabled in any
 * seed). (GET /api/patient-reports/:id/pdf used to send Content-Type:
 * text/html instead of a real PDF — fixed since; it now renders via headless
 * Chromium the same way this file exports to Word.)
 *
 * This does not try to make the in-app builder trustworthy as a FINAL output.
 * It converts the same HTML the workspace already renders in its own Preview
 * pane (buildPreviewHtml() → previewHtml, RadiologyReportingWorkspace.tsx)
 * into a downloadable Word document, so a radiologist can start from what
 * they already typed in the structured UI instead of retyping patient/study/
 * findings/impression from scratch — then finish and sign in Word as they
 * already do today. It is a starting point, not a signed artifact; nothing
 * here touches patient_reports or any signature/delivery flow.
 *
 * buildPreviewHtml's output is a KNOWN, closed vocabulary — this app
 * generates every byte of it, no user-supplied markup ever reaches here:
 * <h2>, <h3><u>…</u></h3>, <p>, <hr>, <ul>/<ol><li>, and inline
 * <strong>/<em>/<br/>. This is a purpose-built converter for exactly that
 * shape, not a general HTML-to-docx tool — it will not attempt to handle
 * arbitrary HTML from anywhere else in the app.
 *
 * parseReportHtmlToBlocks() is the exception: it is also the reader used by
 * storedReportBody.ts to recover sections from a SIGNED patient_reports.body,
 * which five different writers produce in five different shapes. It therefore
 * accepts bare <h1>/<h3>/<h4>/<h5>/<h6> as well. Anything it does not
 * recognise is ignored rather than guessed at.
 */
import { isImpressionSectionHeading } from "@workspace/report-quality";
import { wordBodySizeHp, wordGapTwips, wordSectionGapTwips, WORD_BODY_SIZE_HP } from "./reportPrintFormat";

export interface InlineSegment {
  text: string;
  bold?: boolean;
  italic?: boolean;
  /** P2 — `__word__` in a report field reaches the sheet as an UNDERLINE, which is
   *  what the shared mark means (`report-quality/src/text/inlineEmphasis.ts`). Only
   *  the print surfaces had the rule before, and all three folded both marks into
   *  bold, so an underline existed on the page and not in the file. */
  underline?: boolean;
  isBreak?: boolean;
}

const ENTITY_MAP: Record<string, string> = {
  "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&nbsp;": " ",
  "&apos;": "'", "&#39;": "'",
};

function decodeEntities(s: string): string {
  return s.replace(/&(?:amp|lt|gt|quot|nbsp|apos|#39);/g, (m) => ENTITY_MAP[m] ?? m);
}

function stripTags(s: string): string {
  return s.replace(/<[^>]+>/g, "");
}

/**
 * Tokenizes one block's inner HTML into an ordered list of inline segments,
 * honoring <strong>, <em>, <u> and <br/>. buildPreviewHtml never nests these more
 * than one level deep (never <strong><em>…</em></strong>) — this does not
 * attempt to support deeper nesting than that.
 *
 * Opening tags allow attributes (`[^>]*`) — buildPreviewHtml's own empty-
 * findings placeholder is `<em style='color:#aaa;'>No findings entered.</em>`,
 * an attributed <em>. A bare-tag-only pattern would leave that whole opening
 * tag as literal, uninterpreted TEXT — every draft exported before findings
 * are filled in (the single most common moment to export) would show a raw
 * `<em style='color:#aaa;'>` tag to the reader instead of italic text.
 *
 * Any OTHER tag in the run is stripped to its text after the split, because the
 * print renderer styles table cells with markup this converter does not
 * interpret (`<span class="flag flag-high">HIGH</span>` on an abnormal lab
 * result). Dropping the span keeps the word that matters and keeps the raw tag
 * out of the sheet the referrer reads; escaped text (`&lt;`) is decoded only
 * after the strip, so a genuine "<" in prose survives.
 */
export function parseInlineHtml(html: string): InlineSegment[] {
  const segments: InlineSegment[] = [];
  const parts = html.split(/(<br\s*\/?>|<strong[^>]*>|<\/strong>|<em[^>]*>|<\/em>|<u[^>]*>|<\/u>)/i);
  let bold = false;
  let italic = false;
  let underline = false;
  for (const part of parts) {
    if (part === "") continue;
    if (/^<br\s*\/?>$/i.test(part)) { segments.push({ text: "", isBreak: true }); continue; }
    if (/^<strong[^>]*>$/i.test(part)) { bold = true; continue; }
    if (/^<\/strong>$/i.test(part)) { bold = false; continue; }
    if (/^<em[^>]*>$/i.test(part)) { italic = true; continue; }
    if (/^<\/em>$/i.test(part)) { italic = false; continue; }
    if (/^<u[^>]*>$/i.test(part)) { underline = true; continue; }
    if (/^<\/u>$/i.test(part)) { underline = false; continue; }
    const text = decodeEntities(stripTags(part));
    if (text.length === 0) continue;
    segments.push({
      text,
      bold: bold || undefined,
      italic: italic || undefined,
      underline: underline || undefined,
    });
  }
  return segments;
}

/**
 * A banner the print document raises about itself: a critical value, a broken
 * amendment chain, a superseded version, a documented reporting region narrower
 * than the booked examination. Each is one `<div>` the server styles as a boxed
 * warning, and every one of them changes how the words below it are to be read —
 * so all of them have to reach the sheet the referrer keeps, not only the PDF.
 */
export type WordCalloutTone = "critical" | "warning" | "note";

/** One row of a content table. `header` is true when the row was drawn from
 *  `<th>` cells, which is how the spinal canal level headings are told apart
 *  from the measurements underneath them. */
export interface WordTableRow {
  cells: InlineSegment[][];
  header: boolean;
}

export type ReportBlock =
  | { type: "heading1"; text: string }
  | { type: "heading2"; text: string }
  | { type: "divider" }
  /** `signatureLine` marks a line of the signature slot — `signame`, `sigmeta`,
   *  `sigwhen`, `signot` — as the server rendered it. The letter-pad prints that
   *  slot as one tight right-aligned column under the signer's mark, so the Word
   *  copy puts it in the same column instead of scattering the name to the left
   *  margin. */
  | { type: "paragraph"; segments: InlineSegment[]; signatureLine?: boolean; closingStatement?: boolean }
  | { type: "list"; ordered: boolean; items: InlineSegment[][] }
  | { type: "callout"; tone: WordCalloutTone; segments: InlineSegment[] }
  | { type: "table"; rows: WordTableRow[] }
  /** P2-9 — the signer's actual signature image, lifted from the print HTML's
   *  `sigimg` div as a decodable data URL. Dropped (never guessed at) when the
   *  pixels are not a png/jpeg data URL. */
  | { type: "signatureImage"; src: string; mime: "jpg" | "png" }
  /** P2-9 — the server's draft watermark, so a draft's Word copy cannot pass as
   *  the final document (the PDF and the print page both carry it). */
  | { type: "watermark"; text: string };

/** One key image for the Word rail: pixels as a data URL, plus the
 *  radiologist's own caption. An empty `src` is a picture whose pixels could
 *  not be read — it still takes its place, in words, exactly as the PDF rail
 *  and the print renderer treat it. */
export interface WordKeyImageInput {
  src: string;
  caption?: string | null;
  /** E-16 — the stored attachment's own identity, so an unreadable cell can
   *  name WHICH attachment is missing — the same fields the PDF's integrity
   *  line carries. Optional: callers without identity still get the plain
   *  placeholder. */
  attachmentId?: number | null;
  sopInstanceUid?: string | null;
}

/** What the docx builder can actually draw: a typed ImageRun, or an honest
 *  placeholder. Anything that is not a decodable png/jpeg data URL (remote
 *  URLs, unknown mimes, empty pixels) is an unreadable — the builder never
 *  guesses a type for bytes it cannot vouch for. */
export type WordKeyImageSpec =
  | { kind: "image"; src: string; mime: "jpg" | "png"; caption: string }
  | { kind: "unreadable"; caption: string; identity: string };

export function parseWordKeyImages(keyImages: WordKeyImageInput[]): WordKeyImageSpec[] {
  return keyImages.map((k) => {
    const caption = (k.caption ?? "").trim();
    const src = (k.src ?? "").trim();
    // E-16 — the identity line an unreadable cell prints: the same fields the
    // PDF's integrity line carries (attachment row id + SOP UID), so a failed
    // cell names WHICH attachment is missing on every surface.
    const identityParts: string[] = [];
    if (k.attachmentId != null) identityParts.push(`attachment ${k.attachmentId}`);
    if (k.sopInstanceUid) identityParts.push(`SOP ${k.sopInstanceUid}`);
    const identity = identityParts.join(", ");
    const m = /^data:image\/(jpeg|png);base64,/i.exec(src);
    if (m) {
      return { kind: "image", src, mime: m[1].toLowerCase() === "png" ? "png" : "jpg", caption };
    }
    return { kind: "unreadable", caption, identity };
  });
}

/**
 * Removes the client preview's text-only KEY IMAGES stand-in (the heading and
 * the list immediately after it) — the explicit keyImages param supplies the
 * real pictures, and a textual "Image 1 (KEY): …" list beside the images
 * themselves is a second, poorer copy of the same section. Blocks around the
 * stand-in are untouched, and a KEY IMAGES heading with no list still drops
 * (the heading alone says nothing the images do not).
 */
export function dropKeyImagesTextBlocks(blocks: ReportBlock[]): ReportBlock[] {
  const out: ReportBlock[] = [];
  let skippingList = false;
  for (const b of blocks) {
    if (b.type === "heading2" && b.text.trim().toUpperCase() === "KEY IMAGES") {
      skippingList = true;
      continue;
    }
    if (skippingList && b.type === "list") {
      skippingList = false;
      continue;
    }
    skippingList = false;
    out.push(b);
  }
  return out;
}

/**
 * The five banner classes the report renderer emits, and how loud each one is.
 * A closed vocabulary, for the same reason as the signature tokens in the parser
 * below: exact class tokens are recognised and everything else is ignored, so an
 * unrelated `<div class="…">` cannot be turned into a warning box by accident.
 * `parseReportHtmlToBlocks`'s banner branch lists these same tokens — a class
 * added here without adding it there produces no box at all, which
 * `radiologyReportWordExport.banners.test.ts` proves case by case.
 */
const CALLOUT_CLASS_TONES: Record<string, WordCalloutTone> = {
  "critical": "critical",
  "superseded-banner": "critical",
  "version-warning": "warning",
  "amended-banner": "warning",
  "reporting-scope-note": "note",
};

/**
 * How each banner reads in Word — the print document's own ink, so a critical
 * value is as loud on the sheet as it is on the page. The SENTENCE is the
 * server's, unchanged: only the emphasis is chosen here.
 */
const CALLOUT_INK: Record<WordCalloutTone, { bold?: boolean; color: string }> = {
  critical: { bold: true, color: "B91C1C" },
  warning: { bold: true, color: "92400E" },
  note: { color: "1F2937" },
};

/**
 * `<table>` markup the letter-pad itself draws: the sheet wrapper, the
 * NAME/AGE/SEX identity grid, the patient block, and the client preview's
 * canonical identity header (`demography-header`, drawn by
 * `buildDemographyHeaderHtml` for the screen and for a draft's print HTML).
 * These are page furniture and the Word exporter draws its own header, so parsing
 * one as report content would print the demography twice. Every other table in the
 * document is clinical: the spinal canal AP table (`spinalCanalApTable.ts` — an
 * inline-styled `<table>` with no class at all), the lab `params` table, the client
 * preview's `findings-table`, and the measurement table the report generator draws.
 */
const LETTERPAD_TABLE_CLASSES = new Set([
  "letterpad-sheet",
  "letterpad-demo",
  "patient-table",
  "demography-header",
]);

/** True when the `<table>` open tag's own class list names letter-pad furniture.
 *  Tested token by token against the class attribute, so `class="x-letterpad-sheet"`
 *  is not mistaken for the sheet wrapper. */
function isLetterpadTable(openTagAttrs: string): boolean {
  const cls = /class=(["'])([^"']*)\1/i.exec(openTagAttrs)?.[2];
  if (!cls) return false;
  return cls.split(/\s+/).some((token) => LETTERPAD_TABLE_CLASSES.has(token));
}

/** Index just past the `</table>` that closes the table whose inner HTML starts at
 *  `from`, or -1 when the document is unbalanced. `<table` and `</table>` are
 *  counted so a clinical table nested inside the letter-pad sheet wrapper
 *  resolves to its OWN close tag instead of running on to the wrapper's. */
function findTableEnd(html: string, from: number): number {
  const scan = /<table\b[^>]*>|<\/table>/gi;
  scan.lastIndex = from;
  let depth = 1;
  let m: RegExpExecArray | null;
  while ((m = scan.exec(html)) !== null) {
    if (/^<table\b/i.test(m[0])) depth += 1;
    else {
      depth -= 1;
      if (depth === 0) return scan.lastIndex;
    }
  }
  return -1;
}

/** The cells of one table, in document order, with markup interpreted the way a
 *  paragraph's is — so a `<strong>` result value stays bold and a `<br/>` inside
 *  a cell stays a line break instead of disappearing. */
function parseTableRows(inner: string): WordTableRow[] {
  const rows: WordTableRow[] = [];
  for (const tr of inner.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells: InlineSegment[][] = [];
    let header = false;
    for (const tc of String(tr[1] ?? "").matchAll(/<t([hd])\b[^>]*>([\s\S]*?)<\/t\1>/gi)) {
      if (tc[1]!.toLowerCase() === "h") header = true;
      cells.push(parseInlineHtml(tc[2] ?? ""));
    }
    if (cells.length > 0) rows.push({ cells, header });
  }
  return rows;
}

/**
 * Splits preview/print HTML into an ordered list of blocks. Matches recognized
 * tags and the server renderer's exact signature class tokens in document order.
 * Signature fields are text only, including the server's unsigned marker;
 * no configured signer identity is supplied by this converter.
 *
 * The generic <h1>/<h3>…<h6> alternative sits AFTER the <h3><u> one so
 * buildPreviewHtml's underlined headings keep parsing as heading2 exactly as
 * before. It exists because stored patient_reports bodies come from five
 * different writers, and three of them (command centre, USG companion,
 * reporting studio) use bare <h3>/<h4> headings that this parser used to skip
 * — dropping those sections from Word export and from anything else that reads
 * a signed body back.
 *
 * The banner and table branches are the two shapes this converter used to drop
 * silently. Both are the server's own markup (`reportPresentation.ts` boxes a
 * critical value in <div class="critical"> and a documented reporting region in
 * <div class="reporting-scope-note">; the spinal canal measurements arrive as a
 * <table>), and both carry numbers or warnings a referrer acts on, so the Word
 * copy of a signed report disagreed with the same report's PDF. A `<table>` the
 * letter-pad draws for itself is walked through, not parsed as content, so the
 * report inside it still lands in document order.
 */
export function parseReportHtmlToBlocks(html: string): ReportBlock[] {
  const blocks: ReportBlock[] = [];
  const blockRe =
    /<div[^>]*class="[^"]*study-title-bar[^"]*"[^>]*>([\s\S]*?)<\/div>|<div[^>]*class="[^"]*section-heading[^"]*"[^>]*>([\s\S]*?)<\/div>|<h2[^>]*>([\s\S]*?)<\/h2>|<h3[^>]*><u>([\s\S]*?)<\/u><\/h3>|<h([13456])[^>]*>([\s\S]*?)<\/h[13456]>|<hr[^>]*\/?>|<ul[^>]*>([\s\S]*?)<\/ul>|<ol[^>]*>([\s\S]*?)<\/ol>|<p[^>]*>([\s\S]*?)<\/p>|<div\b[^>]*\sclass=(?<sigQuote>["'])(?:[^"']*\s)?(?:signame|sigmeta|sigwhen|signot)(?:\s[^"']*)?\k<sigQuote>[^>]*>(?<signature>[\s\S]*?)<\/div>|<div\b[^>]*\bclass=(?<sigImgQuote>["'])[^"']*\bsigimg\b[^"']*\k<sigImgQuote>[^>]*>(?<sigImg>[\s\S]*?)<\/div>|<div\b[^>]*\bclass=(?<wmQuote>["'])[^"']*\bdraft-watermark\b[^"']*\k<wmQuote>[^>]*>(?<watermark>[\s\S]*?)<\/div>|<div\b[^>]*\bclass=(?<csQuote>["'])[^"']*\bclosing-statement\b[^"']*\k<csQuote>[^>]*>(?<closing>[\s\S]*?)<\/div>|<div\b[^>]*\bclass=(?<coQuote>["'])(?:[^"']*\s)?(?<calloutClass>critical|superseded-banner|version-warning|amended-banner|reporting-scope-note)(?:\s[^"']*)?\k<coQuote>[^>]*>(?<callout>[\s\S]*?)<\/div>|<table\b(?<tableOpen>[^>]*)>/gi;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(html)) !== null) {
    const [full, titleBar, sectionH, h2, h3, hLevel, hGeneric, ul, ol, p] = m;
    if (m.groups?.signature !== undefined) {
      const text = decodeEntities(stripTags(m.groups.signature.replace(/<br\s*\/?>/gi, "\n"))).trim();
      // Every line of this alternation is the signature SLOT — the name, the
      // qualification, the registration number, the timestamp, or the absence
      // of all of them. The letter-pad prints that slot as one tight
      // right-aligned column under the mark, and Word has to print the same
      // column or the name lands at the left margin while the sign sits at
      // the right, which reads as two unrelated things.
      if (text) blocks.push({ type: "paragraph", segments: [{ text }], signatureLine: true });
      continue;
    }
    // P2-9 — the signer's hand-signature pixels. The server renders them as
    // <div class="sigimg"><img src="data:image/(png|jpeg);base64,…"/></div>;
    // anything that is not a decodable png/jpeg data URL is dropped, never
    // guessed at — the name and registration lines below the image still land.
    if (m.groups?.sigImg !== undefined) {
      const src = /<img\b[^>]*\bsrc=(["'])(.*?)\1/i.exec(m.groups.sigImg)?.[2]?.trim() ?? "";
      const mimeM = /^data:image\/(jpeg|png);base64,/i.exec(src);
      if (src && mimeM) {
        blocks.push({ type: "signatureImage", src, mime: mimeM[1].toLowerCase() === "png" ? "png" : "jpg" });
      }
      continue;
    }
    // P2-9 — the draft watermark rides the Word copy too: the print page and
    // the PDF both carry it, and a draft's .docx that prints clean is a draft
    // that can pass as final.
    if (m.groups?.watermark !== undefined) {
      const text = decodeEntities(stripTags(m.groups.watermark)).trim();
      if (text) blocks.push({ type: "watermark", text });
      continue;
    }
    if (m.groups?.closing !== undefined) {
      const text = decodeEntities(stripTags(m.groups.closing)).trim();
      // Marked as the closing statement, not as prose: the page keeps that line
      // at its own pinned size and gap through the whole ± range, so the sheet
      // has to know which of its paragraphs are body rhythm and which are not.
      if (text) blocks.push({ type: "paragraph", segments: [{ text, italic: true }], closingStatement: true });
      continue;
    }
    if (m.groups?.callout !== undefined) {
      const tone = CALLOUT_CLASS_TONES[m.groups.calloutClass!];
      const segments = parseInlineHtml(m.groups.callout);
      if (tone && segments.some((s) => s.text.trim() !== "")) {
        blocks.push({ type: "callout", tone, segments });
      }
      continue;
    }
    if (m.groups?.tableOpen !== undefined) {
      // The open tag has been consumed; the table's own markup starts here.
      if (isLetterpadTable(m.groups.tableOpen)) continue;
      const start = blockRe.lastIndex;
      const close = findTableEnd(html, start);
      const stop = close < 0 ? html.length : close;
      blockRe.lastIndex = stop;
      const rows = parseTableRows(html.slice(start, stop));
      if (rows.length > 0) blocks.push({ type: "table", rows });
      continue;
    }
    if (titleBar !== undefined) { blocks.push({ type: "heading1", text: decodeEntities(stripTags(titleBar)) }); continue; }
    if (sectionH !== undefined) { blocks.push({ type: "heading2", text: decodeEntities(stripTags(sectionH)) }); continue; }
    if (h2 !== undefined) { blocks.push({ type: "heading1", text: decodeEntities(stripTags(h2)) }); continue; }
    if (h3 !== undefined) { blocks.push({ type: "heading2", text: decodeEntities(stripTags(h3)) }); continue; }
    if (hGeneric !== undefined) {
      blocks.push({
        type: hLevel === "1" ? "heading1" : "heading2",
        text: decodeEntities(stripTags(hGeneric)),
      });
      continue;
    }
    if (ul !== undefined || ol !== undefined) {
      const listInner = ul ?? ol;
      const items = [...listInner.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)].map((li) => parseInlineHtml(li[1]));
      blocks.push({ type: "list", ordered: ol !== undefined, items });
      continue;
    }
    if (p !== undefined) { blocks.push({ type: "paragraph", segments: parseInlineHtml(p) }); continue; }
    if (full.toLowerCase().startsWith("<hr")) { blocks.push({ type: "divider" }); continue; }
  }
  return blocks;
}

const DEMOGRAPHY_LINE_RE = /^(NAME:|AGE\/SEX:|REFD\.?\s*BY:|REF\.?\s*BY:|DATE:|UHID[:\s]|ACCESSION[:\s]|ACC[:\s])/i;

function paragraphLooksLikeDemography(block: ReportBlock): boolean {
  if (block.type !== "paragraph") return false;
  const text = block.segments.map((s) => s.text).join("").trim();
  return DEMOGRAPHY_LINE_RE.test(text);
}

/**
 * The identity the artifact itself prints, read back out of its HTML.
 *
 * `paragraphLooksLikeDemography` drops those lines from the Word BODY because the
 * exporter draws its own header — and that header was then built from whatever the
 * patients master says *now*, so the Word copy of a signed report could name a
 * different patient than the same report's own PDF. Measured on the rig: PDF
 * `NAME: SYNACCEPT ACASE16` against Word `NAME: SYNACCEPT ACASE32`, same UHID, same
 * accession. For a signed export the record's own lines are the authority, so they
 * are parsed here rather than discarded.
 *
 * Only the CARE letter-pad form is recognised, because that is what the clinic's
 * signed reports print. A template whose block is built from keyed rows yields
 * nothing at all, and the caller then keeps the values it already had — no
 * invented fallback, and no blank header.
 */
export function demographyFromPrintHtml(html: string): Partial<WordLetterheadOpts> {
  const text = String(html ?? "").replace(/<[^>]*>/g, "\n");
  const line = (re: RegExp): string | undefined => {
    const value = text.match(re)?.[1]?.trim();
    return value ? value : undefined;
  };
  const ageSex = line(/^AGE\/SEX:\s*(.+)$/im);
  const [age, sex] = ageSex ? ageSex.split(/\s*\/\s*/) : [];
  return {
    patientName: line(/^NAME:\s*(.+)$/im),
    age,
    sex,
    referringDoctor: line(/^REF(?:D)?\.?\s*BY:\s*(.+)$/im),
    studyDate: line(/^DATE:\s*(.+)$/im),
    uhid: line(/^UHID[:\s]+(.+)$/im),
    accessionNumber: line(/^ACC(?:ESSION)?[:\s]+(.+)$/im),
    // P1-1/P2-5 — the letterpad identity row the server now prints, read back
    // so a signed report's Word header carries the record's own STUDY/DOB the
    // way it already carries its NAME/UHID.
    studyDescription: line(/^STUDY:\s*(.+)$/im),
    dateOfBirth: line(/^DOB:\s*(.+)$/im),
  };
}

export type WordLetterheadOpts = {
  patientName?: string;
  age?: string;
  sex?: string;
  referringDoctor?: string;
  studyDate?: string;
  /**
   * The two identifiers that make the sheet traceable: the hospital's own UHID
   * and the PACS accession number. A Word copy of a report that names neither
   * cannot be tied back to the examination it describes — which is what the
   * printed page and the PDF both carry (`reportPdfGenerator.ts:1102`).
   */
  uhid?: string;
  accessionNumber?: string;
  /** P1-1/P2-5 — the effective study description (a demography-card correction
   *  wins); drawn in the demography table's STUDY | DOB row, matching the print
   *  page and the PDF. */
  studyDescription?: string;
  /** P1-1/P2-5 — the patient's date of birth (a correction wins), right cell of
   *  the demography table's STUDY | DOB row. */
  dateOfBirth?: string;
  chrome?: import("./careLetterpadChrome").CareLetterpadChrome;
  /**
   * Which sheet this .docx is printed on.
   *
   * True (the clinic's default): omit the embedded CARE letterhead and leave the
   * ~42 mm under the top margin EMPTY, because the pre-printed physical letter-pad
   * carries the logo and centre name there already. Demography still appears, in
   * the body rather than in a page header.
   *
   * False: plain blank paper, so the .docx prints the letterhead itself — logo,
   * centre name, address, phone, e-mail and the services footer — the way the PDF
   * door draws it.
   *
   * The workspace passes the per-browser paper switch
   * (`readWordPaper() === "pad"`), NOT the clinic's Header ON/OFF switch: that
   * switch drives the PDF and screen doors, which are printed on plain paper, and
   * tying Word to it is what once landed a second CARE logo half an inch below the
   * pad's own. Owner ruling 2026-11-22.
   */
  physicalLetterpad?: boolean;
  /**
   * The size the radiologist stepped the preview to and approved this report at —
   * the same pair the print/PDF URLs carry, and carried HERE because the .docx is
   * assembled from parsed blocks, so the stylesheet that already sized the page this
   * file was built from is not what sizes the file. Absent or both-zero leaves every
   * size and gap exactly as it was. See `wordBodySizeHp` for the arithmetic.
   */
  format?: import("./reportPrintFormat").PrintFormatAdjustment | null;
  /**
   * The report's key images — the SAME merged picture set the PDF door draws
   * (frozen pixels keep their slots, uncovered refs fetched live; a signed
   * study carries its frozen artifact pictures only). The HTML layer cannot
   * carry them: the server-layout rail is a <figure> shape this parser
   * deliberately does not interpret, and the client fallback renders a
   * text-only stand-in list. Without this param the Word document carries no
   * images at all — which was the defect.
   */
  keyImages?: WordKeyImageInput[];
};

function dataUrlToBytes(dataUrl: string): Uint8Array {
  const b64 = dataUrl.split(",")[1] ?? "";
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** The largest port a single key image may occupy, in CSS px (the docx
 *  transformation is in px at 96 dpi — content width is ~6.5 in).
 *  P2-9 — 480, not 320: at 320px a 512×512 DICOM capture printed barely half
 *  the size the PDF rail gives it, and the Word copy was the poor cousin of
 *  every other surface. 480px ≈ 5 in, still inside the 6.5 in text column.
 *  It is a cap only: keyImageGrid() below shrinks it whenever the count needs
 *  more than one picture across the page. */
const WORD_IMAGE_MAX_PX = 480;

/** The Word sheet the key-image grid is laid out on: A4 with the export's own
 *  margins leaves a ~6.5 in text column (624 CSS px at 96 dpi) and roughly
 *  9.1 in of body below a one-line heading (870 px). */
const WORD_TEXT_COLUMN_PX = 624;
const WORD_GRID_PAGE_HEIGHT_PX = 870;
/** One caption line under a picture, and the cell's own left/right margins. */
const WORD_GRID_CAPTION_PX = 34;
const WORD_GRID_CELL_GAP_PX = 12;

/** Key-image ports sized by count. The print door does exactly this in its side
 *  rail (`--ki-size` per `data-image-count`); Word has no rail, so the same rule
 *  is applied across the full column instead. One picture keeps the old 480 px;
 *  N share the width and the page, which is the difference between four selected
 *  images filling one page and spilling across three. */
function keyImageGrid(count: number): { columns: number; sizePx: number; columnWidthPx: number } {
  const columns = count <= 1 ? 1 : count <= 4 ? 2 : 3;
  const rows = Math.ceil(count / columns);
  const columnWidthPx = Math.floor(WORD_TEXT_COLUMN_PX / columns);
  const widthBudget = columnWidthPx - 2 * WORD_GRID_CELL_GAP_PX;
  const heightBudget = Math.floor((WORD_GRID_PAGE_HEIGHT_PX - rows * WORD_GRID_CAPTION_PX) / rows);
  const sizePx = Math.max(96, Math.min(WORD_IMAGE_MAX_PX, widthBudget, heightBudget));
  return { columns, sizePx, columnWidthPx };
}

/** The signer's mark, in the print page's box: `.sigbox .sigimg img` is
 *  `max-width: 180px; max-height: 50px; object-fit: contain`
 *  (reportPresentation.ts). One box for both doors, so a signature cannot be
 *  5 cm on paper and 1.5 cm in the file emailed to the referrer. */
const WORD_SIGNATURE_MAX_PX = { width: 180, height: 50 };

/** Contain, with no upscaling: the image keeps its own aspect ratio and never
 *  exceeds either edge of the box. A size probe that failed (0×0) draws the box
 *  itself, which is the largest honest guess. */
function fitIntoBox(
  naturalWidth: number,
  naturalHeight: number,
  box: { width: number; height: number },
): { width: number; height: number } {
  if (!naturalWidth || !naturalHeight) return { width: box.width, height: box.height };
  const scale = Math.min(1, box.width / naturalWidth, box.height / naturalHeight);
  return {
    width: Math.max(1, Math.round(naturalWidth * scale)),
    height: Math.max(1, Math.round(naturalHeight * scale)),
  };
}

/** Read a data URL's intrinsic size (browser only) — the aspect ratio must
 *  come from the pixels themselves, not a guessed constant. */
function probeImageSize(src: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const el = new Image();
    el.onload = () => resolve({ width: el.naturalWidth || 0, height: el.naturalHeight || 0 });
    el.onerror = () => resolve({ width: 0, height: 0 });
    el.src = src;
  });
}

function formatWordAgeSex(age?: string, sex?: string): string {
  const a = (age || "").trim();
  const s = (sex || "").trim().toUpperCase();
  if (a && s) return `${a} / ${s}`;
  return a || s;
}

/** A safe, short filename component — same intent as uploads.ts's sanitiser
 *  on the server side, kept local since this runs in the browser. */
export function safeFileNamePart(raw: string): string {
  const clean = raw.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "");
  return clean.length > 0 ? clean.slice(0, 80) : "report";
}

/**
 * The downloaded file's name, carrying which sheet it is for.
 *
 * The pad copy — the daily case — keeps the plain name. The blank-paper copy is
 * marked, because both variants of one study can sit in the same Downloads
 * folder minutes apart, and a file that cannot be told from its twin gets
 * printed on the wrong sheet: the pad's own letterhead with a second CARE logo
 * under it, or a plain sheet with nothing at the top at all.
 */
export function wordFileBaseName(baseName: string, physicalLetterpad: boolean): string {
  return physicalLetterpad ? baseName : `${baseName}_blank-paper`;
}

/**
 * Builds a downloadable .docx from preview/print HTML. The CARE letterhead and
 * the NAME/AGE/SEX demography are drawn either into the page header (plain
 * paper, the same chrome as the PDF) or left out of the header and put in the
 * body, which is what the pre-printed pad needs — see `physicalLetterpad`.
 */
export async function exportRadiologyReportToWord(
  html: string,
  fileBaseName: string,
  letterhead?: WordLetterheadOpts,
): Promise<void> {
  let Document: typeof import("docx").Document;
  let Packer: typeof import("docx").Packer;
  let Paragraph: typeof import("docx").Paragraph;
  let TextRun: typeof import("docx").TextRun;
  let AlignmentType: typeof import("docx").AlignmentType;
  let BorderStyle: typeof import("docx").BorderStyle;
  let Header: typeof import("docx").Header;
  let Footer: typeof import("docx").Footer;
  let Table: typeof import("docx").Table;
  let TableRow: typeof import("docx").TableRow;
  let TableCell: typeof import("docx").TableCell;
  let WidthType: typeof import("docx").WidthType;
  let ImageRun: typeof import("docx").ImageRun;
  let convertMillimetersToTwip: typeof import("docx").convertMillimetersToTwip;
  let PageNumber: typeof import("docx").PageNumber;
  let saveAs: typeof import("file-saver").saveAs;
  try {
    ({
      Document, Packer, Paragraph, TextRun, AlignmentType, BorderStyle,
      Header, Footer, Table, TableRow, TableCell, WidthType, ImageRun,
      convertMillimetersToTwip, PageNumber,
    } = await import("docx"));
    ({ saveAs } = await import("file-saver"));
  } catch {
    throw new Error(
      "Could not load the Word export module (page is stale or the ERP tunnel returned an error page). Reload this page and try again.",
    );
  }

  const { CARE_LETTERHEAD_LOGO_DATA_URL, CARE_LETTERHEAD_LOGO_SIZE } = await import("./careLetterheadLogo");
  const { resolveCareLetterpadChrome, parseMeasurementMm, parseMeasurementPt } = await import("./careLetterpadChrome");
  const chrome = resolveCareLetterpadChrome(letterhead?.chrome);
  const logoMm = parseMeasurementMm(chrome.logoHeight) ?? 22;
  const logoHeightPx = Math.round(logoMm * 96 / 25.4);
  const logoWidthPx = Math.round(logoHeightPx * (CARE_LETTERHEAD_LOGO_SIZE.width / CARE_LETTERHEAD_LOGO_SIZE.height));
  const addrHalfPt = Math.round((parseMeasurementPt(chrome.addressFontSize) ?? 7.2) * 2);
  const keyImageSpecs = parseWordKeyImages(letterhead?.keyImages ?? []);
  const parsedBlocks = parseReportHtmlToBlocks(html).filter((b) => !paragraphLooksLikeDemography(b));
  // Real images replace the fallback preview's text-only stand-in list.
  const blocks = keyImageSpecs.length > 0 ? dropKeyImagesTextBlocks(parsedBlocks) : parsedBlocks;
  const children: Array<InstanceType<typeof Paragraph> | InstanceType<typeof Table>> = [];

  // The size and gaps the radiologist approved this report at. Both return the
  // base unchanged when no step was taken, so the sheet a nobody-resized report
  // gets is the same file as before. Which constructs step and which hold is the
  // Chromium inventory recorded in `reportPrintFormat`: the body prose and list
  // items take both, `.section-heading` takes the gap only, and the study title,
  // the banner callouts, the measurements table, the closing line and the
  // signature slot hold both — because the page holds them too.
  const bodyHp = wordBodySizeHp(letterhead?.format);
  const gap = (baseTwips: number) => wordGapTwips(baseTwips, letterhead?.format);
  const sectionGap = (baseTwips: number) => wordSectionGapTwips(baseTwips, letterhead?.format);

  const runsFor = (
    segments: InlineSegment[],
    size = bodyHp,
    emphasis?: { bold?: boolean; color?: string },
  ) =>
    segments.map((s) =>
      s.isBreak
        ? new TextRun({ text: "", break: 1 })
        : new TextRun({
            text: s.text,
            bold: emphasis?.bold || s.bold,
            italics: s.italic,
            // `__word__` — the sheet's only non-heading underline. `{}` is the docx
            // idiom for a single rule, as the section headings below use.
            underline: s.underline ? {} : undefined,
            color: emphasis?.color,
            size,
          }),
    );

  let inImpressionSection = false;
  for (const block of blocks) {
    // CARE's format prints the impression bold — it is the clinical bottom line,
    // and the owner measured the sheet disagreeing with the page on exactly this.
    // The PDF gets it from the marked section element (`impressionEmphasis.ts`);
    // the Word door is fed EITHER the server's print HTML or this app's own
    // preview HTML, and only the first carries the mark, so the sheet decides it
    // from the heading text instead — from the same shared vocabulary, so the two
    // doors cannot answer the question differently.
    if (block.type === "heading1" || block.type === "heading2") {
      inImpressionSection = isImpressionSectionHeading(block.text);
    }
    // The impression is body; the signature slot after it is not. Without this,
    // a report that closes on IMPRESSION prints the signer's name bold, because
    // the section rule is still the one the last heading set.
    if (block.type === "signatureImage" || (block.type === "paragraph" && block.signatureLine)) {
      inImpressionSection = false;
    }
    if (block.type === "heading1") {
      // The study title's own gap stays put: measured on the page,
      // `.study-title-bar` has `margin-bottom: 0` at every step setting, so the
      // space under it is padding, not rhythm. Only `.section-heading` (heading2
      // below) takes the step.
      children.push(new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 200, after: 120 },
        children: [new TextRun({ text: block.text, bold: true, size: 28, underline: {} })],
      }));
    } else if (block.type === "heading2") {
      children.push(new Paragraph({
        spacing: { before: 200, after: gap(80) },
        children: [new TextRun({ text: block.text, bold: true, size: 26, underline: {} })],
      }));
    } else if (block.type === "divider") {
      children.push(new Paragraph({
        border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: "000000" } },
        spacing: { after: 80 },
        children: [],
      }));
    } else if (block.type === "watermark") {
      // P2-9 — the draft watermark, as loud as .docx allows without a text
      // frame: a centered 32pt bold band where the parser met it (the server
      // renders it at the very top of the body). The sentence is the server's.
      children.push(new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 240, after: 240 },
        children: [new TextRun({ text: block.text, bold: true, size: 64, color: "6B7280" })],
      }));
    } else if (block.type === "signatureImage") {
      // P2-9 — the signer's hand-signature, in the print page's box and no
      // bigger. `.sigbox .sigimg img` caps it at 180×50 CSS px with
      // `object-fit: contain`, so Word has to use that same box: at the old
      // 220 px max-dimension cap a 228×206 capture printed ≈5.8×5.2 cm here
      // while the very same report printed ≈1.5×1.3 cm on paper.
      const natural = await probeImageSize(block.src);
      const box = fitIntoBox(natural.width, natural.height, WORD_SIGNATURE_MAX_PX);
      children.push(new Paragraph({
        alignment: AlignmentType.RIGHT,
        spacing: { after: 20 },
        children: [new ImageRun({
          type: block.mime,
          data: dataUrlToBytes(block.src),
          transformation: box,
        })],
      }));
    } else if (block.type === "paragraph") {
      // The slot's lines stand under the mark in the same right-hand column the
      // letter-pad uses, and tight against each other (`.sigmeta { margin: 0 }`).
      // The closing statement is pinned too, and for a different reason: on the
      // page `.closing-statement` measures 11px / 12px at EVERY step setting,
      // because it sits outside `.body` — so the steppers must leave it alone
      // here as well, or the sheet's last line grows while the paper's does not.
      const pinned = block.signatureLine || block.closingStatement;
      children.push(new Paragraph({
        alignment: block.signatureLine ? AlignmentType.RIGHT : undefined,
        spacing: { after: block.signatureLine ? 20 : pinned ? 120 : gap(120) },
        children: runsFor(block.segments, pinned ? WORD_BODY_SIZE_HP : bodyHp, inImpressionSection ? { bold: true } : undefined),
      }));
    } else if (block.type === "list") {
      block.items.forEach((item, i) => {
        const runs = block.ordered
          ? [new TextRun({ text: `${i + 1}. `, size: bodyHp, bold: inImpressionSection || undefined }), ...runsFor(item, bodyHp, inImpressionSection ? { bold: true } : undefined)]
          : runsFor(item, bodyHp, inImpressionSection ? { bold: true } : undefined);
        children.push(new Paragraph({
          bullet: block.ordered ? undefined : { level: 0 },
          spacing: { after: gap(60) },
          children: runs,
        }));
      });
    } else if (block.type === "callout") {
      // A boxed paragraph, in the same ink the print page uses. Nothing here
      // rewords the banner: the server's sentence is the warning.
      // Neither step reaches it, measured: the banners the parser meets are the
      // template's, rendered ABOVE the content area, where `.critical` holds 13px
      // / 12px and `.reporting-scope-note` 10.5px / 8px flat across the whole
      // range. The same classes inside the body column would step, and do not
      // occur here — the server puts its warnings outside, not in the prose.
      const ink = CALLOUT_INK[block.tone];
      const edge = { style: BorderStyle.SINGLE, size: 8, color: ink.color, space: 3 };
      children.push(new Paragraph({
        spacing: { before: 160, after: 160 },
        border: { top: edge, bottom: edge, left: edge, right: edge },
        children: runsFor(block.segments, 22, ink),
      }));
    } else if (block.type === "table") {
      // The measurements themselves: canal AP diameters per level, lab
      // parameters with their units and reference ranges. Values in the wrong
      // order are worse than no values, so rows and cells keep document order.
      const edge = { style: BorderStyle.SINGLE, size: 4, color: "000000" };
      children.push(new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        borders: {
          top: edge, bottom: edge, left: edge, right: edge,
          insideHorizontal: edge, insideVertical: edge,
        },
        rows: block.rows.map((row) => new TableRow({
          tableHeader: row.header,
          children: row.cells.map((cell) => new TableCell({
            children: [new Paragraph({
              spacing: { after: 0 },
              children: runsFor(cell, 20, row.header ? { bold: true } : undefined),
            })],
          })),
        })),
      }));
    }
  }

  // ── The key images ──
  // The PDF door draws this same merged set in the side rail. Word has no rail,
  // so the set goes under the report in a borderless grid whose ports are sized
  // by count, starting on its own page: four selected captures then fill one
  // page instead of being split two-and-two across sheets, which is what the
  // owner measured and asked to stop. Pixels where they arrived, words where
  // they did not, and every caption under its own picture.
  if (keyImageSpecs.length > 0) {
    const grid = keyImageGrid(keyImageSpecs.length);
    children.push(new Paragraph({
      pageBreakBefore: true,
      spacing: { before: sectionGap(0), after: gap(80) },
      children: [new TextRun({ text: "KEY IMAGES", bold: true, size: 26, underline: {} })],
    }));
    const none = { style: BorderStyle.NONE, size: 0, color: "FFFFFF" };
    const cellMargins = { top: 40, bottom: 40, left: 60, right: 60 };
    const gridRows: InstanceType<typeof TableRow>[] = [];
    for (let start = 0; start < keyImageSpecs.length; start += grid.columns) {
      const cells: InstanceType<typeof TableCell>[] = [];
      for (const img of keyImageSpecs.slice(start, start + grid.columns)) {
        const cellChildren: InstanceType<typeof Paragraph>[] = [];
        if (img.kind === "image") {
          const natural = await probeImageSize(img.src);
          const box = fitIntoBox(natural.width, natural.height, { width: grid.sizePx, height: grid.sizePx });
          cellChildren.push(new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { after: img.caption ? 20 : 0 },
            children: [new ImageRun({
              type: img.mime,
              data: dataUrlToBytes(img.src),
              transformation: box,
            })],
          }));
        } else {
          cellChildren.push(new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { after: img.caption ? 20 : 0 },
            // E-16 — name WHICH attachment could not be read, the same way the
            // PDF's integrity line does: a failed cell that names nothing cannot
            // be found in the PACS or the report's own attachment list.
            children: [new TextRun({ text: `IMAGE COULD NOT BE READ${img.identity ? ` — ${img.identity}` : ""}`, bold: true, size: 20, color: "B91C1C" })],
          }));
        }
        if (img.caption) {
          cellChildren.push(new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { after: 0 },
            children: [new TextRun({ text: img.caption, italics: true, size: 18 })],
          }));
        }
        cells.push(new TableCell({ margins: cellMargins, children: cellChildren }));
      }
      // The last row is short whenever the count is odd; an empty cell keeps the
      // pictures above it in their columns instead of re-flowing the row.
      while (cells.length < grid.columns) {
        cells.push(new TableCell({ margins: cellMargins, children: [new Paragraph({ children: [] })] }));
      }
      gridRows.push(new TableRow({ cantSplit: true, children: cells }));
    }
    children.push(new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      columnWidths: Array.from({ length: grid.columns }, () => grid.columnWidthPx),
      borders: {
        top: none, bottom: none, left: none, right: none,
        insideHorizontal: none, insideVertical: none,
      },
      rows: gridRows,
    }));
  }

  const noBorder = {
    top: { style: BorderStyle.NONE, size: 0, color: "FFFFFF" },
    bottom: { style: BorderStyle.NONE, size: 0, color: "FFFFFF" },
    left: { style: BorderStyle.NONE, size: 0, color: "FFFFFF" },
    right: { style: BorderStyle.NONE, size: 0, color: "FFFFFF" },
  };
  const name = (letterhead?.patientName || "").trim().toUpperCase();
  const ageSex = formatWordAgeSex(letterhead?.age, letterhead?.sex).toUpperCase();
  const refBy = (letterhead?.referringDoctor || "").trim().toUpperCase();
  const dateStr = (letterhead?.studyDate || "").trim();
  const uhid = (letterhead?.uhid || "").trim();
  const accession = (letterhead?.accessionNumber || "").trim();
  // P1-1/P2-5 — the letterpad identity row the print page and the PDF now
  // draw: the effective study description and the date of birth. Row only
  // when at least one has a value (identityCell refuses bare labels).
  const studyDesc = (letterhead?.studyDescription || "").trim();
  const dob = (letterhead?.dateOfBirth || "").trim();
  const physicalLetterpad = letterhead?.physicalLetterpad !== false;
  // Clinic Word workflow: leave ~42mm for pre-printed letter-pad and use
  // readable body type (12pt). Embedded CARE chrome is only for digital Header ON.

  const identityCell = (label: string, value: string, width: number) => new TableCell({
    borders: noBorder,
    width: { size: width, type: WidthType.DXA },
    children: [new Paragraph({
      // An identifier the record does not have prints as nothing, never as a bare
      // label: the print path already refuses "UHID:" over an empty value.
      children: value
        ? [
          new TextRun({ text: `${label} `, bold: true, size: 22 }),
          new TextRun({ text: value.toUpperCase(), size: 22 }),
        ]
        : [],
    })],
  });

  const demographyTable = new Table({
    width: { size: 9360, type: WidthType.DXA },
    rows: [
      new TableRow({
        children: [
          new TableCell({
            borders: noBorder,
            width: { size: 5400, type: WidthType.DXA },
            children: [new Paragraph({ children: [
              new TextRun({ text: "NAME: ", bold: true, size: 22 }),
              new TextRun({ text: name, size: 22 }),
            ] })],
          }),
          new TableCell({
            borders: noBorder,
            width: { size: 3960, type: WidthType.DXA },
            children: [new Paragraph({ children: [
              new TextRun({ text: "AGE/SEX: ", bold: true, size: 22 }),
              new TextRun({ text: ageSex, size: 22 }),
            ] })],
          }),
        ],
      }),
      new TableRow({
        children: [
          new TableCell({
            borders: noBorder,
            width: { size: 5400, type: WidthType.DXA },
            children: [new Paragraph({ children: [
              new TextRun({ text: "REFD. BY: ", bold: true, size: 22 }),
              new TextRun({ text: refBy, size: 22 }),
            ] })],
          }),
          new TableCell({
            borders: noBorder,
            width: { size: 3960, type: WidthType.DXA },
            children: [new Paragraph({ children: [
              new TextRun({ text: "DATE: ", bold: true, size: 22 }),
              new TextRun({ text: dateStr, size: 22 }),
            ] })],
          }),
        ],
      }),
      // UHID left, ACCESSION right — the same row the PDF draws
      // (`reportPdfGenerator.ts:1102-1120`). A label with nothing after it is
      // printed as nothing: the print path already refuses "UHID:" over an empty
      // value, and a referrer reading one would think the record has none.
      new TableRow({
        children: [
          identityCell("UHID:", uhid, 5400),
          identityCell("ACCESSION:", accession, 3960),
        ],
      }),
      // P1-1/P2-5 — STUDY left, DOB right: the same row the server letterpad
      // and the PDF patient box draw, so one report cannot carry two different
      // identity blocks on two surfaces.
      ...(studyDesc || dob ? [new TableRow({
        children: [
          identityCell("STUDY:", studyDesc, 5400),
          identityCell("DOB:", dob, 3960),
        ],
      })] : []),
    ],
  });

  const headerChildren: Array<InstanceType<typeof Paragraph> | InstanceType<typeof Table>> = [
    new Table({
      width: { size: 9360, type: WidthType.DXA },
      rows: [
        new TableRow({
          children: [
            new TableCell({
              borders: noBorder,
              width: { size: 4800, type: WidthType.DXA },
              children: [new Paragraph({
                spacing: { after: 0 },
                children: [
                  new ImageRun({
                    type: "png",
                    data: dataUrlToBytes(CARE_LETTERHEAD_LOGO_DATA_URL),
                    transformation: { width: logoWidthPx, height: logoHeightPx },
                  }),
                ],
              })],
            }),
            new TableCell({
              borders: noBorder,
              width: { size: 4560, type: WidthType.DXA },
              children: [
                new Paragraph({
                  alignment: AlignmentType.RIGHT,
                  spacing: { after: 0 },
                  children: [new TextRun({
                    text: chrome.addressLine1,
                    size: addrHalfPt,
                    font: "Helvetica",
                  })],
                }),
                new Paragraph({
                  alignment: AlignmentType.RIGHT,
                  spacing: { after: 0 },
                  children: [new TextRun({ text: chrome.addressLine2, size: addrHalfPt, font: "Helvetica" })],
                }),
                new Paragraph({
                  alignment: AlignmentType.RIGHT,
                  spacing: { after: 0 },
                  children: [new TextRun({ text: `Phone: ${chrome.phones}`, size: addrHalfPt, font: "Helvetica" })],
                }),
                new Paragraph({
                  alignment: AlignmentType.RIGHT,
                  spacing: { after: 0 },
                  children: [new TextRun({ text: `Email: ${chrome.email}`, size: addrHalfPt, font: "Helvetica" })],
                }),
                new Paragraph({
                  alignment: AlignmentType.RIGHT,
                  spacing: { after: 80 },
                  children: [new TextRun({ text: chrome.website, size: addrHalfPt, font: "Helvetica" })],
                }),
              ],
            }),
          ],
        }),
      ],
    }),
    demographyTable,
  ];

  const bodyChildren: Array<InstanceType<typeof Paragraph> | InstanceType<typeof Table>> = physicalLetterpad
    ? [
        new Paragraph({ spacing: { after: 120 }, children: [] }),
        demographyTable,
        new Paragraph({
          border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: "000000" } },
          spacing: { after: 160 },
          children: [],
        }),
        ...children,
      ]
    : [...children];

  const doc = new Document({
    sections: [{
      properties: physicalLetterpad
        ? {
            page: {
              margin: {
                top: convertMillimetersToTwip(42),
                right: convertMillimetersToTwip(18),
                bottom: convertMillimetersToTwip(18),
                left: convertMillimetersToTwip(18),
              },
            },
          }
        : {},
      ...(physicalLetterpad
        ? {}
        : { headers: { default: new Header({ children: headerChildren }) }}),
      ...(physicalLetterpad
        ? {}
        : {
            footers: {
              default: new Footer({
                children: [
                  new Paragraph({
                    alignment: AlignmentType.CENTER,
                    children: [new TextRun({
                      text: chrome.servicesRow1,
                      size: 12,
                      bold: true,
                      color: "0F2D6E",
                    })],
                  }),
                  new Paragraph({
                    alignment: AlignmentType.CENTER,
                    spacing: { after: 60 },
                    children: [new TextRun({
                      text: chrome.servicesRow2,
                      size: 12,
                      bold: true,
                      color: "0F2D6E",
                    })],
                  }),
                  new Paragraph({
                    alignment: AlignmentType.CENTER,
                    children: [new TextRun({
                      text: chrome.disclaimer,
                      size: 12,
                      italics: true,
                    })],
                  }),
                  // E-11 — page numbers, so multi-page Word copies paginate like
                  // the PDF's optional "Page i of N" instead of ending unnumbered.
                  new Paragraph({
                    alignment: AlignmentType.CENTER,
                    children: [new TextRun({
                      size: 12,
                      children: ["Page ", PageNumber.CURRENT, " of ", PageNumber.TOTAL_PAGES],
                    })],
                  }),
                ],
              }),
            },
          }),
      children: bodyChildren,
    }],
  });
  const blob = await Packer.toBlob(doc);
  saveAs(blob, `${wordFileBaseName(fileBaseName, physicalLetterpad)}.docx`);
}
