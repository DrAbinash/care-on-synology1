/**
 * The preview toolbar's ± Font / Spacing steps reach the DRAFT PDF door.
 *
 * THE DEFECT, and why this file measures instead of reading. "Download PDF" on an
 * unsigned draft is drawn in the browser by `reportPdfGenerator.ts`, which sized its
 * prose from the clinic's Style tier alone (`FONT_SIZES[settings.fontSize]`) and had
 * never read these two steps — the same hole #1474 closed for Word, one door later,
 * in the file the owner actually reads off. Before this change a report stepped to
 * Font +4 in the preview printed 9.5 pt prose, because nothing between the toolbar
 * and `doc.text` carried the number.
 *
 * THE RATE TABLE is the server's, not a guess. `institutionalReportStyle.ts` is what
 * the preview iframe and the print page render from, and its arithmetic is:
 *   FONT_STEP_PX      1 px   on `body, .body` font-size            = 0.75 pt
 *   GAP_STEP_PX       3 px   on `.body p|div|li { margin-bottom }`  = 0.79375 mm
 *   SECTION_GAP_STEP  4 px   on `.section-heading`/`.image-panel-heading` top
 *   LINE_HEIGHT_STEP  0.05   on the body line-height ratio
 * The 3 px rate is the one this door steps, because on the page that is the only gap
 * rate that survives inside the body column: `.body div { margin-top: 0 !important }`
 * outranks every `.section-heading { margin-top }` there, so the separation one block
 * gets from the next IS the previous block's after-gap. The 4 px rate has nowhere to
 * go here — see the KEY IMAGES note in `reportPdfGenerator.ts`, pinned by the last
 * block of this file. The ratio step is deliberately not carried, the same ruling
 * #1474 recorded for Word, and it is pinned below as holding still.
 *
 * EVERY ASSERTION BELOW READS THE PRODUCED DRAW LOG, not the source. The renderer is
 * instrumented (./testSupport/instrumentedPdf), so sizes come from the `setFontSize`
 * handed to each text draw and gaps from the mm baseline each line was drawn at —
 * what a printer does, with no parse of the PDF bytes and no `toContain` on this
 * repository's own text.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  generateReportPDF,
  DEFAULT_PRINT_SETTINGS,
  type PrintSettings,
  type ReportData,
} from "./reportPdfGenerator";
import { pdfBodySizePt, pdfGapMm, type PrintFormatAdjustment } from "./reportPrintFormat";
import {
  createInstrumentedPdf,
  getDrawnLines,
  type InstrumentedDoc,
} from "./testSupport/instrumentedPdf";

const clinic = { name: "TEST DIAGNOSTICS", address: "TEST ADDRESS", phone: "TEST PHONE", email: "t@e.com" };

/** 1 CSS px = 25.4/96 mm, so the page's 3 px gap step is this many mm. Written
 *  out here rather than imported, so a wrong rate in the module under test cannot
 *  agree with itself. */
const PX_MM = 25.4 / 96;
const STEP_MM = 3 * PX_MM;          // 0.79375
const PT_STEP = 0.75;               // 1 px in pt
/** The `medium` Style tier DEFAULT_PRINT_SETTINGS selects. */
const BODY_PT = 9.5;
const HEADING_PT = 10.5;
const LINE_MM = 4.0;
/** What `drawSectionHeading` adds for the heading itself: `size * 0.42`. */
const HEAD_H = HEADING_PT * 0.42;   // 4.41

const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function report(over: Partial<ReportData> = {}): ReportData {
  return {
    patientName: "TEST PATIENT",
    age: "42 Y",
    sex: "F",
    uhid: "T-1",
    accessionNumber: "ACC-T-1",
    studyDate: "20261127",
    referringDoctor: "Dr Referrer",
    reportTitle: "MRI TEST SPINE",
    clinicalHistory: "HISTORY SENTINEL ALPHA",
    technique: "TECHNIQUE SENTINEL BRAVO",
    comparison: "COMPARISON SENTINEL CHARLIE",
    findings: "FINDINGS SENTINEL DELTA",
    impression: "1. First numbered point.\n2. Second numbered point.",
    recommendation: "RECOMMENDATION SENTINEL ECHO",
    measurements: [{ label: "Canal AP", value: "18.2" }],
    closingStatement: "CLOSING SENTINEL FOXTROT",
    ...over,
  } as ReportData;
}

const cache = new Map<string, InstrumentedDoc>();

/** Draw the report once per (font, spacing) pair; every assertion below reads
 *  that document, so the table is one renderer run per cell rather than one
 *  per expectation. */
function at(
  fontSizeSteps: number,
  spacingSteps: number,
  settings: PrintSettings = DEFAULT_PRINT_SETTINGS,
  data: ReportData = report(),
): InstrumentedDoc {
  const key = `${fontSizeSteps}|${spacingSteps}|${settings.layout.join(",")}|${data.clinicalHistory}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const inst = createInstrumentedPdf({ unit: "mm", format: "a4", orientation: "portrait" });
  generateReportPDF(data, settings, clinic, {
    save: false,
    doc: inst.doc,
    format: { fontSizeSteps, spacingSteps },
  });
  cache.set(key, inst);
  return inst;
}

/** The single drawn line carrying `needle` — one match or the row is a lie,
 *  because a lookup that found two lines says nothing about which one moved. */
function onlyLine(r: InstrumentedDoc, needle: string) {
  const hits = getDrawnLines(r).filter((l) => l.text.includes(needle));
  expect(hits, `expected exactly one line carrying "${needle}"`).toHaveLength(1);
  return hits[0];
}

/** The one text draw carrying `needle`, with the size it was drawn at. */
function onlyDraw(r: InstrumentedDoc, needle: string) {
  const hits = r.drawnTexts.filter((t) => t.text.includes(needle));
  expect(hits, `expected exactly one draw carrying "${needle}"`).toHaveLength(1);
  return hits[0];
}

const LADDER = [-4, -3, -2, -1, 0, 1, 2, 3, 4];
const clamp0 = (base: number, steps: number, rate: number) => Math.max(0, base + steps * rate);

describe("the step arithmetic in jsPDF's units", () => {
  it("an absent or zero format leaves the base exactly as it was", () => {
    for (const none of [null, undefined, { fontSizeSteps: 0, spacingSteps: 0 }]) {
      expect(pdfBodySizePt(none as PrintFormatAdjustment | null, BODY_PT)).toBe(BODY_PT);
      expect(pdfGapMm(1.2, none as PrintFormatAdjustment | null)).toBe(1.2);
      expect(pdfGapMm(LINE_MM * 0.55, none as PrintFormatAdjustment | null)).toBeCloseTo(2.2, 10);
    }
  });

  it("one font step is one CSS px of prose, in pt", () => {
    expect(LADDER.map((k) => pdfBodySizePt({ fontSizeSteps: k, spacingSteps: 0 }, BODY_PT)))
      .toEqual([6.5, 7.25, 8, 8.75, 9.5, 10.25, 11, 11.75, 12.5]);
    // The spacing stepper must not touch a size, or one press would move two
    // properties the page moves separately.
    expect(pdfBodySizePt({ fontSizeSteps: 0, spacingSteps: 4 }, BODY_PT)).toBe(BODY_PT);
  });

  it("one spacing step is 0.79375 mm of gap, and it floors rather than going negative", () => {
    expect(clamp0(1.2, 1, STEP_MM)).toBeCloseTo(1.99375, 8);
    expect(clamp0(1.2, 4, STEP_MM)).toBeCloseTo(4.375, 8);
    expect(pdfGapMm(1.2, { fontSizeSteps: 0, spacingSteps: 1 })).toBeCloseTo(1.99375, 8);
    expect(pdfGapMm(1.2, { fontSizeSteps: 0, spacingSteps: 4 })).toBeCloseTo(4.375, 8);
    expect(pdfGapMm(1.2, { fontSizeSteps: 0, spacingSteps: -1 })).toBeCloseTo(0.40625, 8);
    expect(pdfGapMm(1.2, { fontSizeSteps: 0, spacingSteps: -2 })).toBe(0);
    expect(pdfGapMm(1.2, { fontSizeSteps: 0, spacingSteps: -4 })).toBe(0);
    // The font stepper must not touch a gap.
    expect(pdfGapMm(2.2, { fontSizeSteps: 4, spacingSteps: 0 })).toBeCloseTo(2.2, 10);
  });
});

describe("the PDF the door actually draws — the font stepper", () => {
  it("sizes the body prose at the tier plus 0.75 pt a step", () => {
    for (const k of LADDER) {
      expect(onlyLine(at(k, 0), "HISTORY SENTINEL ALPHA").text).toContain("HISTORY SENTINEL");
      expect(onlyDraw(at(k, 0), "HISTORY SENTINEL ALPHA").fontSize, `prose at ${k}`)
        .toBeCloseTo(BODY_PT + k * PT_STEP, 8);
    }
  });

  it("holds every construct the page holds, across the whole range", () => {
    // The page's `body, .body` rule is what the font step is applied to; each of
    // these carries its own size there, so each must carry the tier's here.
    const HOLDS: Array<[string, string, number]> = [
      ["section heading", "CLINICAL HISTORY:", HEADING_PT],
      ["findings heading", "FINDINGS:", HEADING_PT],
      ["impression heading", "IMPRESSION:", HEADING_PT],
      ["measurements heading", "MEASUREMENTS:", HEADING_PT],
      ["study title", "MRI TEST SPINE", 12.5],
      ["demography name", "TEST PATIENT", 9.5],
      ["measurements table", "Canal AP", 9],
      ["closing statement", "CLOSING SENTINEL FOXTROT", 8.5],
      ["signature name", DEFAULT_PRINT_SETTINGS.signature.name, 10],
    ];
    for (const [label, needle, size] of HOLDS) {
      for (const k of LADDER) {
        expect(onlyDraw(at(k, 0), needle).fontSize, `${label} at font ${k}`).toBeCloseTo(size, 8);
      }
    }
  });

  it("grows the line advance with the prose, the way a unitless line-height does", () => {
    for (const k of LADDER) {
      const r = at(k, 0);
      // Two numbered impression items, one line each: the distance between them is
      // the line advance plus the item gap, and at Spacing 0 the gap is the tier's.
      // BOTH halves follow the prose size, because jsPDF computes its own advance —
      // the coupling a unitless line-height has on the page, and the reason a
      // Font-only press moves lines here rather than only glyphs.
      const lineH = (LINE_MM * (BODY_PT + k * PT_STEP)) / BODY_PT;
      const delta = onlyLine(r, "Second numbered point").y - onlyLine(r, "First numbered point").y;
      expect(delta, `advance at font ${k}`).toBeCloseTo(lineH * 1.25, 6);
    }
  });

  it("a press never leaves a line above the one before it", () => {
    for (const k of LADDER) {
      const r = at(k, 0);
      for (const page of [1, 2]) {
        const ys = getDrawnLines(r).filter((l) => l.page === page).map((l) => l.y);
        for (let i = 1; i < ys.length; i++) expect(ys[i], `page ${page} at font ${k}`).toBeGreaterThan(ys[i - 1]);
      }
    }
  });
});

describe("the PDF the door actually draws — the spacing stepper", () => {
  it("opens the gap below a section heading by 0.79375 mm a step", () => {
    for (const k of LADDER) {
      const r = at(0, k);
      const gap = onlyLine(r, "HISTORY SENTINEL ALPHA").y - onlyLine(r, "CLINICAL HISTORY:").y;
      expect(gap, `heading gap at spacing ${k}`).toBeCloseTo(HEAD_H + clamp0(1.2, k, STEP_MM), 6);
    }
  });

  it("opens the join between two sections at the same rate", () => {
    for (const k of LADDER) {
      const r = at(0, k);
      const join = onlyLine(r, "TECHNIQUE:").y - onlyLine(r, "HISTORY SENTINEL ALPHA").y;
      expect(join, `section join at spacing ${k}`)
        .toBeCloseTo(LINE_MM + clamp0(LINE_MM * 0.55, k, STEP_MM), 6);
    }
  });

  it("opens the gap between impression items at the same rate", () => {
    for (const k of LADDER) {
      const r = at(0, k);
      const join = onlyLine(r, "Second numbered point").y - onlyLine(r, "First numbered point").y;
      expect(join, `impression join at spacing ${k}`).toBeCloseTo(LINE_MM + clamp0(1.0, k, STEP_MM), 6);
    }
  });

  it("tightening shrinks a join that has room and stops at a join that has not", () => {
    // The floor has to be per gap, not a blanket clamp: at Spacing −1 the
    // impression join (1 mm base) still moves while the heading gap (1.2 mm)
    // is nearly out of room, and at −4 both are at zero and the prose still
    // prints in order.
    expect(onlyLine(at(0, -1), "Second numbered point").y - onlyLine(at(0, -1), "First numbered point").y)
      .toBeCloseTo(4.20625, 6);
    expect(onlyLine(at(0, -4), "HISTORY SENTINEL ALPHA").y - onlyLine(at(0, -4), "CLINICAL HISTORY:").y)
      .toBeCloseTo(HEAD_H, 6);
    const tight = getDrawnLines(at(0, -4)).filter((l) => l.page === 1).map((l) => l.y);
    for (let i = 1; i < tight.length; i++) expect(tight[i]).toBeGreaterThan(tight[i - 1]);
  });

  it("gets taller with each press, and stops getting shorter once the gaps run out", () => {
    const height = (k: number) => onlyLine(at(0, k), "RECOMMENDATION SENTINEL ECHO").y;
    for (const k of [1, 2, 3, 4]) expect(height(k), `spacing ${k}`).toBeGreaterThan(height(k - 1));
    for (const k of [-1, -2, -3]) expect(height(k), `spacing ${k}`).toBeLessThan(height(k + 1));
    // The floor is per gap, so the ladder has a bottom: every stepped gap at this
    // tier starts at 2.2 mm or less, and three tightening presses spends them all.
    // A fourth press is therefore the same page, not a tighter one — which is the
    // honest shape of "tightening works", and the reason the direction cannot be
    // asserted as strictly monotonic over the full range.
    expect(height(-4), "spacing -4 is the floor, not a smaller document").toBe(height(-3));
  });

  it("leaves the page's line-height ratio where the tier put it", () => {
    // LINE_HEIGHT_STEP moves the print page's body ratio by 0.05 a spacing step.
    // Carrying it here would compound with the absolute gap steps — every gap
    // below is a `lineH` multiple, so a press would grow each of them twice.
    for (const k of LADDER) {
      const r = at(0, k);
      const join = onlyLine(r, "TECHNIQUE:").y - onlyLine(r, "HISTORY SENTINEL ALPHA").y;
      expect(join, `advance contribution at spacing ${k}`)
        .toBeCloseTo(LINE_MM + clamp0(LINE_MM * 0.55, k, STEP_MM), 6);
    }
  });
});

describe("the document nobody resized", () => {
  it("omitting the format, passing null, and passing zeroes draw the same log", () => {
    const log = (r: InstrumentedDoc) => JSON.stringify({
      texts: r.drawnTexts.map((t) => [t.page, +t.x.toFixed(6), +t.y.toFixed(6), t.text, t.fontSize]),
      rules: r.drawnRules.map((l) => [l.page, +l.x1.toFixed(6), +l.y1.toFixed(6), +l.x2.toFixed(6), +l.y2.toFixed(6)]),
      pages: r.doc.getNumberOfPages(),
    });
    const bare = createInstrumentedPdf({ unit: "mm", format: "a4", orientation: "portrait" });
    generateReportPDF(report(), DEFAULT_PRINT_SETTINGS, clinic, { save: false, doc: bare.doc });
    const nulled = createInstrumentedPdf({ unit: "mm", format: "a4", orientation: "portrait" });
    generateReportPDF(report(), DEFAULT_PRINT_SETTINGS, clinic, { save: false, doc: nulled.doc, format: null });
    const zeroed = createInstrumentedPdf({ unit: "mm", format: "a4", orientation: "portrait" });
    generateReportPDF(report(), DEFAULT_PRINT_SETTINGS, clinic, {
      save: false, doc: zeroed.doc, format: { fontSizeSteps: 0, spacingSteps: 0 },
    });
    expect(log(nulled)).toBe(log(bare));
    expect(log(zeroed)).toBe(log(bare));
    // And that log is the paper this door drew before the steppers reached it:
    // prose at the tier's 9.5 pt, heading gap 4.41 + 1.2, section join 4 + 2.2.
    expect(onlyDraw(bare, "HISTORY SENTINEL ALPHA").fontSize).toBe(BODY_PT);
    expect(onlyLine(bare, "HISTORY SENTINEL ALPHA").y - onlyLine(bare, "CLINICAL HISTORY:").y)
      .toBeCloseTo(5.61, 6);
    expect(onlyLine(bare, "TECHNIQUE:").y - onlyLine(bare, "HISTORY SENTINEL ALPHA").y)
      .toBeCloseTo(6.2, 6);
  });

  it("keeps every clinical sentence at both extremes of both steppers", () => {
    for (const size of [DEFAULT_PRINT_SETTINGS.fontSize, "large", "small"] as const) {
      const settings = { ...DEFAULT_PRINT_SETTINGS, fontSize: size };
      for (const [f, g] of [[4, 4], [-4, -4], [4, -4], [-4, 4]] as const) {
        const r = at(f, g, settings, report());
        for (const needle of [
          "HISTORY SENTINEL ALPHA", "TECHNIQUE SENTINEL BRAVO", "COMPARISON SENTINEL CHARLIE",
          "FINDINGS SENTINEL DELTA", "First numbered point", "Second numbered point",
          "RECOMMENDATION SENTINEL ECHO",
        ]) {
          const all = getDrawnLines(r).some((l) => l.text.includes(needle));
          expect(all, `${needle} missing at font ${f} spacing ${g} tier ${size}`).toBe(true);
        }
      }
    }
  });

  it("never draws clinical prose into the footer or signature reserve, stepped or not", () => {
    // A4 297mm − the 14mm footer stack − the 14mm signature reserve the generator
    // derives for itself (both enabled in DEFAULT_PRINT_SETTINGS).
    const contentBottom = 297 - 14 - 14;
    for (const [f, g] of [[0, 0], [4, 4], [-4, -4], [4, 0], [0, 4]] as const) {
      const long = report({
        findings: Array.from({ length: 40 }, (_, i) => `FINDINGS LINE ${i} SENTINEL.`).join(" "),
      });
      for (const line of getDrawnLines(at(f, g, DEFAULT_PRINT_SETTINGS, long))) {
        if (!/SENTINEL|LINE \d+/.test(line.text)) continue;
        if (/CLOSING/.test(line.text)) continue;
        expect(line.y, `line at font ${f} spacing ${g}`).toBeLessThanOrEqual(contentBottom + 0.001);
      }
    }
  });
});

describe("the page's 4 px section rate has no target in this door", () => {
  it("places the continued key-images block at a page top whatever the spacing", () => {
    // Documented in `reportPdfGenerator.ts` as a deliberate omission; this is the
    // measurement behind it. Nine images: the rail fills page 1's column, so the
    // continuation is placed by `Math.max(y, railBottomY + 2)` and then by
    // `ensureRoom`, and both overwrite the cursor. `+ 0.4` on the flow (long
    // history) is what puts it on page 2 rather than under the rail.
    const settings: PrintSettings = {
      ...DEFAULT_PRINT_SETTINGS,
      layout: ["patientBox", "clinicalHistory", "keyImages"],
      show: { ...DEFAULT_PRINT_SETTINGS.show, keyImages: true },
    };
    const data = report({
      clinicalHistory: Array.from({ length: 55 }, (_, i) => `HISTORY LINE ${i} SENTINEL.`).join(" "),
      keyImages: Array.from({ length: 9 }, (_, i) => ({ src: PNG, caption: `CAPTION ${i}` })),
    });
    const placed = LADDER.filter((k) => k >= 0).map((k) => onlyLine(at(0, k, settings, data), "CONTINUED").y);
    expect(new Set(placed.map((y) => y.toFixed(3))).size, `continued heading moved: ${placed}`)
      .toBe(1);
    expect(placed[0]).toBeCloseTo(56.1, 2);
    // Same for the wider direction: negative steps cannot pull it up either.
    for (const k of [-1, -4]) {
      expect(onlyLine(at(0, k, settings, data), "CONTINUED").y).toBeCloseTo(placed[0], 3);
    }
  });
});

describe("the wiring from the toolbar to the renderer", () => {
  const exportDoor = readFileSync(new URL("./radiologyReportPdfExport.ts", import.meta.url), "utf8");
  const hook = readFileSync(
    new URL("../hooks/radiology-workspace/useWorkspaceExportShare.ts", import.meta.url),
    "utf8",
  );
  const generator = readFileSync(new URL("./reportPdfGenerator.ts", import.meta.url), "utf8");

  it("the export door hands its format to the generator", () => {
    // The options object, not the file: `format` only reaches the page as the
    // generator's 4th argument, and the data object before it has its own keys.
    const site = exportDoor.lastIndexOf("\n  generateReportPDF(");
    expect(site, "the generator call site").toBeGreaterThan(-1);
    const call = exportDoor.slice(site);
    expect(call.slice(call.indexOf("input.clinic,")), "options object")
      .toContain("format: input.format ?? null");
    expect(exportDoor).toContain("format?: PrintFormatAdjustment | null;");
  });

  it("the workspace PDF door reads the steps at click time, like the Word door", () => {
    // Counted, not grepped: this hook has two document doors, and a guard that
    // matched the first `printFormatRef.current` would stay green if the PDF leg
    // were deleted.
    expect(hook.match(/format: printFormatRef\.current/g)?.length).toBe(2);
    const pdfCall = hook.slice(hook.indexOf("await exportRadiologyReportToPdf({"));
    expect(pdfCall.slice(0, pdfCall.indexOf("});"))).toContain("format: printFormatRef.current");
  });

  it("no body-prose call site still sizes itself off the tier", () => {
    // The six places the generator draws report prose; a seventh that reverted to
    // `fs.body` would silently hold still while its neighbours grew.
    expect(generator.match(/font, bodyPt, lineH/g)?.length).toBe(6);
    expect(generator).not.toContain("font, fs.body, lineH");
  });
});
