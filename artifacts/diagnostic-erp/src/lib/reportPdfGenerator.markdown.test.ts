import { describe, expect, it } from "vitest";
import {
  DEFAULT_PRINT_SETTINGS,
  generateReportPDF,
  normalizeReportPlainText,
  parseInlineMarkdown,
} from "./reportPdfGenerator";
import { createInstrumentedPdf, getDrawnLines, type InstrumentedDoc } from "./testSupport/instrumentedPdf";

describe("normalizeReportPlainText", () => {
  it("maps unicode slash lookalikes to ASCII /", () => {
    expect(normalizeReportPlainText("s\u2215o")).toBe("s/o");
    expect(normalizeReportPlainText("s\u2044o")).toBe("s/o");
    expect(normalizeReportPlainText("s\uFF0Fo")).toBe("s/o");
  });

  it("preserves existing ASCII s/o", () => {
    expect(normalizeReportPlainText("s/o disc bulge")).toBe("s/o disc bulge");
  });
});

describe("parseInlineMarkdown — the PDF half of the abnormal colour", () => {
  it("draws a plain line in regular weight", () => {
    expect(parseInlineMarkdown("Normal lumbar lordosis.")).toEqual([
      { text: "Normal lumbar lordosis.", bold: false, underline: false },
    ]);
  });

  it("draws a whole abnormal line bold", () => {
    expect(parseInlineMarkdown("Mild canal stenosis L4-L5.", true)).toEqual([
      { text: "Mild canal stenosis L4-L5.", bold: true, underline: false },
    ]);
  });

  it("still lets an explicit markdown span carry its own weight", () => {
    expect(parseInlineMarkdown("Disc bulge with **no** canal stenosis.")).toEqual([
      { text: "Disc bulge with ", bold: false, underline: false },
      { text: "no", bold: true, underline: false },
      { text: " canal stenosis.", bold: false, underline: false },
    ]);
  });

  it("__span__ is the underline the PDF had no way to draw before", () => {
    // The mark used to fold into bold here exactly as `**` did, so the paper could
    // not carry an underline at all. It is ruled under the glyphs instead — the
    // `doc.line()` pass in `drawInlineMarkdown`, jsPDF having no underline style.
    expect(parseInlineMarkdown("Moderate __hydrocephalus__ with flow.")).toEqual([
      { text: "Moderate ", bold: false, underline: false },
      { text: "hydrocephalus", bold: false, underline: true },
      { text: " with flow.", bold: false, underline: false },
    ]);
  });

  it("a mark never removes the weight of an abnormal line it sits in", () => {
    expect(parseInlineMarkdown("Mass with __shift__ present.", true)).toEqual([
      { text: "Mass with ", bold: true, underline: false },
      { text: "shift", bold: true, underline: true },
      { text: " present.", bold: true, underline: false },
    ]);
  });

  it("does not turn markdown into reportable text", () => {
    // The markers are presentation and must not survive into the drawn glyphs.
    const segs = parseInlineMarkdown("Acute **infarct** seen.");
    expect(segs.map((s) => s.text).join("")).toBe("Acute infarct seen.");
    expect(parseInlineMarkdown("Acute __infarct__ seen.").map((s) => s.text).join(""))
      .toBe("Acute infarct seen.");
  });
});

/**
 * The same rule, proven on the produced PDF rather than on the parser.
 *
 * `parseInlineMarkdown` returning clean segments is not what the radiologist
 * signs: the paper is what `generateReportPDF` draws. The impression used to be
 * the exception — it was measured and drawn as raw text, so a marked impression
 * came out as "1. **Severe** canal stenosis." while the same report's print page
 * and Word sheet bolded it. These assertions read the real draw stream
 * (`testSupport/instrumentedPdf`), because an underline is not text: it appears
 * in no `doc.text` call at all, and only `doc.line` shows whether it was ruled.
 *
 * Synthetic content only.
 */
const clinic = { name: "TEST DIAGNOSTICS", address: "TEST ADDRESS", phone: "0000000000", email: "t@e.com" };

type Report = Parameters<typeof generateReportPDF>[0];

function renderMarked(over: Partial<Report>): InstrumentedDoc {
  const inst = createInstrumentedPdf({ unit: "mm", format: "a4", orientation: "portrait" });
  generateReportPDF(
    {
      patientName: "TEST PATIENT",
      age: "50 Y",
      sex: "M",
      uhid: "T1",
      accessionNumber: "ACC-T1",
      studyDate: "20261120",
      referringDoctor: "Dr Referrer",
      reportTitle: "MRI LUMBAR SPINE",
      technique: "Sagittal T1W, T2W and STIR.",
      clinicalHistory: "Low backache.",
      findings: "Broad-based disc bulge at __L4-L5__ with central canal stenosis.",
      impression: "1. **Severe** canal stenosis at L4-L5.\n2. __Early__ spondylotic change at L5-S1.",
      recommendation: "",
      ...over,
    } as Report,
    DEFAULT_PRINT_SETTINGS,
    clinic,
    { save: false, doc: inst.doc },
  );
  return inst;
}

/** The hairline width `drawInlineMarkdown` rules with. Every other `doc.line` in
 *  the generator (section rules, letter-pad dividers) is 0.25 mm or heavier, and
 *  the control below proves this one is drawn for nothing else. */
const HAIRLINE = 0.12;

describe("the marks reach the paper as emphasis, not as characters", () => {
  it("draws no marker glyph anywhere on the page", () => {
    const lines = getDrawnLines(renderMarked({}));
    const marked = lines.filter((l) => /\*\*|__/.test(l.text));
    expect(marked.map((l) => l.text), "draws still wearing their markers").toEqual([]);
    // …and the words themselves are all there.
    expect(lines.map((l) => l.text).join(" ")).toContain("Broad-based disc bulge at L4-L5 with");
    expect(lines.map((l) => l.text).join(" ")).toContain("1. Severe canal stenosis at L4-L5.");
    expect(lines.map((l) => l.text).join(" ")).toContain("2. Early spondylotic change at L5-S1.");
  });

  it("rules a hairline under the underlined word, at that word's own baseline", () => {
    const inst = renderMarked({});
    // The fixture marks two words, one in Findings and one in the impression, so
    // the paper carries exactly two rules — no more, whatever else it draws.
    const rules = inst.drawnRules.filter((r) => r.width === HAIRLINE);
    expect(rules, "one rule per underlined word").toHaveLength(2);
    const word = inst.drawnTexts.find((t) => t.text === "L4-L5");
    expect(word, "the underlined word was never drawn").toBeDefined();
    const rule = rules.find((r) => r.page === word!.page && Math.abs(r.x1 - word!.x) < 0.001);
    expect(rule, "no hairline opens at the underlined word").toBeDefined();
    // It is drawn BELOW that baseline, over the word's own width, level.
    expect(rule!.y1).toBeGreaterThan(word!.y);
    expect(rule!.y1 - word!.y).toBeLessThan(2);
    expect(rule!.x2).toBeGreaterThan(rule!.x1);
    expect(rule!.x2 - rule!.x1).toBeLessThan(30);
    expect(rule!.y1).toBeCloseTo(rule!.y2, 6);
  });

  it("rules nothing for a report that carries no marks (control)", () => {
    const inst = renderMarked({
      findings: "Broad-based disc bulge at L4-L5 with central canal stenosis.",
      impression: "1. Severe canal stenosis at L4-L5.\n2. Early spondylotic change at L5-S1.",
    });
    expect(inst.drawnRules.filter((r) => r.width === HAIRLINE)).toEqual([]);
    // The impression is still drawn, so an empty result above means no rule, not
    // no text.
    expect(getDrawnLines(inst).map((l) => l.text).join(" ")).toContain("Severe canal stenosis");
  });

  it("keeps a marked line at the same place on the page as the same line unmarked", () => {
    // Measuring the raw string reserved width for two asterisks that never reach
    // the page, so a marked findings line could be pushed to the next one. The
    // word-level marks must move ink, not pagination.
    const marked = renderMarked({});
    const plain = renderMarked({
      findings: "Broad-based disc bulge at L4-L5 with central canal stenosis.",
      impression: "1. Severe canal stenosis at L4-L5.\n2. Early spondylotic change at L5-S1.",
    });
    const firstLine = (i: InstrumentedDoc) => {
      const l = getDrawnLines(i).find((x) => x.text.includes("Broad-based disc bulge"));
      return l && { page: l.page, y: Math.round(l.y * 1000) };
    };
    expect(firstLine(marked)).toEqual(firstLine(plain));
    expect(marked.doc.getNumberOfPages()).toBe(plain.doc.getNumberOfPages());
  });
});
