/**
 * One mark, five printed surfaces — the parity test.
 *
 * `**word**` and `__word__` are typed into one Findings box and consumed by five
 * writers: the server print page (`api-server/src/lib/reportPresentation.ts`),
 * the live print body, the on-screen preview, the jsPDF generator and the .docx
 * exporter. Before this round each held its own copy of the rule, which is how
 * they came to disagree: the screen escaped the asterisks the page bolded, the
 * PDF drew `**` inside the impression it numbered, and every one of them folded
 * `__word__` into BOLD, so an underline existed on paper and nowhere else.
 *
 * The rule now has one owner (`@workspace/report-quality/src/text/inlineEmphasis.ts`)
 * and these tests are the coupling that keeps it that way: they read the SAME
 * marked sentence through all five doors and compare what each one ends up
 * drawing. An assertion against one renderer would pass while the other four
 * drifted, which is exactly the state this file exists to prevent.
 *
 * Synthetic content only — no real patient, referrer or radiologist.
 */
import { describe, expect, it } from "vitest";
import {
  escapeHtml,
  inlineEmphasisHtml,
} from "../../../api-server/src/lib/reportPresentation";
import { buildPreviewHtml } from "./radiologyReportPreviewHtml";
import { formatPrintBodyHtml } from "./radiologyReportPrintLiveMerge";
import { parseInlineHtml } from "./radiologyReportWordExport";
import { parseInlineMarkdown } from "./reportPdfGenerator";

/** Both marks in one sentence, so a surface that honours one and drops the other
 *  cannot pass by accident. */
const MARKED_FINDINGS = "Broad-based disc bulge at **L4-L5** with __central__ canal stenosis.";
const MARKED_IMPRESSION = "Disc bulge at **L4-L5** causing __early__ thecal sac indentation.";

type Run = { text: string; bold: boolean; underline: boolean };

/** Collapse an emphasis run list to what a reader sees: the words, and which of
 *  them are bold or underlined. Adjacent runs sharing both flags are merged, so a
 *  renderer that splits a plain span in two is not reported as different. */
function runs(list: readonly Run[]): Run[] {
  const out: Run[] = [];
  for (const r of list) {
    if (r.text === "") continue;
    const prev = out[out.length - 1];
    if (prev && prev.bold === r.bold && prev.underline === r.underline) prev.text += r.text;
    else out.push({ ...r });
  }
  return out;
}

/** Read HTML emphasis the way the .docx converter does, so every HTML surface is
 *  compared with the same instrument rather than with a hand-written matcher. */
function htmlRuns(html: string): Run[] {
  return runs(
    parseInlineHtml(html).map((s) => ({
      text: s.text,
      bold: Boolean(s.bold),
      underline: Boolean(s.underline),
    })),
  );
}

/** Strip the marks without rendering, to name what each surface must NOT print. */
function withoutMarkers(text: string): string {
  return text.replaceAll("**", "").replaceAll("__", "");
}

describe("every renderer reads the word-level marks the same way", () => {
  it("the server print page and the live print body carry the same runs", () => {
    const server = htmlRuns(inlineEmphasisHtml(MARKED_FINDINGS, escapeHtml));
    const print = htmlRuns(formatPrintBodyHtml(MARKED_FINDINGS));
    expect(server).toEqual([
      { text: "Broad-based disc bulge at ", bold: false, underline: false },
      { text: "L4-L5", bold: true, underline: false },
      { text: " with ", bold: false, underline: false },
      { text: "central", bold: false, underline: true },
      { text: " canal stenosis.", bold: false, underline: false },
    ]);
    expect(print).toEqual(server);
  });

  it("the PDF generator's runs match the page's, word for word and flag for flag", () => {
    const pdf = runs(
      parseInlineMarkdown(MARKED_FINDINGS).map((s) => ({
        text: s.text,
        bold: s.bold,
        underline: s.underline,
      })),
    );
    expect(pdf).toEqual(htmlRuns(formatPrintBodyHtml(MARKED_FINDINGS)));
  });

  it("the .docx converter turns the printed body's marks into bold and underline runs", () => {
    const word = htmlRuns(formatPrintBodyHtml(MARKED_FINDINGS));
    expect(word.map((r) => r.text).join("")).toBe(withoutMarkers(MARKED_FINDINGS));
    expect(word.filter((r) => r.bold).map((r) => r.text)).toEqual(["L4-L5"]);
    expect(word.filter((r) => r.underline).map((r) => r.text)).toEqual(["central"]);
  });

  it("the screen preview agrees with the print page it is meant to mirror", () => {
    const preview = buildPreviewHtml({
      patientName: "SYN CASE 01",
      age: "41 Y",
      sex: "M",
      accessionNumber: "SYNACC-01",
      referringDoctor: "Dr Synthetic",
      studyDate: "20261120",
      studyName: "MRI LUMBAR SPINE",
      technique: "Sagittal T1W, T2W and STIR.",
      clinicalHistory: "Low backache with left leg pain.",
      findingsMap: {},
      rawFindings: MARKED_FINDINGS,
      useStructured: false,
      impression: [MARKED_IMPRESSION],
      recommendation: "",
      imageRefs: [],
      headingCase: "all_caps",
      impressionStyle: "numbered",
    });
    // Findings and the numbered impression both carry the marks through.
    expect(preview).toContain("<strong>L4-L5</strong>");
    expect(preview).toContain("<u>central</u>");
    expect(preview).toContain("<u>early</u>");
    // The page's own CSS may contain a `__`; a marked WORD may not still be wearing
    // its markers, which is what a referrer would see as `**L4-L5**`.
    expect(preview).not.toMatch(/[*_]{2}[A-Za-z0-9]|[A-Za-z0-9][*_]{2}/);
  });

  it("no surface prints the markers it was given", () => {
    const surfaces: Record<string, string> = {
      serverPrintPage: inlineEmphasisHtml(MARKED_FINDINGS, escapeHtml),
      livePrintBody: formatPrintBodyHtml(MARKED_FINDINGS),
    };
    for (const [name, html] of Object.entries(surfaces)) {
      expect(htmlRuns(html).map((r) => r.text).join(""), name).toBe(
        withoutMarkers(MARKED_FINDINGS),
      );
      expect(html, name).not.toMatch(/\*\*|__/);
    }
    const pdfText = parseInlineMarkdown(MARKED_IMPRESSION).map((s) => s.text).join("");
    expect(pdfText).toBe(withoutMarkers(MARKED_IMPRESSION));
  });
});

describe("the marks stay independent of the weight the report already chose", () => {
  it("an underlined word inside a whole-bold impression stays underlined", () => {
    // The impression prints bold as a section (`impressionBold`), so a mark inside
    // it must add its own emphasis rather than be swallowed by the section bold.
    const boldLine = parseInlineMarkdown(MARKED_IMPRESSION, true);
    expect(runs(boldLine.map((s) => ({ text: s.text, bold: s.bold, underline: s.underline }))))
      .toEqual([
        // `runs()` coalesces neighbours of equal weight, so this is the sentence as
        // drawn: one bold span, then the one word that is bold AND underlined.
        { text: "Disc bulge at L4-L5 causing ", bold: true, underline: false },
        { text: "early", bold: true, underline: true },
        { text: " thecal sac indentation.", bold: true, underline: false },
      ]);
  });

  it("an empty mark is left as the author typed it rather than inventing emphasis", () => {
    // `****` and `____` are what a stray keystroke produces. `EMPHASIS_RE` needs
    // content between the markers, so the characters reach the page like any other
    // text a radiologist typed — and every surface agrees that far.
    const STRAY = "Disc bulge at L4-L5****";
    expect(inlineEmphasisHtml(STRAY, escapeHtml)).toBe(STRAY);
    expect(formatPrintBodyHtml(STRAY)).toBe(STRAY);
    expect(parseInlineMarkdown(STRAY)).toEqual([
      { text: STRAY, bold: false, underline: false },
    ]);
  });
});
