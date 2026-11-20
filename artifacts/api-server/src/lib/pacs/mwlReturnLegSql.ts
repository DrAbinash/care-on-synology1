// SQL fragments for the modality-worklist return leg: booking → worklist file →
// modality → C-STORE arrival → link back to the row that was booked.
//
// They live outside the route handlers so a real PostgreSQL can execute them in
// a test. Every mock-based test in this repo stayed green while the two defects
// these fragments pin were live: `status = ANY(('a','b'))` made the worklist
// feed answer HTTP 500 for every multi-status filter, and a raw `OR` inside an
// `and()` lost its parentheses, so the ultrasound demographic fallback read
// every USG row in the database instead of the arriving patient's.
import { inArray, or, sql, type Column, type SQL } from "drizzle-orm";
import { radiologyStudiesTable } from "@workspace/db/schema";
import { isXrayModality, XRAY_MODALITY_CODES } from "../clinicPeakHours";
import { isUltrasoundModality } from "../usgModality";
import { modalityBucket, modalityBucketCodes } from "./matchingEngine";

/** A column reference, or a caller-supplied expression over a stand-in row. */
export type MwlSqlColumn = Column | SQL;

/**
 * MWL status token → the internal statuses the feed returns.
 *
 * `ALL` means "every status a modality may still be asked about": everything
 * except cancelled, because a cancelled order must never reach a film printer or
 * a worklist feed. It used to omit the reported/delivered statuses entirely,
 * which is exactly the state a film printed after the exam is in.
 */
export function mwlOrdersInternalStatuses(mwlStatus: string): string[] {
  switch (mwlStatus) {
    case "ALL":
      return ["scheduled", "in_progress", "acquired", "reported_preliminary", "reported_final", "delivered"];
    case "COMPLETED":
      return ["acquired", "reported_preliminary", "reported_final", "delivered"];
    case "IN_PROGRESS":
      return ["in_progress"];
    case "CANCELLED":
      return ["cancelled"];
    default:
      return ["scheduled"];
  }
}

/**
 * `status in (…)` — deliberately `inArray`, never `` sql`${col} = ANY(${array})` ``:
 * drizzle renders a bare array parameter as a parenthesised value list, so
 * `status = ANY(($1,$2))` reached Postgres and every multi-status filter (ALL,
 * COMPLETED) failed with HTTP 500.
 */
export function mwlOrdersStatusCondition(
  statuses: string[],
  statusColumn: MwlSqlColumn = radiologyStudiesTable.status,
): SQL {
  return inArray(statusColumn as Column, statuses);
}

/**
 * Tier 4 of the intake matcher: patient + study date + modality, used only when
 * the accession and StudyInstanceUID tiers both missed, and only if exactly one
 * row comes back.
 *
 * Two of the three arms are wider than a literal equality because what the
 * console sends is not what the bill desk booked:
 * - plain film is booked `CR` and arrives `DX` (measured on the live PACS: 33 DX
 *   arrivals over two days, zero CR), so both codes are one queue here, exactly
 *   as in `clinicPeakHours.XRAY_MODALITY_CODES`;
 * - ultrasound rows are also found through `department = 'usg'`, for the studies
 *   whose modality column never got normalised.
 *
 * Each arm is parenthesised by `or()`, never by a bare `OR` inside a template:
 * drizzle parenthesises the whole conjunction but not an inserted fragment, so
 * an un-parenthesised `OR` escapes the caller's patient and date guards and
 * matches another patient's study.
 */
export function mwlTier4ModalityCondition(
  modality: string,
  columns: { modality?: MwlSqlColumn; department?: MwlSqlColumn } = {},
): SQL {
  const modalityColumn = columns.modality ?? radiologyStudiesTable.modality;
  if (isUltrasoundModality(modality)) {
    const departmentColumn = columns.department ?? radiologyStudiesTable.department;
    return or(
      sql`lower(${modalityColumn}) in ('us', 'usg', 'ultrasound')`,
      sql`lower(${departmentColumn}) = 'usg'`,
    )!;
  }
  if (isXrayModality(modality)) {
    return inArray(sql`lower(${modalityColumn})`, XRAY_MODALITY_CODES.map((m) => m.toLowerCase()));
  }
  return sql`lower(${modalityColumn}) = lower(${modality})`;
}

/**
 * Scope the bill-link candidate pool to the arriving study's modality bucket.
 *
 * The name ± referral lane pulled every billed study inside a three-day window
 * regardless of modality — an X-ray film ranked against ultrasounds, MRIs and
 * CTs, and the matcher then threw each of them away on `MODALITY_MISMATCH`.
 * Nothing linked wrongly because of it, so this is not a correctness fix: it is
 * the difference between the `NAME_REFERRAL_POOL_LIMIT` ceiling counting the
 * whole clinic and counting one queue. A breach of that ceiling is silent for
 * the oldest bills in the window, which is the failure the constant's own
 * comment describes.
 *
 * It is also what makes "solve it by modality" readable in one place: the two
 * liberal X-ray legs in `calculateMatchScore` are gated on the same bucket this
 * derives from the same map, so a film and a bill can only be compared
 * leniently when the pool actually kept them in the same bucket.
 *
 * Deliberately NOT `mwlTier4ModalityCondition` for X-ray: that arm reads
 * `XRAY_MODALITY_CODES`, which excludes `OT` because the peak-hours pause and
 * the MWL return leg must not treat "Other" as a film. Here the print forwards
 * ARE the subject — excluding OT would hide a forwarded film's own bill.
 *
 * Returns null for an unknown modality, which means "do not narrow the pool" —
 * the pre-existing behaviour. A blank arrival code must never be allowed to
 * select a bucket and drop the whole window.
 */
export function billLinkPoolModalityCondition(
  modality: string | null | undefined,
  columns: { modality?: MwlSqlColumn; department?: MwlSqlColumn } = {},
): SQL | null {
  const raw = (modality ?? "").trim();
  if (!raw) return null;
  // Ultrasound keeps its `department = 'usg'` fallback: rows the desk left with
  // an unnormalised modality are reachable that way, and a narrower pool that
  // loses them would be a regression dressed as an optimisation.
  if (isUltrasoundModality(raw)) return mwlTier4ModalityCondition(raw, columns);
  const codes = modalityBucketCodes(modalityBucket(raw));
  if (!codes.length) return null;
  const modalityColumn = columns.modality ?? radiologyStudiesTable.modality;
  return inArray(sql`lower(${modalityColumn})`, codes);
}
