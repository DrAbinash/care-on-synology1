import { describe, expect, it } from "vitest";
import { agePairLabel, formatAge, formatAgeForPrint } from "./age";

// Regression: RITIK KUMAR, 26 y/o, was printed as "MALE" only — the age
// was dropped. Root cause: legacy walk-in registrations stored
// ageValue=0 (from Number("") on an empty age input) with a real
// dateOfBirth, and the helper short-circuited to "" on ageValue=0
// instead of falling through to dateOfBirth. Both helpers must:
//   - fall through to dateOfBirth when ageValue is 0/null
//   - honour a real dateOfBirth without any ageValue at all
describe("age helpers — ageValue=0 must fall through to dateOfBirth", () => {
  const twentySixYearsAgo = `${new Date().getFullYear() - 26}-01-01`;

  it("formatAge falls through to dob when ageValue is 0", () => {
    expect(formatAge({ dateOfBirth: twentySixYearsAgo, ageValue: 0, ageUnit: "years" }))
      .toBe("26 Yrs");
  });

  it("formatAgeForPrint falls through to dob when ageValue is 0", () => {
    expect(formatAgeForPrint({ dateOfBirth: twentySixYearsAgo, ageValue: 0, ageUnit: "years" }))
      .toBe("26 Yrs");
  });

  it("formatAgeForPrint still honours a valid ageValue over dob", () => {
    expect(formatAgeForPrint({ dateOfBirth: twentySixYearsAgo, ageValue: 26, ageUnit: "years" }))
      .toBe("26 Yrs");
  });

  it("formatAgeForPrint returns '' when nothing is known", () => {
    expect(formatAgeForPrint({ dateOfBirth: "", ageValue: 0, ageUnit: "years" }))
      .toBe("");
    expect(formatAgeForPrint({ dateOfBirth: null, ageValue: null, ageUnit: null }))
      .toBe("");
  });

  it("sentinel DOB 1900-01-01 does not render as ~126 Yrs", () => {
    expect(formatAge({ dateOfBirth: "1900-01-01" })).toBe("");
    expect(formatAgeForPrint({ dateOfBirth: "1900-01-01" })).toBe("");
    expect(formatAge({ dateOfBirth: "1900-01-01T00:00:00.000Z", ageValue: 126, ageUnit: "years" })).toBe("");
  });

  it("months / days age values still render at their own units", () => {
    expect(formatAgeForPrint({ dateOfBirth: "", ageValue: 8, ageUnit: "months" }))
      .toBe("8 Mo");
    expect(formatAgeForPrint({ dateOfBirth: "", ageValue: 10, ageUnit: "days" }))
      .toBe("10 D");
  });
});

// The HOPE referral inbox shows the age exactly as the sender stated it. A
// fractional age arrives as a re-expressed pair — 6.5 years becomes 78 months —
// so the unit must be printed beside the number or the desk reads a six-year-old
// as a seventy-eight-year-old. Unlike formatAge this never falls back to a DOB,
// and it prints a real zero instead of hiding it.
describe("agePairLabel", () => {
  it("labels each stored unit", () => {
    expect(agePairLabel(34, "years")).toBe("34 Yrs");
    expect(agePairLabel(78, "months")).toBe("78 Mo");
    expect(agePairLabel(11, "days")).toBe("11 D");
  });
  it("treats a missing unit as years, as the referral column default does", () => {
    expect(agePairLabel(41, null)).toBe("41 Yrs");
    expect(agePairLabel(41, undefined)).toBe("41 Yrs");
    expect(agePairLabel(41, "YRS")).toBe("41 Yrs");
  });
  it("prints a zero age instead of dropping the row's age", () => {
    expect(agePairLabel(0, "years")).toBe("0 Yrs");
    expect(agePairLabel(0, "days")).toBe("0 D");
  });
});
