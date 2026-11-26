/**
 * Billed lines that are not examinations.
 *
 * The clinic books a contrast dose, a pen drive and an extra film as their own
 * order line, so the study fan-out gives each of them its own
 * `radiology_studies` row with the patient, the modality and the date of the
 * examination it was booked beside. One film then arrives for two identical
 * billed rows. Measured on production 26 Nov 2026 over the six films the nightly
 * reconciler refused as ambiguous: four of them (15348, 15418, 15629, 15735) are
 * exactly `MRI BRAIN` + `MRI CONTRAST` / `MRI LS SPINE` + `MRI CONTRAST` on one
 * bill, and the production ranker scores both rows 90/GREEN. A tie is not
 * evidence, so both lanes refused, and the film sat unlinked while the primary
 * entry — the one a report is owed — stayed `scheduled`.
 *
 * This module is the reference list that breaks that tie: an add-on line may not
 * compete with an examination line for the same film.
 *
 * WHY A CODE LIST
 * `diagnostic_tests.id` is a `serial`, so the same add-on rows are 361/426/481 on
 * the clinic database and different numbers on the hospital twin or a fresh
 * install; a stored id list is silently environment-specific. `code` is declared
 * `text().notNull().unique()` and is what the catalogue screen prints, so it
 * survives a restore and is reviewable against his printed test list.
 *
 * WHY NOT A NAME TEST
 * The names that contain CONTRAST are not a clean set. Over the 45 days to 26
 * Nov: `CE / CONTRAST CT BRAIN` was billed 31 times and 11 of those films were
 * shot, `MRI NECK (PLAIN WITH CONTRAST)` 1 of 1, and `MRI CONTRAST` itself is
 * billed as a separate line 86 times with 1 film. A regex on the name would
 * suppress real examinations to fix a tie. The catalogue is fixed and small (478
 * entries, 478 distinct codes), so enumerating the codes is both possible and
 * exact — which is the owner's ruling behind this file.
 *
 * WHY THE FIVE CODES BELOW AND NOT MORE
 * Three of them are the entries the owner already ticks as "not an exam" on
 * Settings → Radiology → PACS Full → Worklist (the `mwl_suppressed_test_ids`
 * list, live value `[361,426,481]`, withheld from the scanner since PR #1289).
 * Deliberately a separate list: that one stores ids, answers "may this reach a
 * machine", and an untick there is a decision about a worklist file, not about
 * who owns a film.
 *
 * The two CT contrast codes were held back until the owner confirmed them, and
 * he did on 26 Nov 2026: "is contrast will have no study. its just contrast".
 * So this list now runs two entries further than the worklist suppression does —
 * `CONTRATCT` (11 lines) and `CTCONTRASTb` (1 line) reach the scanner, they are
 * just not a study anyone owes a report on. `CONTRATCT` did acquire a film once
 * in those 11 lines, which is exactly the case the fall-back below exists for:
 * with no examination line left to claim the film, the contrast row still wins
 * instead of the film becoming a permanent refusal. `CE / CONTRAST CT BRAIN`
 * (`CECTBRAIN`, 31 lines / 11 films) is not on the list because it is a genuine
 * examination — a contrast-enhanced study the machine shoots, not a dose booked
 * beside one.
 *
 * WHAT THIS DOES NOT DO
 * Nothing is written to an old row: the bill line, its `radiology_studies` row
 * and its charge are all real and stay as they are. The add-on line is not
 * hidden from the Match Center either — a mis-classified code must stay one
 * click away from a human, so it is demoted in the suggestion order and never
 * removed.
 */

/** Catalogue codes booked as a line but not shot as an examination. */
export const NON_EXAM_TEST_CODES = [
  "MRICONT",
  "PENDRIVE",
  "FILM",
  "CONTRATCT",
  "CTCONTRASTb",
] as const;

/**
 * Normalized on the way in, not just on the way past: the catalogue stores
 * `CTCONTRASTb` with a lowercase tail, so a Set of the raw literals would hold a
 * key no lookup can ever produce.
 */
const NON_EXAM_TEST_CODE_SET = new Set<string>(NON_EXAM_TEST_CODES.map(normalizeTestCode));

/**
 * Codes are matched case- and whitespace-insensitively: the catalogue holds
 * `CTCONTRASTb` with a lowercase tail and desk-entered codes have been seen
 * padded, so a strict `Set.has(raw)` would quietly stop suppressing anything
 * typed differently from the list.
 */
export function normalizeTestCode(code: string | null | undefined): string {
  return String(code ?? "").trim().toUpperCase();
}

/**
 * True when a billed line's catalogue code is an add-on rather than an exam.
 *
 * An unknown code is an examination. That is the same polarity the worklist
 * suppression takes for the worse mistake: refusing to link a film to the only
 * real study it could belong to is worse than a tie that sends one row to the
 * Match Center.
 */
export function isNonExamBillLine(code: string | null | undefined): boolean {
  return NON_EXAM_TEST_CODE_SET.has(normalizeTestCode(code));
}

/**
 * The candidates an examination may be linked to, add-on lines set aside.
 *
 * Returns the pool unchanged when nothing survives, so a set of add-ons does not
 * become an empty pool: a film that really is only the contrast series keeps the
 * candidates it had before this rule existed (`MRI CONTRAST` is shot as its own
 * study once in a while — 1 film in 86 lines over 45 days). That is a fall-back,
 * not a guarantee: the gap rule still applies, so two tied add-on lines are still
 * refused rather than guessed at.
 */
export function preferExamBillLines<T>(
  rows: readonly T[],
  addOnOf: (row: T) => boolean,
): T[] {
  const exams = rows.filter((row) => !addOnOf(row));
  return exams.length > 0 ? exams : [...rows];
}
