// ============================================================================
// HOPE referral display text. Three strings arrive from HOPE that the inbox
// used to render as it received them, and each one read wrong on the screen a
// clinician decides from: a doctor shown as "Dr Dr. Q. Example", and clinical
// history / diagnoses whose item separators are real newlines that HTML collapses
// into one run-on sentence.
//
// These are pure so a test can prove the shape without a database or a browser.
// ============================================================================

const HONORIFIC = /^(dr|dr\.|prof|prof\.|smt|sri|shri|mr|mr\.|mrs|mrs\.|ms|ms\.|miss)\b\.?\s*/i;

/**
 * "Dr. Q. Example" → "Dr. Q. Example" (unchanged), "Q. Example" →
 * "Dr Q. Example".
 *
 * HOPE stores its doctors with the title already in the name field — its own
 * staff master asks for "Dr. Name" — while the inbox prepended a second "Dr ".
 * The prefix is only added when the value does not already carry one.
 */
export function doctorLabel(name: string | null | undefined): string {
  const clean = (name ?? "").trim();
  if (!clean) return "—";
  return HONORIFIC.test(clean) ? clean : `Dr ${clean}`;
}

/** One entry per line, so a caller can render a list instead of a paragraph. */
export function splitLines(text: string | null | undefined): string[] {
  return (text ?? "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

/**
 * Clinical history as HOPE ordered it.
 *
 * HOPE joins its chief-complaint lines with "\n" and CARE stored that string
 * verbatim; rendered inside a normal <div> the newline collapsed, so
 * "Headache\nRadiculopathy\nGhabrahat" reached the radiologist as
 * "Headache Radiculopathy Ghabrahat". When the value is genuinely one line it
 * stays one line — splitting on spaces would invent boundaries that are not
 * there.
 */
export function historyEntries(text: string | null | undefined): string[] {
  return splitLines(text);
}

// An ICD-10 entry as HOPE prints it: a code, a dash, then free text that may
// itself contain commas — "R51.9 — Headache, unspecified".
const ICD_ENTRY_START = /(?=[A-Z]\d{2}(?:\.\d{1,4})?\s*[—–-])/g;

/**
 * Provisional diagnoses, one per entry.
 *
 * "R51.9 — Headache, unspecified G43.9 — Migraine, unspecified" is two
 * diagnoses, and read as one sentence the boundary between them is guesswork.
 * Newline-separated input splits on the newline; a single run splits on the
 * ICD code shape. Anything that does not match that shape is left whole rather
 * than chopped at a guess.
 */
export function diagnosisEntries(text: string | null | undefined): string[] {
  const lines = splitLines(text);
  if (lines.length > 1) return lines;
  const [only] = lines;
  if (!only) return [];
  const parts = only.split(ICD_ENTRY_START).map((s) => s.trim()).filter(Boolean);
  return parts.length > 1 ? parts : [only];
}

/**
 * What the later sends from HOPE changed about this referral.
 *
 * A prescription is re-sent every time the visit is re-saved, and the doctor
 * commonly adds lines by then. Care reconciles them onto the referral, but the
 * desk has to be able to tell an eight-line sheet from a four-line sheet that
 * grew — otherwise a line appearing here with no memory of it reads as a bug in
 * Care. Summed across every re-delivery, because the audit trail arrives newest
 * first and one send is not necessarily the last.
 */
export interface RedeliveryEvent {
  eventType: string;
  payload?: { added?: number; withdrawn?: string[]; wouldAdd?: string[] } | null;
}

export interface RedeliverySummary {
  /** Lines that arrived after the first receipt. */
  added: number;
  /** Lines an earlier send had and a newer one dropped — kept, not deleted. */
  withdrawn: string[];
  /** Lines a send could not add because the referral was already an order. */
  refused: string[];
}

export function redeliverySummary(events: RedeliveryEvent[] | null | undefined): RedeliverySummary {
  const out: RedeliverySummary = { added: 0, withdrawn: [], refused: [] };
  for (const e of events ?? []) {
    if (e.eventType === "referral.redelivery_reconciled") {
      const added = Number(e.payload?.added ?? 0);
      if (Number.isFinite(added) && added > 0) out.added += added;
      for (const w of e.payload?.withdrawn ?? []) if (!out.withdrawn.includes(w)) out.withdrawn.push(w);
    } else if (e.eventType === "referral.redelivery_refused") {
      for (const w of e.payload?.wouldAdd ?? []) if (!out.refused.includes(w)) out.refused.push(w);
    }
  }
  return out;
}
