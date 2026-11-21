/**
 * The shipped-content control for the printed-format rules (Q125-Q128).
 *
 * `lib/report-quality/src/text/houseFormat.test.ts` arms each rule against text
 * written to trip it. That is only half of what a report-facing rule has to
 * prove: the other half is that it stays shut on the prose this clinic actually
 * prints. This is that half, run where the gold reports live, over every case in
 * the ten-examination corpus — both polarities, findings, impression, technique,
 * recommendation and clinical history.
 *
 * It is a separate file from `clinicalGolden.test.ts` on purpose. That suite
 * already asserts an exact noise floor (`CLEAN_REPORT_NOISE`) across the engines,
 * and it counts a rule firing on a correct report as noise to be declared. A
 * house-format rule appearing there would be an invitation to declare the false
 * positive instead of deleting the pattern.
 */
import { describe, expect, it } from "vitest";
import { houseFormatWarnings } from "@workspace/report-quality";
import { GOLDEN_CASES } from "./index";

describe("house format stays silent on the golden corpus", () => {
  it("has a corpus to be silent about", () => {
    // An empty probe proves nothing: a test that reads no cases passes forever.
    expect(GOLDEN_CASES.length).toBeGreaterThanOrEqual(20);
  });

  for (const testCase of GOLDEN_CASES) {
    it(`${testCase.key} (${testCase.polarity}) carries no format warning`, () => {
      const warnings = houseFormatWarnings({
        findings: testCase.report.findings,
        impression: testCase.report.impression,
        technique: testCase.report.technique,
        recommendation: testCase.report.recommendation,
        clinicalHistory: testCase.report.clinicalHistory,
      });
      expect(warnings).toEqual([]);
    });
  }
});
