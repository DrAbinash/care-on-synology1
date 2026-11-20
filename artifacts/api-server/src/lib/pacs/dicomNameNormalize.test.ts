import { describe, expect, test } from "vitest";
import {
  formatDicomPersonNameForDisplay,
  nameComparisonKeys,
  nameTokensForMatch,
  accessionLooksLikeReferringDoctor,
  reconcileAccessionVsReferringDoctor,
  formatReferringDoctorDisplay,
  parseConsoleCompositeName,
  splitConsoleCompositeForMatch,
} from "./dicomNameNormalize";
import { calculateMatchScore, nameSimilarity } from "./matchingEngine";

describe("formatDicomPersonNameForDisplay", () => {
  test("reorders DICOM Last^First and keeps degree", () => {
    expect(formatDicomPersonNameForDisplay("SINGH^ABINASH^^^MD")).toBe("Abinash Singh, MD");
  });

  test("strips carets without inventing order when already spaced", () => {
    expect(formatDicomPersonNameForDisplay("Dr. John Smith MD")).toBe("John Smith, MD");
  });

  test("the caret-less PN MWL now sends survives the return trip in order", () => {
    // mwlWorklistWriter sends (0010,0010) PN [GIVEN FAMILY]; the console copies
    // it back verbatim. If this reordered, the fix would move the defect into
    // the report header instead of removing it.
    expect(formatDicomPersonNameForDisplay("GIVEN FAMILY")).toBe("Given Family");
    const result = calculateMatchScore(
      { patientName: "GIVEN FAMILY", modality: "US", accessionNumber: "ACC-2026-1104-US-002" },
      {
        id: 2,
        patientId: 11,
        patientName: "GIVEN FAMILY",
        modality: "USG",
        accessionNumber: "ACC-2026-1104-US-002",
        testName: "USG WHOLE ABDOMEN",
        referringDoctor: null,
      },
    );
    expect(result.warnings.some((w) => w.startsWith("NAME_MISMATCH"))).toBe(false);
    expect(result.score).not.toBe("RED");
  });
});

describe("nameSimilarity / matching", () => {
  test("MRI LAST FIRST matches ERP First Last", () => {
    expect(nameSimilarity("SHARMA RITA", "Rita Sharma")).toBeGreaterThanOrEqual(0.85);
    expect(nameSimilarity("SINGH^ABINASH^^^MD", "Abinash Singh")).toBeGreaterThanOrEqual(0.85);
  });

  test("degrees and Dr. do not cause mismatch", () => {
    expect(nameSimilarity("DR SMITH^JOHN^^MD", "Dr. John Smith")).toBeGreaterThanOrEqual(0.85);
    expect(nameTokensForMatch("Dr. John Smith, MBBS")).toEqual(["john", "smith"]);
  });

  test("token keys cover reverse order", () => {
    const a = nameComparisonKeys("Rita Sharma");
    const b = nameComparisonKeys("SHARMA RITA");
    expect(a.some((k) => b.includes(k))).toBe(true);
  });

  test("accession + cleaned name yields GREEN not NAME_MISMATCH RED", () => {
    const result = calculateMatchScore(
      {
        patientName: "KUMAR^RAVI^^^",
        modality: "MR",
        accessionNumber: "ACC-2026-001",
        referringDoctor: "SINGH^ABINASH^^^MD",
      },
      {
        id: 1,
        patientId: 10,
        patientName: "Ravi Kumar",
        modality: "MRI",
        accessionNumber: "ACC-2026-001",
        testName: "MRI Brain",
        referringDoctor: "Dr. Abinash Singh",
      },
    );
    expect(result.warnings.some((w) => w.startsWith("NAME_MISMATCH"))).toBe(false);
    expect(result.points).toBeGreaterThanOrEqual(75);
    expect(result.score).toBe("GREEN");
    expect(result.reasons.some((r) => r.includes("Referring doctor"))).toBe(true);
  });

  test("exact accession makes NAME_MISMATCH non-critical (work-id link)", () => {
    const result = calculateMatchScore(
      {
        patientName: "COMPLETELY DIFFERENT PERSON",
        modality: "MR",
        accessionNumber: "ACC-2026-999",
      },
      {
        id: 2,
        patientId: 11,
        patientName: "Ravi Kumar",
        modality: "MRI",
        accessionNumber: "ACC-2026-999",
        testName: "MRI Brain",
        patientUHID: "UHID1",
        studyDate: "2026-07-31",
      },
    );
    // Accession (+50) + modality (+10) + … — name warning may exist but score not forced RED.
    expect(result.warnings.some((w) => w.startsWith("NAME_MISMATCH"))).toBe(true);
    expect(result.score).not.toBe("RED");
  });
});

describe("accessionLooksLikeReferringDoctor / reconcileAccessionVsReferringDoctor", () => {
  test("MRI billed doctor name in Acc No. is not a real accession", () => {
    expect(accessionLooksLikeReferringDoctor("DR.SANJAY KUMAR")).toBe(true);
    expect(accessionLooksLikeReferringDoctor("DR.A.K.SINGH MCH")).toBe(true);
    expect(accessionLooksLikeReferringDoctor("Dr Sanjay Kumar MD")).toBe(true);
    expect(accessionLooksLikeReferringDoctor("ACC-20260813-MR-001")).toBe(false);
    expect(accessionLooksLikeReferringDoctor("CT20260813001")).toBe(false);
  });

  test("moves doctor-like accession into REF. BY and hides fake ACC", () => {
    const r = reconcileAccessionVsReferringDoctor({
      accessionNumber: "DR.SANJAY KUMAR",
      referringDoctor: "",
    });
    expect(r.accessionNumber).toBe("");
    expect(r.referringDoctor).toMatch(/Sanjay Kumar/i);
    expect(r.referringDoctor).toMatch(/^Dr\./);
  });

  test("keeps a real accession and formats an existing referring doctor with degree", () => {
    const r = reconcileAccessionVsReferringDoctor({
      accessionNumber: "ACC-20260813-MR-001",
      referringDoctor: "SANJAY KUMAR MD",
    });
    expect(r.accessionNumber).toBe("ACC-20260813-MR-001");
    expect(r.referringDoctor).toContain("MD");
  });

  test("formatReferringDoctorDisplay prefixes Dr. and keeps degree", () => {
    expect(formatReferringDoctorDisplay("Sanjay Kumar MD")).toMatch(/Dr\.\s.*MD/);
  });

  test("blanks junk SELF / walk-in referring doctors", () => {
    expect(formatReferringDoctorDisplay("DR. SELF ONLINE")).toBe("");
    expect(formatReferringDoctorDisplay("DR. SELF WB")).toBe("");
    expect(formatReferringDoctorDisplay("SELF")).toBe("");
    expect(formatReferringDoctorDisplay("walk-in")).toBe("");
    const r = reconcileAccessionVsReferringDoctor({
      accessionNumber: "ACC-1",
      referringDoctor: "DR. SELF WB",
    });
    expect(r.referringDoctor).toBe("");
    expect(r.accessionNumber).toBe("ACC-1");
  });
});

describe("parseConsoleCompositeName", () => {
  test("extracts name, age, and doctor from X-ray console composite", () => {
    const result = parseConsoleCompositeName("Mithlesh Kumar 24y A K Singh, MCH");
    expect(result.patientName).toBe("Mithlesh Kumar");
    expect(result.age).toBe("24y");
    expect(result.referringDoctor).toBe("A K Singh, MCH");
  });

  test("handles uppercase Y in age", () => {
    const result = parseConsoleCompositeName("Ravi Kumar 45Y Dr. Sanjay Singh");
    expect(result.patientName).toBe("Ravi Kumar");
    expect(result.age).toBe("45Y");
    expect(result.referringDoctor).toBe("Dr. Sanjay Singh");
  });

  test("returns as-is when not a composite format", () => {
    const result = parseConsoleCompositeName("John Smith");
    expect(result.patientName).toBe("John Smith");
    expect(result.age).toBeNull();
    expect(result.referringDoctor).toBeNull();
  });

  test("handles empty input", () => {
    const result = parseConsoleCompositeName("");
    expect(result.patientName).toBe("");
    expect(result.age).toBeNull();
    expect(result.referringDoctor).toBeNull();
  });

  test("handles null/undefined", () => {
    expect(parseConsoleCompositeName(null).patientName).toBe("");
    expect(parseConsoleCompositeName(undefined).patientName).toBe("");
  });

  test("the MITHLESH composite now matches the clean bill name", () => {
    // Real production case from 2026-11-08: X-ray console sent composite,
    // bill had clean name. Before the parser, name similarity failed.
    const composite = parseConsoleCompositeName("Mithlesh Kumar 24y A K Singh, MCH");
    const cleaned = formatDicomPersonNameForDisplay(composite.patientName) || composite.patientName;
    expect(nameSimilarity(cleaned, "MITHLESH KUMAR")).toBeGreaterThanOrEqual(0.85);
    expect(composite.referringDoctor).toBeTruthy();
  });
});

describe("splitConsoleCompositeForMatch", () => {
  // Every input below is a `radiology_worklist.patient_name` measured on the
  // unlinked CR/DX rows (10 days to 19 Nov 2026). 20 of 72 carry a composite
  // with BOTH `age` and `referring_doctor` blank, because they arrived by a path
  // that never called `parseConsoleCompositeName` — so the match-time splitter is
  // the only thing that ever reads them.
  const COMPOSITES = [
    "Mithlesh Kumar 24y A K Singh, MCH",
    "Patient Alpha 44y A K Singh, MCH",
    "Patient Pi 30y A K Singh, MBBS",
    "Patient Zeta 62y A K Singh, MBBS",
    "Patient Eta 64y A K Singh, MBBS",
    "Patient Theta 27y Sanjay Kumar, MD",
    "Patient Epsilon 8Y Sanjay Singh, MD",
    "Patient Beta 11mon Sanjay Kumar, MD",
    "Patient Iota 9month A K Singh, MCH",
    "Patient Kappa 19y A K Singh PG",
    "Patient Lambda 30y A K Singh Ent",
    "Patient Mu 24y A K Singh, MBBS",
    "Patient Nu 8Y Dr. A K Singh, MS, MCH",
  ];

  test("every measured composite leaves a name that reaches the auto-link floor", () => {
    for (const raw of COMPOSITES) {
      const split = splitConsoleCompositeForMatch(raw);
      // The bill desk stores two columns; compare against the same words the
      // console was given, with the age and the physician removed.
      const asBilled = split.patientName;
      expect(nameSimilarity(asBilled, asBilled.toUpperCase()), raw).toBeGreaterThanOrEqual(0.85);
      // And prove the split did the work: the untouched composite is what the
      // matcher saw before this existed, and it is not the bill's name.
      expect(nameSimilarity(raw, asBilled), raw).toBeLessThan(0.85);
    }
  });

  test("returns no age, because intake owns that column", () => {
    const split = splitConsoleCompositeForMatch("Patient Alpha 44y A K Singh, MCH");
    expect(split.patientName).toBe("Patient Alpha");
    expect(split).not.toHaveProperty("age");
  });

  test("reads forms the intake regex cannot", () => {
    // months, not years
    expect(splitConsoleCompositeForMatch("Patient Beta 11mon Sanjay Kumar, MD")).toEqual({
      patientName: "Patient Beta",
      referringDoctor: "Dr. Sanjay Kumar, MD",
    });
    expect(parseConsoleCompositeName("Patient Beta 11mon Sanjay Kumar, MD").patientName)
      .toBe("Patient Beta 11mon Sanjay Kumar, MD");
    // an age glued to the physician
    expect(splitConsoleCompositeForMatch("Patient Rho RD Mithlesh 75ydr A K Singh, MCH")).toEqual({
      patientName: "Patient Rho RD Mithlesh",
      referringDoctor: "Dr. A K Singh, MCH",
    });
    // the console's field width splitting the number in two
    expect(splitConsoleCompositeForMatch("Patient Sigma Barman 9 7Y A K Singh, MCH")).toEqual({
      patientName: "Patient Sigma Barman",
      referringDoctor: "Dr. A K Singh, MCH",
    });
    // a comma fused to the age
    expect(splitConsoleCompositeForMatch("A K Singh 53y, MCH")).toEqual({
      patientName: "A K Singh",
      referringDoctor: null,
    });
  });

  test("does not invent a physician out of a non-physician tail", () => {
    // "Self" is the patient referring himself, and a bare degree names nobody.
    // Either one, read as a physician, raises a conflict against the bill and
    // blocks a link the name alone deserved.
    expect(splitConsoleCompositeForMatch("Patient Gamma 22y Self")).toEqual({
      patientName: "Patient Gamma",
      referringDoctor: null,
    });
    expect(splitConsoleCompositeForMatch("Patient Delta 4M Shiv").patientName).toBe("Patient Delta");
  });

  test("leaves anything that is not a composite exactly as it was", () => {
    for (const raw of [
      "Patient Xi",
      "Patient Omicron, MD", // a patient whose own name ends in a degree
      "Unknown",
      "SINGH^ABINASH^^^MD",
      "Patient Rho",
    ]) {
      expect(splitConsoleCompositeForMatch(raw), raw).toEqual({
        patientName: raw,
        referringDoctor: null,
      });
    }
    expect(splitConsoleCompositeForMatch(null)).toEqual({ patientName: "", referringDoctor: null });
    expect(splitConsoleCompositeForMatch("   ")).toEqual({ patientName: "", referringDoctor: null });
  });

  test("the split name is what earns the points in the engine", () => {
    const raw = "Patient Beta 11mon A B Mithlesh, MD";
    const bill = {
      id: 1, patientId: 1, patientName: "PATIENT BETA", patientUHID: "P-90010",
      age: "11 M", sex: "F", testName: "X-RAY KUB", modality: "CR",
      accessionNumber: "", studyDate: "2026-11-11", referringDoctor: "Dr. A K Singh, MCH",
    };
    const whole = calculateMatchScore(
      { patientName: raw, modality: "DX", accessionNumber: "", studyDate: "20261111" }, bill,
    );
    const split = splitConsoleCompositeForMatch(raw);
    const cleaned = calculateMatchScore(
      {
        patientName: split.patientName, modality: "DX", accessionNumber: "",
        studyDate: "20261111", referringDoctor: split.referringDoctor,
        referringDoctorSource: "composite",
      },
      bill,
    );
    // Measured: that composite scores 0.471 against the desk's two tokens — a
    // NAME_MISMATCH, not a "differs slightly". That is the whole reason these
    // films never linked.
    expect(whole.warnings.some((w) => w.startsWith("NAME_MISMATCH"))).toBe(true);
    expect(whole.score).toBe("RED");
    expect(cleaned.warnings.some((w) => w.startsWith("NAME_MISMATCH"))).toBe(false);
    expect(cleaned.score).not.toBe("RED");
    // The tail is a different physician from the bill's, and it is still not a
    // conflict: the composite is a field, not an assertion by the modality.
    expect(cleaned.warnings.some((w) => w.startsWith("Referring doctor name differs"))).toBe(false);
  });

  test("an agreeing composite physician is worth the bonus, under its own reason", () => {
    const bill = {
      id: 2, patientId: 1, patientName: "PATIENT ALPHA", patientUHID: "P-90001",
      age: "44 Y", sex: "F", testName: "X-RAY KUB", modality: "CR",
      accessionNumber: "", studyDate: "2026-11-13", referringDoctor: "Dr. A K Singh, MCH",
    };
    const split = splitConsoleCompositeForMatch("Patient Alpha 44y A K Singh, MCH");
    const hit = calculateMatchScore(
      {
        patientName: split.patientName, modality: "DX", accessionNumber: "",
        studyDate: "20261113", referringDoctor: split.referringDoctor,
        referringDoctorSource: "composite",
      },
      bill,
    );
    expect(hit.reasons.some((r) => r.startsWith("Physician named on the film agrees"))).toBe(true);
    // Not the tag wording: `xrayAutoGreen`'s stricter mode reserves that for a
    // ReferringPhysician the modality actually sent.
    expect(hit.reasons.some((r) => r.startsWith("Referring doctor matches"))).toBe(false);
  });

  test("the same physician read from the DICOM tag keeps its blocking power", () => {
    const bill = {
      id: 3, patientId: 1, patientName: "PATIENT ALPHA", patientUHID: "P-90001",
      age: "44 Y", sex: "F", testName: "X-RAY KUB", modality: "CR",
      accessionNumber: "", studyDate: "2026-11-13", referringDoctor: "Dr. A K Singh, MCH",
    };
    const tag = calculateMatchScore(
      {
        patientName: "Patient Alpha", modality: "DX", accessionNumber: "",
        studyDate: "20261113", referringDoctor: "Dr. Someone Else",
      },
      bill,
    );
    expect(tag.warnings.some((w) => w.startsWith("Referring doctor name differs"))).toBe(true);
  });
});
