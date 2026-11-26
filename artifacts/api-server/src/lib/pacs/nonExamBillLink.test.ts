/**
 * What the booked-add-on list does to the two auto-link lanes.
 *
 * Every case here is a shape measured on production on 26 Nov 2026, from the six
 * films the nightly bill-link reconciler refused as "ambiguous". The refusals were
 * not weak evidence — they were two equally strong candidates for one film, which
 * is the one thing a unique-winner rule cannot decide. These tests pin both
 * directions: the films the list unsticks, and the two it must leave alone. The CT
 * contrast case is the exception — its shape is built from the catalogue, because
 * no CT film was in that batch of refusals.
 */
import { describe, expect, it } from "vitest";
import type { BilledTestInput, DicomInput } from "./matchingEngine";
import {
  nameReferralAutoLinkPool,
  pickNameReferralSuggestions,
  rankBillCandidate,
  selectUniqueNameReferralAutoLink,
} from "./nameReferralLink";
import { selectUniqueAutoLinkCandidate } from "./worklistBillingLink";

const PATIENT = "Tiecheck Patient";
const UHID = "UHID-TIECHECK";

/**
 * An MR film as the console sends it, carrying the ERP UHID in PatientID.
 *
 * That is what makes the fixture worth having: the legs add up to the 90/GREEN
 * production measured on the refused films (UHID 30 + name 20 + modality 10 +
 * description 10 + date 10 + sex 5 + age 5), so the tie below is the real one and
 * not a fixture artefact of two blank rows.
 */
function film(over: Partial<DicomInput> = {}): DicomInput {
  return {
    patientName: PATIENT,
    dicomPatientId: UHID,
    age: "40Y",
    sex: "F",
    modality: "MR",
    studyDescription: "MRI BRAIN + MRI CONTRAST",
    accessionNumber: "",
    studyDate: "20261125",
    referringDoctor: null,
    ...over,
  };
}

/** A billed radiology_studies row on the same patient, same modality, same day. */
function line(id: number, over: Partial<BilledTestInput> = {}): BilledTestInput {
  return {
    id,
    patientId: 701,
    patientName: PATIENT,
    patientUHID: UHID,
    age: "40 Y",
    sex: "F",
    // Overridden by every case; declared here so the spread keeps the required
    // `string` rather than widening to `string | undefined`.
    testName: "MRI BRAIN",
    modality: "MR",
    accessionNumber: `ACC-TIECHECK-${id}`,
    billNumber: "BILL-TIECHECK",
    studyDate: "2026-11-25",
    referringDoctor: null,
    ...over,
  };
}

const BRAIN = { testName: "MRI BRAIN" };
/** Film 15629's two lines: `MRI B` and `MRICONT` on bill 15561. */
const brain = { ...BRAIN, testCode: "MRI B" };
const contrast = { testName: "MRI CONTRAST", testCode: "MRICONT" };

function asPool(ranked: ReturnType<typeof rankBillCandidate>[]) {
  return ranked.map((c) => ({
    studyId: c.studyId,
    points: c.points,
    score: c.score,
    nonExamBillLine: c.nonExamBillLine,
  }));
}

describe("non-exam bill lines in the bill-link lanes", () => {
  it("reproduces the production tie that stalled the films", () => {
    const ranked = [
      // No code carried: the state before this rule existed.
      rankBillCandidate(film(), line(19166, BRAIN)),
      rankBillCandidate(film(), line(19167, { testName: "MRI CONTRAST" })),
    ];
    // Both are the patient's own, MR, same day, and each shares the word "mri"
    // with the film's description, so the scorer cannot separate them and the
    // unique-winner gap rule refuses the pair.
    expect(ranked[0]!.points).toBe(90);
    expect(ranked[0]!.points).toBe(ranked[1]!.points);
    expect(ranked[0]!.score).toBe("GREEN");
    expect(ranked.every((c) => c.autoLinkEligible)).toBe(true);
    expect(selectUniqueNameReferralAutoLink(ranked)).toBeNull();
    expect(selectUniqueAutoLinkCandidate(asPool(ranked))).toBeNull();
  });

  it("links the examination when the sibling line is a booked add-on", () => {
    const ranked = [
      rankBillCandidate(film(), line(19166, brain)),
      rankBillCandidate(film(), line(19167, contrast)),
    ];
    expect(ranked[1]!.nonExamBillLine).toBe(true);
    expect(selectUniqueNameReferralAutoLink(ranked)?.studyId).toBe(19166);
    // Lane 2 (patient-scoped) reads the same catalogue code through its own
    // selector, which is where four of the six films were dying.
    expect(selectUniqueAutoLinkCandidate(asPool(ranked))?.studyId).toBe(19166);
  });

  it("reports the film as decided rather than ambiguous", () => {
    const ranked = [
      rankBillCandidate(film(), line(19166, brain)),
      rankBillCandidate(film(), line(19167, contrast)),
    ];
    // The refusal reason an operator reads is counted on this same pool, so a
    // film with one real study and one contrast charge no longer comes back
    // "ambiguous name±referral match (try DICOM Match Center)".
    expect(nameReferralAutoLinkPool(ranked).map((c) => c.studyId)).toEqual([19166]);
  });

  it("still links a film whose only unclaimed line is the add-on", () => {
    // MRI CONTRAST is billed 86 times in 45 days and shot as its own study once.
    // Demoting is not removing: with no examination left in the pool the add-on
    // must still win, or the rule trades a tie for a permanent refusal. (The other
    // line is the visit's pen-drive charge, which is not link-eligible at all.)
    const ranked = [
      rankBillCandidate(
        film({ studyDescription: "MRI CONTRAST" }),
        line(19167, contrast),
      ),
      rankBillCandidate(
        film({ studyDescription: "MRI CONTRAST" }),
        line(19168, {
          testName: "PEN DRIVE / CD STORAGE",
          testCode: "PENDRIVE",
          modality: "US",
        }),
      ),
    ];
    expect(ranked.map((c) => c.autoLinkEligible)).toEqual([true, false]);
    expect(nameReferralAutoLinkPool(ranked).map((c) => c.studyId)).toEqual([19167]);
    expect(selectUniqueNameReferralAutoLink(ranked)?.studyId).toBe(19167);
  });

  /**
   * Film 15747 and film 15726, unchanged. `MR ANGIOGRAPHY` and `CT PNS` are
   * examinations: an MRI booked as BRAIN + MRA is two studies the machine really
   * does shoot, and resolving that is a billing decision (task #70), not a matcher
   * rule. The production audit recorded these as 90 against 80 and 50 against 50 —
   * below the gap either way, so the refusal stands and a human picks.
   */
  it("leaves a tie between two examinations refused", () => {
    const mra = [
      rankBillCandidate(
        film({ studyDescription: "MRI BRAIN + MRA" }),
        line(19315, brain),
      ),
      rankBillCandidate(
        film({ studyDescription: "MRI BRAIN + MRA" }),
        line(19316, { testName: "MR ANGIOGRAPHY", testCode: "MRIANGIO" }),
      ),
    ];
    expect(mra.map((c) => c.points)).toEqual([90, 80]);
    expect(selectUniqueNameReferralAutoLink(mra)).toBeNull();
    expect(nameReferralAutoLinkPool(mra).length).toBe(2);

    const ct = [
      rankBillCandidate(
        film({ modality: "CT", studyDescription: null }),
        line(19306, { modality: "CT", testName: "NCCT HEAD", testCode: "CT030" }),
      ),
      rankBillCandidate(
        film({ modality: "CT", studyDescription: null }),
        line(19307, { modality: "CT", testName: "CT PNS", testCode: "CTPNS" }),
      ),
    ];
    expect(ct[0]!.points).toBe(ct[1]!.points);
    expect(selectUniqueNameReferralAutoLink(ct)).toBeNull();
  });

  /**
   * The CT leg of the owner's 26 Nov ruling ("is contrast will have no study. its
   * just contast"), in the shape the code really appears in: a plain head booked
   * with a contrast dose on one bill. `CONTRATCT` is 11 bill lines with 1 film over
   * the 45 days to 26 Nov, so the pair is measured on production, but unlike the
   * fixtures above it is not one of the six refused films — none of those were CT
   * contrast ties, so the shape is constructed from the catalogue.
   */
  it("links the CT examination over a booked contrast dose", () => {
    const ctFilm = film({ modality: "CT", studyDescription: "CT HEAD PLAIN + CONTRAST" });
    const ranked = [
      rankBillCandidate(
        ctFilm,
        line(19306, { modality: "CT", testName: "NCCT HEAD", testCode: "CT030" }),
      ),
      rankBillCandidate(
        ctFilm,
        line(19307, { modality: "CT", testName: "CT CONTRAST BRAIN", testCode: "CONTRATCT" }),
      ),
    ];
    // "head" links to the first line and "contrast" to the second, and the word leg
    // is worth the same 10 either way, so the scorer ties and only the code decides.
    expect(ranked.map((c) => c.points)).toEqual([90, 90]);
    expect(ranked[1]!.nonExamBillLine).toBe(true);
    expect(selectUniqueNameReferralAutoLink(ranked)?.studyId).toBe(19306);
    expect(selectUniqueAutoLinkCandidate(asPool(ranked))?.studyId).toBe(19306);
    expect(nameReferralAutoLinkPool(ranked).map((c) => c.studyId)).toEqual([19306]);
  });

  it("puts the examination above the add-on in the Match Center list, and keeps both", () => {
    // No UHID on the film, so this is the name±referral lane the queue shows.
    const nameOnly = film({ dicomPatientId: null });
    const ranked = [
      rankBillCandidate(nameOnly, line(19167, contrast)),
      rankBillCandidate(nameOnly, line(19166, brain)),
    ];
    expect(ranked.every((c) => c.lane === "name_referral")).toBe(true);
    expect(ranked[0]!.points).toBe(ranked[1]!.points);
    expect(pickNameReferralSuggestions(ranked, 5).map((c) => c.studyId)).toEqual([
      19166, 19167,
    ]);
  });
});
