import { describe, expect, it } from "vitest";
import type { BilledTestInput, DicomInput } from "./matchingEngine";
import { CONSOLE_KEY_REASON_HEAD } from "./consoleStudyKey";
import { EXAM_REGION_MISMATCH_PREFIX, EXAM_REGION_REASON } from "./xrayExamText";
import {
  billToArrivalMinutes,
  capNameReferralAutoScore,
  classifyMatchLane,
  normalizeStudyDateIso,
  pickNameReferralSuggestions,
  rankBillCandidate,
  regionIsSoleDisambiguator,
  selectUniqueNameReferralAutoLink,
  studyDateSearchWindow,
} from "./nameReferralLink";

function dicom(over: Partial<DicomInput> = {}): DicomInput {
  return {
    patientName: "Pihu Kumari",
    dicomPatientId: "E42561-26-08-27-129",
    age: null,
    sex: "O",
    modality: "US",
    studyDescription: null,
    accessionNumber: "",
    studyDate: "20260827",
    referringDoctor: "Dr Sanjay",
    ...over,
  };
}

function bill(over: Partial<BilledTestInput> & { id: number }): BilledTestInput {
  return {
    patientId: 10,
    patientName: "Pihu Kumari",
    patientUHID: "UHID-999",
    age: "25 Y",
    sex: "F",
    testName: "USG Whole Abdomen",
    modality: "USG",
    accessionNumber: "ACC-20260827-US-01",
    billNumber: "B-1",
    studyDate: "2026-08-27",
    referringDoctor: "Dr. Sanjay Kumar",
    ...over,
  };
}

describe("nameReferralLink", () => {
  it("normalizes DICOM and ERP study dates into a search window", () => {
    expect(normalizeStudyDateIso("20260827")).toBe("2026-08-27");
    expect(normalizeStudyDateIso("2026-08-27")).toBe("2026-08-27");
    expect(studyDateSearchWindow("20260827", 1)).toEqual({
      from: "2026-08-26",
      to: "2026-08-28",
    });
  });

  it("classifies id-key matches separately from name±referral", () => {
    const withAcc = rankBillCandidate(
      dicom({ accessionNumber: "ACC-20260827-US-01", dicomPatientId: null }),
      bill({ id: 1 }),
    );
    expect(classifyMatchLane({
      score: withAcc.score,
      points: withAcc.points,
      reasons: withAcc.reasons,
      warnings: withAcc.warnings,
      examRegionMatch: withAcc.examRegionMatch,
    })).toBe("id_keys");

    const nameOnly = rankBillCandidate(dicom(), bill({ id: 2 }));
    expect(nameOnly.lane).toBe("name_referral");
    expect(nameOnly.suggestable).toBe(true);
    expect(nameOnly.nameSimilarity).toBeGreaterThanOrEqual(0.85);
  });

  it("suggests unique name+doctor match and auto-links when alone", () => {
    const ranked = [
      rankBillCandidate(dicom(), bill({ id: 11 })),
      rankBillCandidate(dicom(), bill({ id: 12, patientName: "Rina Devi", referringDoctor: "Dr Other" })),
    ];
    const suggestions = pickNameReferralSuggestions(ranked, 5);
    expect(suggestions.map((s) => s.studyId)).toEqual([11]);

    const auto = selectUniqueNameReferralAutoLink(ranked);
    expect(auto?.studyId).toBe(11);
    expect(capNameReferralAutoScore(auto!.score === "GREEN" ? "GREEN" : auto!.score)).toBe("YELLOW");
  });

  it("does not auto-link ambiguous same-name pile — suggestions still show", () => {
    const ranked = [
      rankBillCandidate(dicom({ referringDoctor: null }), bill({ id: 1, referringDoctor: null })),
      rankBillCandidate(
        dicom({ referringDoctor: null }),
        bill({ id: 2, patientName: "Pihu Kumari", referringDoctor: null, accessionNumber: "ACC-20260827-US-02" }),
      ),
    ];
    expect(selectUniqueNameReferralAutoLink(ranked)).toBeNull();
    expect(pickNameReferralSuggestions(ranked).length).toBe(2);
  });

  it("blocks auto-link on referring-doctor conflict but may still suggest on strong name", () => {
    const ranked = [
      rankBillCandidate(
        dicom({ referringDoctor: "Dr Sanjay" }),
        bill({ id: 3, referringDoctor: "Dr Completely Different" }),
      ),
    ];
    expect(ranked[0]!.autoLinkEligible).toBe(false);
    expect(ranked[0]!.suggestable).toBe(true);
    expect(selectUniqueNameReferralAutoLink(ranked)).toBeNull();
  });

  it("rejects modality mismatch for suggestions and auto-link", () => {
    const ranked = [
      rankBillCandidate(dicom({ modality: "CT" }), bill({ id: 4, modality: "USG" })),
    ];
    expect(ranked[0]!.suggestable).toBe(false);
    expect(ranked[0]!.autoLinkEligible).toBe(false);
  });

  it("computes bill-to-arrival minutes and stays null when a side is unknown", () => {
    const arrived = new Date("2026-08-27T10:30:00Z");
    expect(
      billToArrivalMinutes({ arrivedAt: arrived, billCreatedAt: new Date("2026-08-27T10:16:00Z") }),
    ).toBe(14);
    expect(
      billToArrivalMinutes({ arrivedAt: arrived, billCreatedAt: new Date("2026-08-27T10:40:00Z") }),
    ).toBe(-10);
    expect(billToArrivalMinutes({ arrivedAt: arrived, billCreatedAt: null })).toBeNull();
    expect(billToArrivalMinutes({ arrivedAt: null, billCreatedAt: arrived })).toBeNull();
  });

  it("orders equally-scored suggestions by time proximity without changing points", () => {
    const arrived = new Date("2026-08-27T10:30:00Z");
    const far = rankBillCandidate(
      dicom({ referringDoctor: null }),
      bill({ id: 21, referringDoctor: null, billCreatedAt: new Date("2026-08-27T02:00:00Z") }),
      { arrivedAt: arrived },
    );
    const near = rankBillCandidate(
      dicom({ referringDoctor: null }),
      bill({
        id: 22,
        referringDoctor: null,
        accessionNumber: "ACC-20260827-US-02",
        billCreatedAt: new Date("2026-08-27T10:16:00Z"),
      }),
      { arrivedAt: arrived },
    );
    expect(near.points).toBe(far.points);
    expect(near.minutesFromArrival).toBe(14);
    expect(far.minutesFromArrival).toBe(510);
    // `far` is listed first so the reorder can only come from timing.
    expect(pickNameReferralSuggestions([far, near]).map((c) => c.studyId)).toEqual([22, 21]);
  });

  it("never lets time proximity turn an ambiguous same-name pile into an auto-link", () => {
    const arrived = new Date("2026-08-27T10:30:00Z");
    const ranked = [
      rankBillCandidate(
        dicom({ referringDoctor: null }),
        bill({
          id: 31,
          referringDoctor: null,
          billCreatedAt: new Date("2026-08-27T10:29:00Z"),
        }),
        { arrivedAt: arrived },
      ),
      rankBillCandidate(
        dicom({ referringDoctor: null }),
        bill({
          id: 32,
          referringDoctor: null,
          accessionNumber: "ACC-20260827-US-02",
          billCreatedAt: new Date("2026-08-26T01:00:00Z"),
        }),
        { arrivedAt: arrived },
      ),
    ];
    expect(ranked.every((c) => c.autoLinkEligible)).toBe(true);
    expect(selectUniqueNameReferralAutoLink(ranked)).toBeNull();
    expect(pickNameReferralSuggestions(ranked).map((c) => c.studyId)).toEqual([31, 32]);
  });

  it("keeps the existing order when no arrival time is supplied", () => {
    const a = rankBillCandidate(dicom(), bill({ id: 41 }));
    const b = rankBillCandidate(
      dicom(),
      bill({ id: 42, patientName: "Rina Devi", referringDoctor: "Dr Other" }),
    );
    expect(a.minutesFromArrival).toBeNull();
    expect(pickNameReferralSuggestions([a, b]).map((c) => c.studyId)).toEqual([41]);
  });
});

/**
 * The two liberal X-ray legs, seen from the lane that has to decide with them.
 *
 * Basis: of the six X-ray "ambiguous name±referral" refusals measured in a 7-day
 * window, every one was the same patient with two CR bills that day — name,
 * modality, date and sex identical, so nothing in the old scoring could separate
 * them and the gap rule refused both. The film itself carries the answer: the
 * console burns `C-SpineAP` onto the image, and the desk billed `X-RAY CERVICAL
 * SPINE AP/LAT` and `X-RAY KUB` on the same slip.
 */
describe("X-ray body-region and console-key legs in Lane B", () => {
  const film = (over: Partial<DicomInput> = {}): DicomInput =>
    dicom({
      patientName: "Patient Alpha",
      modality: "DX",
      studyDate: "20261113",
      accessionNumber: "",
      dicomPatientId: null,
      referringDoctor: null,
      sex: "F",
      studyDescription: "C-SpineAP",
      ...over,
    });

  const xrBill = (id: number, over: Partial<BilledTestInput> = {}): BilledTestInput =>
    bill({
      id,
      patientName: "PATIENT ALPHA",
      modality: "CR",
      testName: "X-RAY CERVICAL SPINE AP/LAT",
      studyDate: "2026-11-13",
      accessionNumber: `ACC-X-${id}`,
      patientUHID: "P-90001",
      referringDoctor: null,
      sex: "F",
      ...over,
    });

  it("links the bill whose region the film names", () => {
    const cervical = rankBillCandidate(film(), xrBill(101));
    const kub = rankBillCandidate(film(), xrBill(102, { testName: "X-RAY KUB" }));
    expect(cervical.examRegionMatch).toBe(true);
    expect(kub.examRegionMatch).toBe(false);
    expect(kub.warnings.some((w) => w.startsWith(EXAM_REGION_MISMATCH_PREFIX))).toBe(true);
    expect(selectUniqueNameReferralAutoLink([cervical, kub])?.studyId).toBe(101);
  });

  it("still refuses the tie when the film names no region at all", () => {
    // The control for the test above: same patient, same two bills, same day.
    // Only the film's own text changed, and with it the answer — which is what
    // makes the region the evidence rather than the fixture. This is a print
    // forward (`Print Job dicom:…`), the shape Orthanc gives every CS-7 film.
    const blind = film({ studyDescription: "Print Job dicom:1.2.826.0.1.3680043.8.498.135791" });
    const a = rankBillCandidate(blind, xrBill(101));
    const b = rankBillCandidate(blind, xrBill(102, { testName: "X-RAY KUB" }));
    expect(a.points).toBe(b.points);
    expect(a.examRegionMatch).toBe(false);
    expect(b.examRegionMatch).toBe(false);
    expect(selectUniqueNameReferralAutoLink([a, b])).toBeNull();
  });

  it("refuses when both bills name the film's region", () => {
    // One cervical film, two cervical bills: the region cannot say which one is
    // his, and inventing an answer here is how a film lands on the wrong slip.
    const two = [
      rankBillCandidate(film(), xrBill(111)),
      rankBillCandidate(film(), xrBill(112, { testName: "X-RAY C-SPINE AP" })),
    ];
    expect(two.every((c) => c.examRegionMatch)).toBe(true);
    expect(selectUniqueNameReferralAutoLink(two)).toBeNull();
  });

  it("uses the region only when it is the sole thing that separates them", () => {
    expect(regionIsSoleDisambiguator([{ examRegionMatch: true }, { examRegionMatch: false }])).toBe(true);
    expect(regionIsSoleDisambiguator([{ examRegionMatch: true }, { examRegionMatch: true }])).toBe(false);
    expect(regionIsSoleDisambiguator([{ examRegionMatch: false }, { examRegionMatch: false }])).toBe(false);
    // One candidate is not a tie; the caller already returned it on its own.
    expect(regionIsSoleDisambiguator([{ examRegionMatch: true }])).toBe(false);
  });

  it("scores the console's day+month+UHID key without leaving Lane B", () => {
    const keyed = rankBillCandidate(
      film({ dicomPatientId: "13 NOV 90001" }),
      xrBill(131, { patientUHID: "P-90001", testName: "X-RAY KUB" }),
    );
    expect(keyed.reasons.some((r) => r.startsWith(CONSOLE_KEY_REASON_HEAD))).toBe(true);
    // Not an id_keys row: `classifyMatchLane` reserves that for a key the
    // modality echoed back, and the owner closed "trust a unique UHID hit" on
    // 19 Nov. The name floor still has to be met on its own.
    expect(keyed.lane).toBe("name_referral");
  });

  it("refuses a console key that names a different day than the film's", () => {
    const mismatched = rankBillCandidate(
      film({ dicomPatientId: "11NOV90001" }),
      xrBill(132, { patientUHID: "P-90001", testName: "X-RAY KUB" }),
    );
    expect(mismatched.reasons.some((r) => r.startsWith(CONSOLE_KEY_REASON_HEAD))).toBe(false);
  });

  it("leaves ultrasound, MRI and CT byte-for-byte where they were", () => {
    // The justification for leniency is that this console burns the name and the
    // exam onto the image. That is not true of the others, so the legs are gated
    // and their candidates must never carry the flag — which is also why the
    // region tie-break cannot fire for them.
    const usg = rankBillCandidate(
      dicom({ studyDescription: "USG WHOLE ABDOMEN", referringDoctor: null }),
      bill({ id: 141, testName: "USG WHOLE ABDOMEN", referringDoctor: null }),
    );
    expect(usg.examRegionMatch).toBe(false);
    expect(usg.reasons.some((r) => r.startsWith(EXAM_REGION_REASON))).toBe(false);
    expect(usg.warnings.some((w) => w.startsWith(EXAM_REGION_MISMATCH_PREFIX))).toBe(false);

    const mr = rankBillCandidate(
      dicom({ modality: "MR", studyDescription: "MRI ABDOMEN", referringDoctor: null }),
      bill({ id: 142, modality: "MR", testName: "MRI ABDOMEN", referringDoctor: null }),
    );
    expect(mr.examRegionMatch).toBe(false);
    expect(mr.reasons.some((r) => r.startsWith(CONSOLE_KEY_REASON_HEAD))).toBe(false);

    const ct = rankBillCandidate(
      dicom({ modality: "CT", studyDescription: "CT ABDOMEN", dicomPatientId: "13NOV90001", referringDoctor: null }),
      bill({ id: 143, modality: "CT", testName: "CT ABDOMEN", patientUHID: "P-90001", referringDoctor: null }),
    );
    expect(ct.examRegionMatch).toBe(false);
    expect(ct.reasons.some((r) => r.startsWith(CONSOLE_KEY_REASON_HEAD))).toBe(false);
  });

  it("cannot be talked into a conflict by a physician read off the composite", () => {
    // `Patient Epsilon 8Y Sanjay Kumar, MD` — the tail is a name in a field
    // that also holds the patient's age, and on a paediatric film it is often
    // the father. Agreement earns the bonus; disagreement must not refuse a
    // link that the name alone deserved. The fixture's tail is measurably a
    // different physician from the bill's (referringDoctorSimilarity 0.364).
    const composite = rankBillCandidate(
      film({ referringDoctor: "Dr. Sanjay Kumar, MD", referringDoctorSource: "composite" }),
      xrBill(151, { referringDoctor: "Dr. A K Singh, MCH", testName: "X-RAY KUB" }),
    );
    const tagged = rankBillCandidate(
      film({ referringDoctor: "Dr. Sanjay Kumar, MD" }),
      xrBill(152, { referringDoctor: "Dr. A K Singh, MCH", testName: "X-RAY KUB" }),
    );
    expect(composite.autoLinkEligible).toBe(true);
    expect(tagged.autoLinkEligible).toBe(false);
    expect(tagged.warnings.some((w) => w.startsWith("Referring doctor name differs"))).toBe(true);
    expect(composite.warnings.some((w) => w.startsWith("Referring doctor name differs"))).toBe(false);
  });
});
