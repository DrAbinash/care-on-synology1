/**
 * DICOM Person Name (PN) cleanup for Care radiology matching & display.
 *
 * MRI / Orthanc / Conquest typically send:
 *   SINGH^ABINASH^KUMAR^^^MD
 *   DR. SMITH^JOHN^^MD
 * while ERP bills store "Abinash Singh" / "Dr. John Smith".
 *
 * Matching must ignore carets, honorifics, degrees, and First/Last order.
 * Display can keep degrees cleanly at the end.
 */

/** Titles / honorifics stripped for comparison (not shown as "degrees"). */
export const NAME_TITLES = new Set([
  "dr", "dr.", "mr", "mr.", "mrs", "mrs.", "ms", "ms.", "miss", "master",
  "smt", "shri", "sri", "mx", "prof", "prof.", "sir", "lady",
]);

/**
 * Medical degrees / qualifications often stuffed into DICOM PN components
 * or trailing tokens. Stripped for match; preserved for display.
 */
export const DEGREE_TOKENS = new Set([
  "md", "mbbs", "ms", "dnb", "dm", "mch", "mchs", "m.ch", "m.ch.",
  "frcr", "frcs", "frcp", "mrcp", "mrcs", "dmr", "dmrd", "dmre",
  "dph", "phd", "bsc", "msc", "do", "dgo", "dlo", "da", "dvd",
  "fcps", "ficr", "fams", "fnb", "dip", "diploma",
  "radiologist", "consultant",
]);

function isDegreeToken(tok: string): boolean {
  const t = tok.toLowerCase().replace(/\./g, "");
  if (DEGREE_TOKENS.has(tok.toLowerCase()) || DEGREE_TOKENS.has(t)) return true;
  // Compact forms like "M.D." / "M.B.B.S."
  if (/^[a-z](\.[a-z])+\.?$/i.test(tok) && tok.replace(/\./g, "").length <= 6) return true;
  return false;
}

function isTitleToken(tok: string): boolean {
  return NAME_TITLES.has(tok.toLowerCase());
}

/** Split DICOM PN / free-text into raw tokens (carets → spaces). */
export function tokenizePersonName(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .replace(/\^+/g, " ")
    .replace(/[.,/#!$%&*;:{}=\-_`~()[\]"']/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

/**
 * Tokens used for similarity: no titles, no degrees, lowercase.
 * Order is preserved from the input (caller may also try reverse / sorted).
 */
export function nameTokensForMatch(raw: string | null | undefined): string[] {
  return tokenizePersonName(raw)
    .map((t) => t.toLowerCase())
    .filter((t) => !isTitleToken(t) && !isDegreeToken(t));
}

/**
 * Best-effort display form from DICOM PN:
 *   SINGH^ABINASH^^^MD  →  "Abinash Singh, MD"
 *   JOHN^SMITH          →  "John Smith"  (when 2 components look like Last^First)
 *
 * Heuristic: DICOM PN component 0 is Family Name, 1 is Given Name.
 * When we still have caret structure, reorder to Given Family and append degrees.
 */
export function formatDicomPersonNameForDisplay(raw: string | null | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";

  let given = "";
  let family = "";
  let middle = "";
  const degrees: string[] = [];

  if (trimmed.includes("^")) {
    const parts = trimmed.split("^").map((p) => p.trim());
    family = parts[0] || "";
    given = parts[1] || "";
    middle = parts[2] || "";
    // Components 3–4 are often prefix/suffix; also scan all for degrees.
    for (const p of parts) {
      for (const tok of tokenizePersonName(p)) {
        if (isDegreeToken(tok)) {
          const pretty = tok.toUpperCase().replace(/\.$/, "");
          if (!degrees.includes(pretty)) degrees.push(pretty);
        }
      }
    }
    // Drop degree-only middle
    if (middle && isDegreeToken(middle)) middle = "";
  } else {
    const toks = tokenizePersonName(trimmed);
    const nameParts: string[] = [];
    for (const tok of toks) {
      if (isDegreeToken(tok)) {
        const pretty = tok.toUpperCase().replace(/\.$/, "");
        if (!degrees.includes(pretty)) degrees.push(pretty);
      } else if (!isTitleToken(tok)) {
        nameParts.push(tok);
      }
    }
    if (nameParts.length >= 2) {
      // Ambiguous order without carets — keep as written (already space-separated).
      const core = nameParts.map(titleCaseWord).join(" ");
      return degrees.length ? `${core}, ${degrees.join(", ")}` : core;
    }
    given = nameParts[0] || "";
    family = nameParts[1] || "";
  }

  const core = [given, middle, family]
    .filter(Boolean)
    .map(titleCaseWord)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

  if (!core) {
    // Fallback: strip carets only
    return trimmed.replace(/\^+/g, " ").replace(/\s+/g, " ").trim();
  }
  return degrees.length ? `${core}, ${degrees.join(", ")}` : core;
}

function titleCaseWord(w: string): string {
  if (!w) return w;
  if (w.length <= 2 && w === w.toUpperCase()) return w.toUpperCase(); // initials
  return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
}

/**
 * Compact alphanumeric key for a token list (order-sensitive).
 */
export function compactNameKey(tokens: string[]): string {
  return tokens.join("").replace(/[^a-z0-9]/gi, "").toLowerCase();
}

/**
 * All comparison keys for a person name (as-written, reversed, sorted tokens).
 * Handles MRI LAST FIRST vs ERP First Last without false NAME_MISMATCH.
 */
export function nameComparisonKeys(raw: string | null | undefined): string[] {
  const tokens = nameTokensForMatch(raw);
  if (!tokens.length) return [];
  const keys = new Set<string>();
  keys.add(compactNameKey(tokens));
  if (tokens.length >= 2) {
    keys.add(compactNameKey([...tokens].reverse()));
    keys.add(compactNameKey([...tokens].sort()));
    // First + Last only (drop middle)
    keys.add(compactNameKey([tokens[0], tokens[tokens.length - 1]]));
    keys.add(compactNameKey([tokens[tokens.length - 1], tokens[0]]));
  }
  return [...keys].filter(Boolean);
}

/**
 * True when AccessionNumber is actually a referring-doctor name.
 * MRI / billing sometimes type "DR.SANJAY KUMAR" into Acc No. instead of a
 * real work-id like ACC-20260813-MR-001.
 */
export function accessionLooksLikeReferringDoctor(raw: string | null | undefined): boolean {
  const s = String(raw ?? "").trim();
  if (!s) return false;
  if (/^ACC[-_]/i.test(s)) return false;
  if (/^\d{4,}$/.test(s.replace(/[-\s]/g, ""))) return false;
  if (/^dr\.?\s*/i.test(s.replace(/\s+/g, " "))) return true;
  if (/^dr[A-Z.]/i.test(s)) return true; // DR.SANJAY / DRA.K.SINGH
  const hasDegree = tokenizePersonName(s).some((t) => isDegreeToken(t));
  const letters = (s.match(/[A-Za-z]/g) || []).length;
  const digits = (s.match(/\d/g) || []).length;
  const words = tokenizePersonName(s).filter((t) => !isDegreeToken(t) && !isTitleToken(t));
  if (hasDegree && words.length >= 2 && digits <= 2 && letters >= 6) return true;
  return false;
}

/**
 * True for PACS/self-referral placeholders that must never print as REF. BY
 * (e.g. "DR. SELF ONLINE", "DR. SELF WB", "walk-in").
 */
export function isJunkReferringDoctor(raw: string | null | undefined): boolean {
  const s = String(raw ?? "")
    .replace(/\^+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (!s) return true;
  const body = s.replace(/^dr\.?\s*/i, "").trim();
  if (!body) return true;
  if (/^(self|walk[\s-]*in|na|n\/a|none|-|—|–|\.)$/i.test(body)) return true;
  if (/^self(\s|$|[-_/])/i.test(body)) return true;
  if (/\bself\b/.test(body) && /\b(online|wb|web|portal|app|referral)\b/.test(body)) return true;
  return false;
}

/** Display form for a referring doctor: "Dr. Sanjay Kumar, MD". */
export function formatReferringDoctorDisplay(raw: string | null | undefined): string {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  if (isJunkReferringDoctor(s)) return "";
  const formatted = formatDicomPersonNameForDisplay(s) || s.replace(/\^+/g, " ").replace(/\s+/g, " ").trim();
  if (!formatted || isJunkReferringDoctor(formatted)) return "";
  if (/^dr\.?\s/i.test(formatted)) {
    return formatted.replace(/^dr\.?\s+/i, "Dr. ");
  }
  return `Dr. ${formatted}`;
}

/**
 * The console's composite PatientName, read for matching only: the name and the
 * referrer, never the age.
 *
 * `parseConsoleCompositeName` above is what the intake write path uses, and it
 * persists an age. Measured on the unlinked CR/DX rows (10 days to 19 Nov), 20
 * of 72 carry a composite in `radiology_worklist.patient_name` with both
 * `age` and `referring_doctor` blank — they arrived by a path that never called
 * the parser — and the composite forms are wider than its one regex:
 *   `Patient Alpha 44y A K Singh, MCH`   (what the parser handles)
 *   `A K Singh 53y, MCH`              (comma glued to the age)
 *   `Patient Iota 9month A K Singh`   (months, not years)
 *   `Patient Beta 11mon Sanjay Kumar`
 *   `Patient Delta 4M Father`
 *   `Patient Sigma Barman 9 7Y A K Singh, MCH` (age split across two tokens)
 *   `Patient Rho RD Mithlesh 75ydr A K Singh, MCH` (age and "dr" run together)
 * Left unsplit, each of those scores its name leg against a string that has the
 * doctor's name in it, which is how a film for a patient who was certainly
 * billed comes back as "no confident name±referral match".
 *
 * The age is dropped on purpose. The owner closed the age question on 19 Nov
 * 2026 ("dont code for the age thing"), so this function uses the age token only
 * as the marker that tells it where the name stops — it returns no age, stores
 * nothing, and cannot add or withhold the matcher's ±5-year points.
 */
export function splitConsoleCompositeForMatch(raw: string | null | undefined): {
  patientName: string;
  referringDoctor: string | null;
} {
  const glued = String(raw ?? "").replace(/([0-9][ymd])(?=dr\b)/gi, "$1 ");
  const s = glued.replace(/\s+/g, " ").trim();
  if (!s) return { patientName: "", referringDoctor: null };
  const toks = s.split(" ");

  for (let i = 1; i < toks.length - 1; i++) {
    const ageEnd = ageSpanEnd(toks, i);
    if (ageEnd === 0) continue;
    const patientName = toks.slice(0, i).join(" ");
    const doctorTokens = toks.slice(ageEnd);
    if (!patientName || !doctorTokens.length) continue;
    return { patientName, referringDoctor: cleanCompositeDoctor(doctorTokens.join(" ")) };
  }

  return { patientName: s, referringDoctor: null };
}

/** End index (exclusive) of an age clause starting at `i`, or 0 for "not an age". */
function ageSpanEnd(toks: string[], i: number): number {
  if (ageTokenValue(toks[i]!)) return i + 1;
  // "9 7Y" and "31 3y": the console's own field width splits the number.
  if (/^\d{1,3}$/.test(toks[i]!) && ageTokenValue(toks[i + 1] ?? "")) return i + 2;
  return 0;
}

/** A number carrying an age unit: `24y`, `53y,`, `9month`, `11mon`, `4M`, `21d`. */
function ageTokenValue(raw: string): string | null {
  const t = raw.toLowerCase().replace(/[.,;:]+$/, "");
  const m = t.match(/^(\d{1,3})(y|yr|yrs|year|years|m|mon|month|months|d|day|days)$/);
  return m ? t : null;
}

/**
 * A referrer only if the tail really names somebody. `Patient Gamma 22y Self`
 * and `A K Singh 53y, MCH` both have a tail, and treating either as a physician
 * would raise a referring-doctor conflict against the bill and block a link that
 * the name alone deserved — which is worse than saying nothing about the doctor.
 */
function cleanCompositeDoctor(raw: string): string | null {
  const s = raw.trim();
  if (!s || isJunkReferringDoctor(s)) return null;
  const meaningful = nameTokensForMatch(s);
  if (!meaningful.length) return null;
  return formatReferringDoctorDisplay(s) || null;
}

/**
 * Parse X-ray console composite name format: "NAME <age>y <doctor>"
 * Example: "Mithlesh Kumar 24y A K Singh, MCH"
 * Returns: { patientName: "Mithlesh Kumar", age: "24y", referringDoctor: "A K Singh, MCH" }
 *
 * The console packs patient name, age, and referring doctor into a single
 * PatientName DICOM tag. This parser extracts the parts so the matching engine
 * sees clean fields instead of a composite string.
 *
 * This is the intake write path, so it stays narrower than
 * `splitConsoleCompositeForMatch` on purpose: it persists whatever age it
 * reads, and widening it would start storing ages for forms the write path has
 * never stored. Reading the wider forms for matching only is that function's
 * job, and the age question is closed (owner, 19 Nov 2026).
 */
export function parseConsoleCompositeName(raw: string | null | undefined): {
  patientName: string;
  age: string | null;
  referringDoctor: string | null;
} {
  const s = String(raw ?? "").trim();
  if (!s) return { patientName: "", age: null, referringDoctor: null };

  // Pattern: <name> <age>y <doctor>
  // Age is digits followed by 'y' (case-insensitive), e.g. "24y" or "24Y"
  const match = s.match(/^(.+?)\s+(\d+[yY])\s+(.+)$/);
  if (!match) {
    // Not a composite format — return as-is
    return { patientName: s, age: null, referringDoctor: null };
  }

  const [, patientName, age, referringDoctor] = match;
  return {
    patientName: patientName.trim(),
    age: age.trim(),
    referringDoctor: referringDoctor.trim() || null,
  };
}

/**
 * If accession holds a doctor name and referring doctor is blank, move it.
 * Never invent a fake accession for display.
 */
export function reconcileAccessionVsReferringDoctor(input: {
  accessionNumber?: string | null;
  referringDoctor?: string | null;
}): { accessionNumber: string; referringDoctor: string } {
  const accession = String(input.accessionNumber ?? "").trim();
  let referring = String(input.referringDoctor ?? "").trim();
  if (isJunkReferringDoctor(referring)) referring = "";
  if (
    !referring
    && accessionLooksLikeReferringDoctor(accession)
    && !isJunkReferringDoctor(accession)
  ) {
    referring = formatReferringDoctorDisplay(accession);
    return { accessionNumber: "", referringDoctor: referring };
  }
  if (referring) referring = formatReferringDoctorDisplay(referring);
  if (accessionLooksLikeReferringDoctor(accession)) {
    return { accessionNumber: "", referringDoctor: referring };
  }
  return { accessionNumber: accession, referringDoctor: referring };
}
