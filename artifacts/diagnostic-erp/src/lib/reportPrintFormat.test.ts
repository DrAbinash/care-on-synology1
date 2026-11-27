import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  CSS_PX_PER_FONT_STEP,
  FONT_SIZE_CHOICES,
  MAX_PRINT_FORMAT_STEPS,
  NO_PRINT_FORMAT_ADJUSTMENT,
  adjustPrintFormat,
  adjustmentForReport,
  cssBodyFontSize,
  cssGapPx,
  cssLineHeight,
  cssSectionGapPx,
  formatReportKey,
  hasPrintFormatAdjustment,
  printFormatQuery,
  setPrintFormatStep,
} from "./reportPrintFormat";

describe("adjustPrintFormat — relative, clamped, one field at a time", () => {
  it("steps from the Settings default, which is zero", () => {
    expect(adjustPrintFormat(NO_PRINT_FORMAT_ADJUSTMENT, "fontSize", -1)).toEqual({
      fontSizeSteps: -1,
      spacingSteps: 0,
    });
  });

  it("does not touch the other field", () => {
    const spaced = adjustPrintFormat(NO_PRINT_FORMAT_ADJUSTMENT, "spacing", 2);
    expect(adjustPrintFormat(spaced, "fontSize", -1)).toEqual({ fontSizeSteps: -1, spacingSteps: 2 });
  });

  it("clamps at the same range the server clamps at", () => {
    let a = NO_PRINT_FORMAT_ADJUSTMENT;
    for (let i = 0; i < 12; i++) a = adjustPrintFormat(a, "fontSize", 1);
    expect(a.fontSizeSteps).toBe(MAX_PRINT_FORMAT_STEPS);
    for (let i = 0; i < 12; i++) a = adjustPrintFormat(a, "fontSize", -1);
    expect(a.fontSizeSteps).toBe(-MAX_PRINT_FORMAT_STEPS);
  });

  it("treats a nonsense delta as no change rather than NaN travelling into a URL", () => {
    expect(adjustPrintFormat(NO_PRINT_FORMAT_ADJUSTMENT, "fontSize", Number.NaN).fontSizeSteps).toBe(0);
  });
});

describe("printFormatQuery — an untouched report is fetched by the URL it always had", () => {
  it("adds nothing when there is no adjustment", () => {
    expect(printFormatQuery(NO_PRINT_FORMAT_ADJUSTMENT)).toBe("");
    expect(printFormatQuery(null)).toBe("");
  });

  it("carries both fields, including the untouched one, once anything is adjusted", () => {
    expect(printFormatQuery({ fontSizeSteps: -2, spacingSteps: 0 })).toBe("&fontSizeSteps=-2&spacingSteps=0");
  });

  it("reports whether anything is adjusted, for the toolbar hint", () => {
    expect(hasPrintFormatAdjustment({ fontSizeSteps: 0, spacingSteps: -1 })).toBe(true);
    expect(hasPrintFormatAdjustment({ fontSizeSteps: 0, spacingSteps: 0 })).toBe(false);
  });
});

describe("adjustmentForReport — the adjustment belongs to one report", () => {
  const stored = { key: "report-77", adjustment: { fontSizeSteps: -2, spacingSteps: 1 } };

  it("applies to the report it was made on", () => {
    expect(adjustmentForReport("report-77", stored)).toEqual({ fontSizeSteps: -2, spacingSteps: 1 });
  });

  it("is no adjustment for any other report — the workspace is reused when the next study opens", () => {
    expect(adjustmentForReport("report-78", stored)).toEqual(NO_PRINT_FORMAT_ADJUSTMENT);
    expect(adjustmentForReport(null, stored)).toEqual(NO_PRINT_FORMAT_ADJUSTMENT);
    expect(adjustmentForReport("report-77", null)).toEqual(NO_PRINT_FORMAT_ADJUSTMENT);
  });
});

describe("formatReportKey", () => {
  it("prefers the signed report row, then the draft, then the study", () => {
    expect(formatReportKey({ linkedReportId: 77, draftId: 5, studyId: 9 })).toBe("report-77");
    expect(formatReportKey({ draftId: 5, studyId: 9 })).toBe("draft-5");
    expect(formatReportKey({ studyId: 9 })).toBe("study-9");
    expect(formatReportKey({})).toBeNull();
  });
});

describe("setPrintFormatStep — the picker's write is the stepper's field", () => {
  it("sets one field to the step it shows and leaves the other alone", () => {
    const spaced = setPrintFormatStep(NO_PRINT_FORMAT_ADJUSTMENT, "spacing", -3);
    expect(spaced).toEqual({ fontSizeSteps: 0, spacingSteps: -3 });
    expect(setPrintFormatStep(spaced, "fontSize", 2)).toEqual({ fontSizeSteps: 2, spacingSteps: -3 });
  });

  it("clamps to the same range the ± control and the server clamp to", () => {
    expect(setPrintFormatStep(NO_PRINT_FORMAT_ADJUSTMENT, "fontSize", 40).fontSizeSteps)
      .toBe(MAX_PRINT_FORMAT_STEPS);
    expect(setPrintFormatStep(NO_PRINT_FORMAT_ADJUSTMENT, "fontSize", -40).fontSizeSteps)
      .toBe(-MAX_PRINT_FORMAT_STEPS);
    expect(setPrintFormatStep({ fontSizeSteps: 3, spacingSteps: 0 }, "fontSize", Number.NaN).fontSizeSteps).toBe(0);
  });

  it("reaches the identical document through either control — which is what one pathway means", () => {
    const pressed = adjustPrintFormat(adjustPrintFormat(NO_PRINT_FORMAT_ADJUSTMENT, "fontSize", 1), "fontSize", 1);
    const chosen = setPrintFormatStep(NO_PRINT_FORMAT_ADJUSTMENT, "fontSize", 2);
    expect(chosen).toEqual(pressed);
    expect(printFormatQuery(chosen)).toBe(printFormatQuery(pressed));
    expect(hasPrintFormatAdjustment(chosen)).toBe(true);
    // Picking "Settings" is the same write as clicking the stepper's middle button.
    expect(setPrintFormatStep(pressed, "fontSize", 0)).toEqual(NO_PRINT_FORMAT_ADJUSTMENT);
    expect(printFormatQuery(setPrintFormatStep(pressed, "fontSize", 0))).toBe("");
  });
});

describe("FONT_SIZE_CHOICES — what the size picker actually offers", () => {
  it("covers the whole accepted range, smallest first, with no gap and no fifth step", () => {
    expect(FONT_SIZE_CHOICES.map((c) => c.steps)).toEqual([-4, -3, -2, -1, 0, 1, 2, 3, 4]);
    expect(FONT_SIZE_CHOICES[0].label).toBe("-4");
    expect(FONT_SIZE_CHOICES[8].label).toBe("+4");
  });

  it("names zero by what it means rather than inventing a size", () => {
    const zero = FONT_SIZE_CHOICES.find((c) => c.steps === 0);
    expect(zero?.label).toBe("Settings");
    expect(zero?.description).toMatch(/clinic's Style settings/);
  });

  it("states the choice as the move it is, because the doors' bases are not one number", () => {
    const larger = FONT_SIZE_CHOICES.find((c) => c.steps === 2);
    expect(larger?.description).toBe(`${2 * CSS_PX_PER_FONT_STEP} px larger prose than the clinic's Style setting`);
    const smaller = FONT_SIZE_CHOICES.find((c) => c.steps === -1);
    expect(smaller?.description).toMatch(/1 px smaller prose/);
    // No option may print an absolute point size: the print page, the .docx and the
    // draft PDF start from different bases, so one label would be true on one door.
    expect(FONT_SIZE_CHOICES.some((c) => /pt\b/.test(c.description) || /pt\b/.test(c.label))).toBe(false);
  });
});

describe("the CSS door — the client fallback preview steps at the server's rates", () => {
  it("emits the door's own literal at no steps, which is what keeps an untouched report byte-identical", () => {
    expect(cssBodyFontSize(NO_PRINT_FORMAT_ADJUSTMENT, 13)).toBe("13pt");
    expect(cssBodyFontSize(null, 13)).toBe("13pt");
    expect(cssGapPx(10, NO_PRINT_FORMAT_ADJUSTMENT)).toBe(10);
    expect(cssSectionGapPx(12, NO_PRINT_FORMAT_ADJUSTMENT)).toBe(12);
    expect(cssLineHeight(1.6, NO_PRINT_FORMAT_ADJUSTMENT)).toBe("1.6");
  });

  it("writes the font step the server's way: px added to the pt base, sign spelled out", () => {
    expect(cssBodyFontSize({ fontSizeSteps: 2, spacingSteps: 0 }, 13)).toBe("calc(13pt + 2px)");
    expect(cssBodyFontSize({ fontSizeSteps: -2, spacingSteps: 0 }, 13)).toBe("calc(13pt - 2px)");
    // A spacing press must not move the prose, and a font press must not move the gaps.
    expect(cssBodyFontSize({ fontSizeSteps: 0, spacingSteps: 4 }, 13)).toBe("13pt");
    expect(cssGapPx(10, { fontSizeSteps: 3, spacingSteps: 0 })).toBe(10);
  });

  it("moves 3 px a press inside the body and 4 px at a section start", () => {
    const a = { fontSizeSteps: 0, spacingSteps: 2 };
    expect(cssGapPx(10, a)).toBe(16);
    expect(cssSectionGapPx(12, a)).toBe(20);
    expect(cssLineHeight(1.6, a)).toBe("1.70");
  });

  it("does NOT floor a CSS gap at zero, because the server does not floor its own", () => {
    // Word and PDF clamp at 0 (a sheet whose next block starts above the last one
    // would collide); CSS takes a negative margin and the letter-pad page emits
    // one, so flooring here would stop the fallback moving where the page moves.
    expect(cssGapPx(10, { fontSizeSteps: 0, spacingSteps: -4 })).toBe(-2);
    expect(cssSectionGapPx(12, { fontSizeSteps: 0, spacingSteps: -4 })).toBe(-4);
  });

  /**
   * The rates above are not this module's invention — they are the server's, and
   * this test is what stops the two CSS doors from quietly acquiring different
   * arithmetic. Read off the server's own source rather than imported: the ERP
   * package does not depend on `@workspace/api-server`, and a cross-package import
   * that resolves at my desk is the one that goes red in CI.
   */
  it("agrees with institutionalReportStyle.ts on every rate and on the clamp", () => {
    const serverSrc = readFileSync(
      new URL("../../../api-server/src/lib/institutionalReportStyle.ts", import.meta.url),
      "utf8",
    );
    const constOf = (name: string): number => {
      const m = serverSrc.match(new RegExp(`^(?:export )?const ${name} = ([0-9.]+);`, "m"));
      if (!m) throw new Error(`institutionalReportStyle.ts no longer declares \`${name}\` as a number constant`);
      return Number(m[1]);
    };
    const step1 = { fontSizeSteps: 1, spacingSteps: 1 };

    expect(cssGapPx(0, step1) - 0).toBe(constOf("GAP_STEP_PX"));
    expect(cssSectionGapPx(0, step1) - 0).toBe(constOf("SECTION_GAP_STEP_PX"));
    expect(Number((parseFloat(cssLineHeight(0, step1)) - 0).toFixed(2))).toBe(constOf("LINE_HEIGHT_STEP"));
    const fontPx = Number(cssBodyFontSize(step1, 13).match(/(\d+)px\)/)?.[1]);
    expect(fontPx).toBe(constOf("FONT_STEP_PX"));
    expect(MAX_PRINT_FORMAT_STEPS).toBe(constOf("MAX_FORMAT_STEPS"));
  });
});
