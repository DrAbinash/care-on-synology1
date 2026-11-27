import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { buildPreviewHtml, type BuildPreviewHtmlOpts } from "./radiologyReportPreviewHtml";
import {
  NO_PRINT_FORMAT_ADJUSTMENT,
  adjustPrintFormat,
  setPrintFormatStep,
  type PrintFormatAdjustment,
} from "./reportPrintFormat";

/**
 * The client fallback preview is a door, not a decoration.
 *
 * It is what the workstation draws when the server render is unavailable, and it
 * was built before the ± pathway existed: prose from a literal `13pt`, gaps from a
 * binary clinic preference. So the same press that grew the server preview left
 * this document exactly as it was — the dead control this module was written to
 * retire, still dead on the degraded path. These tests pin the pathway on this door
 * and, just as strictly, pin what must NOT move: a report nobody resized has to
 * reach the DOM byte-for-byte as it did before, because the Word fallback and every
 * existing preview test read this same string.
 *
 * Synthetic demography throughout — the exported HTML is a fixture, not a record.
 */
function opts(over: Partial<BuildPreviewHtmlOpts> = {}): BuildPreviewHtmlOpts {
  return {
    patientName: "SYNTHETIC PATIENT",
    age: "41",
    sex: "M",
    accessionNumber: "SYN-4402",
    referringDoctor: "Dr Synthetic Referrer",
    studyDate: "2026-11-27",
    studyName: "MRI BRAIN",
    technique: "Multiplanar MRI without contrast.",
    clinicalHistory: "Headache",
    findingsMap: {},
    // Authored the way a spine report actually is, so the constructs the pin below
    // says must HOLD are really present: a `Label:` line becomes the 12 pt
    // sub-heading and a `|`-row becomes the 11 px measurements table. A fixture
    // that rendered only paragraphs would pass that assertion vacuously.
    rawFindings: "Alignment:\nNormal lumbar lordosis.\n| Level | Canal AP (mm) |\n| L1-L2 | 14 |\nVentricles are normal.",
    useStructured: false,
    impression: ["No acute intracranial abnormality"],
    recommendation: "Clinical correlation.",
    imageRefs: [],
    signerLine: "Dr Synthetic Signer, MBBS",
    ...over,
  };
}

const countOf = (hay: string, needle: string) => hay.split(needle).length - 1;

describe("buildPreviewHtml — the ± pathway reaches the fallback preview", () => {
  it("leaves an untouched report's HTML exactly as this builder emitted it before", () => {
    const none = buildPreviewHtml(opts());
    expect(buildPreviewHtml(opts({ printFormat: NO_PRINT_FORMAT_ADJUSTMENT }))).toBe(none);
    expect(buildPreviewHtml(opts({ printFormat: { fontSizeSteps: 0, spacingSteps: 0 } }))).toBe(none);
    expect(buildPreviewHtml(opts({ printFormat: null }))).toBe(none);
    // The pre-existing literals, spelled the way every other reader of this string
    // has always seen them — the no-op path must return them, not a formatted twin.
    expect(none).toContain("font-size:13pt;line-height:1.6;");
    expect(none).toContain("margin:0 0 10px;");
    expect(none).toContain("margin:12px 0 10px;");
    expect(none).not.toContain("calc(");
  });

  it("moves the prose by the server's 1 px a step, written the server's way", () => {
    const html = buildPreviewHtml(opts({ printFormat: { fontSizeSteps: 2, spacingSteps: 0 } }));
    expect(html).toContain("font-size:calc(13pt + 2px);line-height:1.6;");
    expect(html).toContain("margin:0 0 10px;font-size:calc(13pt + 2px);");
    expect(countOf(html, "font-size:calc(13pt + 2px)")).toBe(4);
  });

  it("steps DOWN the same way, with the sign spelled out rather than signed together", () => {
    const html = buildPreviewHtml(opts({ printFormat: { fontSizeSteps: -3, spacingSteps: 0 } }));
    expect(html).toContain("font-size:calc(13pt - 3px)");
    expect(html).not.toContain("+-");
    expect(html).not.toContain("calc(13pt + -3px)");
  });

  it("steps only the body prose, and holds the chrome the letter-pad holds", () => {
    const base = buildPreviewHtml(opts());
    const larger = buildPreviewHtml(opts({ printFormat: { fontSizeSteps: 4, spacingSteps: 0 } }));
    // The control that proves the comparison below is not blank-against-blank.
    expect(larger).not.toBe(base);
    for (const held of [
      "font-size:16pt", // study title
      "font-size:14pt", // section headings
      "font-size:12pt", // findings sub-heading
      "font-size:11pt", // closing statement
      "font-size:11px", // measurements table
      "margin:18px 0 0;font-size:13pt;", // signer line — signature chrome, not prose
    ]) {
      expect(countOf(larger, held)).toBeGreaterThan(0);
      expect(countOf(larger, held)).toBe(countOf(base, held));
    }
  });

  it("adds 3 px a step inside the body and 4 px at a section start, on top of the clinic's base", () => {
    const stepped = buildPreviewHtml(opts({ printFormat: { fontSizeSteps: 0, spacingSteps: 2 } }));
    expect(stepped).toContain("margin:0 0 16px;");
    expect(stepped).toContain("margin:20px 0 16px;");
    // Prose size must not ride on a spacing press.
    expect(stepped).toContain("font-size:13pt;line-height:1.70;");
  });

  it("keeps the clinic's compact preference as the BASE the step is added to", () => {
    const compact = buildPreviewHtml(opts({ sectionSpacing: "compact" }));
    expect(compact).toContain("margin:0 0 2px;");
    const compactStepped = buildPreviewHtml(opts({
      sectionSpacing: "compact",
      printFormat: { fontSizeSteps: 0, spacingSteps: 1 },
    }));
    expect(compactStepped).toContain("margin:0 0 5px;");
    expect(compactStepped).toContain("margin:8px 0 5px;");
  });

  it("lets a gap go negative, because the server's own CSS does and a floor would disagree with it", () => {
    const tight = buildPreviewHtml(opts({ printFormat: { fontSizeSteps: 0, spacingSteps: -4 } }));
    expect(tight).toContain("margin:0 0 -2px;");
    expect(tight).toContain("margin:-4px 0 -2px;");
    expect(tight).not.toContain("margin:0 0 0px;");
  });

  it("renders one document whichever control chose the size — picker and stepper are one pathway", () => {
    const pressed = adjustPrintFormat(
      adjustPrintFormat(NO_PRINT_FORMAT_ADJUSTMENT, "fontSize", 1),
      "spacing",
      -2,
    );
    const chosen: PrintFormatAdjustment = {
      fontSizeSteps: setPrintFormatStep(NO_PRINT_FORMAT_ADJUSTMENT, "fontSize", 1).fontSizeSteps,
      spacingSteps: setPrintFormatStep(NO_PRINT_FORMAT_ADJUSTMENT, "spacing", -2).spacingSteps,
    };
    expect(chosen).toEqual(pressed);
    const html = buildPreviewHtml(opts({ printFormat: chosen }));
    // Named values, so the equality below cannot be two untouched documents:
    // +1 px of prose, and 10 − 6 = 4 px line gap against 12 − 8 = 4 px section gap.
    expect(html).toContain("font-size:calc(13pt + 1px)");
    expect(html).toContain("margin:0 0 4px;");
    expect(html).toContain("margin:4px 0 4px;");
    expect(buildPreviewHtml(opts({ printFormat: pressed }))).toBe(html);
  });

  it("is the same document the print URL would fetch — one adjustment, stated twice, in two units", () => {
    // Guards the claim this slice exists for: the fallback cannot be trusted to
    // agree with the server page unless the SAME two numbers drive both.
    const a: PrintFormatAdjustment = { fontSizeSteps: 2, spacingSteps: 1 };
    const html = buildPreviewHtml(opts({ printFormat: a }));
    expect(html).toContain("calc(13pt + 2px)");
    expect(html).toContain("margin:0 0 13px;");
  });
});

/**
 * The wiring pin.
 *
 * The nine tests above prove what `buildPreviewHtml` DOES with the two numbers.
 * They cannot prove the workspace ever hands them over — and the way that fails is
 * the failure this whole lane started from: the value read, the button moved, the
 * document sat still. The specific trap here is ordering: `buildClientPreviewHtml`
 * is a `useCallback`, so listing `printFormat` in its dependency array is mandatory
 * (a captured-at-first-render value would draw the previous report's size) AND the
 * derivation must sit above it or the module throws on a temporal-dead-zone read.
 * A pure-logic test cannot cover either, and rendering this 1,200-line hook needs
 * the whole query/api/zustand surface mocked — so this reads the shipped source and
 * pins the three facts, at their exact call site, counting every occurrence.
 */
describe("the workspace wires the pathway into the fallback builder", () => {
  const hookSrc = readFileSync(
    new URL("../hooks/radiology-workspace/useWorkspaceExportShare.ts", import.meta.url),
    "utf8",
  );
  const builderAt = hookSrc.indexOf("const buildClientPreviewHtml = useCallback(");
  const derivationAt = hookSrc.indexOf("const printFormat = adjustmentForReport(");
  const once = (needle: string) => hookSrc.split(needle).length - 1;

  it("finds the one fallback call site this pin is about", () => {
    expect(builderAt).toBeGreaterThan(-1);
    expect(derivationAt).toBeGreaterThan(-1);
  });

  it("derives the adjustment BEFORE the builder that has to depend on it", () => {
    expect(derivationAt).toBeLessThan(builderAt);
  });

  it("passes the adjustment into the builder exactly once", () => {
    // Six-space indent, no newline in the needle: this checkout's line endings are
    // not guaranteed, and a pin that only matches on one platform is a pin that
    // goes red for the wrong reason. The same six spaces appear on exactly one line
    // of this file, which is the `buildPreviewHtml` argument list.
    expect(once("      printFormat,")).toBe(1);
  });

  it("lists it in that builder's dependency array, so a press redraws the fallback", () => {
    expect(once("headingCase, sectionSpacing, printFormat, impressionStyle, signerLine, reportLayout,")).toBe(1);
  });
});
