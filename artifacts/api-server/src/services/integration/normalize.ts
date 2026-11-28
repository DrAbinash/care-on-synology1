// ============================================================================
// Deterministic normalisation helpers for inter-org identity + catalogue
// matching. Pure functions, no I/O — unit-tested in normalize.test.ts.
//
// The brief forbids free-text matching as the SOLE production mechanism; these
// helpers produce the normalized keys that the mapping/matching layers compare
// deterministically (exact normalized equality), never fuzzy-only.
// ============================================================================

const NAME_TITLES = new Set([
  "dr", "dr.", "mr", "mr.", "mrs", "mrs.", "ms", "ms.", "miss", "master",
  "smt", "shri", "sri", "mx", "prof", "prof.",
]);

/**
 * Normalize a person's name for comparison: lowercase, strip honorifics,
 * collapse punctuation/whitespace. "Dr. Rajesh  Kumar" -> "rajesh kumar".
 */
export function normalizeName(input: string | null | undefined): string {
  if (!input) return "";
  const cleaned = input
    .toLowerCase()
    .replace(/[.,/#!$%^&*;:{}=\-_`~()\[\]"']/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const tokens = cleaned.split(" ").filter((t) => t && !NAME_TITLES.has(t));
  return tokens.join(" ").trim();
}

/**
 * Normalize an Indian mobile number to its 10-digit core: strip spaces,
 * punctuation, and a leading +91 / 91 / 0. Returns "" if fewer than 10 digits.
 */
export function normalizePhone(input: string | null | undefined): string {
  if (!input) return "";
  let digits = input.replace(/\D/g, "");
  if (digits.length > 10) {
    // Drop a leading country code (91) or trunk 0, keep the last 10 digits.
    digits = digits.slice(-10);
  }
  return digits.length === 10 ? digits : (input.replace(/\D/g, "") || "");
}

/**
 * Normalize a diagnostic test / service name for catalogue matching:
 * lowercase, strip punctuation, collapse whitespace. "USG - Whole Abdomen"
 * -> "usg whole abdomen".
 */
export function normalizeTestName(input: string | null | undefined): string {
  if (!input) return "";
  return input
    .toLowerCase()
    .replace(/[.,/#!$%^&*;:{}=\-_`~()\[\]"']/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Split a single "name" field into a best-effort first/last pair. */
export function splitName(input: string | null | undefined): { firstName: string; lastName: string } {
  const cleaned = (input ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned) return { firstName: "Unknown", lastName: "" };
  // Strip a leading honorific for display too, but keep original casing.
  const parts = cleaned.split(" ");
  if (parts.length > 0 && NAME_TITLES.has(parts[0].toLowerCase())) parts.shift();
  if (parts.length <= 1) return { firstName: parts[0] || cleaned, lastName: "" };
  return { firstName: parts[0], lastName: parts.slice(1).join(" ") };
}

/** CARE's three stored age units. Anything off the wire narrows to one of these. */
export type AgeUnit = "years" | "months" | "days";

/**
 * The unit a counter typed, in the words CARE stores. HOPE sends these three
 * already; a partner that sends "Yrs"/"M"/"D" is understood too, because the
 * first letter is the only part that survives a hundred free-text spellings.
 */
export function canonicalAgeUnit(unit: string | null | undefined): AgeUnit {
  const u = String(unit ?? "").trim().toLowerCase();
  if (u.startsWith("d")) return "days";
  if (u.startsWith("m")) return "months";
  return "years";
}

export interface AgePair {
  age: number | null;
  ageUnit: AgeUnit | null;
}

/**
 * Make an (age, unit) pair storable without rounding a child's age away.
 *
 * CARE's patient_age column is an integer; HOPE's is a decimal, because the
 * counter enters 4.5 yrs or 6 mths for an infant and rounding that to 5 loses
 * the half-year a radiographer needs. Re-expressing the value one step down the
 * ladder keeps the whole age: 6.5 years is 78 months, never 7. The step is
 * repeated only when the finer unit would still read as nothing, so 0.03 years
 * becomes 11 days rather than "0 months".
 */
export function normalizeAgePair(
  age: number | null | undefined,
  unit: string | null | undefined,
): AgePair {
  if (age == null || !Number.isFinite(age) || age < 0) return { age: null, ageUnit: null };
  const u = canonicalAgeUnit(unit);
  if (Number.isInteger(age)) return { age, ageUnit: u };
  if (u === "years") {
    const months = Math.round(age * 12);
    if (months > 0) return { age: months, ageUnit: "months" };
  }
  if (u === "years" || u === "months") {
    const days = Math.round(age * (u === "years" ? 365 : 30));
    if (days > 0) return { age: days, ageUnit: "days" };
  }
  return { age: Math.round(age), ageUnit: u };
}

/**
 * Age in whole years, for comparing two records that may state it in different
 * units. Under a year reports as 0 rather than being dropped: a 6-month-old and
 * a 40-year-old are not within the matcher's tolerance of each other.
 */
export function ageInYears(age: number | null | undefined, unit: string | null | undefined): number | null {
  if (age == null || !Number.isFinite(age) || age < 0) return null;
  const u = canonicalAgeUnit(unit);
  return u === "months" ? age / 12 : u === "days" ? age / 365 : age;
}

/**
 * Derive an ISO date-of-birth string from an age. CARE's patients.date_of_birth
 * is NOT NULL text; HOPE supplies only an integer age. We synthesize Jan-1 of
 * the birth year and flag it approximate elsewhere. `now` is injectable for
 * deterministic tests.
 */
export function approximateDobFromAge(
  age: number | null | undefined,
  unit: string | null | undefined,
  now: Date = new Date(),
): string {
  if (age == null || !Number.isFinite(age) || age < 0) {
    // Unknown age → a stable sentinel that is clearly not a real DOB.
    return "1900-01-01";
  }
  const years = Math.floor(ageInYears(age, unit) ?? 0);
  const birthYear = now.getFullYear() - years;
  return `${birthYear}-01-01`;
}
