/**
 * The X-ray console's PatientID, read for what it actually is.
 *
 * The Filmplus console does not send a patient number. It sends the day, the
 * month and the patient number it was given, run together — `18NOV90003`,
 * `19 NOV 90011`, `11nov90006`, and, once the panel has been typed over by hand,
 * `12N0V90007`. Measured on production (10 days to 19 Nov): 69 CR/DX worklist
 * rows carry a PatientID of that shape and 33 of them never reached a bill.
 *
 * CARE's UHID is `P-90003`, so the two strings are never equal and the identity
 * leg in `matchingEngine` — which compares cleaned strings exactly, on purpose —
 * scores nothing. The rows then fall to the name lane, where the same console
 * has packed "NAME 28y Dr Singh, MCH" into PatientName, and nothing links.
 *
 * The tail is not a name and it is not a serial: it is the UHID's own digits.
 * Three things have to agree before this module says so:
 *   - the month letters must name the month of the film's own StudyDate, which
 *     is the console's claim about itself and cannot be borrowed from a bill;
 *   - the day must be the film's own day, same reason;
 *   - the trailing digits must equal the billed patient's UHID digits, with no
 *     zero-stripping and no padding, because `dicomPatientIdPkSafety.test.ts`
 *     pins that `0042` is not `42` and `42` is not internal patient 42.
 *
 * The truncation is the reason for the digit floor. The console sometimes sends
 * `17NOV9011` for a five-digit UHID, and of the ten 4-digit tails measured, all
 * ten resolved to no patient at all. On this clinic's patient master 12,079 of
 * 12,083 UHIDs are 5 digits, so a 4-digit tail is a shortened key far more often
 * than a real number — and a shortened key that happens to spell someone else's
 * UHID is how a film lands on a stranger's bill.
 *
 * What a hit is worth here is support, not authority: it is scored inside the
 * name lane, it does not make the row an `id_keys` match, and the name floor
 * still has to be met on its own. `dicomPatientCreatorPure.ts` refuses to link
 * on a unique UHID hit alone when the name contradicts it, and the owner closed
 * that question on 19 Nov; this module takes no issue with it.
 *
 * Pure: no database, no clock.
 */

export const CONSOLE_KEY_POINTS = 20;

/**
 * Not "Patient ID / UHID matches exactly": `classifyMatchLane` and
 * `xrayAutoGreen` both reserve that string for a key the modality echoed back
 * to us, which this is not.
 */
export const CONSOLE_KEY_REASON_HEAD = "Console UHID key matches billed UHID on the film's own date";

/** Below this the tail is a truncated key, not a patient number. */
export const CONSOLE_KEY_MIN_DIGITS = 5;

const MONTH_ABBREVIATIONS = [
  "JAN", "FEB", "MAR", "APR", "MAY", "JUN",
  "JUL", "AUG", "SEP", "OCT", "NOV", "DEC",
] as const;

/**
 * The panel's rotary keyboard turns O into 0, I into 1 and S into 5 — the only
 * three letters a month abbreviation contains that a digit can stand for.
 */
const MONTH_TWIN_DIGITS: Record<string, string> = { O: "O0", I: "I1", S: "S5" };

/**
 * A regular expression that accepts the film's own month as it may be typed.
 *
 * Not a generic "letters then digits" split: `10NOV90002` has no boundary the
 * text itself can show, because the scrambled month contains digits (`12N0V…`)
 * and the UHID starts with one. A greedy `[A-Z0-9]{2,4}` therefore ate the
 * UHID's first character on every plain row — `NOV9`, and no letter stands for
 * a 9 — and the leg died silently on 100% of the population it was written
 * for. So the month here is not parsed; it is *predicted* from the film's
 * StudyDate and matched literally, digit twins included, and everything after
 * it is the number.
 */
function monthPattern(abbrev: string): string {
  return abbrev
    .split("")
    .map((letter) => `[${MONTH_TWIN_DIGITS[letter] ?? letter}]`)
    .join("");
}

type FilmDate = { year: number; month: number; day: number } | null;

/** DICOM `YYYYMMDD` or ISO `YYYY-MM-DD`; anything else is no date. */
function filmDate(studyDate: string | null | undefined): FilmDate {
  const digits = String(studyDate ?? "").replace(/[^0-9]/g, "");
  if (digits.length < 8) return null;
  const year = Number(digits.slice(0, 4));
  const month = Number(digits.slice(4, 6));
  const day = Number(digits.slice(6, 8));
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day };
}

export type ConsoleStudyKey = {
  /** The day and month the console itself claims, verified against the film. */
  day: number;
  month: string;
  /** The trailing digit run, exactly as sent — never zero-stripped or padded. */
  uhidDigits: string;
};

/**
 * Parse and self-validate the console key against the film's own StudyDate.
 * Null means "this PatientID is not a console key", which covers a real UHID
 * (`P-90003`), a bare number (`90003`), an OCR placeholder (`UNKNOWN`) and a
 * truncated tail (`17NOV9011`).
 */
export function parseConsoleStudyKey(
  dicomPatientId: string | null | undefined,
  studyDate: string | null | undefined,
): ConsoleStudyKey | null {
  const compact = String(dicomPatientId ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const date = filmDate(studyDate);
  if (!date) return null;
  const abbrev = MONTH_ABBREVIATIONS[date.month - 1];
  // Day is 1 or 2 characters, then the film's own month spelled as the panel
  // can spell it, then nothing but the number. Anchored at both ends, so a
  // UHID that merely *contains* a month (`P-90003`) or a name in front of the
  // key cannot parse as one.
  const match = compact.match(
    new RegExp(`^(\\d{1,2})${monthPattern(abbrev)}(\\d{${CONSOLE_KEY_MIN_DIGITS},})$`),
  );
  if (!match) return null;
  const [, rawDay, digits] = match;
  if (Number(rawDay) !== date.day) return null;
  return { day: date.day, month: abbrev, uhidDigits: digits };
}

/**
 * True when the billed patient's UHID carries exactly the digits the console
 * sent. UHIDs here are `P-90003`; the prefix letters are ignored and nothing
 * else is, so `90003` matches `P-90003` and `090003` matches neither.
 */
export function consoleKeyNamesBill(
  key: ConsoleStudyKey | null,
  patientUHID: string | null | undefined,
): boolean {
  if (!key) return false;
  const billDigits = String(patientUHID ?? "").replace(/[^0-9]/g, "");
  return billDigits.length >= CONSOLE_KEY_MIN_DIGITS && billDigits === key.uhidDigits;
}

export function consoleStudyKeyMatch(
  dicomPatientId: string | null | undefined,
  studyDate: string | null | undefined,
  patientUHID: string | null | undefined,
): { key: ConsoleStudyKey; reason: string } | null {
  const key = parseConsoleStudyKey(dicomPatientId, studyDate);
  if (!key) return null;
  if (!consoleKeyNamesBill(key, patientUHID)) return null;
  return {
    key,
    reason: `${CONSOLE_KEY_REASON_HEAD} (${key.month} ${String(key.day).padStart(2, "0")} · UHID ${key.uhidDigits})`,
  };
}
