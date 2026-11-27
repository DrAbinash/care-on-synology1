/**
 * The attach-a-patient lane for a PACS arrival that has no billed study.
 *
 * WHY THIS EXISTS. `radiologyIdentity.ts:257` refuses to finalize any worklist
 * row whose `patient_id` is null (409 `PATIENT_UNMATCHED`, "Resolve identity in
 * Match Center"), and the only door Match Center had takes a `studyId` and
 * copies THAT study's patient onto the row (`POST /pacs-worklist/:id/link-study`).
 * So the lane only works when a bill already exists. An arrival whose DICOM
 * PatientID does not resolve, and which was never booked — a walk-in whose film
 * reached the modality before the registration, a name the scanner keyed as
 * `SUNDAR^R` against a record reading `R. Sundaram` — has nothing to link, and
 * dies in that 409. Production census: 28% of arrivals end there.
 *
 * WHAT THIS FILE DECIDES, AND WHAT IT DOES NOT.
 *
 *  1. `rankPatientCandidates` answers "which patient is this film most likely
 *     of?" from the server's own copy of the DICOM demographics. It is a ranking,
 *     never an assignment: the human presses the button. `nameSimilarity` comes
 *     from the matcher that already scores bills (`matchingEngine.ts:117`), so a
 *     name the Match Center already calls close is close here too — the two
 *     surfaces cannot disagree about the same two spellings.
 *  2. Nothing here invents a threshold at which CARE may attach a patient by
 *     itself, and nothing here refuses to show a candidate the demographics
 *     contradict. A wrong-patient attach is the worst outcome available, so the
 *     evidence — which tokens agreed, which age or sex did not — travels with the
 *     candidate and is printed on the button row. The owner's rule for this kind
 *     of control is easy, not blind: one press, with the basis visible.
 *  3. `evaluateAttachPatientGate` is the correction case only. Attaching where
 *     the row has no patient is an assignment and needs no reason; moving a row
 *     that ALREADY names a patient to a different one is what the existing
 *     link-study gate requires a written reason for, and this gate keeps the same
 *     rule, the same minimum reason length and a distinct code so the client can
 *     tell the two doors apart. "Already names a patient" includes the case the
 *     row itself is silent about — no `patient_id`, but a linked billed study
 *     whose `patient_id` is set — because attaching someone else there is what
 *     produces a `STUDY_PATIENT_MISMATCH` at finalize, which is a harder dead end
 *     than the one this door opens.
 *  4. `nameSearchTokens` turns the film's DICOM name plus whatever the doctor
 *     typed into the fragments the patient master is queried with. It is here and
 *     not in the route because the cap on that list is a load decision, and the
 *     route is the one place nobody can read it.
 *
 * No database, no Drizzle, no clock passed in from the environment: every
 * function here is testable with a literal object, which is why the route keeps
 * its SQL thin.
 */

import { nameSimilarity } from "./matchingEngine";

/** Refusal code for the attach door. Distinct from `LINK_PATIENT_MISMATCH`,
 *  which the link-a-study dialog already branches on. */
export const ATTACH_PATIENT_MISMATCH = "ATTACH_PATIENT_MISMATCH";

/** The same floor the link-study gate and the PCPNDT override use: whitespace
 *  and a single letter are not reasons. */
const MIN_OVERRIDE_REASON_LENGTH = 3;

/** How many candidates the door answers with. Past this the list is a search
 *  result, not a decision aid, and the radiologist is back to typing. */
export const PATIENT_CANDIDATE_LIMIT = 8;

/** How many name fragments the pool query is built from. Every one of them is
 *  an `ILIKE` against the patient master, so the cap is a load decision as much
 *  as a relevance one. */
export const NAME_SEARCH_TOKEN_LIMIT = 4;

/** Rows pulled out of the patient master for `rankPatientCandidates` to score.
 *  The SQL narrows by name token, so this is a ceiling on an already-narrowed
 *  set, not a search depth: it exists so a one-letter query cannot pull the
 *  whole master into Node. */
export const PATIENT_POOL_LIMIT = 200;

export interface ArrivalIdentity {
  patientName: string;
  /** The raw DICOM PatientID on the film, if it carried one. */
  dicomPatientId?: string | null;
  /** Worklist `age`, e.g. "58 Y". */
  age?: string | null;
  /** Worklist `sex`: "M" | "F" | "O" | null. */
  sex?: string | null;
}

export interface PatientCandidateInput {
  id: number;
  uhid: string;
  firstName: string;
  lastName: string;
  /** `patients.date_of_birth`, stored as text by this schema. */
  dateOfBirth: string | null;
  gender: string | null;
  phone: string | null;
  ageValue: number | null;
  ageUnit: string | null;
}

export interface PatientCandidate {
  patientId: number;
  uhid: string;
  name: string;
  dateOfBirth: string | null;
  gender: string | null;
  phone: string | null;
  /** `nameSimilarity` between the film's name and this patient's, 0..1. */
  nameSimilarity: number;
  /** Why this row is where it is, in the order the points were earned. */
  reasons: string[];
  /** Where the film's own demographics say the opposite. Shown, never hidden. */
  flags: string[];
  score: number;
}

function trimmed(value: string | null | undefined): string {
  return (value ?? "").trim();
}

/** `patients.patient_id` is the clinic's UHID; DICOM PatientID is whatever the
 *  modality was told. Compared without case or surrounding punctuation, because
 *  both sides are typed by hand at different desks. */
function identityKey(value: string): string {
  return value.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** "58 Y", "58Y", "58" → 58 with unit years. Null when the string says nothing. */
export function parseArrivalAge(age: string | null | undefined): { years: number; exact: boolean } | null {
  const text = trimmed(age).toUpperCase();
  if (!text) return null;
  const month = text.match(/^(\d{1,3})\s*M(?:O|ON|ONTHS)?$/);
  if (month) return { years: Math.floor(Number(month[1]) / 12), exact: false };
  const year = text.match(/^(\d{1,3})(?:\s*(?:Y|YR|YRS|YEARS?))?$/);
  if (year) return { years: Number(year[1]), exact: true };
  return null;
}

/** The patient row's own age: the stored `age_value`/`age_unit` pair when the
 *  registration kept one, otherwise derived from the date of birth. */
export function patientAgeYears(patient: PatientCandidateInput, today: Date): number | null {
  const unit = trimmed(patient.ageUnit).toUpperCase();
  if (patient.ageValue != null && Number.isFinite(patient.ageValue)) {
    if (unit.startsWith("M")) return Math.floor(patient.ageValue / 12);
    return patient.ageValue;
  }
  const dob = trimmed(patient.dateOfBirth);
  if (!dob) return null;
  const parsed = new Date(dob);
  if (Number.isNaN(parsed.getTime())) return null;
  const years = today.getFullYear() - parsed.getFullYear();
  const sameYear =
    today.getMonth() === parsed.getMonth() && today.getDate() === parsed.getDate();
  const notYetThisYear =
    today.getMonth() < parsed.getMonth() ||
    (today.getMonth() === parsed.getMonth() && today.getDate() < parsed.getDate());
  return Math.max(0, years - (notYetThisYear && !sameYear ? 1 : 0));
}

function sexKey(value: string | null | undefined): "M" | "F" | null {
  const text = trimmed(value).toUpperCase();
  if (text.startsWith("M")) return "M";
  if (text.startsWith("F")) return "F";
  return null;
}

/**
 * Rank the patient rows that could be this arrival.
 *
 * `today` is a parameter, not a `new Date()` call, so an age comparison is
 * reproducible in a test and cannot drift with the machine's clock.
 */
export function rankPatientCandidates(
  arrival: ArrivalIdentity,
  pool: PatientCandidateInput[],
  options: { today?: Date; query?: string | null; limit?: number } = {},
): PatientCandidate[] {
  const today = options.today ?? new Date();
  const query = trimmed(options.query);
  const arrivalAge = parseArrivalAge(arrival.age);
  const arrivalSex = sexKey(arrival.sex);
  const dicomKey = identityKey(trimmed(arrival.dicomPatientId));

  const ranked = pool.map<PatientCandidate>((patient) => {
    const name = `${trimmed(patient.firstName)} ${trimmed(patient.lastName)}`.trim();
    const similarity = nameSimilarity(arrival.patientName, name);
    const reasons: string[] = [];
    const flags: string[] = [];
    let score = 0;

    if (dicomKey && identityKey(patient.uhid) && identityKey(patient.uhid) === dicomKey) {
      // Above every demographic agreement combined, because the DICOM PatientID
      // IS the clinic's UHID whenever the modality was configured right, and the
      // intake path already treats that exact hit as the authoritative link
      // (`internal-radiology.ts` sets patientMatchStatus=MATCHED on
      // `patients.patient_id = PatientID` alone). Name, age and sex can agree
      // between two members of the same family; a carried UHID cannot. It ranks
      // first — it does not attach by itself.
      score += 90;
      reasons.push(`UHID ${trimmed(patient.uhid)} is the PatientID on the film`);
    }

    if (similarity >= 0.92) {
      score += 40;
      reasons.push("name is the same");
    } else if (similarity >= 0.6) {
      score += 20;
      reasons.push(`name is close (${Math.round(similarity * 100)}%)`);
    } else if (similarity > 0) {
      flags.push("NAME_WEAK");
    } else {
      flags.push("NAME_NOT_CORROBORATED");
    }

    if (query && nameSimilarity(query, name) >= 0.6) {
      score += 30;
      reasons.push("matches the name you searched");
    }

    const patientYears = patientAgeYears(patient, today);
    if (arrivalAge && patientYears != null) {
      const drift = Math.abs(arrivalAge.years - patientYears);
      if (drift <= (arrivalAge.exact ? 2 : 3)) {
        score += 15;
        reasons.push(`age agrees (${trimmed(arrival.age)})`);
      } else if (drift > 5) {
        flags.push("AGE_MISMATCH");
      }
    }

    const patientSex = sexKey(patient.gender);
    if (arrivalSex && patientSex) {
      if (arrivalSex === patientSex) {
        score += 10;
        reasons.push("sex agrees");
      } else {
        flags.push("SEX_MISMATCH");
      }
    }

    return {
      patientId: patient.id,
      uhid: trimmed(patient.uhid),
      name,
      dateOfBirth: patient.dateOfBirth ?? null,
      gender: patient.gender ?? null,
      phone: patient.phone ?? null,
      nameSimilarity: similarity,
      reasons,
      flags,
      score,
    };
  });

  // Deterministic, and stated: score first, then the UHID the clinic typed, then
  // the row id. Without a named tie-break the same film lists two patients in a
  // different order on the next request, and a doctor learns not to trust the top
  // row — which is the whole value of a ranked list.
  ranked.sort(
    (a, b) =>
      b.score - a.score ||
      a.uhid.localeCompare(b.uhid) ||
      a.patientId - b.patientId,
  );

  const limit = options.limit ?? PATIENT_CANDIDATE_LIMIT;
  return ranked.slice(0, Math.max(1, limit));
}

/**
 * Name fragments a patient search can be built from.
 *
 * DICOM person names arrive as `SUNDAR^R^`, and the registration desk types
 * `R. Sundaram`, so the separators are stripped before the tokens are taken.
 * The tokens come out longest-first and capped: `R` alone is a prefix of every
 * row in the master, so a short token is worth querying only when nothing
 * longer exists, and a pool built from eight of them is not a pool at all.
 */
export function nameSearchTokens(
  ...values: Array<string | null | undefined>
): string[] {
  const seen = new Map<string, number>();
  for (const value of values) {
    for (const raw of String(value ?? "").split(/[^A-Za-z0-9]+/)) {
      const token = raw.trim();
      if (token.length < 2) continue;
      const key = token.toUpperCase();
      if (!seen.has(key)) seen.set(key, token.length);
    }
  }
  return [...seen.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, NAME_SEARCH_TOKEN_LIMIT)
    .map(([token]) => token);
}

export type AttachPatientGateDecision =
  | { decision: "attach"; overridden: false }
  | { decision: "attach"; overridden: true; overrideReason: string }
  | { decision: "refuse"; code: typeof ATTACH_PATIENT_MISMATCH; message: string };

function overrideReasonOf(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  return t.length >= MIN_OVERRIDE_REASON_LENGTH ? t : null;
}

/**
 * Decide whether an attach may be written, from the patient the server already
 * holds for this row and the patient the request names — never from anything the
 * caller asserts about either.
 *
 * The row holds a patient two ways: written on it directly, or carried by the
 * billed study it links. Both have to be looked at, because answering only the
 * first would let a row with no `patient_id` but a linked bill be attached to a
 * patient of the doctor's choosing and then die at finalize on
 * `STUDY_PATIENT_MISMATCH` — a worse dead end than the one this door opens.
 *
 * | row patient | bill patient | chosen | verdict |
 * |-------------|--------------|--------|---------|
 * | null        | null         | any    | attach — the un-billed arrival this lane exists for |
 * | null        | set          | same   | attach — heals the row onto its own bill |
 * | null        | set          | other  | refuse unless a real reason, and say the bill still names someone else |
 * | set         | any          | same   | attach — nothing moves |
 * | set         | any          | other  | refuse unless a real reason |
 */
export function evaluateAttachPatientGate(input: {
  worklistPatientId: number | null;
  /** `radiology_studies.patient_id` for the study this row already links. */
  linkedStudyPatientId?: number | null;
  chosenPatientId: number;
  candidate: { name: string } | null;
  /** Display name of `linkedStudyPatientId`, read from the server's own rows. */
  linkedStudyPatientName?: string | null;
  overrideReason?: unknown;
}): AttachPatientGateDecision {
  const { worklistPatientId, chosenPatientId } = input;
  const billPatientId = input.linkedStudyPatientId ?? null;
  const heldId = worklistPatientId ?? billPatientId;

  if (heldId == null) return { decision: "attach", overridden: false };
  if (chosenPatientId === heldId) return { decision: "attach", overridden: false };

  const reason = overrideReasonOf(input.overrideReason);
  if (reason != null) return { decision: "attach", overridden: true, overrideReason: reason };

  const chosen = input.candidate?.name || "(the chosen patient)";
  const held = worklistPatientId != null
    ? "this arrival is already linked to that patient"
    : `the linked bill records ${trimmed(input.linkedStudyPatientName) || "a different patient"}`;
  const billDrift = worklistPatientId == null && billPatientId != null
    ? " The billed examination still belongs to the other patient, so finalizing after an override refuses with STUDY_PATIENT_MISMATCH until the study is relinked or the bill corrected."
    : "";
  return {
    decision: "refuse",
    code: ATTACH_PATIENT_MISMATCH,
    message:
      `Nothing was attached: ${held}, and attaching ${chosen} moves the study, its images and any report on it `
      + `onto another patient's record.${billDrift} Repeat the attach with an overrideReason saying how the `
      + "patient was verified — that reason is audited beside the from/to patient ids.",
  };
}

/**
 * Who may put a patient on a radiology arrival.
 *
 * The reporting radiologist (`doctor`) is the whole point of this door — the
 * Match Center control it replaces is admin-side, and the 28% of arrivals that
 * die at `PATIENT_UNMATCHED` died there because he had no press of his own.
 * Registration roles are excluded: this writes the identity a report is signed
 * against, and a wrong one is not theirs to make.
 */
export function canAttachPatient(role: string | null | undefined): boolean {
  return ATTACH_PATIENT_ROLES.has(String(role ?? "").toLowerCase());
}

const ATTACH_PATIENT_ROLES = new Set(["admin", "super_admin", "doctor"]);

/** Escape a user-typed fragment for use inside an ILIKE pattern. Without this a
 *  search for `%` matches every patient, and `_` silently widens the search. */
export function ilikePattern(fragment: string, where: "both" | "prefix" = "both"): string {
  const escaped = fragment
    .replace(/[\\%_]/g, (c) => `\\${c}`)
    .replace(/\s+/g, " ")
    .trim();
  if (!escaped) return "%";
  return where === "prefix" ? `${escaped}%` : `%${escaped}%`;
}
