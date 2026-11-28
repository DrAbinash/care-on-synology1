import { describe, it, expect } from "vitest";
import { normalizeName, normalizePhone, normalizeTestName, splitName, approximateDobFromAge, canonicalAgeUnit, normalizeAgePair, ageInYears } from "./normalize";

describe("normalizeName", () => {
  it("lowercases, strips honorifics and collapses whitespace", () => {
    expect(normalizeName("Dr. Rajesh  Kumar")).toBe("rajesh kumar");
    expect(normalizeName("MRS. Sunita Devi")).toBe("sunita devi");
    expect(normalizeName("  Master  Aarav ")).toBe("aarav");
  });
  it("is stable across punctuation", () => {
    expect(normalizeName("Rajesh-Kumar")).toBe(normalizeName("Rajesh Kumar"));
  });
  it("handles empty/nullish", () => {
    expect(normalizeName("")).toBe("");
    expect(normalizeName(null)).toBe("");
    expect(normalizeName(undefined)).toBe("");
  });
});

describe("normalizePhone", () => {
  it("reduces to the 10-digit core", () => {
    expect(normalizePhone("+91 98765 43210")).toBe("9876543210");
    expect(normalizePhone("098765-43210")).toBe("9876543210");
    expect(normalizePhone("9876543210")).toBe("9876543210");
  });
  it("treats +91 and bare numbers as the same identity", () => {
    expect(normalizePhone("+919876543210")).toBe(normalizePhone("9876543210"));
  });
  it("handles empty/nullish", () => {
    expect(normalizePhone(null)).toBe("");
    expect(normalizePhone("")).toBe("");
  });
});

describe("normalizeTestName", () => {
  it("normalizes punctuation and case for catalogue matching", () => {
    expect(normalizeTestName("USG - Whole Abdomen")).toBe("usg whole abdomen");
    expect(normalizeTestName("CBC (Complete Blood Count)")).toBe("cbc complete blood count");
    expect(normalizeTestName("LFT")).toBe("lft");
  });
});

describe("splitName", () => {
  it("splits into first/last on the first space", () => {
    expect(splitName("Rajesh Kumar")).toEqual({ firstName: "Rajesh", lastName: "Kumar" });
    expect(splitName("Sunita Devi Sharma")).toEqual({ firstName: "Sunita", lastName: "Devi Sharma" });
  });
  it("drops a leading honorific", () => {
    expect(splitName("Dr. Rajesh Kumar")).toEqual({ firstName: "Rajesh", lastName: "Kumar" });
  });
  it("single token → lastName empty", () => {
    expect(splitName("Aarav")).toEqual({ firstName: "Aarav", lastName: "" });
  });
  it("blank → Unknown", () => {
    expect(splitName("")).toEqual({ firstName: "Unknown", lastName: "" });
  });
});

describe("approximateDobFromAge", () => {
  const now = new Date("2026-07-22T00:00:00Z");
  it("derives Jan-1 of the birth year from a years age", () => {
    expect(approximateDobFromAge(34, "years", now)).toBe("1992-01-01");
  });
  it("handles months and days units", () => {
    expect(approximateDobFromAge(24, "months", now)).toBe("2024-01-01");
    expect(approximateDobFromAge(400, "days", now)).toBe("2025-01-01");
  });
  it("returns a clear sentinel for unknown age", () => {
    expect(approximateDobFromAge(null, "years", now)).toBe("1900-01-01");
    expect(approximateDobFromAge(-3, "years", now)).toBe("1900-01-01");
  });
});

describe("canonicalAgeUnit", () => {
  it("narrows what a counter or a partner may send to the three stored units", () => {
    expect(canonicalAgeUnit("years")).toBe("years");
    expect(canonicalAgeUnit("YRS")).toBe("years");
    expect(canonicalAgeUnit("months")).toBe("months");
    expect(canonicalAgeUnit(" m ")).toBe("months");
    expect(canonicalAgeUnit("days")).toBe("days");
    expect(canonicalAgeUnit("D")).toBe("days");
  });
  it("reads a missing or unknown unit as years, which is what every pre-0101 row is", () => {
    expect(canonicalAgeUnit(null)).toBe("years");
    expect(canonicalAgeUnit(undefined)).toBe("years");
    expect(canonicalAgeUnit("")).toBe("years");
    expect(canonicalAgeUnit("weeks")).toBe("years");
  });
});

describe("normalizeAgePair", () => {
  it("passes a whole number through untouched, in its own unit", () => {
    expect(normalizeAgePair(41, "years")).toEqual({ age: 41, ageUnit: "years" });
    expect(normalizeAgePair(8, "months")).toEqual({ age: 8, ageUnit: "months" });
  });
  it("re-expresses the production payload: 6.5 years is 78 months, never 7", () => {
    expect(normalizeAgePair(6.5, "years")).toEqual({ age: 78, ageUnit: "months" });
    expect(normalizeAgePair(0.5, "years")).toEqual({ age: 6, ageUnit: "months" });
    expect(normalizeAgePair(4.5, null)).toEqual({ age: 54, ageUnit: "months" });
  });
  it("steps a fractional month count into days", () => {
    expect(normalizeAgePair(1.5, "months")).toEqual({ age: 45, ageUnit: "days" });
  });
  it("keeps descending while the finer unit would still read as nothing", () => {
    // 0.03 years = ~11 days. Rounding it to "0 months" would erase the age of a
    // neonate, which is the same class of loss as rounding 6.5 up to 7.
    expect(normalizeAgePair(0.03, "years")).toEqual({ age: 11, ageUnit: "days" });
    // Below a day there is nothing left to step into: the value stays in the unit
    // it arrived in rather than being moved to a unit that would only ever hold 0.
    expect(normalizeAgePair(0.01, "months")).toEqual({ age: 0, ageUnit: "months" });
  });
  it("rounds a fractional day, because there is nothing below it", () => {
    expect(normalizeAgePair(2.6, "days")).toEqual({ age: 3, ageUnit: "days" });
  });
  it("reports no age for absent, negative or non-finite input", () => {
    expect(normalizeAgePair(null, "years")).toEqual({ age: null, ageUnit: null });
    expect(normalizeAgePair(-1, "years")).toEqual({ age: null, ageUnit: null });
    expect(normalizeAgePair(Number.NaN, "years")).toEqual({ age: null, ageUnit: null });
    expect(normalizeAgePair(0, "years")).toEqual({ age: 0, ageUnit: "years" });
  });
});

describe("ageInYears", () => {
  it("compares two records that stated their age in different units", () => {
    expect(ageInYears(78, "months")).toBeCloseTo(6.5);
    expect(ageInYears(400, "days")).toBeCloseTo(400 / 365);
    expect(ageInYears(34, "years")).toBe(34);
    expect(ageInYears(null, "years")).toBeNull();
    expect(ageInYears(-5, "years")).toBeNull();
  });
});

describe("approximateDobFromAge on a normalised pair", () => {
  const now = new Date("2026-07-22T00:00:00Z");
  it("agrees with the whole-year floor, so 6.5 years still lands on 2020", () => {
    expect(approximateDobFromAge(78, "months", now)).toBe("2020-01-01");
    expect(approximateDobFromAge(6, "years", now)).toBe("2020-01-01");
  });
  it("reads a spelled-out unit the same way", () => {
    expect(approximateDobFromAge(24, "mths", now)).toBe("2024-01-01");
  });
});
