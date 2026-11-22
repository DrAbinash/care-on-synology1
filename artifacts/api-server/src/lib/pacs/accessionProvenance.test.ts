/**
 * The accession-provenance rule, on its own, with no database.
 *
 * WHY THIS FILE EXISTS
 * `radiology_worklist.accession_number` is read by the matching engine as the
 * DICOM-side identifier, worth 50 points on its own — and 50 + name 20 +
 * modality 10 is 80, past the GREEN threshold of 75. The bill linker now copies
 * the bill's accession onto the films that arrive without one, because the
 * X-ray console's print forwards carry none (measured on production 22 Nov:
 * 0 of the last 42 DX rows had an accession) and the desk needs the film to be
 * nameable on screen, on the printed report and in an accession-keyed lookup.
 *
 * That copy is the dangerous part: a value CARE wrote for itself, read back as
 * if the modality had sent it, is a link that approves itself. The rule that
 * keeps the copy and keeps the score apart is small enough to state in one
 * file, so it is stated in one file and tested here without a database — the
 * request-level proof that the copy really does not score lives in
 * `xrayPrintForwardBillLink.request.test.ts`, which needs PostgreSQL.
 */
import { describe, expect, it } from "vitest";
import {
  ACCESSION_PROVENANCE,
  accessionForScoring,
  accessionIntakeWrite,
  carriedAccessionWrite,
} from "./accessionProvenance";

describe("accession provenance", () => {
  describe("what intake writes", () => {
    it("labels an accession the modality sent as PACS_INTAKE", () => {
      expect(accessionIntakeWrite({ accessionNumber: "", accessionProvenance: null }, "ACC-123")).toEqual({
        accessionNumber: "ACC-123",
        accessionProvenance: ACCESSION_PROVENANCE.pacsIntake,
      });
    });

    it("keeps a carried accession when the same film is pushed again with none", () => {
      const carried = {
        accessionNumber: "ACC-9",
        accessionProvenance: ACCESSION_PROVENANCE.carriedFromBill,
      };
      // Orthanc re-ingests a study routinely, and every one of those pushes is
      // as blank as the first. Without this the linker's copy is erased every
      // time the film re-arrives, and the row goes back to being nameless.
      expect(accessionIntakeWrite(carried, "")).toEqual({
        accessionNumber: "ACC-9",
        accessionProvenance: ACCESSION_PROVENANCE.carriedFromBill,
      });
      expect(accessionIntakeWrite(carried, null)).toEqual({
        accessionNumber: "ACC-9",
        accessionProvenance: ACCESSION_PROVENANCE.carriedFromBill,
      });
      expect(accessionIntakeWrite(carried, "   ")).toEqual({
        accessionNumber: "ACC-9",
        accessionProvenance: ACCESSION_PROVENANCE.carriedFromBill,
      });
    });

    it("never leaves a label describing an accession that is not there", () => {
      // A legacy row: an accession of unknown provenance. A blank push must not
      // keep the number (the film says it has none) and must not keep a label
      // either — a provenance that describes a missing value is a lie that
      // later reads as evidence.
      expect(accessionIntakeWrite({ accessionNumber: "OLD", accessionProvenance: null }, "")).toEqual({
        accessionNumber: "",
        accessionProvenance: null,
      });
      expect(accessionIntakeWrite({ accessionNumber: "", accessionProvenance: null }, "")).toEqual({
        accessionNumber: "",
        accessionProvenance: null,
      });
      expect(accessionIntakeWrite(null, "")).toEqual({ accessionNumber: "", accessionProvenance: null });
    });

    it("lets a real accession replace a carried one", () => {
      // The modality finally sent an accession. That is better evidence than
      // the copy, so it wins and says so.
      expect(
        accessionIntakeWrite(
          { accessionNumber: "COPIED", accessionProvenance: ACCESSION_PROVENANCE.carriedFromBill },
          "REAL",
        ),
      ).toEqual({ accessionNumber: "REAL", accessionProvenance: ACCESSION_PROVENANCE.pacsIntake });
    });
  });

  describe("what the matcher is allowed to see", () => {
    it("hides a carried accession", () => {
      expect(
        accessionForScoring({
          accessionNumber: "ACC-9",
          accessionProvenance: ACCESSION_PROVENANCE.carriedFromBill,
        }),
      ).toBe("");
    });

    it("shows an accession the modality sent", () => {
      expect(
        accessionForScoring({
          accessionNumber: "  ACC-9  ",
          accessionProvenance: ACCESSION_PROVENANCE.pacsIntake,
        }),
      ).toBe("ACC-9");
    });

    it("shows a legacy accession whose provenance is unknown", () => {
      // NULL means "we do not know where this came from", and that is not the
      // same as knowing it was copied. Reading it is the status quo; hiding it
      // would silently unmatch every film that predates the column.
      expect(accessionForScoring({ accessionNumber: "ACC-9", accessionProvenance: null })).toBe("ACC-9");
    });

    it("shows nothing for a row that has no accession at all", () => {
      expect(accessionForScoring({ accessionNumber: "", accessionProvenance: null })).toBe("");
      expect(accessionForScoring(null)).toBe("");
      expect(accessionForScoring(undefined)).toBe("");
    });
  });

  describe("what the bill linker may copy", () => {
    it("copies the bill's accession onto a row that has none", () => {
      expect(
        carriedAccessionWrite({ rowAccession: "", rowProvenance: null, studyAccession: "ACC-9" }),
      ).toEqual({ accessionNumber: "ACC-9", accessionProvenance: ACCESSION_PROVENANCE.carriedFromBill });
      expect(
        carriedAccessionWrite({ rowAccession: null, rowProvenance: null, studyAccession: "ACC-9" }),
      ).toEqual({ accessionNumber: "ACC-9", accessionProvenance: ACCESSION_PROVENANCE.carriedFromBill });
    });

    it("never overwrites an accession the modality sent", () => {
      // This lane does not rewrite a DICOM header with an ERP guess.
      expect(
        carriedAccessionWrite({
          rowAccession: "REAL",
          rowProvenance: ACCESSION_PROVENANCE.pacsIntake,
          studyAccession: "ACC-9",
        }),
      ).toBeNull();
    });

    it("never overwrites a legacy accession of unknown provenance", () => {
      expect(
        carriedAccessionWrite({ rowAccession: "LEGACY", rowProvenance: null, studyAccession: "ACC-9" }),
      ).toBeNull();
    });

    it("rewrites a carried accession when the link moves to another bill", () => {
      // A carried value describes the link, so one that outlives its link would
      // file the film under a bill it no longer belongs to.
      expect(
        carriedAccessionWrite({
          rowAccession: "OLD",
          rowProvenance: ACCESSION_PROVENANCE.carriedFromBill,
          studyAccession: "NEW",
        }),
      ).toEqual({ accessionNumber: "NEW", accessionProvenance: ACCESSION_PROVENANCE.carriedFromBill });
    });

    it("does nothing when the bill has no accession to carry", () => {
      expect(
        carriedAccessionWrite({ rowAccession: "", rowProvenance: null, studyAccession: "" }),
      ).toBeNull();
      expect(
        carriedAccessionWrite({ rowAccession: "", rowProvenance: null, studyAccession: null }),
      ).toBeNull();
    });
  });
});
