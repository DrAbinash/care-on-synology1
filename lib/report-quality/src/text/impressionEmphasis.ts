// text/impressionEmphasis.ts — the one owner of "the impression prints bold".
//
// CARE's format has always said that the clinical bottom line is the impression:
// the `.impression` slot bolds its sentence (`reportPresentation.ts` writes
// `<strong>Impression: …</strong>` for the report types that use it). A RADIOLOGY
// report never fills that slot — its impression is a section inside the report
// BODY, because five writers compose that body and all of them head the section
// themselves (`storedReportBody.ts:1-15`). So the one document type whose printed
// convention is "the impression is bold" was the one type the rule did not reach:
// the owner measured it on an MRI — the PDF printed the impression in the same
// weight as the findings, and so did the Word copy.
//
// Bold is presentation, so it is added at the presentation layer and never to the
// stored clinical text. That keeps three things exactly as they are: the signed
// artifact's bytes and content hash, D6's stored-vs-rendered comparison (which
// runs on the body BEFORE this module sees it), and every quality rule that reads
// what the radiologist wrote.
//
// Two body shapes reach the renderer, and both are marked:
//   • HTML — the stored body from the workspace, command centre, USG companion,
//     reporting studio and the legacy builder (`<div class="section-heading">`
//     and bare `<h1>`-`<h6>`).
//   • plain text — the D4 render that `ff_radiology_structured_read` serves when
//     it is enabled (`IMPRESSION:` on its own line, printed by `.body`'s
//     `white-space: pre-wrap`). Marking only the first would make that flag flip
//     silently UNBOLD every structured report, which is a presentation change
//     hiding in a feature switch.

/** The element the marked section is wrapped in. CSS reads it; nothing else does. */
export const IMPRESSION_SECTION_CLASS = "impression-section";

/**
 * The labels whose content is the clinical bottom line. The same set the signing
 * door's section table maps to `impression`
 * (`artifacts/api-server/src/lib/signedReportContentGuard.ts:SECTION_LABELS`) and
 * the reporting client's reader maps to its impression box
 * (`artifacts/diagnostic-erp/src/lib/storedReportBody.ts:LABEL_TO_SECTION`), and
 * `impressionEmphasis.test.ts` fails if any of the three drifts — a label one of
 * them knows and the others do not is an impression that prints bold in one
 * document and plain in the next.
 */
const IMPRESSION_LABELS: readonly string[] = [
  "IMPRESSION",
  "IMPRESSIONS",
  "CONCLUSION",
  "CONCLUSIONS",
  "OPINION",
];

/** The other section labels, which CLOSE an impression section in a plain-text
 *  body. Deliberately the labels the producers write, not "any colon line":
 *  "L4-L5 level:" would otherwise end the section mid-findings. */
const OTHER_SECTION_LABELS: readonly string[] = [
  "CLINICAL HISTORY",
  "HISTORY",
  "CLINICAL INFORMATION",
  "CLINICAL INFO",
  "TECHNIQUE",
  "STUDY TECHNIQUE",
  "PROTOCOL",
  "FINDINGS",
  "FINDING",
  "RADIOLOGICAL FINDINGS",
  "OBSERVATIONS",
  "OBSERVATION",
  "RECOMMENDATION",
  "RECOMMENDATIONS",
  "ADVICE",
  "SUGGESTIONS",
];

/** Uppercase, single-spaced, trailing punctuation gone — so "Impression:",
 *  "IMPRESSION" and "Conclusion ." are one label. Trim happens BEFORE the
 *  punctuation strip: a heading's markup leaves a space after the colon
 *  (`<strong>Impression:</strong>` flattens to " Impression: "), and stripping
 *  the colon off an untrimmed string matches nothing. */
function normalizeLabel(raw: string): string {
  const flat = raw
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/[\u00A0\s]+/g, " ")
    .trim();
  return flat.replace(/[:.\u2013\u2014-]+$/g, "").trim().toUpperCase();
}

/** True when heading text names the impression section, as `IMPRESSION`,
 *  `Impression:` or `<u>Conclusion</u>`. Exported because the Word converter
 *  decides the same question from the heading TEXT it already parses, and must
 *  not answer it with a second vocabulary. */
export function isImpressionSectionHeading(headingText: string | null | undefined): boolean {
  const label = normalizeLabel(String(headingText ?? ""));
  return label !== "" && IMPRESSION_LABELS.includes(label);
}

/** One heading found in a body, with the span it occupies. */
interface HeadingSpan {
  start: number;
  isImpression: boolean;
}

/** The heading elements a stored body uses. Non-greedy to the element's own
 *  close tag: producers never nest a block inside a heading, and the
 *  `<div class="section-heading">` branch stops at the first `</div>` even when
 *  the heading carries inline markup (`<h3><u>IMPRESSION</u></h3>`). */
const HEADING_ELEMENT_RE =
  /<div\b[^>]*\bclass="[^"]*\bsection-heading\b[^"]*"[^>]*>([\s\S]*?)<\/div>|<(h[1-6])\b[^>]*>([\s\S]*?)<\/\2>/gi;

function headingElementSpans(body: string): HeadingSpan[] {
  const spans: HeadingSpan[] = [];
  let match: RegExpExecArray | null;
  HEADING_ELEMENT_RE.lastIndex = 0;
  while ((match = HEADING_ELEMENT_RE.exec(body)) !== null) {
    const inner = match[1] ?? match[3] ?? "";
    spans.push({ start: match.index, isImpression: isImpressionSectionHeading(inner) });
  }
  return spans;
}

/** A section label on its own line in a plain-text body, with optional `**`/`__`
 *  decoration — the shape the D4 renderer and the D1 spec pin (`IMPRESSION:`).
 *  Anchored to the whole line, so prose that merely opens with the word
 *  ("Impression of the left kidney is normal") is not a heading. */
function textHeadingSpans(body: string): HeadingSpan[] {
  const alternation = [...IMPRESSION_LABELS, ...OTHER_SECTION_LABELS]
    .map((label) => label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s+"))
    .join("|");
  const re = new RegExp(`^[ \\t]*(?:\\*\\*|__)?[ \\t]*(?:${alternation})[ \\t]*(?::|\\.)[ \\t]*(?:\\*\\*|__)?[ \\t]*$`, "gim");
  const spans: HeadingSpan[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(body)) !== null) {
    const label = normalizeLabel(match[0]);
    if (label) spans.push({ start: match.index, isImpression: IMPRESSION_LABELS.includes(label) });
  }
  return spans;
}

/**
 * Wrap every impression section — its heading through the next heading, or the
 * end of the body — in an element that carries the bold.
 *
 * Insertion only: nothing inside the section is rewritten, reworded or reordered,
 * so the marked body differs from the clinical text by two short spans of markup
 * per section. Sections cannot nest (one closes where the next heading opens), so
 * the ranges are disjoint by construction.
 *
 * A body with no impression heading comes back byte-identical.
 */
export function markImpressionSectionHtml(body: string | null | undefined): string {
  const text = String(body ?? "");
  if (!text.trim()) return text;

  // HTML headings first, and only if the body declares none do its lines get
  // read as headings — the same order the canal-table insert keeps
  // (`spineCanal.ts`): a composed body can mention "impression:" in prose, and
  // prose must not be treated as a section in a body that has real headings.
  const elementSpans = headingElementSpans(text);
  const spans = elementSpans.length > 0 ? elementSpans : textHeadingSpans(text);
  const starts = spans.filter((s) => s.isImpression).map((s) => s.start);
  if (starts.length === 0) return text;

  // The HTML body is a sequence of block elements, so its section is a block.
  // A plain-text body prints inside `.body { white-space: pre-wrap }`, where a
  // block element would end the line it sits on; `<strong>` bolds the same run
  // without touching a single line break.
  const open = elementSpans.length > 0
    ? `<div class="${IMPRESSION_SECTION_CLASS}">`
    : `<strong class="${IMPRESSION_SECTION_CLASS}">`;
  const close = elementSpans.length > 0 ? "</div>" : "</strong>";

  const out: string[] = [];
  let cursor = 0;
  for (const start of starts) {
    const boundary = spans.find((s) => s.start > start)?.start ?? text.length;
    // Close on the section's last character rather than on the whitespace that
    // separates it from the next heading: in a pre-wrap body that gap is a line
    // break, and it reads the same on either side of the bold.
    let end = boundary;
    while (end > start && /\s/.test(text[end - 1])) end -= 1;
    out.push(text.slice(cursor, start), open, text.slice(start, end), close, text.slice(end, boundary));
    cursor = boundary;
  }
  out.push(text.slice(cursor));
  return out.join("");
}

/** The rule that makes the mark mean bold. Exported with the mark so the element
 *  and the weight it exists to carry cannot drift apart. */
export const IMPRESSION_SECTION_CSS = `.${IMPRESSION_SECTION_CLASS} { font-weight: 700; }`;
