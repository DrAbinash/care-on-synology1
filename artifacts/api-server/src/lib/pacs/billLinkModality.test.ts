/**
 * Which films the bill-link lane is allowed to look at, and what the matcher
 * believes about their modality once it does.
 *
 * Two separate gates have to agree for a film with no accession to reach a bill:
 * the intake lane must include its modality, and the scoring engine must not
 * treat its modality as a contradiction. Only one of them is a policy decision,
 * and the pair of them is why "just widen the gate" is not a one-line change.
 *
 * Pure functions — no database, no clock. Measured basis for the OT rule is in
 * matchingEngine.ts#modMap; the case that matters most here is the one that must
 * stay refused.
 */
import { describe, expect, it } from "vitest";
import { calculateMatchScore, type BilledTestInput, type DicomInput } from "./matchingEngine";
import { BILL_LINK_LANE_MODALITIES, isBillLinkLaneModality } from "./nameReferralLink";
import { XRAY_AUTO_GREEN_METHOD, qualifiesForXrayAutoGreen } from "./xrayAutoGreen";

/** The one leg under test is modality, so everything else is held constant. */
const film = (modality: string): DicomInput => ({
  patientName: "Anjali Barman",
  modality,
  accessionNumber: "",
  studyDate: "2026-11-10",
  age: "35Y",
  sex: "F",
  studyDescription: "Chest PA",
});

const bill = (modality: string): BilledTestInput => ({
  id: 1,
  patientId: 1,
  patientName: "Anjali Barman",
  testName: "X-RAY Chest PA",
  modality,
  accessionNumber: "ACC-20261110-XR-01",
  studyDate: "2026-11-10",
  sex: "F",
  age: "35Y",
});

const mismatched = (w: string[]) => w.some((x) => x.startsWith("MODALITY_MISMATCH"));

describe("isBillLinkLaneModality", () => {
  it.each(["DX", "CR", "OT", "MR", "MRI", "CT"])("asks for %s, whose console sends no accession", (m) => {
    expect(isBillLinkLaneModality(m)).toBe(true);
  });

  it.each(["US", "USG", "DOPPLER", "OB US", "ultrasound"])(
    "still asks for %s — ultrasound aliases must not regress when the list moved",
    (m) => {
      expect(isBillLinkLaneModality(m)).toBe(true);
    },
  );

  it.each(["MG", "MAMMO", "XA", "PET", ""])(
    "leaves %s alone: a modality that echoes its accession is not this lane's problem",
    (m) => {
      expect(isBillLinkLaneModality(m)).toBe(false);
    },
  );

  it("treats a missing modality as no modality", () => {
    expect(isBillLinkLaneModality(null)).toBe(false);
    expect(isBillLinkLaneModality(undefined)).toBe(false);
    expect(isBillLinkLaneModality("   ")).toBe(false);
  });

  it("normalises case and padding the way the consoles send them", () => {
    expect(isBillLinkLaneModality(" mr ")).toBe(true);
    expect(isBillLinkLaneModality("ct")).toBe(true);
  });

  it("lists every modality it matches, so the two cannot drift", () => {
    for (const m of BILL_LINK_LANE_MODALITIES) {
      expect(isBillLinkLaneModality(m)).toBe(true);
    }
  });
});

describe("modality leg for films whose console labels them OT", () => {
  it("reads an OT film against an X-ray bill as agreement, not contradiction", () => {
    const result = calculateMatchScore(film("OT"), bill("CR"));
    // MODALITY_MISMATCH is critical: it forces RED whatever else agrees, and the
    // print-SCP labels every real X-ray film OT. Without this the lane can be
    // opened to OT and still refuse all of them.
    expect(mismatched(result.warnings), JSON.stringify(result.warnings)).toBe(false);
    expect(result.reasons.some((r) => r.startsWith("Modality matches"))).toBe(true);
    expect(result.score).not.toBe("RED");
  });

  it("still refuses an OT film against an MRI bill", () => {
    // The safety direction. OT means "Other", so the cheap fix is to stop
    // scoring it — but then a mislabelled MRI could link to an X-ray bill. It
    // must be read as X-ray, which contradicts MRI just as loudly as before.
    expect(mismatched(calculateMatchScore(film("OT"), bill("MR")).warnings)).toBe(true);
    expect(calculateMatchScore(film("OT"), bill("MR")).score).toBe("RED");
  });

  it("still refuses an OT film against an ultrasound bill", () => {
    expect(mismatched(calculateMatchScore(film("OT"), { ...bill("US"), testName: "USG Abdomen" }).warnings)).toBe(true);
  });

  it("keeps MRI and CT honest against each other", () => {
    expect(mismatched(calculateMatchScore(film("MR"), bill("CT")).warnings)).toBe(true);
    expect(mismatched(calculateMatchScore(film("MRI"), bill("MR")).warnings)).toBe(false);
  });
});

describe("an OT link is never silent", () => {
  it("withholds the auto-GREEN qualifier from OT even on perfect evidence", () => {
    // The owner's X-ray auto-GREEN ruling was made about DX/CR films. If OT
    // picked it up too, print forwards would start attaching to bills with no
    // person looking. They get the link (a film with no other route home) and a
    // YELLOW that still asks someone to confirm.
    const evidence = {
      modality: "OT",
      reasons: [
        "Patient name matches confidently (similarity: 100%)",
        "Referring doctor matches (100%)",
        "Modality matches (OT)",
        "Study description matches billing test name keywords",
        "Study date is within 24 hours of billing",
        "Gender matches",
        "Age matches within 5 years",
      ],
      warnings: ["Accession number differs or is missing on one record"],
      nameSimilarity: 1,
      referringDoctorSimilarity: 1,
    };
    expect(qualifiesForXrayAutoGreen(evidence)).toBe(false);
    // Same evidence on the modality the ruling was about, to prove the case above
    // fails for the modality and not for something else in the shape.
    expect(qualifiesForXrayAutoGreen({ ...evidence, modality: "CR" })).toBe(true);
    expect(XRAY_AUTO_GREEN_METHOD).toBe("name-referral-xray-auto");
  });
});
