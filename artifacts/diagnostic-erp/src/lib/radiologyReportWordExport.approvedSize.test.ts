/**
 * "see the formatting things spaced/font/spacing are properly wired" — the owner,
 * 27 Nov, asking whether the Font / Spacing steppers reach the documents. On the
 * print page and the PDF they do, since #1472 froze the size a report was approved
 * at. This file is about the third door — the .docx the clinic still prints from.
 *
 * THE DEFECT, measured on produced bytes: a Word sheet built from a print page at
 * no steps and one built from the same page at Font +4 / Spacing +4 came out with
 * **byte-identical `document.xml`**, and real Word measured the findings paragraph
 * at 12 pt either way. The exporter fetched the right HTML — with the steps on its
 * query string — and then assembled the file from parsed blocks, which carry text
 * and emphasis but no stylesheet, so the approved size stopped at the page.
 *
 * THE FIX IS A TABLE, NOT A RULE. The obvious implementation — "steps resize the
 * text and open the gaps" — is wrong in four places, and it was wrong in four
 * places here before it was measured. Every row of `INVENTORY` below is a Chromium
 * reading of the letter-pad print page at 0 and at +4 (`care-classic`, the clinic's
 * default Style row), and the Word column is that reading restated in half-points
 * and twips. Three things the measurement settled:
 *
 * 1. The font step reaches the BODY PROSE and nothing else. The section headings
 *    hold 12px, the study title 16px, the measurements table 11px, the closing line
 *    11px, the signature block 10px and the captions 6.5px across the whole range.
 * 2. The spacing step has TWO rates, because the server has two: 3px on paragraph
 *    gaps (`GAP_STEP_PX`) and 4px on the section gap (`SECTION_GAP_STEP_PX`). The
 *    section rate survives on exactly one element on this surface — the KEY IMAGES
 *    heading, the only banner-shaped div outside `.body`, where
 *    `.body div { margin-top: 0 !important }` cannot outrank it. Both rates on that
 *    one heading are what makes the totals meet: +12px from the line above and
 *    +16px of its own is 28px, and 180 + 240 twips is the same 28px.
 * 3. The banner callouts do NOT step. `.critical` and `.reporting-scope-note` DO
 *    step when a test hands them to the body column, but the server renders its
 *    banners above `.content-area`, and there they hold 12px / 8px flat. The class
 *    name is the same; the position decides.
 *
 * What is deliberately NOT carried: the page's line-height ratio, which steps
 * 1.45 → 1.65 with spacing. Word's own single spacing is not the page's 1.45, so
 * emitting `w:line` would JUMP the sheet at the first press instead of stepping it.
 * That difference is an absolute-parity question (the sheet is 12 pt prose where the
 * page is 10 pt) and belongs to that conversation, not to this one.
 */
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { saveAs } from "file-saver";
import { exportRadiologyReportToWord } from "./radiologyReportWordExport";
import {
  wordBodySizeHp, wordGapTwips, wordSectionGapTwips, WORD_BODY_SIZE_HP,
  type PrintFormatAdjustment,
} from "./reportPrintFormat";
import {
  renderReportDocument, resolvePresentationTemplate, type ReportDocumentModel,
} from "../../../api-server/src/lib/reportPresentation";
import {
  buildReportSurfaceCss, DEFAULT_INSTITUTIONAL_STYLE,
} from "../../../api-server/src/lib/institutionalReportStyle";

vi.mock("file-saver", () => ({ saveAs: vi.fn() }));

const TEMPLATE = resolvePresentationTemplate("care-classic");
/** 1×1 PNG, the same shape `radiologyReportWordExport.test.ts` uses for cells. */
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** A report that exercises every construct the .docx parser can receive: prose,
 *  a list, both heading shapes, the study-title bar, a measurements table, a
 *  critical banner, the closing line, the signature slot and a key image. */
function model(): ReportDocumentModel {
  return {
    reportNumber: "RPT-20261127-011",
    studyTitle: "USG ABDOMEN (PLAIN)",
    typeLabel: "RADIOLOGY",
    statusLabel: "SIGNED",
    clinic: { name: "Care Diagnostics", address: "Deoghar", phone: "06432-1234" },
    patientRows: [
      { label: "Patient", value: "Test Patient" },
      { label: "Age / Sex", value: "42y / F" },
    ],
    bodyHtml: `<div class="section-heading">FINDINGS</div>\n<p>Liver, spleen, pancreas and both kidneys are normal in size and echo pattern.</p>\n<div class="section-heading">IMPRESSION</div>\n<p>Normal study.</p>\n<ul><li>First impression point.</li></ul>`,
    parameters: [{ name: "Canal AP", result: "18.2", unit: "mm", refRange: "12-18" }],
    isCritical: true,
    criticalNote: "Serum potassium 6.9",
    stamp: { kind: "verified", label: "SIGNED on 27/11/2026" },
    signatures: [{
      name: "Dr. Test Signer", qualification: "MD (Radiodiagnosis)", registrationNo: "REG-12345",
      label: "Signed:", whenLabel: "27/11/2026, 10:00 am",
    }],
    generatedAtLabel: "27/11/2026, 10:00 am",
  };
}

const PRINT_HTML = renderReportDocument(model(), TEMPLATE, {
  customCss: buildReportSurfaceCss(TEMPLATE, { ...DEFAULT_INSTITUTIONAL_STYLE } as never, {}, null),
});

const require = createRequire(import.meta.url);
const JSZip = createRequire(require.resolve("docx"))("jszip");

/** @returns `word/document.xml` of the .docx the shipped exporter really produced. */
async function documentXml(format: PrintFormatAdjustment | null | undefined): Promise<string> {
  vi.mocked(saveAs).mockClear();
  await exportRadiologyReportToWord(PRINT_HTML, "approved-size", {
    physicalLetterpad: true,
    keyImages: [{ src: PNG, caption: "T2 AXIAL L4-L5" }],
    ...(format !== undefined ? { format } : {}),
  });
  expect(saveAs).toHaveBeenCalledTimes(1);
  const [blob] = vi.mocked(saveAs).mock.calls[0];
  const archive = await JSZip.loadAsync(await (blob as Blob).arrayBuffer());
  return archive.file("word/document.xml").async("string") as Promise<string>;
}

type Paragraph = { sz: number | null; before: number | null; after: number | null };

/** The first paragraph carrying `needle`, with its run size and its two gaps.
 *  A needle that matches nothing, or matches twice, fails the row — the table
 *  below is only evidence if every row is reading the element it names. */
function paragraphFor(xml: string, needle: string): Paragraph {
  const hits = xml.split(/(?=<w:p\b)/).filter((chunk) => chunk.includes(`<w:t`)).filter((chunk) => {
    const text = [...chunk.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((m) => m[1]).join("");
    return text.includes(needle);
  });
  expect(hits, `expected exactly one paragraph carrying "${needle}"`).toHaveLength(1);
  const tag = /<w:spacing([^/>]*)\/>/.exec(hits[0]);
  return {
    sz: hits[0].match(/<w:sz w:val="(\d+)"/)?.[1] ? Number(hits[0].match(/<w:sz w:val="(\d+)"/)![1]) : null,
    before: tag?.[1].match(/w:before="(-?\d+)"/) ? Number(tag[1].match(/w:before="(-?\d+)"/)![1]) : null,
    after: tag?.[1].match(/w:after="(-?\d+)"/) ? Number(tag[1].match(/w:after="(-?\d+)"/)![1]) : null,
  };
}

/** The spacer paragraph the pad sheet opens with: the band that holds the report
 *  BELOW the clinic's pre-printed letterhead. Document order, not text — it has
 *  none, so no needle can name it. */
function bandSpacerAfter(xml: string): number {
  const first = xml.slice(xml.search(/<w:p\b/));
  const tag = /<w:spacing[^/>]*/.exec(first);
  expect(tag, "the pad sheet opens with a spacer paragraph").toBeTruthy();
  return Number(tag![0].match(/w:after="(\d+)"/)![1]);
}

/** `same: true` — the page holds this property, so the sheet has to hold it too. */
type Expectation = { same: true } | { value: number };

/** What the stepped sheet must show for one row: the literal the page implies, or
 *  the base it was read at when the page holds the property. */
function wanted(e: Expectation, base: number | null): number | null {
  return "same" in e ? base : e.value;
}
type Row = {
  label: string;
  needle: string;
  /** What Chromium measured on the print page, stated in CSS px, 0 → +4. */
  page: { font: string; gap: string; top: string };
  base: Paragraph;
  font?: Expectation;
  gap?: Expectation;
  top?: Expectation;
};

const HP_AT_4 = WORD_BODY_SIZE_HP + 6;   // +4 px = +3 pt, and 1 pt = 2 hp
const TWIPS_LINE_AT_4 = 180;             // +4 steps x 45 twips = +12 px
const TWIPS_SECTION_AT_4 = 240;          // +4 steps x 60 twips = +16 px

const INVENTORY: Row[] = [
  {
    label: "body prose", needle: "Liver, spleen",
    page: { font: "13.33 → 17.33 px", gap: "8 → 20 px", top: "0 → 0 px" },
    base: { sz: 24, before: null, after: 120 },
    font: { value: HP_AT_4 }, gap: { value: 120 + TWIPS_LINE_AT_4 }, top: { same: true },
  },
  {
    label: "impression prose", needle: "Normal study.",
    page: { font: "13.33 → 17.33 px", gap: "8 → 20 px", top: "0 → 0 px" },
    base: { sz: 24, before: null, after: 120 },
    font: { value: HP_AT_4 }, gap: { value: 120 + TWIPS_LINE_AT_4 },
  },
  {
    label: "list item", needle: "First impression point.",
    page: { font: "13.33 → 17.33 px", gap: "8 → 20 px", top: "0 → 0 px" },
    base: { sz: 24, before: null, after: 60 },
    font: { value: HP_AT_4 }, gap: { value: 60 + TWIPS_LINE_AT_4 },
  },
  {
    label: "section heading", needle: "FINDINGS",
    // 12px pinned through the whole font range; the step opens its BELOW gap and
    // cannot touch its top, because `.body div { margin-top: 0 !important }`
    // outranks `.section-heading { margin-top: sectionGap }`.
    page: { font: "12 → 12 px", gap: "8 → 20 px", top: "0 → 0 px" },
    base: { sz: 26, before: 200, after: 80 },
    font: { same: true }, gap: { value: 80 + TWIPS_LINE_AT_4 }, top: { same: true },
  },
  {
    label: "study title bar", needle: "USG ABDOMEN",
    page: { font: "16 → 16 px", gap: "0 → 0 px", top: "0 → 0 px" },
    base: { sz: 28, before: 200, after: 120 },
    font: { same: true }, gap: { same: true }, top: { same: true },
  },
  {
    label: "critical banner", needle: "CRITICAL VALUE",
    // Rendered above `.content-area`, so neither step reaches it: 13px / 12px flat.
    page: { font: "13 → 13 px", gap: "12 → 12 px", top: "0 → 0 px" },
    base: { sz: 22, before: 160, after: 160 },
    font: { same: true }, gap: { same: true }, top: { same: true },
  },
  {
    label: "measurements table", needle: "Canal AP",
    page: { font: "11 → 11 px", gap: "0 → 0 px", top: "0 → 0 px" },
    base: { sz: 20, before: null, after: 0 },
    font: { same: true }, gap: { same: true },
  },
  {
    label: "closing statement", needle: "Please correlate with clinical",
    // Outside the body column: 11px / 12px at every step setting.
    page: { font: "11 → 11 px", gap: "12 → 12 px", top: "10 → 10 px" },
    base: { sz: 24, before: null, after: 120 },
    font: { same: true }, gap: { same: true },
  },
  {
    label: "signature name line", needle: "Dr. Test Signer",
    page: { font: "14.67 → 14.67 px", gap: "0 → 0 px", top: "0 → 0 px" },
    base: { sz: 24, before: null, after: 20 },
    font: { same: true }, gap: { same: true },
  },
  {
    label: "key-images heading", needle: "KEY IMAGES",
    // The one element on the surface that takes the 4px section rate as a top gap.
    page: { font: "12 → 12 px", gap: "8 → 20 px", top: "12 → 28 px" },
    base: { sz: 26, before: 0, after: 80 },
    font: { same: true }, gap: { value: 80 + TWIPS_LINE_AT_4 }, top: { value: TWIPS_SECTION_AT_4 },
  },
  {
    label: "key-image caption", needle: "T2 AXIAL L4-L5",
    page: { font: "6.5 → 6.5 px", gap: "0 → 0 px", top: "0 → 0 px" },
    base: { sz: 18, before: null, after: 0 },
    font: { same: true }, gap: { same: true },
  },
];

beforeAll(() => {
  vi.stubGlobal("Image", class {
    naturalWidth = 1;
    naturalHeight = 1;
    onload: (() => void) | null = null;
    set src(_value: string) { queueMicrotask(() => this.onload?.()); }
  });
});

afterAll(() => vi.unstubAllGlobals());

describe("the step arithmetic, stated in Word's units", () => {
  test("no step, or an absent format, leaves the base exactly as it was", () => {
    expect(wordBodySizeHp(null)).toBe(WORD_BODY_SIZE_HP);
    expect(wordBodySizeHp(undefined)).toBe(WORD_BODY_SIZE_HP);
    expect(wordBodySizeHp({ fontSizeSteps: 0, spacingSteps: 0 })).toBe(WORD_BODY_SIZE_HP);
    expect(wordGapTwips(120, null)).toBe(120);
    expect(wordGapTwips(120, { fontSizeSteps: 0, spacingSteps: 0 })).toBe(120);
    expect(wordSectionGapTwips(0, { fontSizeSteps: 0, spacingSteps: 0 })).toBe(0);
  });

  test("each of the eight pressings moves the prose, and none collides", () => {
    const ladder = [-4, -3, -2, -1, 0, 1, 2, 3, 4].map((s) => wordBodySizeHp({ fontSizeSteps: s, spacingSteps: 0 }));
    // One page step is 1 px = 0.75 pt = 1.5 half-points, so a Word step alternates
    // between 1 and 2 hp. What matters is that every press moves the sheet.
    expect(ladder).toEqual([18, 20, 21, 23, 24, 26, 27, 29, 30]);
    expect(new Set(ladder).size).toBe(ladder.length);
  });

  test("the two gap rates are the page's 3px and 4px, and neither goes negative", () => {
    expect(wordGapTwips(120, { fontSizeSteps: 0, spacingSteps: 4 }) - 120).toBe(TWIPS_LINE_AT_4);
    expect(wordGapTwips(60, { fontSizeSteps: 0, spacingSteps: 1 })).toBe(105);
    expect(wordGapTwips(20, { fontSizeSteps: 0, spacingSteps: -4 })).toBe(0);
    expect(wordSectionGapTwips(0, { fontSizeSteps: 0, spacingSteps: 4 })).toBe(TWIPS_SECTION_AT_4);
    expect(wordSectionGapTwips(0, { fontSizeSteps: 0, spacingSteps: -4 })).toBe(0);
  });
});

describe("the .docx the shipped exporter produces", () => {
  // Built once for the whole table: three exports, then every row reads its own
  // element out of each file.
  const files = { base: "", font: "", gap: "" };

  test("the files are built", async () => {
    files.base = await documentXml(null);
    files.font = await documentXml({ fontSizeSteps: 4, spacingSteps: 0 });
    files.gap = await documentXml({ fontSizeSteps: 0, spacingSteps: 4 });
    expect(files.base.length).toBeGreaterThan(1000);
  });

  test("a report nobody resized is the same file as before", async () => {
    const omitted = await documentXml(undefined);
    const zeroed = await documentXml({ fontSizeSteps: 0, spacingSteps: 0 });
    expect(zeroed).toBe(omitted);
    expect(await documentXml(null)).toBe(omitted);
    // The size this change is written against: prose at 12 pt, as measured in Word.
    expect(paragraphFor(omitted, "Liver, spleen").sz).toBe(24);
  });

  test.each(INVENTORY.map((row) => [row.label, row] as const))(
    "%s follows the page it was approved from", (_label, row) => {
      const r = row as Row;
      expect(paragraphFor(files.base, r.needle), r.label).toEqual(r.base);
      if (r.font) {
        expect(paragraphFor(files.font, r.needle).sz, `${r.label}: font step`)
          .toBe(wanted(r.font, r.base.sz));
      }
      if (r.gap) {
        expect(paragraphFor(files.gap, r.needle).after, `${r.label}: line step`)
          .toBe(wanted(r.gap, r.base.after));
      }
      if (r.top) {
        expect(paragraphFor(files.gap, r.needle).before, `${r.label}: section step`)
          .toBe(wanted(r.top, r.base.before));
      }
    },
  );

  test("the pad's blank band never moves, at either end of the range", async () => {
    const base = bandSpacerAfter(files.base);
    expect(bandSpacerAfter(files.gap)).toBe(base);
    expect(bandSpacerAfter(files.font)).toBe(base);
    expect(bandSpacerAfter(await documentXml({ fontSizeSteps: -4, spacingSteps: -4 }))).toBe(base);
    // 42mm of Word space, which real Word measured as its first ink landing at
    // 48.15mm — clear of the pad's own last ink at 44.5mm. Opening or closing it
    // with a stepper is how the report starts printing over the clinic's logo.
    expect(base).toBe(120);
  });

  test("tightening is the mirror image, and nothing goes negative", () => {
    const prose = paragraphFor(files.base, "Liver, spleen");
    // The base the sheet really carries, read out of the produced file rather
    // than assumed, is 120 twips — and 120 is what the clamp below is stated for.
    expect(prose.after).toBe(120);
    expect(wordGapTwips(120, { fontSizeSteps: 0, spacingSteps: -4 })).toBe(0);
    expect(wordBodySizeHp({ fontSizeSteps: -4, spacingSteps: 0 })).toBe(18);
    expect(wordSectionGapTwips(0, { fontSizeSteps: 0, spacingSteps: -1 })).toBe(0);
  });

  test("both steppers together are the sheet the page was approved at", async () => {
    const both = await documentXml({ fontSizeSteps: 2, spacingSteps: 2 });
    // Literals, not calls back into the helpers: an expectation computed by the
    // function under test would pass whatever that function did.
    expect(paragraphFor(both, "Liver, spleen")).toEqual({ sz: 27, before: null, after: 210 });
    expect(paragraphFor(both, "USG ABDOMEN")).toEqual(paragraphFor(files.base, "USG ABDOMEN"));
    expect(paragraphFor(both, "CRITICAL VALUE").sz).toBe(22);
    expect(paragraphFor(both, "KEY IMAGES")).toEqual({ sz: 26, before: 120, after: 170 });
  });
});
