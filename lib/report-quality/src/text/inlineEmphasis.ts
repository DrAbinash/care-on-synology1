/**
 * The one owner of word-level emphasis in report text: `**word**` is bold and
 * `__word__` is underline.
 *
 * Both shapes were already recognised — but by three private copies of the same
 * regex (`reportPresentation.ts:70`, `radiologyReportPrintLiveMerge.ts:89`,
 * `reportPdfGenerator.ts:611`), and every one of them folded `__…__` into BOLD as
 * well as `**…**`. That is the common markdown convention, and it is the wrong one
 * for a report: a radiologist who wants a word underlined on paper has no way to
 * ask for it, because both keys type the same thing. `houseFormat.ts:14-16` already
 * recorded the duplication as a hazard; this is the merge it asked for.
 *
 * So the vocabulary is now two distinct marks, and one parse:
 *
 *   `**acute**` → bold        (unchanged — every surface already did this)
 *   `__acute__` → underline   (changed — it used to duplicate bold)
 *
 * Changing `__` matters for existing text, so it was measured rather than assumed:
 * no `__…__` run reaches a renderer anywhere — 0 hits in the composer's `.sql` seed
 * migrations, and every non-test occurrence in the repo's own source is a code
 * identifier (`__global__`, `__proto__`, `__all__`) or a comment, never a field
 * value — and the composer STRIPS both shapes from a
 * model draft before it can reach a report (`reportComposer/types.ts:EMPHASIS_RE`),
 * so no stored or model-authored text carries either mark in production. A radiologist
 * who typed `__…__` meaning bold gets an underline instead, which is the same
 * emphasis one way or the other and is now the whole point: underline became
 * reachable without any word, field or content hash changing.
 *
 * What lives here is the PARSE and the HTML writing of it, not the escaping. Each
 * surface escapes differently on purpose — the server's `escapeHtml` maps `'` to
 * `&#39;` and the browser's does not, and the signed artifact's bytes depend on that
 * — so the escaper is injected and this module stays a function of (text, escape).
 * The PDF and the Word sheet do not use `inlineEmphasisHtml` at all: they take the
 * segments and draw them in their own medium (`doc.line()`, a `TextRun`), which is
 * exactly why the segments are the exported unit.
 */

/** One run of text with the emphasis the author marked on it. */
export interface EmphasisSegment {
  text: string;
  bold: boolean;
  underline: boolean;
}

/** Exactly the two shapes every report surface has always recognised: a pair of
 *  asterisks or a pair of underscores, with at least one character between them and
 *  no repetition of the same marker inside. `*and*` and `2 * 3 mm` are a report's own
 *  asterisks, not emphasis, and stay text — see the pins in
 *  `reportPresentation.markdown.test.ts`. */
const EMPHASIS_RE = /\*\*([^*]+)\*\*|__([^_]+)__/g;

/** Split report text into runs, dropping the markers. Empty runs are not emitted:
 *  every consumer writes one node per segment, and an empty node is markup (or a
 *  text run) that carries nothing. */
export function parseInlineEmphasis(raw: string): EmphasisSegment[] {
  const text = String(raw ?? "");
  const segments: EmphasisSegment[] = [];
  const re = new RegExp(EMPHASIS_RE.source, "g");
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) {
      segments.push({ text: text.slice(last, match.index), bold: false, underline: false });
    }
    segments.push({
      text: match[1] ?? match[2] ?? "",
      bold: match[1] !== undefined,
      underline: match[2] !== undefined,
    });
    last = match.index + match[0].length;
  }
  if (last < text.length) {
    segments.push({ text: text.slice(last), bold: false, underline: false });
  }
  return segments.filter((s) => s.text.length > 0);
}

/** True when the text carries a marker, so a caller can skip a rebuild it knows
 *  will return what it was given. */
export function hasInlineEmphasis(raw: string): boolean {
  return new RegExp(EMPHASIS_RE.source, "g").test(String(raw ?? ""));
}

/**
 * The one marked run a caret sits inside, as offsets INCLUDING its markers, or null.
 *
 * Anything that inserts text at a caret has to ask this: a heading dropped between
 * `__` and its word leaves `__` on one side of the break and `__` on the other, and
 * neither is a mark any more — the signed report prints the underscores. The author
 * gets there without meaning to, because pressing a word's key leaves the caret
 * inside the pair it just wrote.
 */
export function emphasisSpanAt(raw: string, pos: number): { start: number; end: number } | null {
  const text = String(raw ?? "");
  const at = Math.max(0, Math.min(pos, text.length));
  const re = new RegExp(EMPHASIS_RE.source, "g");
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (start < at && at < end) return { start, end };
    if (start >= at) break;
  }
  return null;
}

/**
 * The emphasis as HTML: `<strong>` for bold, `<u>` for underline, and the two
 * nested when a run somehow carries both.
 *
 * `escape` is applied to each SEGMENT, never to the finished markup, so the only
 * tags this introduces are the two it writes itself. A surface that escapes before
 * it formats passes an identity function — which is what the server print page does,
 * and why folding stays after escaping there.
 */
export function inlineEmphasisHtml(
  raw: string,
  escape: (s: string) => string = (s) => s,
): string {
  return parseInlineEmphasis(raw)
    .map((seg) => {
      const inner = escape(seg.text);
      if (seg.bold) return seg.underline ? `<u><strong>${inner}</strong></u>` : `<strong>${inner}</strong>`;
      return seg.underline ? `<u>${inner}</u>` : inner;
    })
    .join("");
}

/** The marker a kind is written with. */
export const EMPHASIS_MARKER: Record<"bold" | "underline", string> = {
  bold: "**",
  underline: "__",
};

export type InlineEmphasisKind = keyof typeof EMPHASIS_MARKER;

/**
 * Wrap (or unwrap) the selection in a textarea with an emphasis marker.
 *
 * The marker is the whole difficulty for a radiologist: nobody remembers that a
 * double underscore means underline, and typing it blind means a report that prints
 * the underscore. So the authoring surface offers the two marks as buttons and this
 * is the rule behind them: wrap what is selected, and if that selection is already
 * wrapped, take the markers off again.
 *
 * With an empty selection the pair is inserted around the caret, which sits between
 * them for the word that is about to be typed — the same behaviour as the sub-title
 * aid beside it (`protocolAuthoring.ts:insertSubTitleAt`), and never a deletion: no
 * character the author wrote is ever dropped here.
 */
export function wrapInlineEmphasis(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  kind: InlineEmphasisKind,
): { text: string; selectionStart: number; selectionEnd: number } {
  const value = String(text ?? "");
  const marker = EMPHASIS_MARKER[kind];
  const start = Math.max(0, Math.min(selectionStart, value.length));
  const end = Math.max(start, Math.min(selectionEnd, value.length));
  const selected = value.slice(start, end);

  // Already wrapped exactly here → unwrap. Checked on the OUTER pair first, because
  // `**|**` (markers on both sides of an empty selection) is the state a second press
  // of the same button produces.
  const before = value.slice(Math.max(0, start - marker.length), start);
  const after = value.slice(end, end + marker.length);
  if (before === marker && after === marker) {
    return {
      text: value.slice(0, start - marker.length) + selected + value.slice(end + marker.length),
      selectionStart: start - marker.length,
      selectionEnd: end - marker.length,
    };
  }
  // Marked the OTHER way round already → swap the markers rather than nest them.
  // `**__word__**` parses as one bold run containing two literal underscores, which
  // is a report that prints the underscores, so a press of U on a bold word has to
  // mean "underlined instead of bold".
  const other = marker === EMPHASIS_MARKER.bold ? EMPHASIS_MARKER.underline : EMPHASIS_MARKER.bold;
  if (before === other && after === other) {
    return {
      text: value.slice(0, start - other.length) + marker + selected + marker + value.slice(end + other.length),
      selectionStart: start - other.length + marker.length,
      selectionEnd: start - other.length + marker.length + selected.length,
    };
  }
  if (selected.startsWith(marker) && selected.endsWith(marker) && selected.length > marker.length * 2) {
    const inner = selected.slice(marker.length, selected.length - marker.length);
    return {
      text: value.slice(0, start) + inner + value.slice(end),
      selectionStart: start,
      selectionEnd: start + inner.length,
    };
  }

  return {
    text: value.slice(0, start) + marker + selected + marker + value.slice(end),
    // An empty selection leaves the caret between the markers; a real one stays
    // selected, inside them.
    selectionStart: start + marker.length,
    selectionEnd: start + marker.length + selected.length,
  };
}
