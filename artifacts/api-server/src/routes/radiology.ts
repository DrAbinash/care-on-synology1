import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { tcpProbe } from "../lib/pacs/providers.js";
import { getRadiologyConfig } from "../lib/pacs/pacsConfig.js";
import {
  radiologyStudiesTable, radiologyFilmIssuesTable, radiologyShareLinksTable,
  testsTable, patientsTable, ordersTable, orderTestsTable,
  billsTable, reportTemplatesTable, staffTable, radiologyPromptsTable,
  radiologyWorklistTable, radiologyAuditLogTable, radiologyScheduledProceduresTable,
  pacsSettingsTable, dicomModalitiesTable, pacsLogsTable,
  radiologyConfigChangesTable,
  radiologyPriorityRulesTable,
  radiologistAssignmentRulesTable,
  radiologistSubspecialtiesTable,
  doctorsTable,
  radiologyReportVerificationsTable,
  radiologyTatTrackingTable,
  radiologyStructuredTemplatesTable,
  radiologyAiEnhancementsTable,
  radiologyDicomMeasurementsTable,
  teleradiologySitesTable,
  radiologyMultiSiteWorklistTable,
  dicomRoutingOptimizationLogTable,
  radiologyStudyLocksTable,
  radiologyChocolateFindingsTable,
  radiologyUserFindingsPreferencesTable,
  radiologyUserReportPreferencesTable,
  radiologyUserItemUsageLogsTable,
  radiologyInstitutionalStylesTable,
  patientReportsTable,
  modalitiesTable,
  aiReportComposeJobsTable,
} from "@workspace/db/schema";
import { and, asc, desc, eq, gte, ilike, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import crypto from "node:crypto";
import { findOrthancStudies, orthancEphemeralWorklistId } from "../lib/pacs/orthancStudyFind.js";
import { worklistDateConditions } from "../lib/pacs/worklistDateFilter.js";
import { accessionUidMap, canBindUidToRow, decideStudyUidBinding, identityKey } from "../lib/pacs/studyUidBinding.js";
import { isWorklistUidRaceViolation } from "../lib/radiologyWorklistDedup.js";
import { radiologyFamilyForOrderTest, RADIOLOGY_DEPARTMENT_SQL_VARIANTS, RADIOLOGY_MODALITY_MAP } from "../lib/radiologyDepartments";
import { decideLegacyReportWrite } from "../lib/legacyReportAuthority.js";
import { todayIST } from "../lib/istDate";
import { omitHeavyPacsWorklistRows } from "../lib/pacsWorklistListFields.js";
import {
  fetchUsgAggregatesByWorklistIds,
  mergeUsgAggregatesIntoRows,
} from "../lib/pacsWorklistUsgAggregates.js";
import { PACS_WORKLIST_DETAIL_SELECT } from "../lib/pacsWorklistDetailFields.js";
import { worklistModalitySqlFilter } from "../lib/worklistModalityFilter.js";
import { FULL_ACCESS_ROLES, type StaffAuthRequest } from "../middleware/requireStaffAuth.js";
import { computeStudyPriority } from "../lib/studyPriorityEngine";
import { getLockTtlSeconds } from "../lib/studyLocks";
import { lockExpiresAt } from "../lib/studyLockRules";
import { assignRadiologistToStudy } from "../lib/radiologistAssignment";
import { createVerificationRecord, recordPrelimReport, recordPeerReview, verifyReport, finalizeReport, getVerificationQueue } from "../lib/peerReview";
// Only the prelim-report auto-detect stays here. The list/flag/acknowledge HTTP
// surface for radiology_critical_findings is radiologyWorkflow.ts (/critical-alerts).
import { flagCriticalFinding, scanForCriticalFindings } from "../lib/criticalFindingsAlert";
import { startTatTracking, recordPrelimCompleted, recordFinalCompleted, getTatStats, getTatForStudy } from "../lib/tatTracker";
import { generateAiEnhancement, getAiEnhancement, acceptAiEnhancement, rejectAiEnhancement } from "../lib/aiReportEnhancer";
import { syncStudyToSite, getMultiSiteWorklist, getSites } from "../lib/multiSiteWorklist";
import { decideRouting, getRoutingStats } from "../lib/dicomRoutingOptimizer";
import { runMatchingEngineForWorklist } from "./internal-radiology";
import {
  arrivalProximityTiebreak,
  NAME_REFERRAL_SUGGEST_DAY_RADIUS,
  pickNameReferralSuggestions,
  rankBillCandidate,
  studyDateSearchWindow,
} from "../lib/pacs/nameReferralLink";
import {
  canAttachPatient,
  evaluateAttachPatientGate,
  ilikePattern,
  nameSearchTokens,
  rankPatientCandidates,
  PATIENT_POOL_LIMIT,
  type PatientCandidate,
} from "../lib/pacs/patientAttach";
import { DEFAULT_INSTITUTIONAL_STYLE } from "../lib/institutionalReportStyle.js";
import { publishRadiologyStudyToMwl, republishWorklistForAccession } from "../lib/pacs/publishRadiologyStudyToMwl";
import { cancelRadiologyMwlByAccession } from "../lib/pacs/cancelRadiologyStudyFromMwl";
import { resolveScheduledStationAeTitle } from "../lib/pacs/resolveScheduledStationAeTitle";
import { logger } from "../lib/logger";
import { radiologyBroadcaster, type RadiologyUpdateEvent } from "../lib/radiologyBroadcast";

// Build an absolute https URL for share-link composition. Trusts the standard
// reverse-proxy headers `x-forwarded-proto` / `x-forwarded-host`. The proxy
// terminates TLS so we don't need a host allowlist for the dev environment;
// production deployments behind Replit's edge already canonicalise these.
function absoluteBase(req: { headers: Record<string, string | string[] | undefined>; protocol?: string }): string {
  const protoHdr = req.headers["x-forwarded-proto"];
  const hostHdr = req.headers["x-forwarded-host"] || req.headers.host;
  const proto = (Array.isArray(protoHdr) ? protoHdr[0] : protoHdr) || req.protocol || "https";
  const host = (Array.isArray(hostHdr) ? hostHdr[0] : hostHdr) || "";
  return `${proto}://${host}`;
}

export const radiologyRouter: IRouter = Router();

// Departments that map to a radiology workflow + their DICOM modality codes —
// ONE list, in ONE place (lib/radiologyDepartments.ts), matched trimmed and
// case-insensitively. The route-local copy below is kept only for readers that
// import it; membership decisions go through canonicalRadiologyDepartment.
const MODALITY_MAP = RADIOLOGY_MODALITY_MAP;
const RADIOLOGY_DEPARTMENTS = Object.keys(MODALITY_MAP);

/** Postgres undefined_table / undefined_column — schema lag after a deploy. */
function isSchemaDriftError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  const code = e?.code ?? "";
  if (code === "42P01" || code === "42703") return true;
  const msg = (e?.message ?? String(err)).toLowerCase();
  return msg.includes("does not exist") || msg.includes("undefined_column") || msg.includes("undefined_table");
}

/**
 * The unique index a failed write violated, or null when it was not a
 * duplicate-key error.
 *
 * Drizzle wraps the driver's error: `err.message` is only
 * `Failed query: <sql>\nparams: <…>` and the real Postgres error — code 23505,
 * `constraint` — sits on `err.cause`. A guard that tests `err.message` for a
 * constraint name can therefore NEVER fire, and the two guards in this file were
 * written that way. Measured 2026-11-06 in production: an order carrying one
 * already-booked examination (MRI) and one unbooked paid examination (echo) threw
 * the MRI duplicate, lost the whole order, and the 48h safety net re-failed on
 * the same 14 orders every 15 minutes.
 *
 * `bills.ts` and `patients.ts` already read the cause; this follows them. The
 * message is still scanned as a fallback so a bare `pg` error — whose message
 * does name the constraint — keeps working.
 */
export function uniqueViolationConstraint(err: unknown): string | null {
  let cur: unknown = err;
  for (let depth = 0; depth < 5 && cur && typeof cur === "object"; depth++) {
    const e = cur as { constraint?: string; message?: unknown; cause?: unknown };
    if (e.constraint) return String(e.constraint);
    const named = e.message ? /constraint "([^"]+)"/i.exec(String(e.message)) : null;
    if (named) return named[1];
    cur = e.cause;
  }
  return null;
}

function todayISO(): string {
  return todayIST();
}

function compactToday(): string {
  return todayIST().replace(/-/g, "");
}

// Computes the next accession number candidate for a (date, modality) pair by
// taking MAX(seq) + 1 over today's rows. This is racy by itself — two concurrent
// callers can derive the same number — so callers MUST wrap the INSERT in a
// retry loop and call this again on `radiology_studies_accession_uq` collision.
async function nextAccessionNumber(modality: string): Promise<string> {
  const today = compactToday();
  const prefix = `ACC-${today}-${modality}-`;
  const result = await db.execute<{ n: number }>(sql`
    SELECT COALESCE(MAX(CAST(SPLIT_PART(accession_number, '-', 4) AS INTEGER)), 0) + 1 AS n
      FROM ${radiologyStudiesTable}
     WHERE accession_number LIKE ${prefix + "%"}
  `);
  const rows = (result as unknown as { rows?: Array<{ n: number }> }).rows
    ?? (result as unknown as Array<{ n: number }>);
  const n = rows[0]?.n ?? 1;
  return `${prefix}${String(n).padStart(3, "0")}`;
}

// Used by bills.ts to fan out studies for fresh orders. Idempotent per
// orderTestId via UNIQUE index `radiology_studies_order_test_uq`.
export async function generateStudiesForOrder(opts: {
  billId: number;
  orderId: number;
  patientId: number;
  priority?: "stat" | "emergency" | "urgent" | "vip" | "routine";
  dicomFields?: {
    studyDescription?: string;
    bodyPart?: string;
    scheduledStationAETitle?: string;
    referringDoctor?: string;
  };
}): Promise<Array<{ orderTestId: number; testName: string; modality: string; accessionNumber: string }>> {
  const orderTests = await db
    .select({
      orderTestId: orderTestsTable.id,
      testId: orderTestsTable.testId,
      testName: testsTable.name,
      department: testsTable.department,
      roomNumber: testsTable.roomNumber,
      // The machine the catalog binds this test to (diagnostic_tests.modality_id
      // → modalities.name). An echo is billed under a cardiology counter but is
      // performed on the ultrasound device, and only this column says so.
      deviceName: modalitiesTable.name,
    })
    .from(orderTestsTable)
    .innerJoin(testsTable, eq(testsTable.id, orderTestsTable.testId))
    .leftJoin(modalitiesTable, eq(modalitiesTable.id, testsTable.modalityId))
    .where(eq(orderTestsTable.orderId, opts.orderId));

  // The bill-level description describes ONE examination. A multi-test order
  // is several examinations, and stamping that single string on every study
  // (and into every MWL file, and back out as the DICOM StudyDescription of the
  // wrong study) renamed the X-Ray to whatever the clerk typed first. Each
  // study carries ITS OWN billed test's name; the clerk's string is trusted
  // only when the order really is a single radiology examination.
  const billLevelDescription = opts.dicomFields?.studyDescription?.trim() || "";
  const radiologyTestCount = orderTests.filter((ot) => radiologyFamilyForOrderTest(ot) != null).length;
  const singleRadiologyTest = radiologyTestCount === 1;

  const out: Array<{ orderTestId: number; testName: string; modality: string; accessionNumber: string }> = [];
  // Tests the fan-out could not turn into a study — named, not silent: a
  // pathology department with no device behind it is a legitimate lab test, but
  // an unrecognized spelling of a radiology department, or an ultrasound
  // machine recorded under a counter's name, used to mean a bill with no study.
  const skipped: Array<{ orderTestId: number; testName: string; department: string; deviceName: string | null }> = [];
  for (const ot of orderTests) {
    // Membership through the shared canonicalizer (trim + case + aliases), then
    // through the machine the test is bound to: a department that names a
    // billing counter (Cardiology) must not hide an ultrasound examination.
    const canonicalDepartment = radiologyFamilyForOrderTest(ot);
    if (!canonicalDepartment) {
      skipped.push({
        orderTestId: ot.orderTestId,
        testName: ot.testName,
        department: ot.department || "",
        deviceName: ot.deviceName ?? null,
      });
      continue;
    }
    const department = canonicalDepartment;
    const modality = MODALITY_MAP[department] ?? "OT";
    const perStudyDescription = singleRadiologyTest ? (billLevelDescription || ot.testName) : ot.testName;

    // Resolve ScheduledStationAETitle from modality registry (or explicit bill fields)
    // BEFORE insert so MRI→UIH (etc.) lands on the study row and the MWL .wl file.
    let resolvedStationAe: string | null = opts.dicomFields?.scheduledStationAETitle?.trim() || null;
    try {
      const station = await resolveScheduledStationAeTitle({
        modality,
        explicitAeTitle: opts.dicomFields?.scheduledStationAETitle,
        testId: ot.testId,
      });
      resolvedStationAe = station.aeTitle;
    } catch {
      // Never block study creation on station resolution failure
    }

    // Resolve priority + reason BEFORE the insert so it lands in the single
    // INSERT for both branches — one committed write per study instead of an
    // insert followed by an applyPriorityToStudy UPDATE. Caller-supplied
    // priority (the billing desk always sends one) keeps its historical
    // "VIP Patient Flag" reason; otherwise the priority engine computes it.
    let priority: NonNullable<typeof opts.priority> = opts.priority ?? "routine";
    let priorityReason = "VIP Patient Flag";
    if (!opts.priority) {
      try {
        const priorityResult = await computeStudyPriority({
          modality,
          bodyPart: opts.dicomFields?.bodyPart ?? null,
          studyDescription: opts.dicomFields?.studyDescription ?? null,
          referringDoctor: opts.dicomFields?.referringDoctor ?? null,
        });
        priority = priorityResult.priority;
        priorityReason = priorityResult.reason;
      } catch {
        // Never block study creation on priority computation failure
        priority = "routine";
        priorityReason = "Default (priority engine unavailable)";
      }
    }

    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      const accessionNumber = await nextAccessionNumber(modality);
      try {
        const [row] = await db.insert(radiologyStudiesTable).values({
          accessionNumber,
          billId: opts.billId,
          orderId: opts.orderId,
          orderTestId: ot.orderTestId,
          patientId: opts.patientId,
          testId: ot.testId,
          modality,
          department,
          roomNumber: ot.roomNumber || "",
          status: "scheduled",
          studyDate: todayISO(),
          priority,
          priorityReason,
          ...(perStudyDescription ? { studyDescription: perStudyDescription } : {}),
          ...(opts.dicomFields?.bodyPart ? { bodyPart: opts.dicomFields.bodyPart } : {}),
          ...(resolvedStationAe ? { scheduledStationAETitle: resolvedStationAe } : {}),
          ...(opts.dicomFields?.referringDoctor ? { referringDoctor: opts.dicomFields.referringDoctor } : {}),
        }).returning();

        // ── Auto-assignment (Phase 1 enterprise upgrade) ──
        try {
          await assignRadiologistToStudy(row.id, {
            modality,
            bodyPart: opts.dicomFields?.bodyPart ?? null,
            studyId: row.id,
          });
        } catch {
          // Never block study creation on assignment failure
        }

        // ── Antigravity MWL path: ERP names + accession → modality ──
        // Best-effort. Always inserts radiology_scheduled_procedures (queried by
        // the Windows MWL agent). Writes Orthanc .wl when ORTHANC_WORKLIST_DIR
        // is set. Return match uses accession (work id) + optional CARE-BILL.
        try {
          await publishRadiologyStudyToMwl({
            accessionNumber: row.accessionNumber,
            patientId: opts.patientId,
            billId: opts.billId,
            orderId: opts.orderId,
            modality,
            procedureName: ot.testName,
            studyDescription: perStudyDescription,
            referringDoctor: opts.dicomFields?.referringDoctor ?? row.referringDoctor ?? null,
            bodyPart: opts.dicomFields?.bodyPart ?? null,
            stationAeTitle: resolvedStationAe,
            testId: ot.testId,
          });
        } catch {
          // Never block study creation on MWL publish failure
        }

        out.push({ orderTestId: ot.orderTestId, testName: ot.testName, modality, accessionNumber: row.accessionNumber });
        lastErr = null;
        break;
      } catch (err) {
        // Read the constraint off the wrapped error: matching `err.message`
        // alone made both branches below unreachable.
        const constraint = uniqueViolationConstraint(err) ?? "";
        if (/radiology_studies_order_test_uq/i.test(constraint)) {
          // already issued for this order test — idempotent skip, and the other
          // tests on this order still get their studies
          lastErr = null;
          break;
        }
        if (/radiology_studies_accession_uq/i.test(constraint)) {
          lastErr = err;
          await new Promise((r) => setTimeout(r, 10 + Math.random() * 40));
          continue;
        }
        throw err;
      }
    }
    if (lastErr) throw lastErr;
  }
  // Named, never silent: the caller cannot await this fan-out (it is
  // fire-and-forget behind the billing response), so the log is where the
  // "why does this paid test have no study?" question gets answered — with
  // the test's own name and the department as stored.
  if (skipped.length > 0) {
    logger.warn(
      { orderId: opts.orderId, billId: opts.billId, skipped },
      "order tests skipped by the study fan-out (no radiology department and no radiology device bound, or an unrecognized spelling of a radiology one)",
    );
  }
  return out;
}

// ── Missing-study reconciliation ────────────────────────────────────────────
// Safety net for the study fan-out: bills.ts fires generateStudiesForOrder
// without awaiting it (so the receipt prints without waiting on per-study
// accession allocation + radiologist assignment), and even before that the
// fan-out was log-and-continue — an error or a process restart could leave a
// PAID radiology test with no study row, invisible to the worklist. This
// sweep finds billed radiology order-tests from the last 48h that have no
// radiology_studies row and re-runs the (idempotent, unique-per-orderTest)
// fan-out for them. Called at startup and on an interval from index.ts.
// The sweep is a 48h window, so it heals a bill the fan-out dropped, not
// history: studies paid for months ago stay as they are (re-creating them here
// would stamp today's studyDate on an examination that was done — and shown on
// the modality's worklist — long ago).
export async function reconcileMissingStudies(): Promise<number> {
  const cutoff = new Date(Date.now() - 48 * 60 * 60 * 1000);
  const candidates = await db
    .selectDistinct({
      orderId: orderTestsTable.orderId,
      patientId: ordersTable.patientId,
      billId: billsTable.id,
      department: testsTable.department,
      deviceName: modalitiesTable.name,
    })
    .from(orderTestsTable)
    .innerJoin(testsTable, eq(testsTable.id, orderTestsTable.testId))
    .leftJoin(modalitiesTable, eq(modalitiesTable.id, testsTable.modalityId))
    .innerJoin(ordersTable, eq(ordersTable.id, orderTestsTable.orderId))
    .innerJoin(billsTable, eq(billsTable.orderId, ordersTable.id))
    .leftJoin(radiologyStudiesTable, eq(radiologyStudiesTable.orderTestId, orderTestsTable.id))
    .where(and(
      or(
        inArray(testsTable.department, [
          // The canonical spellings PLUS the raw variants a dirty catalog can
          // hold — the exact-key list used to leave "x-ray " rows permanently
          // unreconciled (the fan-out skipped them with the same list).
          ...RADIOLOGY_DEPARTMENT_SQL_VARIANTS,
        ]),
        // Every test bound to a physical device. Whether that device is imaging
        // is a name rule SQL cannot evaluate, so the sweep over-collects here
        // and applies the fan-out's own predicate below. Same rule, same order,
        // so a bill the fan-out would turn into a study can never be one this
        // safety net refuses to look at.
        isNotNull(testsTable.modalityId),
      ),
      isNull(radiologyStudiesTable.id),
      sql`${billsTable.status} != 'cancelled'`,
      gte(billsTable.createdAt, cutoff),
    ));

  const seenOrder = new Set<string>();
  const missing = candidates.filter((row) => {
    if (radiologyFamilyForOrderTest(row) == null) return false;
    // selectDistinct now carries the test's department and device, so one order
    // can appear once per billed test; the fan-out re-runs per order anyway.
    const key = `${row.orderId}|${row.billId}`;
    if (seenOrder.has(key)) return false;
    seenOrder.add(key);
    return true;
  });

  let recovered = 0;
  for (const row of missing) {
    try {
      // priority intentionally omitted: the priority engine computes it,
      // same as any non-billing-desk study creation.
      const created = await generateStudiesForOrder({
        billId: row.billId,
        orderId: row.orderId,
        patientId: row.patientId,
      });
      recovered += created.length;
      if (created.length > 0) {
        logger.warn({ orderId: row.orderId, billId: row.billId, created: created.length }, "reconciled missing radiology studies for billed order");
      }
    } catch (err) {
      logger.warn({ err, orderId: row.orderId }, "missing-study reconciliation failed for order");
    }
  }
  return recovered;
}

// ── Worklist ────────────────────────────────────────────────────────────────
// GET /api/radiology/worklist?date=&status=&modality=&search=&assigned=
//   assigned=unclaimed → studies awaiting a radiologist (acquired/in-prelim, no claim)
//   assigned=mine&staffId=NN → studies claimed by the given staff
radiologyRouter.get("/worklist", async (req, res) => {
  try {
    const date = (req.query.date as string) || todayISO();
    const status = (req.query.status as string) || "";
    const modality = (req.query.modality as string) || "";
    const search = (req.query.search as string)?.trim() || "";
    const assigned = (req.query.assigned as string) || "";
    // staffId is only meaningful for `assigned=mine`. Reject malformed values
    // (e.g. "undefined") with a 400 instead of silently coercing to 0 and
    // returning an empty worklist that looks like "you have no studies".
    const rawStaffId = req.query.staffId;
    let staffId: number | null = null;
    if (rawStaffId !== undefined && rawStaffId !== null && rawStaffId !== "") {
      const n = Number(rawStaffId);
      if (!Number.isInteger(n) || n < 1) {
        res.status(400).json({ error: "Invalid staffId" });
        return;
      }
      staffId = n;
    }

    const conds = [eq(radiologyStudiesTable.studyDate, date)];
    if (status && status !== "all") conds.push(eq(radiologyStudiesTable.status, status));
    if (modality && modality !== "all") conds.push(eq(radiologyStudiesTable.modality, modality));
    if (assigned === "unclaimed") {
      conds.push(isNull(radiologyStudiesTable.assignedRadiologistId));
    } else if (assigned === "mine") {
      if (staffId === null) {
        res.status(400).json({ error: "assigned=mine requires staffId" });
        return;
      }
      conds.push(eq(radiologyStudiesTable.assignedRadiologistId, staffId));
    }

    const baseSelect = {
      id: radiologyStudiesTable.id,
      accessionNumber: radiologyStudiesTable.accessionNumber,
      modality: radiologyStudiesTable.modality,
      department: radiologyStudiesTable.department,
      roomNumber: radiologyStudiesTable.roomNumber,
      status: radiologyStudiesTable.status,
      scheduledAt: radiologyStudiesTable.scheduledAt,
      startedAt: radiologyStudiesTable.startedAt,
      acquiredAt: radiologyStudiesTable.acquiredAt,
      deliveredAt: radiologyStudiesTable.deliveredAt,
      numImages: radiologyStudiesTable.numImages,
      studyInstanceUid: radiologyStudiesTable.studyInstanceUid,
      technicianId: radiologyStudiesTable.technicianId,
      technicianName: radiologyStudiesTable.technicianName,
      assignedRadiologistId: radiologyStudiesTable.assignedRadiologistId,
      assignedRadiologistName: radiologyStudiesTable.assignedRadiologistName,
      claimedAt: radiologyStudiesTable.claimedAt,
      studyDate: radiologyStudiesTable.studyDate,
      prelimReportedAt: radiologyStudiesTable.prelimReportedAt,
      finalReportedAt: radiologyStudiesTable.finalReportedAt,
      hasPrelim: sql<boolean>`(${radiologyStudiesTable.prelimReport} IS NOT NULL AND length(${radiologyStudiesTable.prelimReport}) > 0)`,
      hasFinal: sql<boolean>`(${radiologyStudiesTable.finalReport} IS NOT NULL AND length(${radiologyStudiesTable.finalReport}) > 0)`,
      patientId: patientsTable.id,
      patientCode: patientsTable.patientId,
      patientName: sql<string>`COALESCE(${patientsTable.firstName} || ' ' || ${patientsTable.lastName}, '')`,
      patientPhone: patientsTable.phone,
      patientGender: patientsTable.gender,
      testId: testsTable.id,
      testCode: testsTable.code,
      testName: testsTable.name,
      billId: billsTable.id,
      billNumber: billsTable.billNumber,
      // RIS-to-worklist navigation (browser-demo finding, 2026-10-21): the
      // reporting workspace routes on radiology_worklist ids, while this queue
      // is radiology_studies — the demo's rows were read-only because the two
      // id spaces were never bridged here. The bridge is the EXISTING link
      // (radiology_worklist.study_id), read as a scalar subquery rather than a
      // LEFT JOIN so a study can never duplicate queue rows. Null = the study
      // has no PACS-pushed worklist entry to report on yet; the client renders
      // no Report action for those instead of inventing a second workflow.
      worklistId: sql<number | null>`(
        SELECT MIN(${radiologyWorklistTable.id})
        FROM ${radiologyWorklistTable}
        WHERE ${radiologyWorklistTable.studyId} = ${radiologyStudiesTable.id}
      )`,
    } as const;

    let rows;
    try {
      rows = await db
        .select({
          ...baseSelect,
          lockUserId: radiologyStudyLocksTable.userId,
          lockUserName: radiologyStudyLocksTable.userName,
          lockTime: radiologyStudyLocksTable.lockTime,
          lockLastActivityAt: radiologyStudyLocksTable.lastActivityAt,
          lockWorkstation: radiologyStudyLocksTable.workstation,
        })
        .from(radiologyStudiesTable)
        .leftJoin(patientsTable, eq(patientsTable.id, radiologyStudiesTable.patientId))
        .leftJoin(testsTable, eq(testsTable.id, radiologyStudiesTable.testId))
        .leftJoin(billsTable, eq(billsTable.id, radiologyStudiesTable.billId))
        .leftJoin(radiologyStudyLocksTable, eq(radiologyStudyLocksTable.studyId, radiologyStudiesTable.id))
        .where(and(...conds))
        .orderBy(asc(radiologyStudiesTable.scheduledAt));
    } catch (lockErr) {
      // Prod DBs that lag the radiology_study_locks migration used to 500 the
      // entire RIS Study Queue. Serve the queue without lock columns instead.
      if (!isSchemaDriftError(lockErr)) throw lockErr;
      req.log.warn({ err: lockErr }, "[worklist] radiology_study_locks missing — serving without locks");
      const plain = await db
        .select(baseSelect)
        .from(radiologyStudiesTable)
        .leftJoin(patientsTable, eq(patientsTable.id, radiologyStudiesTable.patientId))
        .leftJoin(testsTable, eq(testsTable.id, radiologyStudiesTable.testId))
        .leftJoin(billsTable, eq(billsTable.id, radiologyStudiesTable.billId))
        .where(and(...conds))
        .orderBy(asc(radiologyStudiesTable.scheduledAt));
      rows = plain.map((r) => ({
        ...r,
        lockUserId: null,
        lockUserName: null,
        lockTime: null,
        lockLastActivityAt: null,
        lockWorkstation: null,
      }));
    }

    let filtered = rows;
    if (search) {
      const s = search.toLowerCase();
      filtered = rows.filter((r) =>
        r.accessionNumber.toLowerCase().includes(s) ||
        (r.patientName ?? "").toLowerCase().includes(s) ||
        (r.patientCode ?? "").toLowerCase().includes(s) ||
        (r.patientPhone ?? "").toLowerCase().includes(s) ||
        (r.testName ?? "").toLowerCase().includes(s) ||
        (r.testCode ?? "").toLowerCase().includes(s)
      );
    }
    res.json(filtered);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    req.log.error({ err }, "[worklist] Route Error");
    res.status(500).json({ error: message, message });
  }
});

// GET /api/radiology/pacs-worklist/count — total rows in radiology_worklist (no filters).
// Used by the frontend debug panel to show the raw DB row count independent of filters.
radiologyRouter.get("/pacs-worklist/count", async (req, res) => {
  const result = await db.execute<{ n: string }>(
    sql`SELECT COUNT(*)::text AS n FROM radiology_worklist`
  );
  const rows = (result as unknown as { rows?: Array<{ n: string }> }).rows
    ?? (result as unknown as Array<{ n: string }>);
  const totalRows = parseInt(rows[0]?.n ?? "0", 10);
  req.log.info({ totalRows }, "[pacs-worklist/count] DB row count");
  res.json({ totalRows });
});

// GET /api/radiology/pacs-worklist-stream — SSE push when PACS intake arrives
// (EventSource cannot send Authorization; pass ?staffToken= from localStorage).
radiologyRouter.get("/pacs-worklist-stream", async (req, res): Promise<void> => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.setHeader("Content-Encoding", "identity");
  res.flushHeaders();

  const writeEvent = (data: object): void => {
    try {
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    } catch { /* client disconnected */ }
  };

  writeEvent({ type: "connected", ts: Date.now() });

  const heartbeat = setInterval(() => {
    try { res.write(": heartbeat\n\n"); } catch { /* ignore */ }
  }, 25_000);

  const onUpdate = (evt: RadiologyUpdateEvent): void => {
    writeEvent({ type: "refresh", worklistId: evt.worklistId, ts: evt.ts });
  };
  radiologyBroadcaster.on("radiology-update", onUpdate);

  req.on("close", () => {
    clearInterval(heartbeat);
    radiologyBroadcaster.off("radiology-update", onUpdate);
  });
});

// GET /api/radiology/pacs-worklist?status=&modality=&search=&dateFrom=&dateTo=&orthanc=1
// Staff-authenticated view of radiology_worklist (PACS-pushed studies).
// dateFrom/dateTo bound the DICOM study date, never received createdAt — see
// lib/pacs/worklistDateFilter.ts for why both sides are canonicalised first.
// orthanc=1 merges live Orthanc C-FIND hits for back-date / archive search.
// Different from /api/radiology/worklist which queries radiology_studies (RIS-driven).
radiologyRouter.get("/pacs-worklist", async (req, res) => {
  try {
    const status = (req.query.status as string) || "";
    const modality = (req.query.modality as string) || "";
    const search = (req.query.search as string)?.trim() || "";
    const dateFrom = (req.query.dateFrom as string)?.trim() || "";
    const dateTo = (req.query.dateTo as string)?.trim() || "";
    const includeOrthanc = req.query.orthanc === "1" || req.query.orthanc === "true";
    const unlinkedOnly =
      req.query.unlinked === "1" || req.query.unlinked === "true" || req.query.filter === "unbilled";

    req.log.info({
      status: status || "all",
      modality: modality || "all",
      search: search || "",
      dateFrom: dateFrom || "",
      dateTo: dateTo || "",
      includeOrthanc,
      unlinkedOnly,
    }, "[pacs-worklist] route hit — staff auth passed");

    const conds: ReturnType<typeof eq>[] = [];
    if (status && status !== "all") conds.push(eq(radiologyWorklistTable.status, status));
    if (modality && modality !== "all") {
      const modFilter = worklistModalitySqlFilter(radiologyWorklistTable.modality, modality);
      if (modFilter) conds.push(modFilter as ReturnType<typeof eq>);
    }
    if (unlinkedOnly) conds.push(isNull(radiologyWorklistTable.studyId));
    for (const dateCond of worklistDateConditions(radiologyWorklistTable.studyDate, { dateFrom, dateTo })) {
      conds.push(dateCond as ReturnType<typeof eq>);
    }
    if (search) {
      const pattern = `%${search}%`;
      conds.push(or(
        ilike(radiologyWorklistTable.patientName, pattern),
        ilike(radiologyWorklistTable.accessionNumber, pattern),
        ilike(radiologyWorklistTable.studyDescription, pattern),
        ilike(radiologyWorklistTable.referringDoctor, pattern),
        ilike(radiologyWorklistTable.dicomPatientId, pattern),
      )!);
    }

    // Study-side patient (bill/RIS patient) — join instead of correlated subqueries.
    const studyPatients = alias(patientsTable, "study_patients");

    const coreSelect = {
      id: radiologyWorklistTable.id,
      studyId: radiologyWorklistTable.studyId,
      patientId: radiologyWorklistTable.patientId,
      dicomPatientId: radiologyWorklistTable.dicomPatientId,
      patientMatchStatus: radiologyWorklistTable.patientMatchStatus,
      patientName: radiologyWorklistTable.patientName,
      age: radiologyWorklistTable.age,
      sex: radiologyWorklistTable.sex,
      modality: radiologyWorklistTable.modality,
      studyDescription: radiologyWorklistTable.studyDescription,
      studyDate: radiologyWorklistTable.studyDate,
      accessionNumber: radiologyWorklistTable.accessionNumber,
      studyInstanceUID: radiologyWorklistTable.studyInstanceUID,
      aeTitle: radiologyWorklistTable.aeTitle,
      ipAddress: radiologyWorklistTable.ipAddress,
      port: radiologyWorklistTable.port,
      // Prefer Settings → Doctors master name when order.doctor_id is linked so
      // the client can attach doctors.degree (never invent degree from free text).
      referringDoctor: sql<string | null>`COALESCE(
        NULLIF(TRIM(${doctorsTable.name}), ''),
        NULLIF(TRIM(${radiologyWorklistTable.referringDoctor}), ''),
        NULLIF(TRIM(${radiologyStudiesTable.referringDoctor}), '')
      )`,
      weasisUrl: radiologyWorklistTable.weasisUrl,
      sourcePacs: radiologyWorklistTable.sourcePacs,
      sourceAeTitle: radiologyWorklistTable.sourceAeTitle,
      // Selected for server-side READY refinement only — stripped before JSON response.
      dicomMetadata: radiologyWorklistTable.dicomMetadata,
      status: radiologyWorklistTable.status,
      assignedRadiologist: radiologyWorklistTable.assignedRadiologist,
      // M1.6B1 — id-based assignment (organizational ownership)
      assignedRadiologistId: radiologyWorklistTable.assignedRadiologistId,
      assignedAt: radiologyWorklistTable.assignedAt,
      assignedByName: radiologyWorklistTable.assignedByName,
      aiDraftStatus: radiologyWorklistTable.aiDraftStatus,
      // Selected for server-side READY refinement / overnight attach — stripped before JSON.
      aiDraftJson: radiologyWorklistTable.aiDraftJson,
      aiComposeStatus: radiologyWorklistTable.aiComposeStatus,
      aiComposeJobId: radiologyWorklistTable.aiComposeJobId,
      aiComposeUpdatedAt: radiologyWorklistTable.aiComposeUpdatedAt,
      aiFeedback: radiologyWorklistTable.aiFeedback,
      aiFeedbackAt: radiologyWorklistTable.aiFeedbackAt,
      reportId: radiologyWorklistTable.reportId,
      deliveryStatus: radiologyWorklistTable.deliveryStatus,
      matchScore: radiologyWorklistTable.matchScore,
      matchPoints: radiologyWorklistTable.matchPoints,
      matchReasons: radiologyWorklistTable.matchReasons,
      matchWarnings: radiologyWorklistTable.matchWarnings,
      matchDecision: radiologyWorklistTable.matchDecision,
      matchApprovedBy: radiologyWorklistTable.matchApprovedBy,
      matchApprovedAt: radiologyWorklistTable.matchApprovedAt,
      matchOverrideReason: radiologyWorklistTable.matchOverrideReason,
      createdAt: radiologyWorklistTable.createdAt,
      updatedAt: radiologyWorklistTable.updatedAt,
      // M1.6A — real lock columns.
      lockUserId: radiologyWorklistTable.lockUserId,
      lockUserName: radiologyWorklistTable.lockUserName,
      lockTime: radiologyWorklistTable.lockTime,
      lockLastActivityAt: radiologyWorklistTable.lockLastActivityAt,
      lockWorkstation: radiologyWorklistTable.lockWorkstation,
      // Phase C (unified worklist) — ADDITIVE fields only, no schema change.
      uhid: patientsTable.patientId,
      billNumber: billsTable.billNumber,
      testId: radiologyStudiesTable.testId,
      testName: testsTable.name,
      billedTestName: testsTable.name,
      referringDoctorId: ordersTable.doctorId,
      /** Settings → Doctors → degree (never invent from free-text name). */
      referringDoctorDegree: doctorsTable.degree,
      referringDoctorMasterName: doctorsTable.name,
      billedPatientName: sql<string | null>`NULLIF(TRIM(CONCAT(
        COALESCE(${studyPatients.firstName}, ''),
        ' ',
        COALESCE(${studyPatients.lastName}, '')
      )), '')`,
      billedPatientUHID: studyPatients.patientId,
      billedAccessionNumber: radiologyStudiesTable.accessionNumber,
      billedModality: radiologyStudiesTable.modality,
      billedStudyDate: radiologyStudiesTable.studyDate,
      priority: radiologyStudiesTable.priority,
    } as const;

    // Core list query — no USG derived-table joins (those GROUP BY entire
    // usg_* tables on every poll and worsen as side tables grow). USG
    // counts/status are attached below, constrained to returned IDs.
    const runCoreQuery = () =>
      db
        .select({
          ...coreSelect,
          usgMeasurementCount: sql<number>`0`.mapWith(Number),
          usgKeyImageCount: sql<number>`0`.mapWith(Number),
          usgReportStatus: sql<string | null>`NULL`,
        })
        .from(radiologyWorklistTable)
        .leftJoin(patientsTable, eq(radiologyWorklistTable.patientId, patientsTable.id))
        .leftJoin(radiologyStudiesTable, eq(radiologyWorklistTable.studyId, radiologyStudiesTable.id))
        .leftJoin(studyPatients, eq(radiologyStudiesTable.patientId, studyPatients.id))
        .leftJoin(billsTable, eq(radiologyStudiesTable.billId, billsTable.id))
        .leftJoin(ordersTable, eq(billsTable.orderId, ordersTable.id))
        .leftJoin(doctorsTable, eq(ordersTable.doctorId, doctorsTable.id))
        .leftJoin(testsTable, eq(radiologyStudiesTable.testId, testsTable.id))
        .where(conds.length > 0 ? and(...conds) : undefined)
        .orderBy(
          // Priority triage first (owner's automation list): the list is the
          // radiologist's triage surface, and `priority` has been carried on
          // every row since intake — recency-only ordering could park a STAT
          // three scrolls deep behind a morning of routine follow-ups. Rank
          // mirrors studyPriorityEngine's PRIORITY_RANK (stat > emergency >
          // urgent > vip > routine); NULL priority (unlinked worklist row,
          // leftJoin miss) lands in the routine tier via ELSE 1.
          desc(sql`case ${radiologyStudiesTable.priority} when 'stat' then 5 when 'emergency' then 4 when 'urgent' then 3 when 'vip' then 2 else 1 end`),
          dateFrom || dateTo
            ? desc(radiologyWorklistTable.studyDate)
            : desc(radiologyWorklistTable.createdAt),
        )
        .limit(dateFrom || dateTo || search ? 1000 : 500);

    let rows = await runCoreQuery();
    try {
      if (rows.length > 0) {
        const aggs = await fetchUsgAggregatesByWorklistIds(rows.map((r) => r.id));
        rows = mergeUsgAggregatesIntoRows(rows, aggs);
      }
    } catch (usgErr) {
      if (!isSchemaDriftError(usgErr)) throw usgErr;
      req.log.warn({ err: usgErr }, "[pacs-worklist] USG tables/columns missing — serving without USG extras");
    }

    // M1.6A — serve lock expiry SERVER-computed (lock_last_activity_at +
    // configured TTL), so no client derives it from its own clock or a
    // guessed TTL window.
    const lockTtlSeconds = await getLockTtlSeconds();
    const rowsWithExpiry = rows.map((r) => ({
      ...r,
      lockTtlSeconds,
      lockExpiresAt: lockExpiresAt(r, lockTtlSeconds)?.toISOString() ?? null,
    }));

    let filtered = rowsWithExpiry;

    // Backfill missing UIDs from matching Orthanc rows (same accession).
    if (includeOrthanc && filtered.some((r) => !r.studyInstanceUID?.trim())) {
      const orthancForBackfill = await findOrthancStudies({
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
        patientName: search || undefined,
        modality: modality && modality !== "all" ? modality : undefined,
        limit: 100,
      });
      if (orthancForBackfill.rows.length > 0) {
        // Exact-accession display backfill. A repeated accession pointing at
        // DIFFERENT studies is ambiguity, not a pick-one: the previous
        // Map(...) build let the last row win silently, and this UID reaches
        // the client as currentRow.studyInstanceUID — which is what
        // EmbeddedWadoViewer launches OHIF on. Same rule as the resolver.
        const byAcc = accessionUidMap(orthancForBackfill.rows);
        filtered = filtered.map((r) => {
          if (r.studyInstanceUID?.trim()) return r;
          const acc = identityKey(r.accessionNumber);
          const uid = acc ? byAcc.get(acc) : undefined;
          if (!uid) return r;
          return { ...r, studyInstanceUID: uid };
        });
      }
    }

    if (includeOrthanc) {
      const orthanc = await findOrthancStudies({
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
        patientName: search || undefined,
        modality: modality && modality !== "all" ? modality : undefined,
        limit: 200,
      });
      if (orthanc.rows.length > 0) {
        const existingUids = new Set(
          filtered.map((r) => (r.studyInstanceUID ?? "").trim()).filter(Boolean),
        );
        const existingAcc = new Set(
          filtered.map((r) => (r.accessionNumber ?? "").trim().toUpperCase()).filter(Boolean),
        );
        const now = new Date().toISOString();
        for (const hit of orthanc.rows) {
          if (hit.studyInstanceUID && existingUids.has(hit.studyInstanceUID)) continue;
          const accKey = hit.accessionNumber.trim().toUpperCase();
          if (accKey && existingAcc.has(accKey)) continue;
          // Ephemeral Orthanc-only row — not a DB worklist record. Cast via
          // unknown because several join/lock fields are intentionally null.
          filtered.push({
            id: orthancEphemeralWorklistId(hit.studyInstanceUID),
            studyId: null,
            patientId: null,
            dicomPatientId: null,
            patientMatchStatus: "UNMATCHED",
            patientName: hit.patientName || "Unknown",
            age: null,
            sex: null,
            modality: hit.modality || "OT",
            studyDescription: hit.studyDescription,
            studyDate: hit.studyDate.replace(/-/g, ""),
            accessionNumber: hit.accessionNumber,
            studyInstanceUID: hit.studyInstanceUID,
            aeTitle: null,
            ipAddress: null,
            port: null,
            referringDoctor: hit.referringDoctor,
            weasisUrl: null,
            sourcePacs: "ORTHANC_LIVE",
            sourceAeTitle: null,
            dicomMetadata: null,
            status: "ORTHANC_ONLY",
            assignedRadiologist: null,
            assignedRadiologistId: null,
            assignedAt: null,
            assignedByName: null,
            aiDraftStatus: "NONE",
            aiDraftJson: null,
            aiComposeStatus: "NONE",
            aiComposeJobId: null,
            aiComposeUpdatedAt: null,
            aiFeedback: null,
            aiFeedbackAt: null,
            reportId: null,
            deliveryStatus: null,
            matchScore: "RED",
            matchPoints: 0,
            matchReasons: null,
            matchWarnings: null,
            matchDecision: "PENDING",
            matchApprovedBy: null,
            matchApprovedAt: null,
            matchOverrideReason: null,
            createdAt: now,
            updatedAt: now,
            lockUserId: null,
            lockUserName: null,
            lockTime: null,
            lockLastActivityAt: null,
            lockWorkstation: null,
            lockTtlSeconds,
            lockExpiresAt: null,
            uhid: null,
            billNumber: null,
            testId: null,
            testName: null,
            billedTestName: null,
            referringDoctorId: null,
            referringDoctorDegree: null,
            referringDoctorMasterName: null,
            billedPatientName: null,
            billedPatientUHID: null,
            billedAccessionNumber: null,
            billedModality: null,
            billedStudyDate: null,
            priority: null,
            usgMeasurementCount: 0,
            usgKeyImageCount: 0,
            usgReportStatus: null,
          } as unknown as (typeof rowsWithExpiry)[number]);
          existingUids.add(hit.studyInstanceUID);
          if (accKey) existingAcc.add(accKey);
        }
      }
    }

    req.log.info({
      rowsReturned: filtered.length,
      rawRows: rows.length,
      status: status || "all",
      modality: modality || "all",
      includeOrthanc,
    }, "[pacs-worklist] query complete");

    // Correct legacy empty READY pointers for ALL worklist views (not only overnight).
    // Job completion used to write READY even with zero usable draft content.
    const { refineDisplayStatusFromAiDraftPointer } = await import("../lib/ai/overnightAiDraftStatus.js");
    filtered = filtered.map((r) => {
      let pointer: Record<string, unknown> | null = null;
      const raw = (r as { aiDraftJson?: string | null }).aiDraftJson;
      if (typeof raw === "string" && raw.trim()) {
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            pointer = parsed as Record<string, unknown>;
          }
        } catch {
          pointer = null;
        }
      }
      const wl = ((r as { aiDraftStatus?: string | null }).aiDraftStatus ?? "NONE").toUpperCase();
      if (wl !== "READY") return r;
      const refined = refineDisplayStatusFromAiDraftPointer("READY", pointer);
      if (refined === "READY") return r;
      return { ...r, aiDraftStatus: refined };
    });

    // "AI READY" must never describe a draft no AI wrote. The composer's READY
    // status is shared by a real Ollama answer and the deterministic fallback,
    // and the worklist row stores only the status code — so the provenance is
    // read from the job the row points at. Bounded: measured 2026-11-30, whole
    // production holds 9 rows with a compose job at all.
    const { isDeterministicComposeFallback } = await import(
      "../lib/reportComposer/composeDisplay.js"
    );
    const composeJobIds = [...new Set(filtered
      .map((r) => (r as { aiComposeJobId?: number | null }).aiComposeJobId)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v)))];
    if (composeJobIds.length > 0) {
      const composeJobs = await db
        .select({
          id: aiReportComposeJobsTable.id,
          fallbackUsed: aiReportComposeJobsTable.fallbackUsed,
          model: aiReportComposeJobsTable.model,
        })
        .from(aiReportComposeJobsTable)
        .where(inArray(aiReportComposeJobsTable.id, composeJobIds));
      const fallbackById = new Map(
        composeJobs.map((j) => [j.id, isDeterministicComposeFallback(j)]),
      );
      filtered = filtered.map((r) => {
        const jobId = (r as { aiComposeJobId?: number | null }).aiComposeJobId;
        if (typeof jobId !== "number") return r;
        return { ...r, aiComposeFallback: fallbackById.get(jobId) === true };
      });
    }

    const overnightDrafts =
      req.query.overnightDrafts === "1" || req.query.overnightDrafts === "true";
    if (overnightDrafts) {
      const { attachOvernightAiToWorklist } = await import("../lib/ai/schedulerService");
      const { getModalityPolicies, normalizeAiModality } = await import("../lib/ai/clinicalConfigService");
      const policies = await getModalityPolicies();
      const overnightMods = new Set(
        policies.filter((p) => p.mode === "night_batch").map((p) => normalizeAiModality(p.modality)),
      );
      const withAi = await attachOvernightAiToWorklist(filtered);
      // Overnight attach may still need aiDraftJson internally; strip before wire.
      res.json(omitHeavyPacsWorklistRows(
        withAi.map((r) => ({
          ...r,
          overnightEligible: overnightMods.has(normalizeAiModality((r as { modality?: string }).modality ?? "")),
        })) as Array<Record<string, unknown>>,
      ));
      return;
    }

    res.json(omitHeavyPacsWorklistRows(filtered as Array<Record<string, unknown>>));
  } catch (err: any) {
    req.log.error(err, "[pacs-worklist] Route Error");
    // Put the real Postgres/detail message in `error` so UI toasts are actionable
    // (sanitizeApiErrorMessage previously hid it behind the generic wrapper).
    const message = err?.message || "Internal server error";
    res.status(500).json({ error: message, message, stack: err?.stack });
  }
});


/**
 * POST /api/radiology/pacs-worklist/:id/resolve-study-uid
 * When a worklist row lacks a StudyInstanceUID, look it up in Orthanc and bind
 * it ONLY if the search proves identity. See
 * lib/pacs/studyUidBinding.ts for the rule; the summary is:
 *
 *   exactly one candidate AND exact agreement on a strong identifier
 *   (accession, or external DICOM PatientID where available).
 *
 * Patient name, study date and modality are not identity evidence and are not
 * sent to the decision. In particular the search no longer runs on patient name:
 * a `*name*` substring search plus "first row back" was how a different
 * patient's study could be persisted onto this row and then launch the viewer.
 * A row with no accession therefore stays unresolved. That is the intended
 * trade — a missing study is recoverable by a human, a wrong study is already
 * in the report.
 *
 * Responses carry `status` (resolved | unresolved | ambiguous | conflict) plus
 * `provenance`. `studyInstanceUID` is non-null only for a safe binding, so
 * existing consumers that key off it (EmbeddedWadoViewer) need no change to
 * stay safe.
 */
radiologyRouter.post("/pacs-worklist/:id/resolve-study-uid", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id) || id <= 0) {
    res.status(400).json({ error: "Invalid worklist id" });
    return;
  }

  const [row] = await db
    .select({
      id: radiologyWorklistTable.id,
      studyInstanceUID: radiologyWorklistTable.studyInstanceUID,
      studyUidProvenance: radiologyWorklistTable.studyUidProvenance,
      accessionNumber: radiologyWorklistTable.accessionNumber,
      dicomPatientId: radiologyWorklistTable.dicomPatientId,
    })
    .from(radiologyWorklistTable)
    .where(eq(radiologyWorklistTable.id, id))
    .limit(1);

  if (!row) {
    res.status(404).json({ error: "Worklist entry not found" });
    return;
  }

  const existing = (row.studyInstanceUID ?? "").trim();
  if (existing) {
    res.json({
      status: "resolved",
      studyInstanceUID: existing,
      // NULL here means "bound before provenance was recorded" — reported as
      // unknown rather than upgraded to something reassuring.
      provenance: row.studyUidProvenance ?? null,
      candidateCount: 0,
      reason: "already-bound",
      source: "worklist",
      updated: false,
    });
    return;
  }

  const accession = (row.accessionNumber ?? "").trim();
  if (!accession) {
    // No strong identifier to prove anything against, and name-based search is
    // no longer used to bind. Fail closed without querying the archive.
    res.json({
      status: "unresolved",
      studyInstanceUID: null,
      provenance: null,
      candidateCount: 0,
      reason: "no-strong-identifier",
      source: "orthanc",
      updated: false,
    });
    return;
  }

  const orthanc = await findOrthancStudies({
    accessionNumber: accession,
    limit: 20,
  });

  if (orthanc.error && orthanc.rows.length === 0) {
    res.status(502).json({ error: orthanc.error, studyInstanceUID: null });
    return;
  }

  const decision = decideStudyUidBinding(
    {
      accessionNumber: accession,
      dicomPatientId: row.dicomPatientId,
    },
    orthanc.rows,
  );

  if (decision.status !== "resolved" || !decision.studyInstanceUID || !decision.provenance) {
    // Ambiguous, conflicting or simply not proven: nothing is written and the
    // row stays visibly unbound.
    res.json({
      status: decision.status,
      studyInstanceUID: null,
      provenance: null,
      candidateCount: decision.candidateCount,
      reason: decision.reason,
      source: "orthanc",
      updated: false,
    });
    return;
  }

  const uid = decision.studyInstanceUID;

  try {
    // Single conditional statement: the UID and its provenance land together,
    // and only while the row is still unbound (or already holds this exact
    // UID). A concurrent resolve that bound a different study first makes this
    // match zero rows instead of overwriting it.
    const [updated] = await db
      .update(radiologyWorklistTable)
      .set({ studyInstanceUID: uid, studyUidProvenance: decision.provenance, updatedAt: new Date() })
      .where(and(
        eq(radiologyWorklistTable.id, id),
        or(
          isNull(radiologyWorklistTable.studyInstanceUID),
          eq(radiologyWorklistTable.studyInstanceUID, ""),
          eq(radiologyWorklistTable.studyInstanceUID, uid),
        ),
      ))
      .returning({
        studyInstanceUID: radiologyWorklistTable.studyInstanceUID,
        studyUidProvenance: radiologyWorklistTable.studyUidProvenance,
      });

    if (!updated) {
      const [now] = await db
        .select({
          studyInstanceUID: radiologyWorklistTable.studyInstanceUID,
          studyUidProvenance: radiologyWorklistTable.studyUidProvenance,
        })
        .from(radiologyWorklistTable)
        .where(eq(radiologyWorklistTable.id, id))
        .limit(1);
      const current = (now?.studyInstanceUID ?? "").trim();
      const recheck = canBindUidToRow(current, uid);
      // Already holds this same study — nothing was lost, report it bound.
      // Holds a DIFFERENT study: refuse and do not retry. One request must
      // never flip-flop a binding, and there are now two claims for a human to
      // look at, which is exactly what an ambiguous binding should produce.
      res.json({
        status: recheck.alreadyBound ? "resolved" : "conflict",
        studyInstanceUID: recheck.alreadyBound ? current : null,
        provenance: now?.studyUidProvenance ?? null,
        candidateCount: decision.candidateCount,
        reason: recheck.reason,
        boundTo: current || null,
        source: "worklist",
        updated: false,
      });
      return;
    }

    res.json({
      status: "resolved",
      studyInstanceUID: updated.studyInstanceUID,
      provenance: updated.studyUidProvenance,
      matchedOn: decision.matchedOn,
      candidateCount: decision.candidateCount,
      reason: decision.reason,
      source: "orthanc",
      updated: true,
    });
  } catch (err: any) {
    // radiology_worklist_uid_uq: another worklist row already owns this study.
    // Two rows claiming one study is a conflict for a human, not a 500.
    if (isWorklistUidRaceViolation(err, uid)) {
      res.json({
        status: "conflict",
        studyInstanceUID: null,
        provenance: null,
        candidateCount: decision.candidateCount,
        reason: "uid-owned-by-another-worklist-row",
        source: "orthanc",
        updated: false,
      });
      return;
    }
    throw err;
  }
});


/**
 * GET /api/radiology/pacs-worklist/:id
 * Narrow per-study detail — dicomMetadata + demographics for selected-study
 * hydration. aiDraftJson is intentionally omitted; use /ai-draft.
 */
radiologyRouter.get("/pacs-worklist/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }

  const [row] = await db
    .select(PACS_WORKLIST_DETAIL_SELECT)
    .from(radiologyWorklistTable)
    .leftJoin(
      patientsTable,
      eq(patientsTable.id, radiologyWorklistTable.patientId),
    )
    // Billed catalogue test behind the linked study — the study-context twin
    // of the UHID join: modality/studyDescription/testName must survive the
    // reading-queue filter the same way identity does.
    .leftJoin(
      radiologyStudiesTable,
      eq(radiologyWorklistTable.studyId, radiologyStudiesTable.id),
    )
    .leftJoin(
      testsTable,
      eq(radiologyStudiesTable.testId, testsTable.id),
    )
    .where(eq(radiologyWorklistTable.id, id))
    .limit(1);

  if (!row) { res.status(404).json({ error: "Not found" }); return; }
  res.json(row);
});

/**
 * GET /api/radiology/pacs-worklist/:id/ai-draft
 * Retrieve a radiologist-readable AI draft for a worklist entry.
 * Hydrates from ai_shadow_drafts when available (authoritative grounded content);
 * falls back to the compact radiology_worklist.ai_draft_json pointer/summary.
 */
radiologyRouter.get("/pacs-worklist/:id/ai-draft", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }

  const [row] = await db
    .select({
      aiDraftJson: radiologyWorklistTable.aiDraftJson,
      aiDraftStatus: radiologyWorklistTable.aiDraftStatus,
      studyInstanceUID: radiologyWorklistTable.studyInstanceUID,
    })
    .from(radiologyWorklistTable)
    .where(eq(radiologyWorklistTable.id, id))
    .limit(1);

  if (!row) { res.status(404).json({ error: "Not found" }); return; }

  let stored: Record<string, unknown> | null = null;
  try {
    if (row.aiDraftJson) stored = JSON.parse(row.aiDraftJson) as Record<string, unknown>;
  } catch {
    stored = null;
  }

  let shadow = null;
  const uid = (row.studyInstanceUID ?? "").trim();
  if (uid) {
    try {
      const { getLatestDraftForStudy } = await import("../lib/ai/draftService.js");
      shadow = await getLatestDraftForStudy(uid);
    } catch {
      shadow = null;
    }
  }

  const { shapeWorklistAiDraftViewer } = await import("../lib/ai/worklistAiDraftViewer.js");
  const draft = shapeWorklistAiDraftViewer({ stored, shadow });

  res.json({
    id,
    aiDraftStatus: row.aiDraftStatus,
    draft,
    safetyNote: "AI Draft — Requires Radiologist Review",
  });
});

/**
 * POST /api/radiology/pacs-worklist/:id/ai-feedback
 * Phase 11: Radiologist feedback on an AI draft (thumbs up/down + optional text).
 */
radiologyRouter.post("/pacs-worklist/:id/ai-feedback", async (req, res) => {
  const sReq = req as StaffAuthRequest;
  if (!sReq.staffSession) { res.status(401).json({ error: "Unauthorized" }); return; }

  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }

  const { verdict, notes } = req.body as { verdict?: "helpful" | "needs_improvement" | "inaccurate"; notes?: string };
  if (!verdict || !["helpful", "needs_improvement", "inaccurate"].includes(verdict)) {
    res.status(400).json({ error: "verdict must be helpful | needs_improvement | inaccurate" }); return;
  }

  const feedbackJson = JSON.stringify({
    verdict,
    notes: notes?.trim() ?? "",
    radiologist: sReq.staffSession.subjectName,
    radiologistId: sReq.staffSession.subjectId,
  });

  const [row] = await db
    .update(radiologyWorklistTable)
    .set({ aiFeedback: feedbackJson, aiFeedbackAt: new Date(), updatedAt: new Date() })
    .where(eq(radiologyWorklistTable.id, id))
    .returning();

  if (!row) { res.status(404).json({ error: "Not found" }); return; }

  // Also log into the audit table for compliance
  await db.insert(radiologyAuditLogTable).values({
    worklistId: id,
    accessionNumber: row.accessionNumber ?? "",
    action: "AI_DRAFT_FEEDBACK",
    actor: sReq.staffSession.subjectName,
    details: feedbackJson,
  });

  res.json({ ok: true });
});

// GET /api/radiology/options — modalities + departments + status enum
radiologyRouter.get("/options", (_req, res) => {
  res.json({
    modalities: Object.entries(MODALITY_MAP).map(([department, code]) => ({ department, code })),
    statuses: ["scheduled", "in_progress", "acquired", "reported_preliminary", "reported_final", "delivered", "cancelled"],
  });
});

radiologyRouter.get("/:id/pacs-url", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const [study] = await db
    .select({
      id: radiologyStudiesTable.id,
      studyInstanceUid: radiologyStudiesTable.studyInstanceUid,
    })
    .from(radiologyStudiesTable)
    .where(eq(radiologyStudiesTable.id, id));
  if (!study) {
    res.status(404).json({ error: "Study not found" });
    return;
  }
  
  const cfg = await getRadiologyConfig();
  const orthancUrl = (cfg.orthanc.dicomWebUrl || "").replace(/\/dicom-web$/, "").replace(/\/$/, "");
  const studyInstanceUID = study.studyInstanceUid || "";
  
  const ohifBase = cfg.ohif.baseUrl || "";
  const wadoUrl = cfg.orthanc.wadoUrl || `${orthancUrl}/wado`;

  res.json({
    studyInstanceUID,
    orthancViewerUrl: orthancUrl ? `${orthancUrl}/app/explorer.html#study?uuid=${study.id}` : "",
    weasisUrl: orthancUrl && studyInstanceUID
      ? `weasis://$dicom:get -r "${wadoUrl}?requestType=WADO&studyUID=${studyInstanceUID}&contentType=application/dicom"`
      : "",
    ohifUrl: ohifBase && studyInstanceUID
      ? `${ohifBase}/viewer?StudyInstanceUIDs=${studyInstanceUID}`
      : null,
  });
});

// GET /api/radiology/technicians — radiology technicians for assignment dropdown
radiologyRouter.get("/technicians", async (_req, res) => {
  const rows = await db
    .select({
      id: staffTable.id,
      name: sql<string>`${staffTable.firstName} || ' ' || ${staffTable.lastName}`,
      role: staffTable.role,
      department: staffTable.department,
    })
    .from(staffTable)
    .where(eq(staffTable.isActive, true))
    .orderBy(asc(staffTable.firstName));
  // Soft-filter to radiology-relevant staff but keep everyone available.
  const ranked = rows.map((s) => ({
    ...s,
    isRadiology:
      /radio|tech|x-?ray|ct|mri|usg|sonograph/i.test(s.role || "") ||
      /radio|tech|imaging/i.test(s.department || ""),
  }));
  ranked.sort((a, b) => Number(b.isRadiology) - Number(a.isRadiology));
  res.json(ranked);
});

// GET /api/radiology/templates/:testId — report templates for a test
radiologyRouter.get("/templates/:testId", async (req, res) => {
  const testId = Number(req.params.testId);
  if (!Number.isFinite(testId)) { res.status(400).json({ error: "Invalid testId" }); return; }
  const rows = await db
    .select()
    .from(reportTemplatesTable)
    .where(eq(reportTemplatesTable.testId, testId))
    .orderBy(desc(reportTemplatesTable.isDefault), asc(reportTemplatesTable.name));
  res.json(rows);
});

// GET /api/radiology/studies/:id — single study with full detail
//
// `worklistId` is added for B-10 handoff only: the Reporting Workspace route
// takes a `radiology_worklist.id`, NOT a `radiology_studies.id` (see
// internal-radiology.ts `/radiology/worklist/:id`, which selects on the
// worklist PK and 404s otherwise). A caller holding a study row therefore
// cannot build a workspace URL without this resolution. null means "this study
// is not in the modern pipeline yet" — which is a real state, not a failure:
// pacsArchive.ts documents legacy free-text-only studies as an expected case.
radiologyRouter.get("/studies/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const [row] = await db
    .select()
    .from(radiologyStudiesTable)
    .where(eq(radiologyStudiesTable.id, id));
  if (!row) { res.status(404).json({ error: "Study not found" }); return; }
  const [worklistLink] = await db
    .select({ id: radiologyWorklistTable.id })
    .from(radiologyWorklistTable)
    .where(eq(radiologyWorklistTable.studyId, id))
    .limit(1);
  res.json({ ...row, worklistId: worklistLink?.id ?? null });
});

// POST /api/radiology/studies — manual create (walk-in / external referral)
radiologyRouter.post("/studies", async (req, res) => {
  const body = req.body as {
    patientId: number;
    testId: number;
    department?: string;
    modality?: string;
    notes?: string;
    technicianId?: number;
    // DICOM MWL fields (optional at creation, required before in_progress)
    bodyPart?: string;
    studyDescription?: string;
    scheduledStationAETitle?: string;
    referringDoctor?: string;
  };
  if (!body.patientId || !body.testId) {
    res.status(400).json({ error: "patientId and testId required" }); return;
  }
  const department = body.department || "";
  const modality = body.modality || MODALITY_MAP[department] || "OT";
  let technicianName: string | null = null;
  if (body.technicianId) {
    const [s] = await db.select().from(staffTable).where(eq(staffTable.id, body.technicianId));
    if (s) technicianName = `${s.firstName} ${s.lastName}`.trim();
  }
  for (let attempt = 0; attempt < 6; attempt++) {
    const accessionNumber = await nextAccessionNumber(modality);
    try {
      const [row] = await db.insert(radiologyStudiesTable).values({
        accessionNumber,
        patientId: body.patientId,
        testId: body.testId,
        department: department || "X-Ray",
        modality,
        technicianId: body.technicianId ?? null,
        technicianName,
        notes: body.notes ?? null,
        status: "scheduled",
        studyDate: todayISO(),
        // DICOM MWL fields — optional at creation
        bodyPart:                body.bodyPart?.trim() || null,
        studyDescription:        body.studyDescription?.trim() || null,
        scheduledStationAETitle: body.scheduledStationAETitle?.trim() || null,
        referringDoctor:         body.referringDoctor?.trim() || null,
      }).returning();
      res.status(201).json(row); return;
    } catch (err) {
      if (/radiology_studies_accession_uq/i.test(uniqueViolationConstraint(err) ?? "")) {
        await new Promise((r) => setTimeout(r, 10 + Math.random() * 40));
        continue;
      }
      throw err;
    }
  }
  res.status(500).json({ error: "Could not allocate accession number" });
});

// Valid DICOM modality codes accepted by MWL. Studies must use one of these
// before moving to in_progress (i.e., ready-for-scan) status.
const DICOM_MWL_MODALITIES = ["MR", "CT", "DX", "CR", "US", "MG"] as const;

// PATCH /api/radiology/studies/:id — update status, technician, num images, notes,
// and the new DICOM MWL fields (bodyPart, studyDescription, scheduledStationAETitle,
// referringDoctor). A study cannot move to in_progress unless all mandatory DICOM
// MWL fields are populated.
radiologyRouter.patch("/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const body = req.body as {
    status?: string;
    technicianId?: number | null;
    numImages?: number;
    notes?: string;
    studyInstanceUid?: string;
    clinicalHistory?: string | null;
    // DICOM MWL fields
    bodyPart?: string | null;
    studyDescription?: string | null;
    scheduledStationAETitle?: string | null;
    referringDoctor?: string | null;
  };

  const updates: Partial<typeof radiologyStudiesTable.$inferInsert> = {};

  if (body.status !== undefined) {
    const valid = ["scheduled", "in_progress", "acquired", "reported_preliminary", "reported_final", "delivered", "cancelled"];
    if (!valid.includes(body.status)) { res.status(400).json({ error: "Invalid status" }); return; }

    // ── DICOM MWL gate: validate mandatory fields before allowing in_progress ─
    if (body.status === "in_progress") {
      // Fetch current study + patient in one join so we can check all
      // mandatory fields including demographics that live on the patient row.
      const [current] = await db
        .select({
          modality:                radiologyStudiesTable.modality,
          studyDescription:        radiologyStudiesTable.studyDescription,
          bodyPart:                radiologyStudiesTable.bodyPart,
          scheduledStationAETitle: radiologyStudiesTable.scheduledStationAETitle,
          referringDoctor:         radiologyStudiesTable.referringDoctor,
          gender:                  patientsTable.gender,
          phone:                   patientsTable.phone,
          dateOfBirth:             patientsTable.dateOfBirth,
        })
        .from(radiologyStudiesTable)
        .leftJoin(patientsTable, eq(patientsTable.id, radiologyStudiesTable.patientId))
        .where(eq(radiologyStudiesTable.id, id));

      if (!current) { res.status(404).json({ error: "Study not found" }); return; }

      // Merge the pending update values with existing DB values so the caller
      // can set the MWL fields AND change status to in_progress in one PATCH.
      const effectiveModality   = current.modality;
      const effectiveStudyDesc  = (body.studyDescription  ?? current.studyDescription)?.trim();
      const effectiveBodyPart   = (body.bodyPart           ?? current.bodyPart)?.trim();
      const effectiveStationAE  = (body.scheduledStationAETitle ?? current.scheduledStationAETitle)?.trim();
      const effectiveRefDoc     = (body.referringDoctor    ?? current.referringDoctor)?.trim();

      const missing: string[] = [];
      if (!DICOM_MWL_MODALITIES.includes(effectiveModality as typeof DICOM_MWL_MODALITIES[number])) {
        missing.push(`modality must be one of ${DICOM_MWL_MODALITIES.join(", ")} (current: "${effectiveModality}")`);
      }
      if (!effectiveStudyDesc)  missing.push("studyDescription");
      if (!effectiveBodyPart)   missing.push("bodyPart");
      if (!effectiveStationAE)  missing.push("scheduledStationAETitle");
      if (!effectiveRefDoc)     missing.push("referringDoctor");
      if (!current.gender?.trim())     missing.push("patient sex/gender");
      if (!current.phone?.trim())      missing.push("patient mobile/phone");
      if (!current.dateOfBirth?.trim()) missing.push("patient date of birth");

      if (missing.length > 0) {
        res.status(422).json({
          error: "Cannot move to in_progress: mandatory DICOM MWL fields are missing",
          missing,
          hint: "Populate all required fields before marking the study as ready-for-scan.",
        });
        return;
      }
    }

    updates.status = body.status;
    if (body.status === "in_progress") updates.startedAt = new Date();
    if (body.status === "acquired") updates.acquiredAt = new Date();
    if (body.status === "delivered") updates.deliveredAt = new Date();
  }

  if (body.technicianId !== undefined) {
    if (body.technicianId === null) {
      updates.technicianId = null;
      updates.technicianName = null;
    } else {
      const [s] = await db.select().from(staffTable).where(eq(staffTable.id, body.technicianId));
      if (!s) { res.status(400).json({ error: "Technician not found" }); return; }
      updates.technicianId = body.technicianId;
      updates.technicianName = `${s.firstName} ${s.lastName}`.trim();
    }
  }
  if (body.numImages !== undefined) {
    const n = Number(body.numImages);
    if (!Number.isFinite(n) || n < 0) { res.status(400).json({ error: "numImages must be >= 0" }); return; }
    updates.numImages = n;
  }
  if (body.notes !== undefined) updates.notes = body.notes;
  if (body.studyInstanceUid !== undefined) updates.studyInstanceUid = body.studyInstanceUid;
  if ("clinicalHistory" in body) updates.clinicalHistory = (body as { clinicalHistory?: string }).clinicalHistory ?? null;

  // DICOM MWL fields
  if ("bodyPart" in body) updates.bodyPart = body.bodyPart ?? null;
  if ("studyDescription" in body) updates.studyDescription = body.studyDescription ?? null;
  if ("scheduledStationAETitle" in body) updates.scheduledStationAETitle = body.scheduledStationAETitle ?? null;
  if ("referringDoctor" in body) updates.referringDoctor = body.referringDoctor ?? null;

  if (Object.keys(updates).length === 0) {
    res.status(400).json({ error: "Nothing to update" }); return;
  }

  const [row] = await db.update(radiologyStudiesTable).set(updates).where(eq(radiologyStudiesTable.id, id)).returning();
  if (!row) { res.status(404).json({ error: "Study not found" }); return; }

  // Study cancelled → remove from Orthanc MWL so modality queue drops it.
  if (body.status === "cancelled" && row.accessionNumber) {
    cancelRadiologyMwlByAccession(row.accessionNumber, "study status cancelled").catch((err) => {
      logger.warn({ err, accessionNumber: row.accessionNumber }, "MWL cancel after study PATCH failed");
    });
  }

  res.json(row);
});

// POST /api/radiology/:id/report — the LEGACY free-text report write.
// Body: { stage: "preliminary"|"final", body: string, reportedBy?: string, templateId?: number }
//
// B-10: this is no longer an authoring boundary. `lib/legacyReportAuthority.ts`
// owns the rule; the route only gathers the three facts it needs. In short: a
// study that the Reporting Workspace can reach (a `radiology_worklist` row
// carries its id) or that already has a `patient_reports` artifact is closed to
// this route entirely, and a study with no text in the target column cannot get
// its first report here. Correcting a pre-existing legacy free-text document on
// a study the modern pipeline never touched still works, unchanged — including
// the inventory consumption below, which is the only remaining caller of
// hookConsumeOnStudyFinalized.
//
// Saving a preliminary advances status to reported_preliminary; saving a final
// advances to reported_final. We never downgrade — if a final already exists,
// posting a preliminary leaves status alone.
radiologyRouter.post("/:id/report", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const sReq = req as StaffAuthRequest;
  const session = sReq.staffSession;
  if (!session) { res.status(401).json({ error: "Unauthorized" }); return; }

  // Verify lock ownership
  const [activeLock] = await db
    .select()
    .from(radiologyStudyLocksTable)
    .where(eq(radiologyStudyLocksTable.studyId, id))
    .limit(1);

  if (activeLock) {
    const now = Date.now();
    const isStale = (now - new Date(activeLock.lastActivityAt).getTime()) > 30 * 60 * 1000;
    if (activeLock.userId !== session.subjectId && !isStale) {
      res.status(409).json({ error: `Cannot save report: study is currently locked by ${activeLock.userName}` });
      return;
    }
  }

  const body = req.body as { stage?: string; body?: string; reportedBy?: string; templateId?: number };
  if (!body.stage || !["preliminary", "final"].includes(body.stage)) {
    res.status(400).json({ error: "stage must be 'preliminary' or 'final'" }); return;
  }
  if (typeof body.body !== "string" || !body.body.trim()) {
    res.status(400).json({ error: "body required" }); return;
  }

  const [existing] = await db.select().from(radiologyStudiesTable).where(eq(radiologyStudiesTable.id, id));
  if (!existing) { res.status(404).json({ error: "Study not found" }); return; }

  // B-10 — one authoritative reporting surface. Facts first, then the pure rule.
  //
  // NOT resolveWorklistFromStudyRef() from lib/radiologyIdentity.ts, on purpose:
  // that helper exists to disambiguate a REFERENCE that may be either a
  // radiology_worklist.id or a radiology_studies.id, and it tries the worklist PK
  // first. Here the id is known to be a radiology_studies.id, so trying the
  // worklist PK would let an unrelated worklist row whose id happens to collide
  // answer for this study. pacsArchive.ts:113-118 is the precedent for the
  // patient_reports lookup: a report may be keyed on the worklist id (canonical
  // finalize) or the study id, so both are checked.
  const [worklistLink] = await db
    .select({ id: radiologyWorklistTable.id })
    .from(radiologyWorklistTable)
    .where(eq(radiologyWorklistTable.studyId, id))
    .limit(1);
  const reportKeys = worklistLink ? [worklistLink.id, id] : [id];
  // …but a number is not a relationship. `patient_reports.study_id` holds ids
  // from TWO independent sequences — `radiology_worklist.id` for the canonical
  // finalize and `radiology_studies.id` for the legacy writers — so a report
  // belonging to somebody else can carry the number of this study, and this
  // surface would then refuse a historical correction it has nothing to do with
  // (or, keyed the other way, let one through). The row has to name this study's
  // patient as well as this study's number, exactly as the prior-study
  // resolution in `radiologyCopilot.ts` requires. A study with no patient on it
  // cannot answer that question, so its behaviour is unchanged.
  const samePatientOnReport = existing.patientId
    ? eq(patientReportsTable.patientId, existing.patientId)
    : undefined;
  const [patientReport] = await db
    .select({ id: patientReportsTable.id })
    .from(patientReportsTable)
    .where(and(inArray(patientReportsTable.studyId, reportKeys), samePatientOnReport))
    .limit(1);

  const authority = decideLegacyReportWrite({
    stage: body.stage as "preliminary" | "final",
    existingColumn: body.stage === "final" ? existing.finalReport : existing.prelimReport,
    hasWorklistRow: Boolean(worklistLink),
    hasPatientReport: Boolean(patientReport),
  });
  if (!authority.allowed) {
    res.status(authority.httpStatus).json({ error: authority.error, code: authority.code });
    return;
  }

  const updates: Partial<typeof radiologyStudiesTable.$inferInsert> = {};
  if (body.templateId !== undefined) updates.templateId = body.templateId;
  if (body.stage === "preliminary") {
    updates.prelimReport = body.body;
    updates.prelimReportedBy = body.reportedBy ?? null;
    updates.prelimReportedAt = new Date();
    if (existing.status !== "reported_final" && existing.status !== "delivered") {
      updates.status = "reported_preliminary";
    }
  } else {
    updates.finalReport = body.body;
    updates.finalReportedBy = body.reportedBy ?? null;
    updates.finalReportedAt = new Date();
    if (existing.status !== "delivered") updates.status = "reported_final";
    // Saving the final report closes out the tele-radiology claim — the study
    // moves into the QC/verification pipeline and another radiologist should
    // not need to "release" it manually.
    updates.assignedRadiologistId = null;
    updates.assignedRadiologistName = null;
    updates.claimedAt = null;
  }

  const [row] = await db.update(radiologyStudiesTable).set(updates).where(eq(radiologyStudiesTable.id, id)).returning();
  if (body.stage === "final" && existing.testId) {
    const { hookConsumeOnStudyFinalized } = await import("../lib/inventoryConsumption");
    hookConsumeOnStudyFinalized({
      id: row.id,
      testId: existing.testId,
      finalReportedBy: body.reportedBy ?? null,
    });
  }
  res.json(row);
});

// ── Tele-radiology: claim / unclaim / assign ────────────────────────────────
// POST /api/radiology/:id/claim
// Claims a study for remote/night reading using the *authenticated* staff
// identity — the request body is no longer trusted for identity. Cleared
// automatically when a final report is saved or by explicit unclaim.
radiologyRouter.post("/:id/claim", async (req: StaffAuthRequest, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const session = req.staffSession;
  if (!session) { res.status(401).json({ error: "Staff session required" }); return; }

  const [existing] = await db.select().from(radiologyStudiesTable).where(eq(radiologyStudiesTable.id, id));
  if (!existing) { res.status(404).json({ error: "Study not found" }); return; }
  if (existing.assignedRadiologistId && existing.assignedRadiologistId !== session.subjectId) {
    res.status(409).json({ error: `Already claimed by ${existing.assignedRadiologistName ?? "another radiologist"}` });
    return;
  }
  const [row] = await db.update(radiologyStudiesTable).set({
    assignedRadiologistId: session.subjectId,
    assignedRadiologistName: session.subjectName,
    claimedAt: existing.claimedAt ?? new Date(),
  }).where(eq(radiologyStudiesTable.id, id)).returning();
  res.json(row);
});

// POST /api/radiology/:id/unclaim — release a claim. Only the radiologist who
// holds the claim (or admin/super_admin) may release it.
radiologyRouter.post("/:id/unclaim", async (req: StaffAuthRequest, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const session = req.staffSession;
  if (!session) { res.status(401).json({ error: "Staff session required" }); return; }

  const [existing] = await db.select().from(radiologyStudiesTable).where(eq(radiologyStudiesTable.id, id));
  if (!existing) { res.status(404).json({ error: "Study not found" }); return; }
  const isPrivileged = session.role === "admin" || session.role === "super_admin";
  if (existing.assignedRadiologistId && existing.assignedRadiologistId !== session.subjectId && !isPrivileged) {
    res.status(403).json({ error: "Only the assigned radiologist or an admin can release this claim." });
    return;
  }
  const [row] = await db.update(radiologyStudiesTable).set({
    assignedRadiologistId: null,
    assignedRadiologistName: null,
    claimedAt: null,
  }).where(eq(radiologyStudiesTable.id, id)).returning();
  res.json(row);
});

// POST /api/radiology/:id/share-link  { audience?: "patient"|"radiologist", expiresInHours?: number }
// Returns a tokenised URL that opens the public study viewer. Only one active
// link per (study, audience) — older active ones are revoked. The "radiologist"
// audience exposes the draft report and is restricted to the assigned
// radiologist or to admin/super_admin staff.
radiologyRouter.post("/:id/share-link", async (req: StaffAuthRequest, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const session = req.staffSession;
  if (!session) { res.status(401).json({ error: "Staff session required" }); return; }
  const b = (req.body ?? {}) as { audience?: string; expiresInHours?: number };
  const audience = b.audience === "radiologist" ? "radiologist" : "patient";
  const hours = Math.min(Math.max(Number(b.expiresInHours) || (audience === "radiologist" ? 24 : 168), 1), 24 * 90);
  const [study] = await db.select().from(radiologyStudiesTable).where(eq(radiologyStudiesTable.id, id));
  if (!study) { res.status(404).json({ error: "Study not found" }); return; }

  if (audience === "radiologist") {
    const isPrivileged = session.role === "admin" || session.role === "super_admin";
    const isAssigned = study.assignedRadiologistId === session.subjectId;
    if (!isPrivileged && !isAssigned) {
      res.status(403).json({ error: "Only the assigned radiologist (or an admin) can mint a tele-radiology link. Claim the study first." });
      return;
    }
  }

  // Revoke prior active links for the same (study, audience).
  await db.update(radiologyShareLinksTable)
    .set({ revokedAt: new Date() })
    .where(and(
      eq(radiologyShareLinksTable.studyId, id),
      eq(radiologyShareLinksTable.audience, audience),
      isNull(radiologyShareLinksTable.revokedAt),
    ));

  const token = crypto.randomBytes(24).toString("base64url");
  const expiresAt = new Date(Date.now() + hours * 3600 * 1000);
  await db.insert(radiologyShareLinksTable).values({
    token, studyId: id, audience,
    createdBy: session.subjectName,
    expiresAt,
  });
  const url = `${absoluteBase(req)}/api/teleradiology/share/${token}`;
  res.json({ token, url, audience, expiresAt });
});

// ── Film / CD / Print Issuance ──────────────────────────────────────────────
// GET /api/radiology/studies/:id/issues
radiologyRouter.get("/:id/issues", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const rows = await db.select().from(radiologyFilmIssuesTable)
    .where(eq(radiologyFilmIssuesTable.studyId, id))
    .orderBy(desc(radiologyFilmIssuesTable.issuedAt));
  res.json(rows);
});

// POST /api/radiology/studies/:id/issues
radiologyRouter.post("/:id/issues", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const body = req.body as { issueType?: string; quantity?: number; issuedBy?: string; receivedBy?: string; notes?: string };
  if (!body.issueType || !["film", "cd", "print"].includes(body.issueType)) {
    res.status(400).json({ error: "issueType must be film, cd, or print" }); return;
  }
  // Quantity is required — silently defaulting to 1 has caused inventory
  // drift when the UI forgot to send it on multi-film/CD issues.
  if (body.quantity === undefined || body.quantity === null) {
    res.status(400).json({ error: "Invalid request", details: [{ path: ["quantity"], message: "quantity is required" }] });
    return;
  }
  const qty = Number(body.quantity);
  if (!Number.isInteger(qty) || qty < 1) { res.status(400).json({ error: "Invalid request", details: [{ path: ["quantity"], message: "quantity must be a positive integer" }] }); return; }

  const [study] = await db.select().from(radiologyStudiesTable).where(eq(radiologyStudiesTable.id, id));
  if (!study) { res.status(404).json({ error: "Study not found" }); return; }

  const [row] = await db.insert(radiologyFilmIssuesTable).values({
    studyId: id,
    issueType: body.issueType,
    quantity: qty,
    issuedBy: body.issuedBy ?? null,
    receivedBy: body.receivedBy ?? null,
    notes: body.notes ?? null,
  }).returning();

  // Issuing a film/CD/print after the final is reported moves the study to
  // "delivered" — once a patient has received their physical artifact the
  // workflow is complete.
  if (study.status === "reported_final") {
    await db.update(radiologyStudiesTable)
      .set({ status: "delivered", deliveredAt: new Date() })
      .where(eq(radiologyStudiesTable.id, id));
  }

  res.status(201).json(row);
});

// ── Saved AI prompts ─────────────────────────────────────────────────────────
// GET  /api/radiology/prompts?testName=&modality=
// POST /api/radiology/prompts   { name, content, testName?, modality? }
// DELETE /api/radiology/prompts/:id

radiologyRouter.get("/prompts", async (req, res) => {
  const rows = await db
    .select()
    .from(radiologyPromptsTable)
    .orderBy(asc(radiologyPromptsTable.createdAt));
  res.json(rows);
});

radiologyRouter.post("/prompts", async (req, res) => {
  const body = req.body as { name?: string; content?: string; testName?: string; modality?: string };
  if (!body.name?.trim() || !body.content?.trim()) {
    res.status(400).json({ error: "name and content are required" }); return;
  }
  const [row] = await db.insert(radiologyPromptsTable).values({
    name: body.name.trim(),
    content: body.content.trim(),
    testName: body.testName?.trim() || null,
    modality: body.modality?.trim() || null,
  }).returning();
  res.status(201).json(row);
});

radiologyRouter.delete("/prompts/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  await db.delete(radiologyPromptsTable).where(eq(radiologyPromptsTable.id, id));
  res.json({ ok: true });
});

// ── Stats for the page header ───────────────────────────────────────────────
radiologyRouter.get("/stats/today", async (_req, res) => {
  const date = todayISO();
  const rows = await db
    .select({ status: radiologyStudiesTable.status, count: sql<number>`count(*)::int` })
    .from(radiologyStudiesTable)
    .where(eq(radiologyStudiesTable.studyDate, date))
    .groupBy(radiologyStudiesTable.status);
  const counts: Record<string, number> = {
    scheduled: 0, in_progress: 0, acquired: 0,
    reported_preliminary: 0, reported_final: 0, delivered: 0, cancelled: 0,
  };
  for (const r of rows) counts[r.status] = r.count;
  res.json({ date, counts });
});

// avoid unused-import warnings while keeping these handy for future filters
void ilike;
void or;
void gte;
void lte;
void ordersTable;

// ── PACS Dashboard ─────────────────────────────────────────────────────────
// GET /api/radiology/pacs-dashboard
radiologyRouter.get("/pacs-dashboard", async (_req, res) => {
  const today = todayISO();

  // Worklist status breakdown (all time)
  const statusRows = await db
    .select({ status: radiologyWorklistTable.status, count: sql<number>`count(*)::int` })
    .from(radiologyWorklistTable)
    .groupBy(radiologyWorklistTable.status);

  // Modality breakdown (all time)
  const modalityRows = await db
    .select({ modality: radiologyWorklistTable.modality, count: sql<number>`count(*)::int` })
    .from(radiologyWorklistTable)
    .groupBy(radiologyWorklistTable.modality);

  // Today's counts
  const todayRows = await db
    .select({ status: radiologyWorklistTable.status, count: sql<number>`count(*)::int` })
    .from(radiologyWorklistTable)
    .where(sql`DATE(${radiologyWorklistTable.createdAt}) = ${today}::date`)
    .groupBy(radiologyWorklistTable.status);

  const byStatus: Record<string, number> = {};
  for (const r of statusRows) byStatus[r.status] = r.count;

  const byModality: Record<string, number> = {};
  for (const r of modalityRows) byModality[r.modality] = r.count;

  const todayTotal = todayRows.reduce((s, r) => s + r.count, 0);
  const todayReported = todayRows
    .filter((r) => r.status === "REPORT_FINAL" || r.status === "DELIVERED")
    .reduce((s, r) => s + r.count, 0);

  // Recent PACS log events
  const recentEvents = await db
    .select()
    .from(pacsLogsTable)
    .orderBy(sql`created_at DESC`)
    .limit(30);

  res.json({
    worklist: {
      total: Object.values(byStatus).reduce((s, n) => s + n, 0),
      byStatus,
      byModality,
      todayTotal,
      todayReported,
    },
    recentEvents,
  });
});

// ── Conquest integration status ────────────────────────────────────────────
// GET /api/radiology/conquest-status
// Staff-gated health probe used by the PACS Dashboard badge.
// Returns whether Conquest host is configured and when the last study arrived.
radiologyRouter.get("/conquest-status", async (_req, res) => {
  const [hostSetting] = await db
    .select({ value: pacsSettingsTable.value })
    .from(pacsSettingsTable)
    .where(and(eq(pacsSettingsTable.key, "conquest_host"), eq(pacsSettingsTable.category, "conquest")))
    .limit(1);

  const configured = !!(hostSetting?.value?.trim());

  const [lastStudy] = await db
    .select({ createdAt: radiologyWorklistTable.createdAt, accessionNumber: radiologyWorklistTable.accessionNumber })
    .from(radiologyWorklistTable)
    .orderBy(desc(radiologyWorklistTable.createdAt))
    .limit(1);

  const lastReceived = lastStudy?.createdAt ?? null;
  const lastAccession = lastStudy?.accessionNumber ?? null;

  const status: "ready" | "not-configured" | "no-activity" = configured
    ? lastReceived ? "ready" : "no-activity"
    : "not-configured";

  res.json({ configured, status, lastStudyReceived: lastReceived, lastAccessionNumber: lastAccession });
});

// ── PACS Logs ──────────────────────────────────────────────────────────────
// GET /api/radiology/pacs-logs?severity=&limit=
radiologyRouter.get("/pacs-logs", async (req, res) => {
  const severity = (req.query.severity as string) || "all";
  const limit = Math.min(Number(req.query.limit) || 200, 500);

  const conds = severity && severity !== "all"
    ? [eq(pacsLogsTable.severity, severity)]
    : [];

  const rows = await db
    .select()
    .from(pacsLogsTable)
    .where(conds.length > 0 ? and(...conds) : undefined)
    .orderBy(sql`created_at DESC`)
    .limit(limit);

  res.json(rows);
});

// POST /api/radiology/pacs-logs
radiologyRouter.post("/pacs-logs", async (req, res) => {
  const b = (req.body ?? {}) as {
    message?: string; severity?: string; source?: string; eventType?: string;
    logType?: string; studyInstanceUid?: string; accessionNumber?: string;
    patientId?: string; modality?: string; payload?: string; errorStack?: string;
  };
  if (!b.message?.trim()) { res.status(400).json({ error: "message is required" }); return; }

  const VALID_SEV = ["info", "warning", "error", "debug"];
  const [row] = await db.insert(pacsLogsTable).values({
    message:          b.message.trim(),
    severity:         VALID_SEV.includes(b.severity ?? "") ? b.severity! : "info",
    source:           b.source ?? null,
    eventType:        b.eventType ?? null,
    logType:          b.logType ?? null,
    studyInstanceUid: b.studyInstanceUid ?? null,
    accessionNumber:  b.accessionNumber ?? null,
    patientId:        b.patientId ?? null,
    modality:         b.modality ?? null,
    payload:          b.payload ?? null,
    errorStack:       b.errorStack ?? null,
  }).returning();
  res.status(201).json(row);
});

// ── PACS Settings ──────────────────────────────────────────────────────────
// GET /api/radiology/pacs-settings
radiologyRouter.get("/pacs-settings", async (_req, res) => {
  const rows = await db.select().from(pacsSettingsTable).orderBy(pacsSettingsTable.category, pacsSettingsTable.key);
  res.json(rows);
});

// ── MRI warm cache (Reporting Workspace speed) ─────────────────────────────
radiologyRouter.get("/mri-warm-cache/status", async (_req, res) => {
  try {
    const { getMriWarmCacheStatus } = await import("../lib/pacs/mriStudyWarmer");
    res.json(getMriWarmCacheStatus());
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "status unavailable" });
  }
});

radiologyRouter.post("/mri-warm-cache/run", async (req, res) => {
  try {
    const { runMriWarmCache } = await import("../lib/pacs/mriStudyWarmer");
    const body = (req.body ?? {}) as { force?: boolean; mode?: "today_yesterday" | "last_n" };
    const force = body.force !== false;
    const mode = body.mode === "last_n" || body.mode === "today_yesterday" ? body.mode : undefined;
    const status = await runMriWarmCache({ force, mode });
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "warm run failed" });
  }
});

// POST /api/radiology/pacs-settings  (upsert by key+category)
radiologyRouter.post("/pacs-settings", async (req, res) => {
  const staffReq = req as StaffAuthRequest;
  if (!FULL_ACCESS_ROLES.has(staffReq.staffSession?.role ?? "")) {
    res.status(403).json({ error: "Admin or super-admin access required to modify PACS settings." });
    return;
  }
  const b = (req.body ?? {}) as { key?: string; value?: string; category?: string; isSecret?: boolean; id?: number; reason?: string };
  if (!b.key?.trim()) { res.status(400).json({ error: "key is required" }); return; }

  const key = b.key.trim();
  const category = b.category?.trim() || "general";
  const changedBy = staffReq.staffSession?.subjectId ?? null;
  const changedByName = staffReq.staffSession?.subjectName ?? "SYSTEM";
  const changeReason = b.reason || "Updated via settings panel";

  // Check if row exists to get old value
  const [existing] = await db
    .select()
    .from(pacsSettingsTable)
    .where(and(eq(pacsSettingsTable.key, key), eq(pacsSettingsTable.category, category)))
    .limit(1);

  const oldValue = existing ? existing.value : null;
  const newValue = b.value ?? null;

  let row;
  if (b.id) {
    [row] = await db.update(pacsSettingsTable)
      .set({ value: newValue, isSecret: b.isSecret ?? false, updatedAt: new Date() })
      .where(eq(pacsSettingsTable.id, b.id))
      .returning();
  } else {
    [row] = await db.insert(pacsSettingsTable)
      .values({ key, value: newValue, category, isSecret: b.isSecret ?? false })
      .onConflictDoUpdate({
        target: [pacsSettingsTable.key, pacsSettingsTable.category],
        set: { value: newValue, isSecret: b.isSecret ?? false, updatedAt: new Date() },
      })
      .returning();
  }

  if (oldValue !== newValue) {
    await db.insert(radiologyConfigChangesTable).values({
      key,
      category,
      oldValue,
      newValue,
      reason: changeReason,
      changedBy,
      changedByName,
    });
  }

  // Drop shadow rows when writing the canonical category for keys that historically
  // were saved under the wrong category (unique is key+category, so duplicates can
  // silently disagree with pacsConfig / presentationTemplateStore readers).
  const CANONICAL_SETTINGS: Record<string, string> = {
    report_presentation_template: "report",
    report_presentation_template_patient: "report",
    report_presentation_template_referrer: "report",
    orthanc_http_port: "orthanc",
    orthanc_ae_title: "orthanc",
    orthanc_ip: "orthanc",
    orthanc_dicom_port: "orthanc",
    orthanc_dicomweb_url: "orthanc",
    orthanc_wado_url: "orthanc",
    orthanc_auto_retention_enabled: "orthanc",
    orthanc_retention_keep_studies: "orthanc",
    orthanc_retention_cleanup_trigger: "orthanc",
    orthanc_retention_preview_only: "orthanc",
  };
  const canonicalCategory = CANONICAL_SETTINGS[key];
  if (canonicalCategory && category === canonicalCategory) {
    await db
      .delete(pacsSettingsTable)
      .where(and(eq(pacsSettingsTable.key, key), ne(pacsSettingsTable.category, canonicalCategory)));
  }

  // Premium Report master switch → canonical presentation template (R1.1/R1.2).
  if (key === "premium_layout_enabled" && category === "premium" && oldValue !== newValue) {
    const { writeActiveSelection } = await import("../lib/presentationTemplateStore.js");
    const templateKey = newValue === "true" ? "care-premium" : "care-classic";
    await writeActiveSelection("standard", templateKey, { id: changedBy, name: changedByName });
  }

  res.json(row);
});

// DELETE /api/radiology/pacs-settings/:id
radiologyRouter.delete("/pacs-settings/:id", async (req, res) => {
  const staffReq = req as StaffAuthRequest;
  if (!FULL_ACCESS_ROLES.has(staffReq.staffSession?.role ?? "")) {
    res.status(403).json({ error: "Admin or super-admin access required to delete PACS settings." });
    return;
  }
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  await db.delete(pacsSettingsTable).where(eq(pacsSettingsTable.id, id));
  res.json({ ok: true });
});

// ── DICOM Modalities ───────────────────────────────────────────────────────
// GET /api/radiology/modalities
radiologyRouter.get("/modalities", async (_req, res) => {
  const rows = await db.select().from(dicomModalitiesTable).orderBy(dicomModalitiesTable.machineName);
  res.json(rows);
});

// POST /api/radiology/modalities  (insert or update)
radiologyRouter.post("/modalities", async (req, res) => {
  const b = (req.body ?? {}) as {
    id?: number;
    machineName?: string; modality?: string; aeTitle?: string;
    ipAddress?: string; port?: number; location?: string; manufacturer?: string;
    autoSendEnabled?: boolean; isActive?: boolean;
    queryEnabled?: boolean; retrieveEnabled?: boolean;
    pollingEnabled?: boolean; pollingIntervalSeconds?: number;
    retrieveMethod?: string; preferredTransferSyntax?: string;
    destinationPacs?: string;
    watchFolderPath?: string; cStorePort?: number;
    usbAutoImportEnabled?: boolean; nonDicomImportEnabled?: boolean;
    autoPushToConquest?: boolean; autoCreateWorklist?: boolean; autoNotifyRadiologist?: boolean;
    notes?: string;
  };

  if (b.id) {
    const updates: Partial<typeof dicomModalitiesTable.$inferInsert> = { updatedAt: new Date() };
    if (b.machineName          !== undefined) updates.machineName          = b.machineName;
    if (b.modality             !== undefined) updates.modality             = b.modality;
    if (b.aeTitle              !== undefined) updates.aeTitle              = b.aeTitle;
    if (b.ipAddress            !== undefined) updates.ipAddress            = b.ipAddress;
    if (b.port                 !== undefined) updates.port                 = b.port;
    if (b.location             !== undefined) updates.location             = b.location;
    if (b.manufacturer         !== undefined) updates.manufacturer         = b.manufacturer;
    if (b.autoSendEnabled      !== undefined) updates.autoSendEnabled      = b.autoSendEnabled;
    if (b.isActive             !== undefined) updates.isActive             = b.isActive;
    if (b.queryEnabled         !== undefined) updates.queryEnabled         = b.queryEnabled;
    if (b.retrieveEnabled      !== undefined) updates.retrieveEnabled      = b.retrieveEnabled;
    if (b.pollingEnabled       !== undefined) updates.pollingEnabled       = b.pollingEnabled;
    if (b.pollingIntervalSeconds !== undefined) updates.pollingIntervalSeconds = b.pollingIntervalSeconds;
    if (b.retrieveMethod       !== undefined) updates.retrieveMethod       = b.retrieveMethod;
    if (b.preferredTransferSyntax !== undefined) updates.preferredTransferSyntax = b.preferredTransferSyntax;
    if (b.destinationPacs      !== undefined) updates.destinationPacs      = b.destinationPacs;
    if (b.watchFolderPath      !== undefined) updates.watchFolderPath      = b.watchFolderPath;
    if (b.cStorePort           !== undefined) updates.cStorePort           = b.cStorePort;
    if (b.usbAutoImportEnabled  !== undefined) updates.usbAutoImportEnabled  = b.usbAutoImportEnabled;
    if (b.nonDicomImportEnabled !== undefined) updates.nonDicomImportEnabled = b.nonDicomImportEnabled;
    if (b.autoPushToConquest   !== undefined) updates.autoPushToConquest   = b.autoPushToConquest;
    if (b.autoCreateWorklist   !== undefined) updates.autoCreateWorklist   = b.autoCreateWorklist;
    if (b.autoNotifyRadiologist !== undefined) updates.autoNotifyRadiologist = b.autoNotifyRadiologist;
    if (b.notes                !== undefined) updates.notes                = b.notes;
    const [row] = await db.update(dicomModalitiesTable).set(updates).where(eq(dicomModalitiesTable.id, b.id)).returning();
    res.json(row);
  } else {
    if (!b.machineName?.trim()) { res.status(400).json({ error: "machineName is required" }); return; }
    const [row] = await db.insert(dicomModalitiesTable).values({
      machineName:            b.machineName.trim(),
      modality:               b.modality ?? null,
      aeTitle:                b.aeTitle ?? null,
      ipAddress:              b.ipAddress ?? null,
      port:                   b.port ?? null,
      location:               b.location ?? null,
      manufacturer:           b.manufacturer ?? null,
      autoSendEnabled:        b.autoSendEnabled ?? true,
      isActive:               b.isActive ?? true,
      queryEnabled:           b.queryEnabled ?? true,
      retrieveEnabled:        b.retrieveEnabled ?? true,
      pollingEnabled:         b.pollingEnabled ?? false,
      pollingIntervalSeconds: b.pollingIntervalSeconds ?? 300,
      retrieveMethod:         b.retrieveMethod ?? "C_MOVE",
      preferredTransferSyntax: b.preferredTransferSyntax ?? null,
      destinationPacs:        b.destinationPacs ?? "CONQUEST",
      watchFolderPath:        b.watchFolderPath ?? null,
      cStorePort:             b.cStorePort ?? null,
      usbAutoImportEnabled:   b.usbAutoImportEnabled ?? false,
      nonDicomImportEnabled:  b.nonDicomImportEnabled ?? false,
      autoPushToConquest:     b.autoPushToConquest ?? true,
      autoCreateWorklist:     b.autoCreateWorklist ?? true,
      autoNotifyRadiologist:  b.autoNotifyRadiologist ?? false,
      notes:                  b.notes ?? null,
    }).returning();
    res.status(201).json(row);
  }
});

// POST /api/radiology/modalities/:id/echo-test — upgraded handler lives in
// pacsEnterprise.ts (tries real DICOM C-ECHO via echoscu, TCP fallback).
// This stub is intentionally removed; the new handler is mounted first.

// DELETE /api/radiology/modalities/:id
radiologyRouter.delete("/modalities/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  await db.delete(dicomModalitiesTable).where(eq(dicomModalitiesTable.id, id));
  res.json({ ok: true });
});

// ═════════════════════════════════════════════════════════════════════════════
// Phase 1 — Enterprise Radiology: Priority Rules CRUD
// ═════════════════════════════════════════════════════════════════════════════

// GET /api/radiology/priority-rules
radiologyRouter.get("/priority-rules", async (_req, res) => {
  const rows = await db
    .select()
    .from(radiologyPriorityRulesTable)
    .orderBy(asc(radiologyPriorityRulesTable.priority), asc(radiologyPriorityRulesTable.sortOrder));
  res.json(rows);
});

// POST /api/radiology/priority-rules
radiologyRouter.post("/priority-rules", async (req, res) => {
  const body = req.body as Record<string, unknown>;
  const allowed = [
    "name", "priority", "bodyPartPattern", "studyDescPattern", "modalityList",
    "referringDoctorPattern", "keywords", "locationPattern",
    "sortOrder", "isActive",
  ];
  const values: Record<string, unknown> = {};
  for (const k of allowed) {
    if (body[k] !== undefined) values[k] = body[k];
  }
  const [row] = await db.insert(radiologyPriorityRulesTable).values(values as any).returning();
  res.status(201).json(row);
});

// PATCH /api/radiology/priority-rules/:id
radiologyRouter.patch("/priority-rules/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const body = req.body as Record<string, unknown>;
  const allowed = [
    "name", "priority", "bodyPartPattern", "studyDescPattern", "modalityList",
    "referringDoctorPattern", "keywords", "locationPattern",
    "sortOrder", "isActive",
  ];
  const values: Record<string, unknown> = { updatedAt: new Date() };
  for (const k of allowed) {
    if (body[k] !== undefined) values[k] = body[k];
  }
  const [row] = await db
    .update(radiologyPriorityRulesTable)
    .set(values as any)
    .where(eq(radiologyPriorityRulesTable.id, id))
    .returning();
  if (!row) { res.status(404).json({ error: "Not found" }); return; }
  res.json(row);
});

// DELETE /api/radiology/priority-rules/:id
radiologyRouter.delete("/priority-rules/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  await db.delete(radiologyPriorityRulesTable).where(eq(radiologyPriorityRulesTable.id, id));
  res.json({ ok: true });
});

// ═════════════════════════════════════════════════════════════════════════════
// Phase 1 — Enterprise Radiology: Assignment Rules CRUD
// ═════════════════════════════════════════════════════════════════════════════

// GET /api/radiology/assignment-rules
radiologyRouter.get("/assignment-rules", async (_req, res) => {
  const rows = await db
    .select()
    .from(radiologistAssignmentRulesTable)
    .orderBy(asc(radiologistAssignmentRulesTable.modality), asc(radiologistAssignmentRulesTable.sortOrder));
  res.json(rows);
});

// POST /api/radiology/assignment-rules
radiologyRouter.post("/assignment-rules", async (req, res) => {
  const body = req.body as Record<string, unknown>;
  const allowed = [
    "modality", "bodyPart", "subspecialty", "shiftStart", "shiftEnd",
    "primaryRadiologistId", "backupRadiologistId", "isActive", "sortOrder",
  ];
  const values: Record<string, unknown> = {};
  for (const k of allowed) {
    if (body[k] !== undefined) values[k] = body[k];
  }
  const [row] = await db.insert(radiologistAssignmentRulesTable).values(values as any).returning();
  res.status(201).json(row);
});

// PATCH /api/radiology/assignment-rules/:id
radiologyRouter.patch("/assignment-rules/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const body = req.body as Record<string, unknown>;
  const allowed = [
    "modality", "bodyPart", "subspecialty", "shiftStart", "shiftEnd",
    "primaryRadiologistId", "backupRadiologistId", "isActive", "sortOrder",
  ];
  const values: Record<string, unknown> = { updatedAt: new Date() };
  for (const k of allowed) {
    if (body[k] !== undefined) values[k] = body[k];
  }
  const [row] = await db
    .update(radiologistAssignmentRulesTable)
    .set(values as any)
    .where(eq(radiologistAssignmentRulesTable.id, id))
    .returning();
  if (!row) { res.status(404).json({ error: "Not found" }); return; }
  res.json(row);
});

// DELETE /api/radiology/assignment-rules/:id
radiologyRouter.delete("/assignment-rules/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  await db.delete(radiologistAssignmentRulesTable).where(eq(radiologistAssignmentRulesTable.id, id));
  res.json({ ok: true });
});

// ═════════════════════════════════════════════════════════════════════════════
// Phase 1 — Enterprise Radiology: Radiologist subspecialties & workload
// ═════════════════════════════════════════════════════════════════════════════

// GET /api/radiology/radiologists is served by radiology-worklist-assignments.ts,
// which is mounted first and therefore already won this path.

// GET /api/radiology/radiologists/:id/subspecialties
radiologyRouter.get("/radiologists/:id/subspecialties", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const rows = await db
    .select()
    .from(radiologistSubspecialtiesTable)
    .where(eq(radiologistSubspecialtiesTable.userId, id));
  res.json(rows);
});

// POST /api/radiology/radiologists/:id/subspecialties
radiologyRouter.post("/radiologists/:id/subspecialties", async (req, res) => {
  const userId = Number(req.params.id);
  if (!Number.isFinite(userId)) { res.status(400).json({ error: "Invalid id" }); return; }
  const subspecialty = String(req.body.subspecialty || "").trim();
  if (!subspecialty) { res.status(400).json({ error: "subspecialty required" }); return; }
  const [row] = await db
    .insert(radiologistSubspecialtiesTable)
    .values({ userId, subspecialty })
    .onConflictDoNothing()
    .returning();
  res.status(201).json(row);
});

// DELETE /api/radiology/radiologists/:id/subspecialties/:subId
radiologyRouter.delete("/radiologists/:id/subspecialties/:subId", async (req, res) => {
  const subId = Number(req.params.subId);
  if (!Number.isFinite(subId)) { res.status(400).json({ error: "Invalid subId" }); return; }
  await db.delete(radiologistSubspecialtiesTable).where(eq(radiologistSubspecialtiesTable.id, subId));
  res.json({ ok: true });
});

// ── Phase 2 — Report verification workflow ──

// GET /api/radiology/verifications
radiologyRouter.get("/verifications", async (req, res) => {
  const status = (req.query.status as string) || "";
  const rows = status
    ? await db.select().from(radiologyReportVerificationsTable).where(eq(radiologyReportVerificationsTable.status, status)).orderBy(desc(radiologyReportVerificationsTable.updatedAt)).limit(100)
    : await db.select().from(radiologyReportVerificationsTable).orderBy(desc(radiologyReportVerificationsTable.updatedAt)).limit(100);
  res.json(rows);
});

// POST /api/radiology/studies/:id/prelim
radiologyRouter.post("/studies/:id/prelim", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const body = req.body as { reportText?: string; radiologistId?: number };
  if (!body.reportText || !body.radiologistId) { res.status(400).json({ error: "reportText and radiologistId required" }); return; }
  await createVerificationRecord(id);
  await recordPrelimReport(id, body.radiologistId, body.reportText);
  await recordPrelimCompleted(id);

  // Scan for critical findings in the prelim report
  const findings = scanForCriticalFindings(body.reportText);
  for (const f of findings) {
    f.studyId = id;
    await flagCriticalFinding(f);
  }
  res.json({ ok: true });
});

// POST /api/radiology/studies/:id/peer-review
radiologyRouter.post("/studies/:id/peer-review", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const body = req.body as { reviewerId?: number; notes?: string };
  if (!body.reviewerId) { res.status(400).json({ error: "reviewerId required" }); return; }
  await recordPeerReview(id, body.reviewerId, body.notes);
  res.json({ ok: true });
});

// POST /api/radiology/studies/:id/verify
radiologyRouter.post("/studies/:id/verify", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const body = req.body as { verifierId?: number };
  if (!body.verifierId) { res.status(400).json({ error: "verifierId required" }); return; }
  await verifyReport(id, body.verifierId);
  res.json({ ok: true });
});

// POST /api/radiology/studies/:id/final
radiologyRouter.post("/studies/:id/final", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const sReq = req as StaffAuthRequest;
  const session = sReq.staffSession;
  if (!session) { res.status(401).json({ error: "Unauthorized" }); return; }

  // Verify matching engine status before finalization
  const [worklistRow] = await db
    .select()
    .from(radiologyWorklistTable)
    .where(eq(radiologyWorklistTable.studyId, id))
    .limit(1);

  if (!worklistRow) {
    res.status(400).json({
      error: "mismatch_protection_triggered",
      message: "No DICOM study is linked to this billing order. Please link a study in Match Center first."
    });
    return;
  }

  if (worklistRow.matchScore !== "GREEN" && worklistRow.matchDecision !== "APPROVED") {
    const reason = worklistRow.matchScore === "YELLOW" ? "needs review" : "mismatch / possible wrong study";
    const warnings = worklistRow.matchWarnings ? JSON.parse(worklistRow.matchWarnings) : [];
    res.status(400).json({
      error: "mismatch_protection_triggered",
      message: `Report finalization is blocked. Match score is ${worklistRow.matchScore} (${reason}). Authorized manual approval/override is required in Match Center.`,
      warnings
    });
    return;
  }

  // Verify lock ownership
  const [activeLock] = await db
    .select()
    .from(radiologyStudyLocksTable)
    .where(eq(radiologyStudyLocksTable.studyId, id))
    .limit(1);

  if (activeLock) {
    const now = Date.now();
    const isStale = (now - new Date(activeLock.lastActivityAt).getTime()) > 30 * 60 * 1000;
    if (activeLock.userId !== session.subjectId && !isStale) {
      res.status(409).json({ error: `Cannot finalize report: study is currently locked by ${activeLock.userName}` });
      return;
    }
  }

  const body = req.body as { reportText?: string; radiologistId?: number };
  if (!body.reportText || !body.radiologistId) { res.status(400).json({ error: "reportText and radiologistId required" }); return; }
  await finalizeReport(id, body.radiologistId, body.reportText);
  await recordFinalCompleted(id);

  // Automatically release the lock on finalization
  await db.delete(radiologyStudyLocksTable).where(eq(radiologyStudyLocksTable.studyId, id)).catch(() => undefined);

  // Trigger PACS archival asynchronously (non-blocking)
  import("../lib/pacsArchive.js").then(({ archiveReportToPacs }) => {
    archiveReportToPacs(id);
  }).catch(err => {
    req.log?.error({ err }, "Failed to load pacsArchive helper in finalize");
  });

  res.json({ ok: true });
});

// POST /api/radiology/studies/:id/archive-retry
radiologyRouter.post("/studies/:id/archive-retry", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const { archiveReportToPacs } = await import("../lib/pacsArchive.js");
  const result = await archiveReportToPacs(id);
  res.json(result);
});

// ── Phase 2 — Critical findings ──
//
// Nothing is served from here on purpose. This router is mounted at /radiology
// AFTER pacsEnterprise.ts, so Express gave every GET/POST /critical-findings
// request to that router (over the critical_findings_alerts table) and the
// handlers that used to sit here were unreachable — including the study-scoped
// lookup, which no client could ever reach.
//
// Where each capability actually lives:
//   radiology_critical_findings  → radiologyWorkflow.ts /api/radiology-workflow/critical-alerts
//                                  (zod-validated + requireRad on write, session identity and
//                                   an audit_logs row on acknowledge/notify)
//   critical_findings_alerts     → pacsEnterprise.ts /api/radiology/critical-findings
//                                  (PacsDashboard)
// Writes to radiology_critical_findings from this router survive: the prelim-report
// keyword scan in POST /studies/:id/prelim still calls flagCriticalFinding().
// routeCollisions.test.ts fails if a duplicate is reintroduced on any shared prefix.

// ── Phase 2 — TAT tracking ──

// GET /api/radiology/tat/stats
radiologyRouter.get("/tat/stats", async (req, res) => {
  const days = Math.min(Number(req.query.days || 7), 30);
  const stats = await getTatStats(days);
  res.json(stats);
});

// GET /api/radiology/tat/:studyId
radiologyRouter.get("/tat/:studyId", async (req, res) => {
  const studyId = Number(req.params.studyId);
  if (!Number.isFinite(studyId)) { res.status(400).json({ error: "Invalid studyId" }); return; }
  const row = await getTatForStudy(studyId);
  if (!row) { res.status(404).json({ error: "Not found" }); return; }
  res.json(row);
});

// ── Phase 3 — Structured templates ──

// GET /api/radiology/structured-templates
radiologyRouter.get("/structured-templates", async (req, res) => {
  const modality = (req.query.modality as string) || "";
  const conds = [];
  if (modality) conds.push(eq(radiologyStructuredTemplatesTable.modality, modality));
  const rows = await db
    .select()
    .from(radiologyStructuredTemplatesTable)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(asc(radiologyStructuredTemplatesTable.sortOrder));
  res.json(rows);
});

// POST /api/radiology/structured-templates
radiologyRouter.post("/structured-templates", async (req, res) => {
  const body = req.body as Record<string, unknown>;
  const allowed = ["name", "modality", "bodyPart", "description", "template", "isActive", "sortOrder"];
  const values: Record<string, unknown> = {};
  for (const k of allowed) if (body[k] !== undefined) values[k] = body[k];
  const [row] = await db.insert(radiologyStructuredTemplatesTable).values(values as any).returning();
  res.status(201).json(row);
});

// PATCH /api/radiology/structured-templates/:id
radiologyRouter.patch("/structured-templates/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const body = req.body as Record<string, unknown>;
  const allowed = ["name", "modality", "bodyPart", "description", "template", "isActive", "sortOrder"];
  const values: Record<string, unknown> = { updatedAt: new Date() };
  for (const k of allowed) if (body[k] !== undefined) values[k] = body[k];
  const [row] = await db.update(radiologyStructuredTemplatesTable).set(values as any).where(eq(radiologyStructuredTemplatesTable.id, id)).returning();
  if (!row) { res.status(404).json({ error: "Not found" }); return; }
  res.json(row);
});

// DELETE /api/radiology/structured-templates/:id
radiologyRouter.delete("/structured-templates/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  await db.delete(radiologyStructuredTemplatesTable).where(eq(radiologyStructuredTemplatesTable.id, id));
  res.json({ ok: true });
});

// ── Phase 3 — AI enhancement ──

// POST /api/radiology/studies/:id/ai-enhance
// LEGACY / DEPRECATED — superseded by the Report Composer, and this generator
// has no clinical grounding (its prompt carried no observations). It now fails
// closed instead of storing invented findings, measurements or a canned
// impression, so an unparsable model answer is a 502 rather than a 200 with an
// `error` key inside the body.
radiologyRouter.post("/studies/:id/ai-enhance", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const result = await generateAiEnhancement(id);
  if (!result) {
    res.status(502).json({
      error: "legacy_ai_enhance_unparsable_output",
      message:
        "The legacy AI enhancer did not return usable text, so nothing was stored. Use the Reporting Workspace's AI Draft Report instead, which is checked against your observations.",
    });
    return;
  }
  res.json(result);
});

// GET /api/radiology/studies/:id/ai-enhance
radiologyRouter.get("/studies/:id/ai-enhance", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const row = await getAiEnhancement(id);
  if (!row) { res.status(404).json({ error: "No enhancement found" }); return; }
  res.json(row);
});

// POST /api/radiology/ai-enhancements/:id/accept
radiologyRouter.post("/ai-enhancements/:id/accept", async (req, res) => {
  const id = Number(req.params.id);
  const reviewerId = Number(req.body.reviewerId || 0);
  if (!Number.isFinite(id) || !Number.isFinite(reviewerId)) { res.status(400).json({ error: "Invalid id or reviewerId" }); return; }
  await acceptAiEnhancement(id, reviewerId);
  res.json({ ok: true });
});

// POST /api/radiology/ai-enhancements/:id/reject
radiologyRouter.post("/ai-enhancements/:id/reject", async (req, res) => {
  const id = Number(req.params.id);
  const reviewerId = Number(req.body.reviewerId || 0);
  if (!Number.isFinite(id) || !Number.isFinite(reviewerId)) { res.status(400).json({ error: "Invalid id or reviewerId" }); return; }
  await rejectAiEnhancement(id, reviewerId);
  res.json({ ok: true });
});

// ── Phase 3 — DICOM measurements ──

// GET /api/radiology/studies/:id/measurements
radiologyRouter.get("/studies/:id/measurements", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const rows = await db.select().from(radiologyDicomMeasurementsTable).where(eq(radiologyDicomMeasurementsTable.studyId, id));
  res.json(rows);
});

// POST /api/radiology/studies/:id/measurements
radiologyRouter.post("/studies/:id/measurements", async (req, res) => {
  const studyId = Number(req.params.id);
  if (!Number.isFinite(studyId)) { res.status(400).json({ error: "Invalid id" }); return; }
  const body = req.body as Record<string, unknown>;
  const allowed = ["measurementType", "value", "unit", "referenceRange", "dicomTag", "notes"];
  const values: Record<string, unknown> = { studyId };
  for (const k of allowed) if (body[k] !== undefined) values[k] = body[k];
  const [row] = await db.insert(radiologyDicomMeasurementsTable).values(values as any).returning();
  res.status(201).json(row);
});

// ── Phase 4 — Multi-site / Teleradiology ──

// GET /api/radiology/sites
radiologyRouter.get("/sites", async (_req, res) => {
  const rows = await getSites();
  res.json(rows);
});

// POST /api/radiology/sites
radiologyRouter.post("/sites", async (req, res) => {
  const body = req.body as Record<string, unknown>;
  const allowed = ["name", "code", "pacsUrl", "aeTitle", "modalityList", "isActive", "timezoneOffset"];
  const values: Record<string, unknown> = {};
  for (const k of allowed) if (body[k] !== undefined) values[k] = body[k];
  const [row] = await db.insert(teleradiologySitesTable).values(values as any).returning();
  res.status(201).json(row);
});

// GET /api/radiology/multi-site-worklist
radiologyRouter.get("/multi-site-worklist", async (req, res) => {
  const siteId = Number(req.query.siteId || 0) || undefined;
  const rows = await getMultiSiteWorklist(siteId);
  res.json(rows);
});

// POST /api/radiology/studies/:id/sync-site
radiologyRouter.post("/studies/:id/sync-site", async (req, res) => {
  const studyId = Number(req.params.id);
  const siteId = Number(req.body.siteId || 0);
  const externalAccession = String(req.body.externalAccession || "").trim() || undefined;
  if (!Number.isFinite(studyId) || !Number.isFinite(siteId)) { res.status(400).json({ error: "Invalid studyId or siteId" }); return; }
  await syncStudyToSite(studyId, siteId, externalAccession);
  res.json({ ok: true });
});

// POST /api/radiology/studies/:id/route-decision
radiologyRouter.post("/studies/:id/route-decision", async (req, res) => {
  const studyId = Number(req.params.id);
  if (!Number.isFinite(studyId)) { res.status(400).json({ error: "Invalid id" }); return; }
  const [study] = await db.select().from(radiologyStudiesTable).where(eq(radiologyStudiesTable.id, studyId));
  if (!study) { res.status(404).json({ error: "Study not found" }); return; }
  const result = await decideRouting(study.studyInstanceUid ?? studyId.toString(), study.modality, study.priority, study.scheduledStationAETitle ?? undefined);
  res.json(result);
});

// GET /api/radiology/routing-stats
radiologyRouter.get("/routing-stats", async (req, res) => {
  const hours = Math.min(Number(req.query.hours || 24), 168);
  const stats = await getRoutingStats(hours);
  res.json(stats);
});

// ── Study Locking & Concurrent Reporting Protection ──

// GET /api/radiology/locks — get all active locks (admin view)
radiologyRouter.get("/locks", async (req: StaffAuthRequest, res) => {
  try {
    const locks = await db.select().from(radiologyStudyLocksTable);
    const now = Date.now();
    const formatted = locks.map(l => {
      const isStale = (now - new Date(l.lastActivityAt).getTime()) > 30 * 60 * 1000;
      return { ...l, isStale };
    });
    res.json(formatted);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/radiology/studies/:id/lock — check lock status
radiologyRouter.get("/studies/:id/lock", async (req: StaffAuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid study ID" }); return; }

    const [lock] = await db
      .select()
      .from(radiologyStudyLocksTable)
      .where(eq(radiologyStudyLocksTable.studyId, id))
      .limit(1);

    if (!lock) {
      res.json({ locked: false });
      return;
    }

    const now = Date.now();
    const isStale = (now - new Date(lock.lastActivityAt).getTime()) > 30 * 60 * 1000;
    const isMine = lock.userId === req.staffSession?.subjectId;

    res.json({
      locked: !isStale || isMine,
      lock: {
        userId: lock.userId,
        userName: lock.userName,
        lockTime: lock.lockTime,
        lastActivityAt: lock.lastActivityAt,
        workstation: lock.workstation,
        isStale,
        isMine,
      }
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/radiology/studies/:id/lock — acquire or heartbeat lock
radiologyRouter.post("/studies/:id/lock", async (req: StaffAuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid study ID" }); return; }
    const session = req.staffSession;
    if (!session) { res.status(401).json({ error: "Staff session required" }); return; }

    const { workstation, force } = req.body as { workstation?: string; force?: boolean };

    // Fetch study metadata
    const [study] = await db
      .select({
        accessionNumber: radiologyStudiesTable.accessionNumber,
        studyInstanceUid: radiologyStudiesTable.studyInstanceUid,
      })
      .from(radiologyStudiesTable)
      .where(eq(radiologyStudiesTable.id, id))
      .limit(1);

    if (!study) { res.status(404).json({ error: "Study not found" }); return; }

    const [existing] = await db
      .select()
      .from(radiologyStudyLocksTable)
      .where(eq(radiologyStudyLocksTable.studyId, id))
      .limit(1);

    const now = Date.now();
    const isStale = existing ? (now - new Date(existing.lastActivityAt).getTime()) > 30 * 60 * 1000 : false;
    const isMine = existing ? existing.userId === session.subjectId : false;
    const isAdmin = session.role === "admin" || session.role === "super_admin";

    const acquireLock = async (actionType: "LOCK_ACQUIRED" | "LOCK_OVERRIDDEN" | "LOCK_RECLAIMED") => {
      if (existing) {
        await db.delete(radiologyStudyLocksTable).where(eq(radiologyStudyLocksTable.studyId, id));
      }
      const [newLock] = await db
        .insert(radiologyStudyLocksTable)
        .values({
          studyId: id,
          studyInstanceUid: study.studyInstanceUid || "",
          userId: session.subjectId,
          userName: session.subjectName,
          workstation: workstation || null,
        })
        .returning();

      await db.insert(radiologyAuditLogTable).values({
        accessionNumber: study.accessionNumber,
        action: actionType,
        actor: session.subjectName,
        details: JSON.stringify({
          userId: session.subjectId,
          userName: session.subjectName,
          workstation: workstation || null,
          previousLock: existing ? { userId: existing.userId, userName: existing.userName } : null,
        }),
      }).catch(() => undefined);

      return newLock;
    };

    if (!existing) {
      const lock = await acquireLock("LOCK_ACQUIRED");
      res.json({ success: true, lock });
    } else if (isMine) {
      const [updated] = await db
        .update(radiologyStudyLocksTable)
        .set({ lastActivityAt: new Date() })
        .where(eq(radiologyStudyLocksTable.studyId, id))
        .returning();
      res.json({ success: true, lock: updated });
    } else if (isStale) {
      const lock = await acquireLock("LOCK_RECLAIMED");
      res.json({ success: true, lock });
    } else if (force && isAdmin) {
      const lock = await acquireLock("LOCK_OVERRIDDEN");
      res.json({ success: true, lock });
    } else {
      res.status(409).json({
        success: false,
        error: `Study is currently locked by ${existing.userName}`,
        lock: {
          userId: existing.userId,
          userName: existing.userName,
          lockTime: existing.lockTime,
          lastActivityAt: existing.lastActivityAt,
          workstation: existing.workstation,
          isStale: false,
          isMine: false,
        }
      });
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/radiology/studies/:id/lock — release lock
radiologyRouter.delete("/studies/:id/lock", async (req: StaffAuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid study ID" }); return; }
    const session = req.staffSession;
    if (!session) { res.status(401).json({ error: "Staff session required" }); return; }

    const [existing] = await db
      .select()
      .from(radiologyStudyLocksTable)
      .where(eq(radiologyStudyLocksTable.studyId, id))
      .limit(1);

    if (!existing) {
      res.json({ success: true, message: "No active lock found" });
      return;
    }

    const isMine = existing.userId === session.subjectId;
    const isAdmin = session.role === "admin" || session.role === "super_admin";

    if (!isMine && !isAdmin) {
      res.status(403).json({ error: "Only the lock owner or an admin can release this lock" });
      return;
    }

    await db.delete(radiologyStudyLocksTable).where(eq(radiologyStudyLocksTable.studyId, id));

    const [study] = await db
      .select({ accessionNumber: radiologyStudiesTable.accessionNumber })
      .from(radiologyStudiesTable)
      .where(eq(radiologyStudiesTable.id, id))
      .limit(1);

    await db.insert(radiologyAuditLogTable).values({
      accessionNumber: study?.accessionNumber || "",
      action: "LOCK_RELEASED",
      actor: session.subjectName,
      details: JSON.stringify({
        releasedBy: session.subjectName,
        releasedById: session.subjectId,
        lockOwner: existing.userName,
        lockOwnerId: existing.userId,
        isAdminOverride: !isMine && isAdmin,
      }),
    }).catch(() => undefined);

    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/radiology/chocolate-findings — retrieve configurable tiles
radiologyRouter.get("/chocolate-findings", async (req, res) => {
  try {
    const modality = req.query.modality ? String(req.query.modality) : undefined;
    const bodyPart = req.query.bodyPart ? String(req.query.bodyPart) : undefined;

    const conds = [];
    if (modality) {
      conds.push(eq(radiologyChocolateFindingsTable.modality, modality));
    }
    if (bodyPart) {
      conds.push(eq(radiologyChocolateFindingsTable.bodyPart, bodyPart));
    }

    const rows = await db
      .select()
      .from(radiologyChocolateFindingsTable)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(asc(radiologyChocolateFindingsTable.sortOrder), asc(radiologyChocolateFindingsTable.shortName));

    res.json(rows);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/radiology/chocolate-findings — add a new finding tile
radiologyRouter.post("/chocolate-findings", async (req: StaffAuthRequest, res) => {
  try {
    const body = req.body as Record<string, unknown>;
    const allowed = [
      "modality", "bodyPart", "groupName", "shortName", "findingText", "impressionText", "isCritical", "sortOrder",
      "clientKey", "anatomicalSection", "conflictGroup", "baselineReplaces", "supportsLaterality", "sectionsOwned",
    ];
    const values: Record<string, unknown> = {};
    for (const k of allowed) {
      if (body[k] !== undefined) values[k] = body[k];
    }
    const [row] = await db.insert(radiologyChocolateFindingsTable).values(values as any).returning();
    res.status(201).json(row);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/radiology/chocolate-findings/:id — edit a finding tile
radiologyRouter.patch("/chocolate-findings/:id", async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
    const body = req.body as Record<string, unknown>;
    const allowed = [
      "modality", "bodyPart", "groupName", "shortName", "findingText", "impressionText", "isCritical", "sortOrder",
      "clientKey", "anatomicalSection", "conflictGroup", "baselineReplaces", "supportsLaterality", "sectionsOwned",
    ];
    const values: Record<string, unknown> = {};
    for (const k of allowed) {
      if (body[k] !== undefined) values[k] = body[k];
    }
    const [row] = await db
      .update(radiologyChocolateFindingsTable)
      .set(values as any)
      .where(eq(radiologyChocolateFindingsTable.id, id))
      .returning();
    if (!row) { res.status(404).json({ error: "Not found" }); return; }
    res.json(row);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/radiology/chocolate-findings/:id — delete finding tile
radiologyRouter.delete("/chocolate-findings/:id", async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
    await db.delete(radiologyChocolateFindingsTable).where(eq(radiologyChocolateFindingsTable.id, id));
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/radiology/user-findings-preferences
radiologyRouter.get("/user-findings-preferences", async (req: StaffAuthRequest, res) => {
  try {
    const session = req.staffSession;
    if (!session) { res.status(401).json({ error: "Unauthorized" }); return; }

    let [pref] = await db
      .select()
      .from(radiologyUserFindingsPreferencesTable)
      .where(eq(radiologyUserFindingsPreferencesTable.userId, session.subjectId))
      .limit(1);

    if (!pref) {
      [pref] = await db
        .insert(radiologyUserFindingsPreferencesTable)
        .values({ userId: session.subjectId })
        .returning();
    }

    res.json(pref);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/radiology/user-findings-preferences
radiologyRouter.post("/user-findings-preferences", async (req: StaffAuthRequest, res) => {
  try {
    const session = req.staffSession;
    if (!session) { res.status(401).json({ error: "Unauthorized" }); return; }

    const { favoriteFindingIds, customFindingsJson } = req.body as { favoriteFindingIds?: string; customFindingsJson?: string };
    const values: Record<string, unknown> = {};
    if (favoriteFindingIds !== undefined) values.favoriteFindingIds = favoriteFindingIds;
    if (customFindingsJson !== undefined) values.customFindingsJson = customFindingsJson;

    const [updated] = await db
      .update(radiologyUserFindingsPreferencesTable)
      .set(values as any)
      .where(eq(radiologyUserFindingsPreferencesTable.userId, session.subjectId))
      .returning();

    res.json(updated);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/radiology/user-report-preferences
radiologyRouter.get("/user-report-preferences", async (req: StaffAuthRequest, res) => {
  try {
    const session = req.staffSession;
    if (!session) { res.status(401).json({ error: "Unauthorized" }); return; }

    let [pref] = await db
      .select()
      .from(radiologyUserReportPreferencesTable)
      .where(eq(radiologyUserReportPreferencesTable.userId, session.subjectId))
      .limit(1);

    if (!pref) {
      [pref] = await db
        .insert(radiologyUserReportPreferencesTable)
        .values({ userId: session.subjectId })
        .returning();
    }

    res.json(pref);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/radiology/user-report-preferences
radiologyRouter.post("/user-report-preferences", async (req: StaffAuthRequest, res) => {
  try {
    const session = req.staffSession;
    if (!session) { res.status(401).json({ error: "Unauthorized" }); return; }

    const body = req.body as Record<string, unknown>;
    const allowed = ["favoriteFindings", "favoriteImpressions", "favoriteTemplates", "personalMacros"];
    const values: Record<string, unknown> = {};
    for (const k of allowed) {
      if (body[k] !== undefined) values[k] = body[k];
    }

    const [updated] = await db
      .update(radiologyUserReportPreferencesTable)
      .set(values as any)
      .where(eq(radiologyUserReportPreferencesTable.userId, session.subjectId))
      .returning();

    res.json(updated);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/radiology/user-item-usage — retrieve analytics and recent items
radiologyRouter.get("/user-item-usage", async (req: StaffAuthRequest, res) => {
  try {
    const session = req.staffSession;
    if (!session) { res.status(401).json({ error: "Unauthorized" }); return; }

    const logs = await db
      .select()
      .from(radiologyUserItemUsageLogsTable)
      .where(eq(radiologyUserItemUsageLogsTable.userId, session.subjectId))
      .orderBy(desc(radiologyUserItemUsageLogsTable.usedAt))
      .limit(100);

    res.json(logs);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/radiology/user-item-usage — log usage event
radiologyRouter.post("/user-item-usage", async (req: StaffAuthRequest, res) => {
  try {
    const session = req.staffSession;
    if (!session) { res.status(401).json({ error: "Unauthorized" }); return; }

    const { itemType, itemId, itemLabel } = req.body as { itemType: string; itemId: string; itemLabel: string };
    if (!itemType || !itemId || !itemLabel) {
      res.status(400).json({ error: "itemType, itemId, itemLabel required" });
      return;
    }

    const [log] = await db
      .insert(radiologyUserItemUsageLogsTable)
      .values({
        userId: session.subjectId,
        itemType,
        itemId,
        itemLabel,
      })
      .returning();

    res.json(log);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ── Anti-Forgery DICOM & Billing Matching Endpoints ──

// GET /api/radiology/pacs-worklist/:id/matching-candidates — find billed studies matching PACS modality/names
radiologyRouter.get("/pacs-worklist/:id/matching-candidates", async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) {
      res.status(400).json({ error: "Invalid ID" });
      return;
    }

    const [worklistItem] = await db
      .select()
      .from(radiologyWorklistTable)
      .where(eq(radiologyWorklistTable.id, id))
      .limit(1);

    if (!worklistItem) {
      res.status(404).json({ error: "Worklist item not found" });
      return;
    }

    const dicomInput = {
      patientName: worklistItem.patientName,
      dicomPatientId: worklistItem.dicomPatientId,
      age: worklistItem.age,
      sex: worklistItem.sex,
      modality: worklistItem.modality,
      studyDescription: worklistItem.studyDescription,
      accessionNumber: worklistItem.accessionNumber ?? "",
      studyDate: worklistItem.studyDate,
      studyTime: null,
      studyInstanceUID: worklistItem.studyInstanceUID,
      referringDoctor: worklistItem.referringDoctor,
    };

    const studyCols = {
      id: radiologyStudiesTable.id,
      accessionNumber: radiologyStudiesTable.accessionNumber,
      status: radiologyStudiesTable.status,
      modality: radiologyStudiesTable.modality,
      studyDescription: radiologyStudiesTable.studyDescription,
      studyDate: radiologyStudiesTable.studyDate,
      patientId: radiologyStudiesTable.patientId,
      referringDoctor: radiologyStudiesTable.referringDoctor,
      patientName: sql`concat(${patientsTable.firstName}, ' ', ${patientsTable.lastName})`,
      patientUHID: patientsTable.patientId,
      age: sql`concat(${patientsTable.ageValue}, ' ', ${patientsTable.ageUnit})`,
      sex: patientsTable.gender,
      testName: testsTable.name,
      testCode: testsTable.code,
      billNumber: billsTable.billNumber,
      billCreatedAt: billsTable.createdAt,
    };

    // Date-window pool (name±referral suggestions) + recent pool (manual search).
    const window = studyDateSearchWindow(
      worklistItem.studyDate,
      NAME_REFERRAL_SUGGEST_DAY_RADIUS,
    );
    const byDate = window
      ? await db
          .select(studyCols)
          .from(radiologyStudiesTable)
          .innerJoin(patientsTable, eq(patientsTable.id, radiologyStudiesTable.patientId))
          .innerJoin(testsTable, eq(testsTable.id, radiologyStudiesTable.testId))
          .leftJoin(billsTable, eq(billsTable.id, radiologyStudiesTable.billId))
          .where(
            and(
              gte(radiologyStudiesTable.studyDate, window.from),
              lte(radiologyStudiesTable.studyDate, window.to),
            ),
          )
          .orderBy(desc(radiologyStudiesTable.createdAt))
          .limit(300)
      : [];

    const recent = await db
      .select(studyCols)
      .from(radiologyStudiesTable)
      .innerJoin(patientsTable, eq(patientsTable.id, radiologyStudiesTable.patientId))
      .innerJoin(testsTable, eq(testsTable.id, radiologyStudiesTable.testId))
      .leftJoin(billsTable, eq(billsTable.id, radiologyStudiesTable.billId))
      .orderBy(desc(radiologyStudiesTable.createdAt))
      .limit(150);

    const byId = new Map<number, (typeof recent)[number]>();
    for (const s of [...byDate, ...recent]) byId.set(s.id, s);
    const studies = [...byId.values()];

    const ranked = studies.map((s) => {
      const billInput = {
        id: s.id,
        patientId: s.patientId,
        patientName: String(s.patientName || ""),
        patientUHID: s.patientUHID as string | null,
        age: String(s.age || ""),
        sex: s.sex as string | null,
        testName: s.testName,
        testCode: s.testCode,
        modality: s.modality,
        accessionNumber: s.accessionNumber,
        billNumber: s.billNumber as string | null,
        studyDate: s.studyDate,
        referringDoctor: s.referringDoctor as string | null,
        billCreatedAt: s.billCreatedAt,
      };
      const rank = rankBillCandidate(dicomInput, billInput, {
        arrivedAt: worklistItem.createdAt,
      });
      return {
        study: {
          ...s,
          patientName: billInput.patientName,
          age: billInput.age,
          referringDoctor: billInput.referringDoctor,
        },
        matchScore: rank.score,
        matchPoints: rank.points,
        matchReasons: rank.reasons,
        matchWarnings: rank.warnings,
        nameSimilarity: rank.nameSimilarity,
        referringDoctorSimilarity: rank.referringDoctorSimilarity,
        lane: rank.lane,
        suggestable: rank.suggestable,
        autoLinkEligible: rank.autoLinkEligible,
        billCreatedAt: rank.billCreatedAt,
        minutesFromArrival: rank.minutesFromArrival,
        examRegionMatch: rank.examRegionMatch,
        nonExamBillLine: rank.nonExamBillLine,
      };
    });

    ranked.sort((a, b) => {
      // Prefer name±referral suggestions when the intake row is still unlinked.
      if (!worklistItem.studyId) {
        const as = a.suggestable && a.lane === "name_referral" ? 1 : 0;
        const bs = b.suggestable && b.lane === "name_referral" ? 1 : 0;
        if (bs !== as) return bs - as;
      }
      // A booked add-on line reads below every examination, so the primary entry
      // is what the operator sees first. The same rule decides the auto-link pool
      // (lib/pacs/nonExamBillLines.ts): one film, two 90/GREEN lines, and the
      // screen and the matcher must not disagree about which one is the study.
      // Ordering only — the add-on stays listed, and linkable.
      if (a.nonExamBillLine !== b.nonExamBillLine) return a.nonExamBillLine ? 1 : -1;
      if (b.matchPoints !== a.matchPoints) return b.matchPoints - a.matchPoints;
      return arrivalProximityTiebreak(a, b);
    });

    const suggestionRanks = pickNameReferralSuggestions(
      ranked.map((c) => ({
        studyId: c.study.id,
        points: c.matchPoints,
        score: c.matchScore,
        reasons: c.matchReasons,
        warnings: c.matchWarnings,
        nameSimilarity: c.nameSimilarity,
        referringDoctorSimilarity: c.referringDoctorSimilarity,
        lane: c.lane,
        suggestable: c.suggestable,
        autoLinkEligible: c.autoLinkEligible,
        billCreatedAt: c.billCreatedAt,
        minutesFromArrival: c.minutesFromArrival,
        examRegionMatch: c.examRegionMatch,
        nonExamBillLine: c.nonExamBillLine,
      })),
      5,
    );
    const suggestionIds = new Set(suggestionRanks.map((s) => s.studyId));
    const suggestions = ranked.filter((c) => suggestionIds.has(c.study.id));

    res.json({
      success: true,
      candidates: ranked,
      suggestions,
      lanes: {
        idKeys: "Accession / UHID / PatientID",
        nameReferral: "Patient name ± referring doctor (no-MWL)",
      },
    });
  } catch (err: any) {
    logger.error({ err }, "Error in matching-candidates");
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/radiology/frequent-referring-doctors
 * Top referring-doctor names from recent worklist rows — the short list
 * radiologists need as one-tap chips in Reporting Workspace.
 */
radiologyRouter.get("/frequent-referring-doctors", async (req, res) => {
  try {
    const limitRaw = Number(req.query.limit);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 24) : 12;
    const rows = await db.execute<{ name: string; count: string }>(sql`
      SELECT trim(referring_doctor) AS name, COUNT(*)::text AS count
        FROM radiology_worklist
       WHERE referring_doctor IS NOT NULL
         AND trim(referring_doctor) <> ''
         AND created_at >= NOW() - INTERVAL '120 days'
       GROUP BY trim(referring_doctor)
       ORDER BY COUNT(*) DESC, trim(referring_doctor) ASC
       LIMIT ${limit}
    `);
    const list = ((rows as unknown as { rows?: Array<{ name: string; count: string }> }).rows
      ?? (rows as unknown as Array<{ name: string; count: string }>))
      .map((r) => ({ name: r.name, count: Number(r.count) || 0 }))
      .filter((r) => r.name);
    res.json({ doctors: list });
  } catch (err: any) {
    logger.error({ err }, "frequent-referring-doctors failed");
    res.status(500).json({ error: err.message });
  }
});

/**
 * PATCH /api/radiology/pacs-worklist/:id/referring-doctor
 * One-tap referring-doctor fix from Reporting Workspace. Updates the worklist
 * row and the linked radiology_studies row when present (report header + MWL).
 */
radiologyRouter.patch("/pacs-worklist/:id/referring-doctor", async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id) || id <= 0) {
      res.status(400).json({ error: "Invalid worklist id" });
      return;
    }
    const raw = (req.body as { referringDoctor?: unknown } | undefined)?.referringDoctor;
    if (typeof raw !== "string") {
      res.status(400).json({ error: "referringDoctor string required (empty clears)" });
      return;
    }
    const referringDoctor = raw.trim() || null;

    const [worklistItem] = await db
      .select({
        id: radiologyWorklistTable.id,
        studyId: radiologyWorklistTable.studyId,
        accessionNumber: radiologyWorklistTable.accessionNumber,
        referringDoctor: radiologyWorklistTable.referringDoctor,
      })
      .from(radiologyWorklistTable)
      .where(eq(radiologyWorklistTable.id, id))
      .limit(1);

    if (!worklistItem) {
      res.status(404).json({ error: "Worklist item not found" });
      return;
    }

    await db
      .update(radiologyWorklistTable)
      .set({ referringDoctor, updatedAt: new Date() })
      .where(eq(radiologyWorklistTable.id, id));

    if (worklistItem.studyId) {
      await db
        .update(radiologyStudiesTable)
        .set({ referringDoctor, updatedAt: new Date() })
        .where(eq(radiologyStudiesTable.id, worklistItem.studyId));
    }

    // The row the modality worklist is actually built from. `republishWorklistFor
    // Accession` below selects `radiology_scheduled_procedures` by accession and
    // hands that row to the writer, so until now this PATCH corrected the two rows
    // the ERP reads and re-issued the `.wl` with the referrer the radiologist had
    // just replaced — the one surface that shows the wrong name to the technologist
    // while the screen said "Referring doctor set". `referringDoctorId` follows the
    // publisher's own convention for a typed name (see `resolveReferringDoctor`).
    const accession = (worklistItem.accessionNumber ?? "").trim();
    if (accession) {
      await db
        .update(radiologyScheduledProceduresTable)
        .set({ referringDoctor, referringDoctorId: null, updatedAt: new Date() })
        .where(eq(radiologyScheduledProceduresTable.accessionNumber, accession));
    }

    await db.insert(radiologyAuditLogTable).values({
      worklistId: id,
      accessionNumber: worklistItem.accessionNumber,
      action: "REFERRING_DOCTOR_SET",
      actor: (req as StaffAuthRequest).staffSession?.subjectName || "staff",
      details: JSON.stringify({
        from: worklistItem.referringDoctor,
        to: referringDoctor,
      }),
    });

    // The modality already fetched this patient's worklist item, with the old
    // referrer or none. Rewrite it so a correction made before the scan is the
    // name the sonographer actually sees.
    const mwlRepublish = await republishWorklistForAccession(worklistItem.accessionNumber);

    res.json({ ok: true, referringDoctor, mwl: mwlRepublish });
  } catch (err: any) {
    logger.error({ err }, "Error setting referring doctor");
    res.status(500).json({ error: err.message });
  }
});

// POST /api/radiology/pacs-worklist/:id/auto-link-billed-study — link worklist to billed radiology_studies when patient is billed but study_id is null
radiologyRouter.post("/pacs-worklist/:id/auto-link-billed-study", async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) {
      res.status(400).json({ error: "Invalid ID" });
      return;
    }
    const { autoLinkBilledStudyForWorklist } = await import("../lib/pacs/worklistBillingLink");
    const actor = (req as { staffSession?: { subjectName?: string } }).staffSession?.subjectName || "staff";
    const result = await autoLinkBilledStudyForWorklist(id, actor);
    if (result.linked && result.studyId) {
      const { runMatchingEngineForWorklist } = await import("./internal-radiology");
      try { await runMatchingEngineForWorklist(id); } catch { /* non-blocking */ }
    }
    res.json({ success: result.linked, ...result });
  } catch (err: unknown) {
    logger.error({ err }, "Error in auto-link-billed-study");
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /api/radiology/pacs-worklist/:id/link-study — manually bind a studyId to worklist row
radiologyRouter.post("/pacs-worklist/:id/link-study", async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { studyId, overrideReason } = req.body;
    if (isNaN(id) || !studyId) {
      res.status(400).json({ error: "Invalid parameters" });
      return;
    }

    const [worklistItem] = await db
      .select()
      .from(radiologyWorklistTable)
      .where(eq(radiologyWorklistTable.id, id))
      .limit(1);

    if (!worklistItem) {
      res.status(404).json({ error: "Worklist item not found" });
      return;
    }

    const [study] = await db
      .select()
      .from(radiologyStudiesTable)
      .where(eq(radiologyStudiesTable.id, studyId))
      .limit(1);

    if (!study) {
      res.status(404).json({ error: "Study not found" });
      return;
    }

    // PR #1170 — the manual link's identity gate. This door used to bind ANY
    // studyId and copy the study's patient onto the worklist row with no
    // check at all (the auto-link path refuses cross-patient writes under an
    // APPROVED decision; match-decision requires a reason — this door had
    // nothing). The gate refuses a provable cross-patient link unless the
    // request carries a real overrideReason — the owner-mandated authorized
    // path for the legitimate patient-correction workflow (a row registered
    // under the wrong patient, corrected by linking the study that carries
    // the right one). Both patient ids are read from server rows, never from
    // the request body.
    const { evaluateLinkStudyPatientGate } = await import("../lib/pacs/linkStudyPatientGate");
    const patientGate = evaluateLinkStudyPatientGate({
      worklistPatientId: worklistItem.patientId ?? null,
      studyPatientId: study.patientId ?? null,
      overrideReason,
    });
    if (patientGate.decision === "refuse") {
      res.status(409).json({ error: patientGate.message, code: patientGate.code });
      return;
    }

    const oldLinkedStudyId = worklistItem.studyId;

    await db
      .update(radiologyWorklistTable)
      .set({
        studyId,
        patientId: study.patientId,
        updatedAt: new Date(),
      })
      .where(eq(radiologyWorklistTable.id, id));

    const updates: Partial<typeof radiologyStudiesTable.$inferInsert> = {
      updatedAt: new Date(),
      status: "acquired",
      acquiredAt: new Date(),
    };
    if (worklistItem.studyInstanceUID && !study.studyInstanceUid) {
      updates.studyInstanceUid = worklistItem.studyInstanceUID;
    }
    await db
      .update(radiologyStudiesTable)
      .set(updates)
      .where(eq(radiologyStudiesTable.id, studyId));

    await db.insert(radiologyAuditLogTable).values({
      worklistId: id,
      accessionNumber: worklistItem.accessionNumber,
      // PR #1170 — a link that crossed (or could not disprove) a patient
      // boundary under an explicit reason gets its own action string, so the
      // audit trail answers "who moved this study to another patient, and
      // why" without reading every MANUAL_LINK row's details. The reason and
      // the from/to patient ids ride along; the patient master is untouched.
      action: patientGate.overridden ? "MANUAL_LINK_OVERRIDE" : "MANUAL_LINK",
      actor: (req as any).staffSession?.subjectName || "staff",
      details: JSON.stringify({
        studyId,
        accessionNumber: study.accessionNumber,
        oldLinkedStudyId,
        ...(patientGate.overridden
          ? {
              overrideReason: patientGate.overrideReason,
              patientFrom: worklistItem.patientId ?? null,
              patientTo: study.patientId ?? null,
            }
          : {}),
      }),
    });

    await runMatchingEngineForWorklist(id);
    res.json({ success: true });
  } catch (err: any) {
    logger.error({ err }, "Error in link-study");
    res.status(500).json({ error: err.message });
  }
});

// ── Attach a patient to an arrival that has no billed study ────────────────
//
// WHY A SECOND DOOR BESIDE link-study. `link-study` can only copy a patient that
// already exists on a billed `radiology_studies` row, so it answers "this film
// belongs to that order". An arrival whose DICOM PatientID resolves to nothing
// AND was never booked has no order to point at, and `bindRadiologyReportIdentity`
// refuses it at finalize with 409 PATIENT_UNMATCHED forever. These two routes
// answer the other question — "this film belongs to that PERSON" — from the
// demographics the modality already sent us, and let the reporting radiologist
// press it without leaving the workspace.
//
// The decision rules live in `lib/pacs/patientAttach.ts` (pure, unit-tested);
// the SQL here only fetches rows and writes one column.

radiologyRouter.get("/pacs-worklist/:id/patient-candidates", async (req: StaffAuthRequest, res) => {
  try {
    const id = parseInt(String(req.params.id), 10);
    if (isNaN(id)) {
      res.status(400).json({ error: "Invalid parameters" });
      return;
    }
    if (!req.staffSession) {
      res.status(401).json({ error: "Staff session required" });
      return;
    }
    if (!canAttachPatient(req.staffSession.role)) {
      res.status(403).json({ error: "Only the reporting radiologist or an admin can attach a patient." });
      return;
    }

    const [worklistItem] = await db
      .select()
      .from(radiologyWorklistTable)
      .where(eq(radiologyWorklistTable.id, id))
      .limit(1);
    if (!worklistItem) {
      res.status(404).json({ error: "Worklist item not found" });
      return;
    }

    const queryRaw = req.query.q;
    const query = typeof queryRaw === "string" ? queryRaw.slice(0, 80) : "";
    const arrival = {
      patientName: worklistItem.patientName ?? "",
      dicomPatientId: worklistItem.dicomPatientId ?? null,
      age: worklistItem.age ?? null,
      sex: worklistItem.sex ?? null,
    };

    // What the film says, plus whatever the radiologist typed. Both are searched
    // as name prefixes; the DICOM PatientID is compared as an identifier, never
    // as a name — `patients.patient_id` is the clinic's UHID and the intake path
    // matches it exactly (internal-radiology.ts refuses to read a numeric
    // PatientID as patients.id for the same reason).
    const tokens = nameSearchTokens(arrival.patientName, query);
    const conditions = tokens.flatMap((token) => {
      const pattern = ilikePattern(token, "prefix");
      return [ilike(patientsTable.firstName, pattern), ilike(patientsTable.lastName, pattern)];
    });
    const dicomId = (arrival.dicomPatientId ?? "").trim();
    if (dicomId) conditions.push(eq(patientsTable.patientId, dicomId));

    let candidates: PatientCandidate[] = [];
    if (conditions.length) {
      const pool = await db
        .select({
          id: patientsTable.id,
          uhid: patientsTable.patientId,
          firstName: patientsTable.firstName,
          lastName: patientsTable.lastName,
          dateOfBirth: patientsTable.dateOfBirth,
          gender: patientsTable.gender,
          phone: patientsTable.phone,
          ageValue: patientsTable.ageValue,
          ageUnit: patientsTable.ageUnit,
        })
        .from(patientsTable)
        .where(or(...conditions))
        .limit(PATIENT_POOL_LIMIT);
      candidates = rankPatientCandidates(arrival, pool, { query });
    }

    // The row's own state, so the dialog can say what it is about to change
    // instead of the client guessing it from whatever it last fetched.
    let heldPatient: { patientId: number; name: string } | null = null;
    if (worklistItem.patientId) {
      const [held] = await db
        .select({ id: patientsTable.id, name: sql<string>`concat(${patientsTable.firstName}, ' ', ${patientsTable.lastName})` })
        .from(patientsTable)
        .where(eq(patientsTable.id, worklistItem.patientId))
        .limit(1);
      if (held) heldPatient = { patientId: held.id, name: held.name };
    }
    let linkedBillPatient: { patientId: number; name: string } | null = null;
    if (worklistItem.studyId) {
      const [bill] = await db
        .select({
          id: patientsTable.id,
          name: sql<string>`concat(${patientsTable.firstName}, ' ', ${patientsTable.lastName})`,
        })
        .from(radiologyStudiesTable)
        .innerJoin(patientsTable, eq(patientsTable.id, radiologyStudiesTable.patientId))
        .where(eq(radiologyStudiesTable.id, worklistItem.studyId))
        .limit(1);
      if (bill) linkedBillPatient = { patientId: bill.id, name: bill.name };
    }

    res.json({
      candidates,
      arrival,
      searched: { tokens, hasQuery: query.trim().length > 0 },
      heldPatient,
      linkedBillPatient,
    });
  } catch (err: unknown) {
    logger.error({ err }, "Error in patient-candidates");
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /api/radiology/pacs-worklist/:id/attach-patient { patientId, overrideReason? }
radiologyRouter.post("/pacs-worklist/:id/attach-patient", async (req: StaffAuthRequest, res) => {
  try {
    const id = parseInt(String(req.params.id), 10);
    const { patientId, overrideReason } = req.body ?? {};
    if (isNaN(id) || !Number.isInteger(Number(patientId)) || Number(patientId) <= 0) {
      res.status(400).json({ error: "Invalid parameters" });
      return;
    }
    if (!req.staffSession) {
      res.status(401).json({ error: "Staff session required" });
      return;
    }
    if (!canAttachPatient(req.staffSession.role)) {
      res.status(403).json({ error: "Only the reporting radiologist or an admin can attach a patient." });
      return;
    }

    const [worklistItem] = await db
      .select()
      .from(radiologyWorklistTable)
      .where(eq(radiologyWorklistTable.id, id))
      .limit(1);
    if (!worklistItem) {
      res.status(404).json({ error: "Worklist item not found" });
      return;
    }

    const chosenId = Number(patientId);
    const [chosen] = await db
      .select({
        id: patientsTable.id,
        uhid: patientsTable.patientId,
        firstName: patientsTable.firstName,
        lastName: patientsTable.lastName,
        dateOfBirth: patientsTable.dateOfBirth,
        gender: patientsTable.gender,
        phone: patientsTable.phone,
        ageValue: patientsTable.ageValue,
        ageUnit: patientsTable.ageUnit,
      })
      .from(patientsTable)
      .where(eq(patientsTable.id, chosenId))
      .limit(1);
    if (!chosen) {
      // Not a 400: the id came from a candidate list this server built, so a
      // missing row means it was merged or deleted since — the client has to
      // re-search, and a 400 would read as "fix your request".
      res.status(404).json({ error: "That patient is no longer in the register. Search again." });
      return;
    }

    const arrival = {
      patientName: worklistItem.patientName ?? "",
      dicomPatientId: worklistItem.dicomPatientId ?? null,
      age: worklistItem.age ?? null,
      sex: worklistItem.sex ?? null,
    };

    let linkedBillPatientId: number | null = null;
    let linkedBillPatientName: string | null = null;
    if (worklistItem.studyId) {
      const [bill] = await db
        .select({
          patientId: radiologyStudiesTable.patientId,
          name: sql<string>`concat(${patientsTable.firstName}, ' ', ${patientsTable.lastName})`,
        })
        .from(radiologyStudiesTable)
        .leftJoin(patientsTable, eq(patientsTable.id, radiologyStudiesTable.patientId))
        .where(eq(radiologyStudiesTable.id, worklistItem.studyId))
        .limit(1);
      if (bill) {
        linkedBillPatientId = bill.patientId ?? null;
        linkedBillPatientName = bill.patientId ? bill.name : null;
      }
    }

    const gate = evaluateAttachPatientGate({
      worklistPatientId: worklistItem.patientId ?? null,
      linkedStudyPatientId: linkedBillPatientId,
      chosenPatientId: chosen.id,
      candidate: { name: `${chosen.firstName} ${chosen.lastName}`.trim() },
      linkedStudyPatientName: linkedBillPatientName,
      overrideReason,
    });
    if (gate.decision === "refuse") {
      res.status(409).json({ error: gate.message, code: gate.code });
      return;
    }

    await db
      .update(radiologyWorklistTable)
      .set({
        patientId: chosen.id,
        patientMatchStatus: "MATCHED",
        updatedAt: new Date(),
      })
      .where(eq(radiologyWorklistTable.id, id));

    // Why THIS patient, recomputed from the server's rows rather than taken from
    // the click: the audit answers "what evidence did that attach rest on" after
    // the candidate list is gone, and a client-supplied reason would be a claim
    // about a list the server cannot check.
    const evidence = rankPatientCandidates(arrival, [chosen])[0];

    await db.insert(radiologyAuditLogTable).values({
      worklistId: id,
      accessionNumber: worklistItem.accessionNumber,
      action: gate.overridden ? "ATTACH_PATIENT_OVERRIDE" : "ATTACH_PATIENT",
      actor: req.staffSession?.subjectName || "staff",
      details: JSON.stringify({
        patientId: chosen.id,
        uhid: chosen.uhid,
        patientFrom: worklistItem.patientId ?? null,
        patientTo: chosen.id,
        linkedStudyId: worklistItem.studyId ?? null,
        billPatientId: linkedBillPatientId,
        nameSimilarity: evidence ? Number(evidence.nameSimilarity.toFixed(3)) : null,
        reasons: evidence?.reasons ?? [],
        flags: evidence?.flags ?? [],
        ...(gate.overridden ? { overrideReason: gate.overrideReason } : {}),
      }),
    });

    // Re-score the row's match the way every other identity writer does, so the
    // Match Center and the finalize gate see the same evidence the press changed.
    await runMatchingEngineForWorklist(id);

    const [updated] = await db
      .select({
        patientId: radiologyWorklistTable.patientId,
        patientMatchStatus: radiologyWorklistTable.patientMatchStatus,
        matchScore: radiologyWorklistTable.matchScore,
        matchDecision: radiologyWorklistTable.matchDecision,
      })
      .from(radiologyWorklistTable)
      .where(eq(radiologyWorklistTable.id, id))
      .limit(1);

    res.json({ success: true, overridden: gate.overridden, worklist: updated ?? null });
  } catch (err: any) {
    logger.error({ err }, "Error in attach-patient");
    res.status(500).json({ error: err.message });
  }
});

// POST /api/radiology/pacs-worklist/:id/match-decision — approve, reject, or override match
radiologyRouter.post("/pacs-worklist/:id/match-decision", async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { decision, overrideReason } = req.body;
    if (isNaN(id) || !decision) {
      res.status(400).json({ error: "Invalid parameters" });
      return;
    }

    const [worklistItem] = await db
      .select()
      .from(radiologyWorklistTable)
      .where(eq(radiologyWorklistTable.id, id))
      .limit(1);

    if (!worklistItem) {
      res.status(404).json({ error: "Worklist item not found" });
      return;
    }

    const actor = (req as any).staffSession?.subjectName || "staff";

    await db
      .update(radiologyWorklistTable)
      .set({
        matchDecision: decision,
        matchApprovedBy: decision === "APPROVED" ? actor : null,
        matchApprovedAt: decision === "APPROVED" ? new Date() : null,
        matchOverrideReason: overrideReason || null,
        updatedAt: new Date(),
      })
      .where(eq(radiologyWorklistTable.id, id));

    await db.insert(radiologyAuditLogTable).values({
      worklistId: id,
      accessionNumber: worklistItem.accessionNumber,
      action: `MATCH_${decision}`,
      actor,
      details: JSON.stringify({
        overrideReason,
        matchScore: worklistItem.matchScore,
        matchPoints: worklistItem.matchPoints,
      }),
    });

    res.json({ success: true });
  } catch (err: any) {
    logger.error({ err }, "Error in match-decision");
    res.status(500).json({ error: err.message });
  }
});

// GET /api/radiology/institutional-style
radiologyRouter.get("/institutional-style", async (req, res) => {
  try {
    const [style] = await db
      .select()
      .from(radiologyInstitutionalStylesTable)
      .limit(1);
    if (!style) {
      res.json({
        id: 1,
        ...DEFAULT_INSTITUTIONAL_STYLE,
      });
      return;
    }
    res.json(style);
  } catch (err: any) {
    logger.error({ err }, "Error fetching institutional style");
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/radiology/institutional-style
radiologyRouter.put("/institutional-style", async (req, res) => {
  try {
    const body = req.body;
    const [style] = await db
      .select()
      .from(radiologyInstitutionalStylesTable)
      .limit(1);

    const values = {
      presetName: body.presetName || "Care Diagnostics Default",
      sectionOrder: body.sectionOrder || "Technique,Findings,Impression",
      showClinicalHistory: body.showClinicalHistory !== false,
      showComparison: body.showComparison !== false,
      showRecommendation: body.showRecommendation !== false,
      showCriticalCommunication: body.showCriticalCommunication !== false,
      showMeasurements: body.showMeasurements !== false,
      headingStyle: body.headingStyle || "underlined",
      subheadingStyle: body.subheadingStyle || body.headingStyle || "underlined",
      abnormalEmphasis: body.abnormalEmphasis || "bold_abnormal",
      spacing: body.spacing || "standard",
      lineGap: body.lineGap || body.spacing || "standard",
      printLayout: body.printLayout || "letterhead",
      margins: body.margins || "standard",
      fontSize: body.fontSize || "standard",
      fontFamily: body.fontFamily || "arial",
      logoPosition: body.logoPosition || "left",
      signaturePosition: body.signaturePosition || "right",
      imagePlacement: body.imagePlacement || "inline",
      keyImageFit: body.keyImageFit === "cover" ? "cover" : "contain",
      keyImageAspect: body.keyImageAspect === "fill" ? "fill" : "square",
      demographyAlign: body.demographyAlign === "mid" ? "mid" : "extreme_right",
      studyTitleStyle: body.studyTitleStyle || "underlined",
      logoScale: body.logoScale || "large",
      clinicNameScale: body.clinicNameScale || "large",
      addressScale: body.addressScale || "large",
      nameAlign: body.nameAlign || "left",
      addressAlign: body.addressAlign || "center",
      headerRuleEnabled: body.headerRuleEnabled !== false,
      headerRuleThickness: body.headerRuleThickness || "medium",
      headerRuleColor: body.headerRuleColor || "accent",
      showRadiologistName: body.showRadiologistName !== false,
      showDegree: body.showDegree !== false,
      showRegNumber: body.showRegNumber !== false,
      showDigitalSignature: body.showDigitalSignature !== false,
      showTimestamp: body.showTimestamp !== false,
      showQrVerification: body.showQrVerification !== false,
      updatedAt: new Date(),
    };

    if (style) {
      const [updated] = await db
        .update(radiologyInstitutionalStylesTable)
        .set(values)
        .where(eq(radiologyInstitutionalStylesTable.id, style.id))
        .returning();
      res.json(updated);
    } else {
      const [inserted] = await db
        .insert(radiologyInstitutionalStylesTable)
        .values({ id: 1, ...values })
        .returning();
      res.json(inserted);
    }
  } catch (err: any) {
    logger.error({ err }, "Error updating institutional style");
    res.status(500).json({ error: err.message });
  }
});

export default radiologyRouter;
