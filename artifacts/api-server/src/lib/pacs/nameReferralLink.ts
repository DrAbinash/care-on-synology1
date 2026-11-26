/**
 * Name ± referring-doctor bill linking for clinics without MWL.
 *
 * Lane A (accession / UHID) stays authoritative when those keys exist.
 * Lane B ranks billed studies by patient name (+ referral when present),
 * same-day window, and modality — used for Match Center suggestions and
 * unique auto-link that must stay YELLOW (owner review), never GREEN.
 */
import { isUltrasoundModality } from "../usgModality";
import {
  calculateMatchScore,
  nameSimilarity,
  referringDoctorSimilarity,
  type BilledTestInput,
  type DicomInput,
  type MatchResult,
} from "./matchingEngine";
import { isNonExamBillLine, preferExamBillLines } from "./nonExamBillLines";

/**
 * Modalities whose films reach CARE with no usable accession, so this lane is
 * their only route to a bill. Owned here, next to the lane's own floors, because
 * intake and the nightly reconciler must ask the same question — a modality
 * intake declines to look at is a row the reconciler would silently skip too.
 *
 * Deliberately not `XRAY_MODALITY_CODES` from clinicPeakHours: that constant
 * also exempts pulls from the clinic peak-hours pause and shapes the MWL return
 * leg, and "should we try to link this film" is a different question from "is
 * this pull light enough to run during clinic hours".
 */
export const BILL_LINK_LANE_MODALITIES = ["DX", "CR", "OT", "MR", "MRI", "CT"] as const;

export function isBillLinkLaneModality(modality: string | null | undefined): boolean {
  const raw = (modality ?? "").trim().toUpperCase();
  if (!raw) return false;
  if (isUltrasoundModality(raw)) return true;
  return (BILL_LINK_LANE_MODALITIES as readonly string[]).includes(raw);
}

/** Same floor as queue-token name match / high-confidence name points. */
export const NAME_REFERRAL_NAME_FLOOR = 0.85;
/** Partial name — suggestions only, never auto-link. */
export const NAME_REFERRAL_PARTIAL_FLOOR = 0.6;
/** Soft referring-doctor agreement when both sides have a doctor. */
export const NAME_REFERRAL_REF_SOFT = 0.7;
/** Hard doctor conflict: do not auto-link when both sides disagree this badly. */
export const NAME_REFERRAL_REF_CONFLICT = 0.5;
export const NAME_REFERRAL_SUGGEST_MIN_POINTS = 30;
/** Typical unique path: name 20 + modality 10 + date 10. */
export const NAME_REFERRAL_AUTO_MIN_POINTS = 40;
export const NAME_REFERRAL_AUTO_GAP = 15;
/** Suggestion / auto search window around DICOM study date (days). */
export const NAME_REFERRAL_SUGGEST_DAY_RADIUS = 2;
export const NAME_REFERRAL_AUTO_DAY_RADIUS = 1;

export type MatchLane = "id_keys" | "name_referral";

export type RankedBillCandidate = {
  studyId: number;
  points: number;
  score: "GREEN" | "YELLOW" | "RED";
  reasons: string[];
  warnings: string[];
  nameSimilarity: number;
  referringDoctorSimilarity: number;
  lane: MatchLane;
  /** Safe to show as a name±referral suggestion in Match Center. */
  suggestable: boolean;
  /** Eligible for unique auto-link (still capped to YELLOW after link). */
  autoLinkEligible: boolean;
  /**
   * The film and this bill are both X-ray and name a common body region.
   * False for every other modality, because the leg that sets it is gated on
   * the X-ray bucket in `calculateMatchScore`.
   */
  examRegionMatch: boolean;
  /**
   * The booked line is an add-on, not an examination (`MRI CONTRAST`, `PEN DRIVE
   * / CD STORAGE`, `EXTRA FILM MRI`). See `nonExamBillLines.ts`. It cannot win an
   * auto-link while an examination line is in the pool, which is what unsticks a
   * film billed as MRI BRAIN + MRI CONTRAST: both lines score 90/GREEN against
   * the one arriving film, and the gap rule refused the tie.
   */
  nonExamBillLine: boolean;
  /** ISO when the bill was raised, if the caller supplied it. */
  billCreatedAt: string | null;
  /**
   * Minutes between the bill being raised and this DICOM row arriving.
   * Positive = billed before the scan, which is the normal front-desk order.
   * null when either timestamp is unknown. Ranking hint only.
   */
  minutesFromArrival: number | null;
};

function toEpochMs(value: Date | string | null | undefined): number | null {
  if (value == null) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Signed minutes from "bill raised" to "study arrived", or null when either
 * side is missing. Used to order Match Center suggestions only — it never
 * changes a candidate's points and never decides an auto-link.
 */
export function billToArrivalMinutes(opts: {
  arrivedAt: Date | string | null | undefined;
  billCreatedAt: Date | string | null | undefined;
}): number | null {
  const arrivedMs = toEpochMs(opts.arrivedAt);
  const billMs = toEpochMs(opts.billCreatedAt);
  if (arrivedMs === null || billMs === null) return null;
  return Math.round((arrivedMs - billMs) / 60000);
}

export function classifyMatchLane(match: MatchResult): MatchLane {
  const hasIdKey = match.reasons.some(
    (r) =>
      r.includes("Accession number matches exactly") ||
      r.includes("Patient ID / UHID matches exactly"),
  );
  return hasIdKey ? "id_keys" : "name_referral";
}

/** DICOM YYYYMMDD / YYYY-MM-DD → YYYY-MM-DD, or null. */
export function normalizeStudyDateIso(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const digits = String(raw).replace(/[^0-9]/g, "");
  if (digits.length < 8) return null;
  const y = digits.slice(0, 4);
  const m = digits.slice(4, 6);
  const d = digits.slice(6, 8);
  const iso = `${y}-${m}-${d}`;
  const t = Date.parse(`${iso}T12:00:00Z`);
  if (!Number.isFinite(t)) return null;
  return iso;
}

export function addDaysIso(iso: string, days: number): string {
  const t = new Date(`${iso}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() + days);
  return t.toISOString().slice(0, 10);
}

export function studyDateSearchWindow(
  dicomStudyDate: string | null | undefined,
  radiusDays: number,
): { from: string; to: string } | null {
  const iso = normalizeStudyDateIso(dicomStudyDate);
  if (!iso) return null;
  return { from: addDaysIso(iso, -radiusDays), to: addDaysIso(iso, radiusDays) };
}

function hasModalityMismatch(warnings: string[]): boolean {
  return warnings.some((w) => w.startsWith("MODALITY_MISMATCH"));
}

function doctorConflict(
  dicom: Pick<DicomInput, "referringDoctor" | "referringDoctorSource">,
  billRef: string | null | undefined,
  refSim: number,
): boolean {
  // See leg 3b: a doctor lifted out of the console's composite PatientName is
  // not an assertion by the modality, so it may not veto a link. `suggestable`
  // ignores conflicts entirely, so this only ever relaxes `autoLinkEligible`.
  if (dicom.referringDoctorSource === "composite") return false;
  return Boolean(dicom.referringDoctor?.trim() && billRef?.trim() && refSim < NAME_REFERRAL_REF_CONFLICT);
}

/**
 * Score one billed study against DICOM intake and annotate Lane B flags.
 *
 * `arrivedAt` is the moment the DICOM row reached CARE (the worklist row's
 * created_at is a faithful proxy: the Orthanc sync agent polls every 60
 * seconds). It only orders equally-scored candidates.
 */
export function rankBillCandidate(
  dicom: DicomInput,
  bill: BilledTestInput,
  opts?: { arrivedAt?: Date | string | null },
): RankedBillCandidate {
  const match = calculateMatchScore(dicom, bill);
  const nameSim = nameSimilarity(dicom.patientName, bill.patientName);
  const refSim = referringDoctorSimilarity(dicom.referringDoctor, bill.referringDoctor);
  const lane = classifyMatchLane(match);
  const modalityBad = hasModalityMismatch(match.warnings);
  const conflict = doctorConflict(dicom, bill.referringDoctor, refSim);

  const suggestable =
    !modalityBad &&
    nameSim >= NAME_REFERRAL_PARTIAL_FLOOR &&
    (nameSim >= NAME_REFERRAL_NAME_FLOOR ||
      refSim >= NAME_REFERRAL_REF_SOFT ||
      match.points >= NAME_REFERRAL_SUGGEST_MIN_POINTS);

  const autoLinkEligible =
    !modalityBad &&
    !conflict &&
    nameSim >= NAME_REFERRAL_NAME_FLOOR &&
    match.points >= NAME_REFERRAL_AUTO_MIN_POINTS &&
    match.score !== "RED";

  return {
    studyId: bill.id,
    points: match.points,
    score: match.score,
    reasons: match.reasons,
    warnings: match.warnings,
    nameSimilarity: nameSim,
    referringDoctorSimilarity: refSim,
    lane,
    suggestable,
    autoLinkEligible,
    examRegionMatch: match.examRegionMatch,
    nonExamBillLine: isNonExamBillLine(bill.testCode),
    billCreatedAt:
      bill.billCreatedAt instanceof Date
        ? bill.billCreatedAt.toISOString()
        : bill.billCreatedAt ?? null,
    minutesFromArrival: billToArrivalMinutes({
      arrivedAt: opts?.arrivedAt,
      billCreatedAt: bill.billCreatedAt,
    }),
  };
}

/**
 * Tie-break only: bill raised closest in time to the study's arrival wins,
 * candidates with no known timing go last. Distance is symmetric because a
 * bill can legitimately be raised a few minutes after the scan when the
 * patient is sent to the desk straight from the room.
 */
export function arrivalProximityTiebreak(
  a: { minutesFromArrival: number | null },
  b: { minutesFromArrival: number | null },
): number {
  const am = a.minutesFromArrival === null ? Number.POSITIVE_INFINITY : Math.abs(a.minutesFromArrival);
  const bm = b.minutesFromArrival === null ? Number.POSITIVE_INFINITY : Math.abs(b.minutesFromArrival);
  return am - bm;
}

export function pickNameReferralSuggestions(
  ranked: RankedBillCandidate[],
  limit = 5,
): RankedBillCandidate[] {
  return [...ranked]
    .filter((c) => c.suggestable && c.lane === "name_referral")
    .sort((a, b) => {
      // Ordering only, never a removal: the operator can still reach a booked
      // add-on, but the examination the film was actually shot for is what reads
      // first when both carry the same points.
      if (a.nonExamBillLine !== b.nonExamBillLine) return a.nonExamBillLine ? 1 : -1;
      if (b.points !== a.points) return b.points - a.points;
      if (b.nameSimilarity !== a.nameSimilarity) return b.nameSimilarity - a.nameSimilarity;
      if (b.referringDoctorSimilarity !== a.referringDoctorSimilarity) {
        return b.referringDoctorSimilarity - a.referringDoctorSimilarity;
      }
      return arrivalProximityTiebreak(a, b);
    })
    .slice(0, limit);
}

/**
 * The candidates the name±referral auto-link may choose between.
 *
 * Exported because the caller's refusal reason has to count the same pool the
 * selector does. Four of the six films the nightly reconciler refused as
 * "ambiguous" on 26 Nov were one examination plus one booked `MRI CONTRAST` line
 * on the same bill, both at 90/GREEN: with the add-on set aside there is nothing
 * ambiguous about them, and a `filter(autoLinkEligible)` left in the caller would
 * keep reporting them that way.
 */
export function nameReferralAutoLinkPool(
  ranked: readonly RankedBillCandidate[],
): RankedBillCandidate[] {
  return preferExamBillLines(
    ranked.filter((c) => c.autoLinkEligible),
    (c) => c.nonExamBillLine,
  ).sort((a, b) => {
    if (b.points !== a.points) return b.points - a.points;
    return b.nameSimilarity - a.nameSimilarity;
  });
}

/**
 * Unique strong name±referral winner for auto-link.
 * Always treat result as YELLOW-tier method (caller persists PENDING review).
 *
 * Bill-vs-arrival timing is deliberately not consulted here. It orders Match
 * Center suggestions; it must never decide a link, because two same-name
 * patients scanned an hour apart are separated by minutes and that is not
 * evidence of identity.
 *
 * The body region is consulted, and only as the last resort when the points gap
 * fails. Measured basis: the six X-ray "ambiguous name±referral" refusals in a
 * 7-day window were all the same patient with two CR bills that day, which the
 * gap rule refuses because name, modality, date and sex are identical for both.
 * A film that burns `C-SpineAP` onto its own image while one bill reads
 * `X-RAY CERVICAL SPINE AP/LAT` and the other reads `X-RAY KUB` is not an
 * ambiguous pile — the console said which exam it shot. `examRegionMatch` is
 * false for every non-X-ray candidate, so ultrasound and CT cannot reach this
 * arm and keep their existing refusal.
 */
export function selectUniqueNameReferralAutoLink(
  ranked: RankedBillCandidate[],
  minGap = NAME_REFERRAL_AUTO_GAP,
): RankedBillCandidate | null {
  const eligible = nameReferralAutoLinkPool(ranked);
  if (eligible.length === 0) return null;
  if (eligible.length === 1) return eligible[0]!;
  const top = eligible[0]!;
  const second = eligible[1]!;
  if (top.points - second.points >= minGap) return top;
  if (regionIsSoleDisambiguator(eligible)) return top;
  // Ambiguous same-name pile — owner must pick.
  return null;
}

/**
 * True when exactly one candidate agrees on body region and no other does. Two
 * region-agreeing candidates are back to the ambiguity the owner must resolve.
 */
export function regionIsSoleDisambiguator(
  eligible: Array<{ examRegionMatch: boolean }>,
): boolean {
  const agreeing = eligible.filter((c) => c.examRegionMatch);
  return agreeing.length === 1 && eligible.length > 1;
}

/** Cap any auto name-referral outcome to YELLOW for Match Center review. */
export function capNameReferralAutoScore(
  score: "GREEN" | "YELLOW" | "RED",
): "GREEN" | "YELLOW" | "RED" {
  if (score === "GREEN") return "YELLOW";
  return score;
}
