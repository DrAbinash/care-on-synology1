/**
 * Instrumented jsPDF wrapper for testing.
 *
 * Records every text draw with the page it landed on and its mm coordinates, so
 * pagination assertions are made against the renderer's real output positions
 * rather than a parse of the PDF byte stream.
 */
import { jsPDF } from "jspdf";

export interface DrawnText {
  page: number;
  text: string;
  x: number;
  y: number;
  /**
   * The size handed to the most recent `setFontSize`, in the pt the caller
   * passed — not jsPDF's `getFontSize()`, which reports it back in the
   * document's own unit. A test that has to prove "the prose stepped and the
   * heading did not" needs the number the generator actually wrote.
   */
  fontSize: number;
}

/** One `doc.line()` — the only way a PDF test can see a rule, since an underline
 *  is drawn, not written, and so appears in no text draw at all. `width` is the
 *  line width in force when it was ruled, which is what separates a word's
 *  underline (hairline) from a section rule or a letter-pad divider. */
export interface DrawnRule {
  page: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  width: number;
}

export interface InstrumentedDoc {
  doc: jsPDF;
  drawnTexts: DrawnText[];
  drawnRules: DrawnRule[];
}

/**
 * jsPDF declares `text()` as one fixed-arity signature, so a forwarding wrapper
 * must spread a tuple rather than an untyped array — spreading `any[]` into it
 * is TS2556. Deriving the parameter list from jsPDF keeps every supported call
 * shape, including the ones jspdf-autotable draws table cells through.
 */
type TextCall = Parameters<jsPDF["text"]>;
type LineCall = Parameters<jsPDF["line"]>;
type SizeCall = Parameters<jsPDF["setFontSize"]>;

export function createInstrumentedPdf(
  ...args: ConstructorParameters<typeof jsPDF>
): InstrumentedDoc {
  const doc = new jsPDF(...args);
  const drawnTexts: DrawnText[] = [];
  const drawnRules: DrawnRule[] = [];
  const originalText = doc.text.bind(doc);
  const originalLine = doc.line.bind(doc);
  const originalLineWidth = doc.setLineWidth.bind(doc);
  const originalFontSize = doc.setFontSize.bind(doc);
  // jsPDF's own default, in the millimetres every test in this repo renders with.
  let lineWidth = 0.2000249987493747;
  // jsPDF's own default point size.
  let fontSize = 16;

  doc.setFontSize = (...call: SizeCall): jsPDF => {
    fontSize = call[0];
    return originalFontSize(...call);
  };

  doc.setLineWidth = (w: number): jsPDF => {
    lineWidth = w;
    return originalLineWidth(w);
  };

  doc.line = (...call: LineCall): jsPDF => {
    const [x1, y1, x2, y2] = call;
    drawnRules.push({
      page: doc.getCurrentPageInfo().pageNumber,
      x1, y1, x2, y2,
      width: lineWidth,
    });
    return originalLine(...call);
  };

  doc.text = (...call: TextCall): jsPDF => {
    const [content, x, y] = call;
    drawnTexts.push({
      // getCurrentPageInfo, not getNumberOfPages: the generator walks back over
      // earlier pages with setPage() to stamp the footer and watermark, and
      // those draws would otherwise all be blamed on the last page.
      page: doc.getCurrentPageInfo().pageNumber,
      text: typeof content === "string" ? content : content.join("\n"),
      x,
      y,
      fontSize,
    });
    return originalText(...call);
  };

  return { doc, drawnTexts, drawnRules };
}

/** All text drawn on one page, in draw order. */
export function getTextOnPage(
  { drawnTexts }: Pick<InstrumentedDoc, "drawnTexts">,
  pageNum: number,
): DrawnText[] {
  return drawnTexts.filter((t) => t.page === pageNum);
}

/**
 * Every drawn string, in draw order, as one searchable blob. Prose is drawn
 * word-by-word, so whitespace runs are collapsed — otherwise a phrase spread
 * across several draws can never be matched.
 */
export function getAllText({ drawnTexts }: Pick<InstrumentedDoc, "drawnTexts">): string {
  return drawnTexts
    .map((t) => t.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

export interface DrawnLine {
  page: number;
  y: number;
  text: string;
}

/**
 * The draw stream grouped back into the LINES a reader sees.
 *
 * Emphasised prose is emitted word by word (`drawInlineMarkdown`), so `drawnTexts`
 * alone can never answer "what does this line say" — and a test that joins every
 * draw instead loses where one line ended and the next began, which is the whole
 * content of a pagination or wrapped-impression assertion. Consecutive draws on the
 * same page at the same baseline are therefore stitched in draw order, inter-word
 * space draws included, and each line's whitespace collapsed the same way
 * `getAllText` collapses the stream.
 */
export function getDrawnLines(
  { drawnTexts }: Pick<InstrumentedDoc, "drawnTexts">,
): DrawnLine[] {
  const lines: DrawnLine[] = [];
  for (const t of drawnTexts) {
    const last = lines[lines.length - 1];
    if (last && last.page === t.page && Math.abs(last.y - t.y) < 0.005) last.text += t.text;
    else lines.push({ page: t.page, y: t.y, text: t.text });
  }
  return lines
    .map((l) => ({ ...l, text: l.text.replace(/\s+/g, " ").trim() }))
    .filter((l) => l.text !== "");
}
