/**
 * The client half of the attach-a-patient lane.
 *
 * `attach-patient` is the press a radiologist has to make when a film arrives
 * that resolves to nobody and was never booked — the row that finalize refuses
 * with 409 `PATIENT_UNMATCHED`, and the reason 28% of arrivals never get a
 * report. The rules that decide *whether* an attach may be written are the
 * server's (`api-server/src/lib/pacs/patientAttach.ts`); this module is only
 * what he sees and what gets sent, kept separate from the JSX so the wording,
 * the flags and the refusal codes are testable without a render harness.
 *
 * Two things this deliberately does not do:
 *  - it does not sort, filter or hide a candidate. The server ranked the list
 *    and put its contradictions on each row; a client that dropped the rows
 *    carrying a flag would remove exactly the evidence the press needs.
 *  - it does not infer a patient. A `nameSimilarity` of 1 is not permission:
 *    nothing here may call `attachPatient()` without a click.
 */

import { HttpError } from "@/lib/fetchApi";

export interface PatientCandidateRow {
  patientId: number;
  uhid: string;
  name: string;
  dateOfBirth: string | null;
  gender: string | null;
  phone: string | null;
  nameSimilarity: number;
  reasons: string[];
  flags: string[];
}

export interface AttachPatientAnswer {
  candidates: PatientCandidateRow[];
  arrival: {
    patientName: string;
    dicomPatientId?: string | null;
    age?: string | null;
    sex?: string | null;
  };
  searched?: { tokens: string[]; hasQuery: boolean };
  heldPatient: { patientId: number; name: string } | null;
  linkedBillPatient: { patientId: number; name: string } | null;
}

export const ATTACH_PATIENT_MISMATCH = "ATTACH_PATIENT_MISMATCH";

/**
 * Whether to show the door at all.
 *
 * This mirrors the server's list (`patientAttach.ts`'s `canAttachPatient`) and
 * decides nothing: the route re-checks the session's role on every press, so a
 * client that grew this list would only grow a button that answers 403. It exists
 * so the registration desk is not handed a control that refuses them, not to gate
 * anything.
 */
export function canAttachPatientRole(role: string | null | undefined): boolean {
  return ATTACH_PATIENT_ROLES.has(String(role ?? "").trim().toLowerCase());
}

const ATTACH_PATIENT_ROLES = new Set(["admin", "super_admin", "doctor"]);

export function candidatesUrl(worklistId: number, query: string): string {
  const base = `/api/radiology/pacs-worklist/${worklistId}/patient-candidates`;
  const trimmed = query.trim();
  return trimmed ? `${base}?q=${encodeURIComponent(trimmed)}` : base;
}

export function attachUrl(worklistId: number): string {
  return `/api/radiology/pacs-worklist/${worklistId}/attach-patient`;
}

/** The server's machine code off a refusal, or null. Read from `details.code`
 *  the same way the finalize leg reads its own, so the dialog branches on what
 *  the server decided rather than on a sentence it may reword. */
export function attachRefusalCode(err: unknown): string | null {
  if (!(err instanceof HttpError)) return null;
  const code = (err.details as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && code ? code : null;
}

/** Plain words for the server's flags. The codes stay in the payload for the
 *  audit; these are what the row prints, because "SEX_MISMATCH" on a button a
 *  hurried radiologist reads once is not evidence, it is a puzzle. */
const FLAG_TEXT: Record<string, string> = {
  NAME_WEAK: "the name on the film is only loosely like this one",
  NAME_NOT_CORROBORATED: "nothing in the film's name matches this one",
  AGE_MISMATCH: "the age on the film disagrees",
  SEX_MISMATCH: "the sex on the film disagrees",
};

export function flagTexts(flags: string[]): string[] {
  // Unknown flags are printed as-is instead of dropped: a server that grows a
  // fifth contradiction must not become invisible by shipping an older client.
  return flags.map((f) => FLAG_TEXT[f] ?? f);
}

/** The one line that identifies a candidate unambiguously: name, UHID, then
 *  whatever the register holds for age, sex and phone. Two patients can share a
 *  name at one clinic; they do not share a UHID. */
export function candidateLine(row: PatientCandidateRow): string {
  return [
    row.name || "(no name recorded)",
    `UHID ${row.uhid || "—"}`,
    row.dateOfBirth ? `DOB ${row.dateOfBirth}` : null,
    row.gender ? `sex ${row.gender}` : null,
    row.phone ? `phone ${row.phone}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Why this row is where it is, and what says otherwise — in that order. */
export function candidateBasis(row: PatientCandidateRow): { for: string[]; against: string[] } {
  return { for: row.reasons, against: flagTexts(row.flags) };
}

/**
 * Does this press move the study onto a different patient than the one the
 * server already holds? Both of the server's answers count as "already holds":
 * the row's own `patient_id`, and the patient on the billed study it links.
 *
 * True means the dialog asks for a written reason before it will send, because
 * that is the case the server refuses without one — so the doctor is never told
 * to type something the door would have accepted anyway, and never quietly
 * moved a study either.
 */
export function needsOverrideReason(
  row: PatientCandidateRow,
  answer: Pick<AttachPatientAnswer, "heldPatient" | "linkedBillPatient">,
): boolean {
  const held = answer.heldPatient?.patientId ?? answer.linkedBillPatient?.patientId ?? null;
  return held != null && held !== row.patientId;
}

/** Who the row already points at, for the sentence above the reason box. */
export function heldPatientName(
  answer: Pick<AttachPatientAnswer, "heldPatient" | "linkedBillPatient">,
): string | null {
  return answer.heldPatient?.name ?? answer.linkedBillPatient?.name ?? null;
}

/**
 * What the film itself says, on one line.
 *
 * Read from the server's `arrival`, not from the queue row the browser happens
 * to be holding: the radiologist is choosing a patient against the DICOM
 * demographics, so the line has to be the ones the modality actually sent,
 * including a PatientID that resolved to nobody — that is the evidence that this
 * is the un-billed walk-in lane and not a mistake.
 */
export function arrivalLine(arrival: AttachPatientAnswer["arrival"] | null | undefined): string | null {
  if (!arrival) return null;
  const parts = [
    arrival.patientName?.trim() || "(no name on the film)",
    arrival.age ? `age ${arrival.age}` : null,
    arrival.sex ? `sex ${arrival.sex}` : null,
    arrival.dicomPatientId ? `PatientID ${arrival.dicomPatientId}` : "no PatientID",
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}
