/**
 * Authoring aids for the protocol / study-tab text boxes.
 *
 * A protocol's "Normal paragraph" IS a report document — the `+ normals` button
 * inserts it straight into Findings, and every renderer already understands
 * `Sub-title:` on its own line (see `findingsDocument.ts`). Only the authoring
 * box treated it as a flat sentence: a 52 px slit that neither showed a complete
 * study's findings nor hinted that a sub-heading was available, so the one
 * formatting feature the report honours went unused.
 *
 * Nothing here invents a second formatting language. `insertSubTitleAt` produces
 * the convention the four output surfaces already parse, and the preview delegates
 * to `renderFindingsDocumentHtml` with the screen preview's own heading markup, so
 * what the author sees bold-and-underlined is what the report prints. The same is
 * now true of a word the author marks: `**acute**` and `__acute__` reach this
 * preview through the shared rule (`report-quality/src/text/inlineEmphasis.ts`) that
 * the print page, the PDF and the .docx sheet read, because the two buttons beside
 * the box write those marks and a preview that ignored them would teach the author
 * that the buttons do nothing.
 */
import { emphasisSpanAt } from "@workspace/report-quality";
import { renderFindingsDocumentHtml, escHtml } from "./radiologyReportPreviewHtml";

/** Placeholder heading the author overwrites, like a form's grey text. */
export const SUB_TITLE_LABEL = "Sub-title";

/**
 * Start a sub-heading at the caret, keeping every character already typed.
 *
 * A heading only exists when its colon ends the line, so the caret can sit in the
 * middle of a sentence and still get one: the sentence is closed off above the
 * heading and the remainder becomes its body rather than being deleted or joined
 * to the label.
 */
export function insertSubTitleAt(
  text: string,
  caret: number,
): { text: string; caret: number } {
  const raw = Math.max(0, Math.min(caret, text.length));
  // A caret left inside a marked word — which is exactly where the word's own key
  // parks it — must not split the pair, or both halves stop being emphasis and the
  // report prints the markers. Slide to the nearer edge of that run instead.
  const span = emphasisSpanAt(text, raw);
  const pos = span ? (raw - span.start <= span.end - raw ? span.start : span.end) : raw;
  const head = text.slice(0, pos);
  const tail = text.slice(pos);
  // Paragraph break first (headings are separated the way every preset writes
  // them), then the heading line itself with no blank between it and its body.
  let sep = "";
  if (head.length > 0 && !head.endsWith("\n\n")) sep = head.endsWith("\n") ? "\n" : "\n\n";
  const heading = `${SUB_TITLE_LABEL}:\n`;
  const merged = head + sep + heading + tail;
  return { text: merged, caret: (head + sep + heading).length };
}

/**
 * The author's preview of a findings-shaped paragraph.
 *
 * `renderHeading` copies the markup the live screen preview uses for a sub-heading
 * (`radiologyReportPreviewHtml.ts:357`) rather than a plausible-looking imitation,
 * because a preview that disagrees with the document is worse than no preview. The
 * label arrives case-normalised and unescaped, so `escHtml` stays here.
 */
export function protocolTextPreviewHtml(text: string): string {
  return renderFindingsDocumentHtml(text, {
    headingCase: "all_caps",
    margin: "0 0 4px",
    renderHeading: (label) =>
      `<p style="margin:8px 0 2px;"><u><strong>${escHtml(label)}</strong></u></p>`,
  });
}

/**
 * Heights for the protocol authoring boxes, in CSS pixels.
 *
 * `minPx` is what an empty box occupies; the box then grows with its content up to
 * `collapsedCapPx`, past which only Expand shows the rest — and Expand removes the
 * cap entirely, because the request was a box a complete study finding fits. The
 * collapsed cap is additionally clamped to the viewport (`innerHeight - 160`), so a
 * settings page stays scrollable on a laptop and never taller than the screen.
 */
export const PROTOCOL_BOX_SIZES = {
  checklist: { minPx: 168, collapsedCapPx: 420 },
  techniqueText: { minPx: 104, collapsedCapPx: 320 },
  normalText: { minPx: 400, collapsedCapPx: 560 },
  recommendationText: { minPx: 104, collapsedCapPx: 320 },
} as const;

export type ProtocolBoxField = keyof typeof PROTOCOL_BOX_SIZES;

/**
 * The pixel ceiling a box may reach in its current mode.
 *
 * Infinity while expanded is the whole point: the text is what the radiologist
 * has to read while writing the rest of the report, and a 2-line scroll window
 * made that impossible.
 */
export function boxCapPx(
  field: ProtocolBoxField,
  expanded: boolean,
  viewportHeightPx?: number,
): number {
  if (expanded) return Number.POSITIVE_INFINITY;
  const { minPx, collapsedCapPx } = PROTOCOL_BOX_SIZES[field];
  const onScreen = typeof viewportHeightPx === "number" ? Math.max(minPx, viewportHeightPx - 160) : collapsedCapPx;
  return Math.max(minPx, Math.min(collapsedCapPx, onScreen));
}

