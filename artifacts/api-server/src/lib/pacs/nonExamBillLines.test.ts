/**
 * Pure tests for the booked-add-on reference list.
 *
 * The direction that matters here is asymmetric, and every test below is on that
 * side of it: putting a real examination on the list loses a film its only bill,
 * while leaving an add-on off it costs a trip to the Match Center. So the list is
 * pinned against the catalogue names that are genuinely shot as studies, measured
 * on production over the 45 days to 26 Nov 2026.
 */
import { describe, expect, it } from "vitest";
import {
  NON_EXAM_TEST_CODES,
  isNonExamBillLine,
  normalizeTestCode,
  preferExamBillLines,
} from "./nonExamBillLines";

describe("nonExamBillLines", () => {
  it("lists the booked add-ons, by code", () => {
    expect([...NON_EXAM_TEST_CODES].sort()).toEqual([
      "CONTRATCT",
      "CTCONTRASTb",
      "FILM",
      "MRICONT",
      "PENDRIVE",
    ]);
  });

  it("reads a code the way the catalogue stores it", () => {
    expect(isNonExamBillLine("MRICONT")).toBe(true);
    expect(isNonExamBillLine("PENDRIVE")).toBe(true);
    expect(isNonExamBillLine("FILM")).toBe(true);
    // Owner ruling 26 Nov 2026 on the two CT lines: "is contrast will have no
    // study. its just contrast".
    expect(isNonExamBillLine("CONTRATCT")).toBe(true);
    expect(isNonExamBillLine("CTCONTRASTb")).toBe(true);
    // Desk-entered codes have been seen padded and mixed-case; a strict Set.has on
    // the raw value would stop suppressing anything typed differently from the list.
    expect(isNonExamBillLine(" mricont ")).toBe(true);
    // `CTCONTRASTb` is the one catalogue entry with a lowercase tail, so this is
    // also the proof that a code typed in either spelling is recognised.
    expect(normalizeTestCode(" CTCONTRASTb ")).toBe("CTCONTRASTB");
    expect(isNonExamBillLine("ctcontrastB")).toBe(true);
  });

  /**
   * Every entry must be reachable through the lookup that reads it, since the list
   * is the only place a code is written down. This is not a formality: the Set was
   * built from the raw literals until the ruling added `CTCONTRASTb`, the one entry
   * whose catalogue spelling is not uppercase. Lookups normalize, the stored key did
   * not, so that code would have been inert — the test above naming it passed only
   * after the Set was normalized on the way in.
   */
  it("reaches every code it lists, in either spelling", () => {
    for (const code of NON_EXAM_TEST_CODES) {
      expect(isNonExamBillLine(code), `${code} as the catalogue writes it`).toBe(true);
      expect(isNonExamBillLine(` ${code.toLowerCase()} `), `${code} lower and padded`).toBe(
        true,
      );
      expect(isNonExamBillLine(code.toUpperCase()), `${code} uppercased`).toBe(true);
    }
  });

  it("treats an unknown or missing code as an examination", () => {
    expect(isNonExamBillLine(null)).toBe(false);
    expect(isNonExamBillLine(undefined)).toBe(false);
    expect(isNonExamBillLine("")).toBe(false);
    expect(isNonExamBillLine("MRI038")).toBe(false);
  });

  /**
   * The rule is keyed on the code, never the name. Every one of these is billed,
   * examined and filmed, and a `name ~ CONTRAST` test — the obvious shorter
   * implementation — would have removed all of them from the matcher's view.
   * Measured acquisition over 45 days is in the comments.
   */
  it("does not mistake a contrast examination for an add-on", () => {
    // Billed lines whose NAME carries "CONTRAST" and which are examined and
    // filmed for their own sake. Production 45-day lines/films in brackets.
    const realStudies = [
      "CECTBRAIN", // CE / CONTRAST CT BRAIN (31 / 11)
      "MRI043", // MRI NECK (PLAIN WITH CONTRAST) (1 / 1)
      "MRI049", // MRI PROSTATE (DYNAMIC CONTRAST + SPECTROSCOPY) (0 / 0)
      "MRIBCF", // MRI BRAIN WITH CONTRAST & CISS / FIESTA (0 / 0)
      "MRS", // MRS (SPECTRO) + CONTRAST + BRAIN (SCREENING) (0 / 0)
      "MRI001", // DYNAMIC MR SELLA WITH CONTRAST (0 / 0)
      "MRCP", // MRCP (16 / 16) — no "CONTRAST" in the name at all
    ];
    for (const code of realStudies) {
      expect(isNonExamBillLine(code), `${code} is an examination`).toBe(false);
    }
  });

  it("sets aside an add-on line while an examination remains", () => {
    const pool = [
      { studyId: 19166, nonExamBillLine: false },
      { studyId: 19167, nonExamBillLine: true },
    ];
    expect(preferExamBillLines(pool, (c) => c.nonExamBillLine).map((c) => c.studyId)).toEqual([
      19166,
    ]);
  });

  it("falls back to the whole pool when every line is an add-on", () => {
    // MRI CONTRAST is billed 86 times in 45 days and shot on its own once. A film
    // whose only unclaimed bill line is the contrast must still reach it, or the
    // rule trades an ambiguity for a permanent refusal.
    const pool = [
      { studyId: 1, nonExamBillLine: true },
      { studyId: 2, nonExamBillLine: true },
    ];
    expect(preferExamBillLines(pool, (c) => c.nonExamBillLine).map((c) => c.studyId)).toEqual([
      1, 2,
    ]);
  });

  it("leaves an empty pool empty and the caller's array untouched", () => {
    const pool = [{ studyId: 7, nonExamBillLine: true }];
    expect(preferExamBillLines([], () => true)).toEqual([]);
    preferExamBillLines(pool, (c) => c.nonExamBillLine);
    expect(pool).toEqual([{ studyId: 7, nonExamBillLine: true }]);
  });
});
