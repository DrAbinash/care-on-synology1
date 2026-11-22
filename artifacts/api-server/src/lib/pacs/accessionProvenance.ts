/**
 * Accession provenance — the single rule for how an accession may sit on a
 * PACS worklist row, and what the matcher is allowed to believe about it.
 *
 * THE PROBLEM THIS EXISTS FOR:
 *   `radiology_worklist.accession_number` is read by matchingEngine as the
 *   DICOM-side identifier (rule 1, +50 points) — evidence that came with the
 *   pixels. The X-ray console forwards its films as print jobs, and a printed
 *   film carries no accession: measured on production 22 Nov, 0 of the last 42
 *   DX worklist rows had one. That is why lane 1 of the bill linker is
 *   unreachable for them and every re-ingestion has to fall back on the
 *   name ± referral search. So the bill linker copies the bill's accession onto
 *   the row it just linked, which makes the row self-identifying for the people
 *   who read it — and would quietly make the row self-evidencing for the
 *   machine that scores it:
 *
 *     accession 50 + name 20 + modality 10 = 80, and GREEN starts at 75.
 *
 *   Without this flag, a value CARE wrote to itself would be scored as if the
 *   modality had sent it, and every name-lane link would come out auto-approved
 *   with no human in Match Center — which is exactly the outcome the owner's
 *   X-ray auto-GREEN ruling (lib/pacs/xrayAutoGreen.ts) exists to gate.
 *
 * So: the copy is allowed, the credit for it is not. A carried accession is
 * shown, printed and used as a key; it never contributes match points.
 */

/** How the currently-stored accession_number came to be on the row. */
export const ACCESSION_PROVENANCE = {
  /** The accession arrived inside the DICOM study pushed by PACS/the modality
   *  (POST /api/internal/radiology/studies). Real evidence — scoreable. */
  pacsIntake: "PACS_INTAKE",
  /** The bill linker copied it from the billed study onto a row whose film
   *  carried nothing. Display and keying only — never scoreable. */
  carriedFromBill: "CARRIED_FROM_BILL",
} as const;

export type AccessionProvenance =
  (typeof ACCESSION_PROVENANCE)[keyof typeof ACCESSION_PROVENANCE];

/** Every value the column may hold. NULL additionally means "unknown/legacy"
 *  or "no accession at all", and is never rewritten by this code. */
export const ACCESSION_PROVENANCE_VALUES: readonly string[] = Object.values(ACCESSION_PROVENANCE);

/** The row shape these rules need; both fields are nullable in the schema. */
export interface AccessionRowState {
  accessionNumber?: string | null;
  accessionProvenance?: string | null;
}

function blank(value: string | null | undefined): boolean {
  return !(value ?? "").trim();
}

/**
 * What intake must persist for accession_number / accession_provenance when a
 * study is pushed.
 *
 *  - A push that carries an accession is DICOM evidence: write it, label it.
 *  - A push that carries none must NOT erase a carried accession. Re-ingestion
 *    of the same study is routine (Orthanc re-pushes, the poller re-delivers),
 *    and each of those pushes is as blank as the first one was, so without this
 *    rule the linker's work would be undone every time the film re-arrived.
 *  - Anything else keeps today's behaviour and writes the provenance alongside
 *    the identifier, so a blank accession can never leave a label describing an
 *    accession that is no longer there.
 */
export function accessionIntakeWrite(
  existing: AccessionRowState | null | undefined,
  pushedAccession: string | null | undefined,
): { accessionNumber: string; accessionProvenance: string | null } {
  const pushed = (pushedAccession ?? "").trim();
  if (pushed) return { accessionNumber: pushed, accessionProvenance: ACCESSION_PROVENANCE.pacsIntake };

  const carried =
    existing?.accessionProvenance === ACCESSION_PROVENANCE.carriedFromBill &&
    !blank(existing.accessionNumber);
  if (carried) {
    return {
      accessionNumber: existing!.accessionNumber!.trim(),
      accessionProvenance: ACCESSION_PROVENANCE.carriedFromBill,
    };
  }
  return { accessionNumber: "", accessionProvenance: null };
}

/**
 * The accession the matching engine may be given for this row: the stored value
 * when the modality sent it, "" when CARE copied it. Returning "" rather than
 * null is deliberate — DicomInput.accessionNumber is a required string, and
 * both rule 1 branches then behave exactly as they do for any film that simply
 * had no accession, which is what this row is.
 */
export function accessionForScoring(row: AccessionRowState | null | undefined): string {
  if (!row) return "";
  if (row.accessionProvenance === ACCESSION_PROVENANCE.carriedFromBill) return "";
  return (row.accessionNumber ?? "").trim();
}

/**
 * The bill linker's carry rule.
 *
 *  - Row has no accession (the X-ray print-forward case): copy the bill's.
 *  - Row's accession is itself a previous carry and the link has moved to a
 *    different bill: rewrite it. A carried value describes the link, so one
 *    that outlives its link would file the film under a bill it no longer
 *    belongs to.
 *  - Row has an accession the modality sent, or a legacy value with unknown
 *    provenance: leave it alone. This lane does not rewrite DICOM headers with
 *    an ERP guess, and it never silently replaces an identifier a reviewer may
 *    already have relied on.
 */
export function carriedAccessionWrite(opts: {
  rowAccession: string | null | undefined;
  rowProvenance: string | null | undefined;
  studyAccession: string | null | undefined;
}): { accessionNumber: string; accessionProvenance: string } | null {
  const study = (opts.studyAccession ?? "").trim();
  if (!study) return null;
  const wasCarried = opts.rowProvenance === ACCESSION_PROVENANCE.carriedFromBill;
  if (!blank(opts.rowAccession) && !wasCarried) return null;
  return { accessionNumber: study, accessionProvenance: ACCESSION_PROVENANCE.carriedFromBill };
}
