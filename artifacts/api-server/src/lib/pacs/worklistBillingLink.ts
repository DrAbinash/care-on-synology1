/**
 * Auto-link a PACS worklist row to a billed radiology_studies row when the
 * patient was billed but intake never set radiology_worklist.study_id.
 *
 * Order:
 * 1. Unique normalized accession (MWL work-id) → GREEN
 * 2. Patient-scoped fuzzy score (same patientId) → unique GREEN winner
 * 3. Cross-patient name ± referral (no-MWL clinic) → unique YELLOW + PENDING review
 */
import { db } from "@workspace/db";
import {
  radiologyWorklistTable,
  radiologyStudiesTable,
  radiologyAuditLogTable,
  patientsTable,
  testsTable,
  billsTable,
  ordersTable,
  doctorsTable,
} from "@workspace/db/schema";
import { and, desc, eq, gte, lte, notInArray, sql } from "drizzle-orm";
import { logger } from "../logger";
import { splitConsoleCompositeForMatch } from "./dicomNameNormalize";
import {
  ACCESSION_PROVENANCE,
  accessionForScoring,
  carriedAccessionWrite,
} from "./accessionProvenance";
import { calculateMatchScore, normalizeAccessionKey, type DicomInput } from "./matchingEngine";
import { isNonExamBillLine, preferExamBillLines } from "./nonExamBillLines";
import { isApprovedMatchDecision, pickUniqueRow } from "../radiologyIdentity";
import { billLinkPoolModalityCondition } from "./mwlReturnLegSql";
import {
  NAME_REFERRAL_AUTO_DAY_RADIUS,
  capNameReferralAutoScore,
  nameReferralAutoLinkPool,
  rankBillCandidate,
  selectUniqueNameReferralAutoLink,
  studyDateSearchWindow,
} from "./nameReferralLink";
import {
  XRAY_AUTO_GREEN_METHOD,
  qualifiesForXrayAutoGreen,
  readXrayAutoGreenMode,
} from "./xrayAutoGreen";

const AUTO_LINK_MIN_POINTS = 45;
/**
 * How many billed studies the name ± referral lane is allowed to rank.
 *
 * This used to be 300 with no comment, and the window is three calendar days
 * (study date ±1). Measured on live data of 31 Oct 2026: 18 to 234 studies are
 * created per day here, so a busy stretch holds ~560 rows and the oldest —
 * exactly the early-morning bills, for a patient scanned in the afternoon —
 * were never scored. Nothing reported it, because "no candidate" and "candidate
 * never looked at" produce the same refusal. The ceiling now sits well above the
 * observed worst case and a breach is logged instead of silent.
 */
export const NAME_REFERRAL_POOL_LIMIT = 2000;
/** Returned when the row does not exist; no audit is attempted for it. */
const ROW_NOT_FOUND = "worklist row not found";
/** Unique GREEN winner must beat the next eligible candidate by this gap. */
const AUTO_LINK_UNIQUE_GAP = 20;

export function selectUniqueAutoLinkCandidate(
  candidates: Array<{
    studyId: number;
    points: number;
    score: string;
    /** Booked add-on line (`MRI CONTRAST`, `PEN DRIVE`): set aside, not removed. */
    nonExamBillLine?: boolean;
  }>,
  minGap = AUTO_LINK_UNIQUE_GAP,
): { studyId: number; points: number; score: string } | null {
  const eligible = preferExamBillLines(
    candidates,
    (c) => c.nonExamBillLine === true,
  ).sort((a, b) => b.points - a.points);
  if (eligible.length === 0) return null;
  if (eligible.length === 1) return eligible[0]!;
  const top = eligible[0]!;
  const second = eligible[1]!;
  if (top.score === "GREEN" && top.points - second.points >= minGap) return top;
  return null;
}

export interface AutoLinkResult {
  linked: boolean;
  studyId?: number;
  matchPoints?: number;
  matchScore?: string;
  reason?: string;
  method?: string;
  /** Only set when `preview` was asked for: the decision is real, the write is not. */
  preview?: boolean;
}

export interface AutoLinkOptions {
  /**
   * Walk the whole accession → patient-scored → name±referral cascade and
   * return the decision it reaches, but persist nothing.
   *
   * The flag is threaded down to the single write point rather than the
   * decision being extracted into a second function, because a preview that
   * computed its own answer would be a second matcher — it would agree with
   * the real one only until the two drifted apart, and the entire purpose of
   * the mode is to predict what a backfill will do to live billing rows.
   */
  preview?: boolean;
}

type WorklistRow = typeof radiologyWorklistTable.$inferSelect;

type StudyJoinRow = {
  id: number;
  accessionNumber: string;
  modality: string;
  studyDescription: string | null;
  studyDate: string;
  patientId: number;
  referringDoctor: string | null;
  patientName: string;
  patientUHID: string | null;
  age: string;
  sex: string | null;
  testName: string;
  // Not the name: `MRI CONTRAST` and `MRI NECK (PLAIN WITH CONTRAST)` are both
  // real rows and only one of them is a booked add-on. See nonExamBillLines.ts.
  testCode: string;
  billNumber: string | null;
  billCreatedAt: Date | null;
};

/**
 * The worklist row's own fields, widened for matching.
 *
 * `radiology_worklist.patient_name` is not always a clean name. Intake runs
 * `parseConsoleCompositeName` on the way in, but that parser only recognises
 * `<name> <NN>y <doctor>`; the console also emits `11mon`, `4M`, `21d`, a split
 * number (`Das 9 7Y`) and a glued one (`75ydr`), and on every one of those the
 * composite lands in the column whole. A whole composite compared against the
 * bill's two-column name is a longer token list than the patient's, so it loses
 * the name floor — `Patient Beta 11mon Sanjay Kumar, MD` vs `Patient Beta`
 * shares only the two tokens that are the patient, and measured 0.471.
 *
 * Re-splitting here with the wider match-time splitter recovers both the name
 * and, when the DICOM ReferringPhysician tag was empty, the physician the same
 * string carries. Only blank fields are filled: a tag the modality actually
 * sent outranks a guess read off the composite. Ages are not filled from it —
 * intake owns that column and this lane must not rewrite what it stored.
 */
function dicomFromWorklist(worklistItem: WorklistRow): DicomInput {
  const composite = splitConsoleCompositeForMatch(worklistItem.patientName);
  const patientName = composite.patientName || worklistItem.patientName;
  const storedReferrer = (worklistItem.referringDoctor ?? "").trim();
  return {
    patientName,
    dicomPatientId: worklistItem.dicomPatientId,
    age: worklistItem.age,
    sex: worklistItem.sex,
    modality: worklistItem.modality,
    studyDescription: worklistItem.studyDescription,
    accessionNumber: accessionForScoring(worklistItem),
    studyDate: worklistItem.studyDate,
    studyTime: null,
    studyInstanceUID: worklistItem.studyInstanceUID,
    referringDoctor: storedReferrer || composite.referringDoctor || null,
    referringDoctorSource: storedReferrer ? "tag" : composite.referringDoctor ? "composite" : undefined,
  };
}

const studySelect = {
  id: radiologyStudiesTable.id,
  accessionNumber: radiologyStudiesTable.accessionNumber,
  modality: radiologyStudiesTable.modality,
  studyDescription: radiologyStudiesTable.studyDescription,
  studyDate: radiologyStudiesTable.studyDate,
  patientId: radiologyStudiesTable.patientId,
  // The study's own referrer column is nearly dead data: measured on production
  // for the 30 days to 7 Nov it was filled on 2 of 544 billed X-rays and 300 of
  // 2,284 ultrasounds, because the bill desk's optional DICOM prompts go empty.
  // The clinic's real referral record is orders.doctor_id → the Settings → Doctors
  // master (the same row commission is calculated on and the report prints as
  // REF. BY.), which resolves 498 of those 544. Rule 3b can only score what is
  // stored, so read the master and keep a typed value when the desk did fill one.
  referringDoctor: sql<string | null>`coalesce(nullif(btrim(${radiologyStudiesTable.referringDoctor}), ''), ${doctorsTable.name})`,
  patientName: sql<string>`concat(${patientsTable.firstName}, ' ', ${patientsTable.lastName})`,
  patientUHID: patientsTable.patientId,
  age: sql<string>`concat(${patientsTable.ageValue}, ' ', ${patientsTable.ageUnit})`,
  sex: patientsTable.gender,
  testName: testsTable.name,
  testCode: testsTable.code,
  billNumber: billsTable.billNumber,
  billCreatedAt: billsTable.createdAt,
};

async function applyWorklistStudyLink(opts: {
  worklistItem: WorklistRow;
  studyId: number;
  actor: string;
  matchPoints: number;
  matchScore: string;
  method: string;
  reason: string;
  preview: boolean;
}): Promise<AutoLinkResult> {
  const [study] = await db
    .select()
    .from(radiologyStudiesTable)
    .where(eq(radiologyStudiesTable.id, opts.studyId))
    .limit(1);

  // Read before the preview branch on purpose: a candidate whose study row
  // vanished mid-flight must be refused in preview exactly as it is in a real
  // run, or the preview over-reports the backfill's yield.
  if (!study) {
    return { linked: false, reason: "matched study row missing" };
  }

  // An APPROVED match decision is a human answering "which patient is this study", and the write
  // below copies `radiology_studies.patient_id` onto the worklist row — so a lane that reaches
  // another patient (lane 1 trusts the accession the bill desk typed, lane 3 ranks by name
  // ± referral) would replace the approval with the guess it was meant to settle. Refused here,
  // at the single write point every caller shares, and refused in preview too so a backfill
  // dry-run cannot promise a yield the run withholds. A same-patient approval still links: the
  // ultrasound backlog needs its bills attached, and that is not a guess about the patient.
  if (
    isApprovedMatchDecision(opts.worklistItem.matchDecision) &&
    opts.worklistItem.patientId != null &&
    study.patientId != null &&
    study.patientId !== opts.worklistItem.patientId
  ) {
    return {
      linked: false,
      reason:
        "patient association is APPROVED in Match Center and this billed study belongs to another patient (resolve in DICOM Match Center)",
    };
  }

  if (opts.preview) {
    return {
      linked: true,
      studyId: opts.studyId,
      matchPoints: opts.matchPoints,
      matchScore: opts.matchScore,
      reason: opts.reason,
      method: opts.method,
      preview: true,
    };
  }

  // The X-ray console sends its films as print jobs, and a printed film carries
  // no accession: measured on production 22 Nov, 0 of the last 42 DX worklist
  // rows had one, so lane 1 above was unreachable for them by construction. The
  // bill desk does hold the accession, so copy it onto the row and label where
  // it came from — the screen, the printed report and any accession-keyed lookup
  // then identify the film, while accessionForScoring keeps the value out of the
  // matcher so it cannot earn the 50 points its own copy would otherwise hand
  // it. carriedAccessionWrite holds the rules, including never touching an
  // accession the modality really did send.
  const carry = carriedAccessionWrite({
    rowAccession: opts.worklistItem.accessionNumber,
    rowProvenance: opts.worklistItem.accessionProvenance,
    studyAccession: study.accessionNumber,
  });

  const worklistUpdates: Partial<typeof radiologyWorklistTable.$inferInsert> = {
    studyId: opts.studyId,
    patientId: study.patientId,
    updatedAt: new Date(),
  };
  if (carry) {
    worklistUpdates.accessionNumber = carry.accessionNumber;
    worklistUpdates.accessionProvenance = carry.accessionProvenance;
  }

  await db
    .update(radiologyWorklistTable)
    .set(worklistUpdates)
    .where(eq(radiologyWorklistTable.id, opts.worklistItem.id));

  const studyUpdates: Partial<typeof radiologyStudiesTable.$inferInsert> = {
    updatedAt: new Date(),
    status: "acquired",
    acquiredAt: new Date(),
  };
  if (opts.worklistItem.studyInstanceUID && !study.studyInstanceUid) {
    studyUpdates.studyInstanceUid = opts.worklistItem.studyInstanceUID;
  }
  await db
    .update(radiologyStudiesTable)
    .set(studyUpdates)
    .where(eq(radiologyStudiesTable.id, opts.studyId));

  await db.insert(radiologyAuditLogTable).values({
    worklistId: opts.worklistItem.id,
    // The accession this link left on the row, not the one the row arrived
    // with — otherwise a carried link is auditable only by a number nobody can
    // see on the screen any more.
    accessionNumber: carry?.accessionNumber ?? opts.worklistItem.accessionNumber,
    action: "AUTO_LINK_BILLED",
    actor: opts.actor,
    details: JSON.stringify({
      studyId: opts.studyId,
      matchPoints: opts.matchPoints,
      matchScore: opts.matchScore,
      method: opts.method,
      accessionCarriedFromBill: carry ? true : false,
    }),
  });

  return {
    linked: true,
    studyId: opts.studyId,
    matchPoints: opts.matchPoints,
    matchScore: opts.matchScore,
    reason: opts.reason,
    method: opts.method,
  };
}

async function alreadyLinkedStudyIds(): Promise<number[]> {
  const rows = await db
    .select({ studyId: radiologyWorklistTable.studyId })
    .from(radiologyWorklistTable)
    .where(sql`${radiologyWorklistTable.studyId} is not null`);
  return rows.map((r) => r.studyId!).filter((id) => Number.isFinite(id));
}

async function attemptAutoLink(
  worklistId: number,
  actor = "system",
  opts: AutoLinkOptions = {},
): Promise<AutoLinkResult> {
  const preview = opts.preview === true;
  const [worklistItem] = await db
    .select()
    .from(radiologyWorklistTable)
    .where(eq(radiologyWorklistTable.id, worklistId))
    .limit(1);

  if (!worklistItem) {
    return { linked: false, reason: ROW_NOT_FOUND };
  }

  if (worklistItem.studyId) {
    return { linked: true, studyId: worklistItem.studyId, reason: "already linked" };
  }

  // Fast path: normalized accession is the MWL work-id.
  //
  // A carried accession is deliberately excluded from this path. It is a value
  // CARE copied from a bill, not one the modality sent, so trusting it here
  // would let a row that a human unlinked in Match Center re-bind to the very
  // same bill on self-written evidence and report that as a GREEN accession
  // match. Only an accession that came in with the pixels may open lane 1.
  const accKey =
    worklistItem.accessionProvenance === ACCESSION_PROVENANCE.carriedFromBill
      ? ""
      : normalizeAccessionKey(worklistItem.accessionNumber);
  if (accKey) {
    const accRows = await db
      .select({
        id: radiologyStudiesTable.id,
        patientId: radiologyStudiesTable.patientId,
        accessionNumber: radiologyStudiesTable.accessionNumber,
      })
      .from(radiologyStudiesTable)
      .where(
        sql`lower(regexp_replace(coalesce(${radiologyStudiesTable.accessionNumber}, ''), '[^a-zA-Z0-9]', '', 'g')) = ${accKey}`,
      );
    const uniqueAcc = pickUniqueRow(accRows);
    const byAcc = uniqueAcc.status === "unique" ? uniqueAcc.row : null;
    if (byAcc) {
      return applyWorklistStudyLink({
        worklistItem,
        studyId: byAcc.id,
        actor,
        matchPoints: 50,
        matchScore: "GREEN",
        method: "accession-normalized",
        reason: "linked by accession number",
        preview,
      });
    }
  }

  const dicomInput = dicomFromWorklist(worklistItem);

  // Patient-scoped fuzzy path (same ERP patientId on the worklist row).
  if (worklistItem.patientId) {
    const studies = await db
      .select(studySelect)
      .from(radiologyStudiesTable)
      .innerJoin(patientsTable, eq(patientsTable.id, radiologyStudiesTable.patientId))
      .innerJoin(testsTable, eq(testsTable.id, radiologyStudiesTable.testId))
      .leftJoin(billsTable, eq(billsTable.id, radiologyStudiesTable.billId))
      .leftJoin(ordersTable, eq(ordersTable.id, radiologyStudiesTable.orderId))
      .leftJoin(doctorsTable, eq(doctorsTable.id, ordersTable.doctorId))
      .where(eq(radiologyStudiesTable.patientId, worklistItem.patientId))
      .orderBy(desc(radiologyStudiesTable.createdAt))
      .limit(50);

    const eligible: Array<{
      studyId: number;
      points: number;
      score: string;
      nonExamBillLine: boolean;
    }> = [];
    for (const s of studies as StudyJoinRow[]) {
      const match = calculateMatchScore(dicomInput, {
        id: s.id,
        patientId: s.patientId,
        patientName: String(s.patientName || ""),
        patientUHID: s.patientUHID,
        age: String(s.age || ""),
        sex: s.sex,
        testName: s.testName,
        modality: s.modality,
        accessionNumber: s.accessionNumber,
        billNumber: s.billNumber,
        studyDate: s.studyDate,
        referringDoctor: s.referringDoctor,
      });
      if (match.score === "RED") continue;
      if (match.points < AUTO_LINK_MIN_POINTS) continue;
      eligible.push({
        studyId: s.id,
        points: match.points,
        score: match.score,
        nonExamBillLine: isNonExamBillLine(s.testCode),
      });
    }

    const best = selectUniqueAutoLinkCandidate(eligible);
    if (best) {
      return applyWorklistStudyLink({
        worklistItem,
        studyId: best.studyId,
        actor,
        matchPoints: best.points,
        matchScore: best.score,
        method: "patient-scoped-score",
        reason: "auto-linked to billed study",
        preview,
      });
    }
  }

  // Cross-patient name ± referral (no MWL / random modality PatientID).
  const window = studyDateSearchWindow(worklistItem.studyDate, NAME_REFERRAL_AUTO_DAY_RADIUS);
  if (!window) {
    return {
      linked: false,
      reason: worklistItem.patientId
        ? "no confident billed-study match (try DICOM Match Center)"
        : "no study date for name±referral auto-link (try DICOM Match Center)",
    };
  }

  const linkedIds = await alreadyLinkedStudyIds();
  // The pool is the arriving study's own modality bucket, not the whole clinic.
  // Cross-bucket rows were never linkable — `calculateMatchScore` flags them
  // `MODALITY_MISMATCH` and this lane drops every candidate carrying it — so
  // keeping them only consumed the ceiling whose breach is logged below. For an
  // unknown modality this is null and the window stays unscoped, exactly as
  // before: a blank arrival code must not be allowed to pick a bucket.
  const poolModality = billLinkPoolModalityCondition(worklistItem.modality);
  const whereClause = and(
    gte(radiologyStudiesTable.studyDate, window.from),
    lte(radiologyStudiesTable.studyDate, window.to),
    ...(poolModality ? [poolModality] : []),
    ...(linkedIds.length > 0 ? [notInArray(radiologyStudiesTable.id, linkedIds)] : []),
  );

  const nameStudies = await db
    .select(studySelect)
    .from(radiologyStudiesTable)
    .innerJoin(patientsTable, eq(patientsTable.id, radiologyStudiesTable.patientId))
    .innerJoin(testsTable, eq(testsTable.id, radiologyStudiesTable.testId))
    .leftJoin(billsTable, eq(billsTable.id, radiologyStudiesTable.billId))
    .leftJoin(ordersTable, eq(ordersTable.id, radiologyStudiesTable.orderId))
    .leftJoin(doctorsTable, eq(doctorsTable.id, ordersTable.doctorId))
    .where(whereClause)
    .orderBy(desc(radiologyStudiesTable.createdAt))
    .limit(NAME_REFERRAL_POOL_LIMIT);

  // Silent truncation is the failure mode this replaced: a bounded pool that
  // fills up cannot distinguish "nobody was billed" from "we stopped looking".
  if (nameStudies.length >= NAME_REFERRAL_POOL_LIMIT) {
    logger.warn(
      {
        worklistId: worklistItem.id,
        pool: nameStudies.length,
        window: `${window.from} to ${window.to}`,
      },
      "name-referral candidate pool hit its ceiling — the oldest bills in the window were never ranked",
    );
  }

  const ranked = (nameStudies as StudyJoinRow[]).map((s) =>
    rankBillCandidate(
      dicomInput,
      {
        id: s.id,
        patientId: s.patientId,
        patientName: String(s.patientName || ""),
        patientUHID: s.patientUHID,
        age: String(s.age || ""),
        sex: s.sex,
        testName: s.testName,
        testCode: s.testCode,
        modality: s.modality,
        accessionNumber: s.accessionNumber,
        billNumber: s.billNumber,
        studyDate: s.studyDate,
        referringDoctor: s.referringDoctor,
        billCreatedAt: s.billCreatedAt,
      },
      { arrivedAt: worklistItem.createdAt },
    ),
  );

  const nameBest = selectUniqueNameReferralAutoLink(ranked);
  if (!nameBest) {
    // Counted on the pool the selector chose from, not on every eligible row: a
    // film with one examination and one booked add-on has an unambiguous answer,
    // and telling the operator it is ambiguous is what sends them to Match Center
    // to resolve a tie that does not exist.
    const eligibleCount = nameReferralAutoLinkPool(ranked).length;
    return {
      linked: false,
      reason:
        eligibleCount > 1
          ? "ambiguous name±referral match (try DICOM Match Center)"
          : "no confident name±referral match (try DICOM Match Center)",
    };
  }

  // Owner ruling 7 Nov 2026: for X-ray, name + body area + referring doctor is
  // enough to link without a person, so the trial writes GREEN and the row never
  // enters the Match Center queue. Everything else keeps the cap — ultrasound in
  // particular behaves exactly as it did before this line existed.
  const xrayAutoGreenMode = await readXrayAutoGreenMode();
  const xrayAutoGreen = qualifiesForXrayAutoGreen(
    {
      modality: dicomInput.modality,
      reasons: nameBest.reasons,
      warnings: nameBest.warnings,
      nameSimilarity: nameBest.nameSimilarity,
      referringDoctorSimilarity: nameBest.referringDoctorSimilarity,
    },
    xrayAutoGreenMode,
  );

  return applyWorklistStudyLink({
    worklistItem,
    studyId: nameBest.studyId,
    actor,
    matchPoints: nameBest.points,
    matchScore: xrayAutoGreen ? "GREEN" : capNameReferralAutoScore(nameBest.score),
    method: xrayAutoGreen ? XRAY_AUTO_GREEN_METHOD : "name-referral",
    reason: xrayAutoGreen
      ? "auto-linked by X-ray name + body area + referring doctor (trial: no review step)"
      : "auto-linked by patient name ± referral (review in Match Center)",
    preview,
  });
}

/**
 * Has this film already been refused for exactly this reason?
 *
 * Measured on production 2026-11-26 14:17Z over `radiology_audit_log`, in one
 * psql session so no write could move one number and not the other: 782
 * `AUTO_LINK_REFUSED` rows describe only 347 distinct (film, reason) stories, so
 * 435 of them (56 %) restate one that is already on the trail. Of the nightly
 * reconciler's own 180 refusal rows, 179 (99 %) repeat a refusal an earlier actor
 * had already written — and every one of those 179 was first written by someone
 * else, usually intake at arrival. The manual press is nearly as repetitive (142
 * of its 193 rows restate, 139 of them first written by another actor), and even
 * `pacs-intake` restates 113 of its own 408 — same film, same words, on a later
 * arrival. The reason barely ever changes: 346 distinct films carry 347 distinct
 * reasons between them, and only 16 of the 346 have since been linked, so a
 * repeated refusal is not a story progressing.
 *
 * Only the two ends of that matter. An unchanged story costs an audit row every
 * night and every button press, which is what made the trail read like a growing
 * backlog rather than a fixed one; a CHANGED reason is a different story and must
 * still be written, so the key is the film plus the reason, not the film alone.
 * The actor is deliberately not part of the key — intake writing the explanation
 * at arrival is exactly the case the reconciler should not write again.
 */
async function refusalAlreadyRecorded(worklistId: number, details: string): Promise<boolean> {
  const [row] = await db
    .select({ id: radiologyAuditLogTable.id })
    .from(radiologyAuditLogTable)
    .where(
      and(
        eq(radiologyAuditLogTable.worklistId, worklistId),
        eq(radiologyAuditLogTable.action, "AUTO_LINK_REFUSED"),
        eq(radiologyAuditLogTable.details, details),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Link a worklist row to its billed study, and leave a trace when it cannot.
 *
 * A refusal used to exist only as a returned string. Most callers throw it
 * away, and the ones that log it write to a container log nobody reads at the
 * desk — so 420 CT rows sat at `study_id IS NULL` with nothing in the database
 * saying whether the matcher refused them, never tried them, or found no bill.
 * The reason is now appended to the same audit trail a successful link already
 * writes, which makes the unlinked population explainable without a shell.
 *
 * Preview is deliberately excluded: a dry run predicts, it does not decide, and
 * audit rows that could be mistaken for decisions would poison the very
 * diagnosis this exists to support.
 */
export async function autoLinkBilledStudyForWorklist(
  worklistId: number,
  actor = "system",
  opts: AutoLinkOptions = {},
): Promise<AutoLinkResult> {
  // Read the flag off the options, not off the result: `preview` is only set on
  // the results that go on to link, so a refusal in a dry run comes back with no
  // mark of its own and would otherwise be filed as a decision.
  const preview = opts.preview === true;
  const result = await attemptAutoLink(worklistId, actor, opts);
  if (preview || result.linked || result.reason === ROW_NOT_FOUND) return result;

  try {
    const details = JSON.stringify({ reason: result.reason ?? "no reason returned" });
    if (!(await refusalAlreadyRecorded(worklistId, details))) {
      await db.insert(radiologyAuditLogTable).values({
        worklistId,
        action: "AUTO_LINK_REFUSED",
        actor,
        details,
      });
    }
  } catch (err) {
    // A row is not left unlinked because its explanation failed to write, and a
    // backfill run must not abort halfway on one bad insert.
    logger.warn({ err, worklistId, actor }, "auto-link refusal could not be audited");
  }

  return result;
}
