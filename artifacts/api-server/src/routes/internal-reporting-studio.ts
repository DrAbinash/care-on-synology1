/**
 * CARE ERP ↔ Reporting Studio Bridge
 *
 * Server-to-server endpoints the CARE Reporting Studio (separate Synology
 * deploy) calls with a static `x-api-key` matching REPORTING_STUDIO_API_KEY.
 * Not staff-session auth — the Studio has no ERP browser session.
 *
 * Mounted at: /api/internal/reporting-studio  (see routes/index.ts)
 *
 *   GET  /ping
 *   GET  /worklist?status=pending&since=<iso|epochMs>&limit=&cursor=
 *        — 503 with Retry-After during REPORTING_STUDIO_QUIET_HOURS (default
 *          18:00–09:00 IST); no query runs and no bridge_sync_log row is written
 *        — no since/limit/cursor → legacy { rows, meta } (backward compatible)
 *        — with since/limit/cursor + REPORTING_WORKLIST_INCREMENTAL (default on)
 *          → { orders, nextCursor, serverTime, truncated }
 *   GET  /audit          — dead-man last-sync + 24h/7d counters
 *   POST /finalize
 *   GET  /billing-status?accessions=A,B,C
 *
 * Contract: docs/reporting-studio/INTERNAL_WORKLIST_CONTRACT.md
 */
import { createHash } from "node:crypto";
import { Router, type Request, type Response, type NextFunction } from "express";
import { db } from "@workspace/db";
import {
  radiologyWorklistTable,
  radiologyStudiesTable,
  radiologyAuditLogTable,
  patientReportsTable,
  billsTable,
  billPaymentLinksTable,
  testsTable,
  patientsTable,
  bridgeSyncLogTable,
  radiologyReportDraftsTable,
} from "@workspace/db/schema";
import { and, eq, inArray, gte, gt, notInArray, sql, desc, asc } from "drizzle-orm";
import { freezeUncoveredImageRefsForSign } from "../lib/frozenKeyImages";
import { safeEqual } from "../lib/internalApiKeyAuth";
import { logger } from "../lib/logger";
import { boundRelayedPersonName, resolveRelayedInstant } from "../lib/signedArtifactGuard";
import {
  classifySignedReportBody,
  readContentOverride,
  signedContentRefusal,
} from "../lib/signedReportContentGuard";
import { auditLog } from "../lib/audit";
import { autoLinkBilledStudyForWorklist } from "../lib/pacs/worklistBillingLink";
import { classifyFinalizeMatch } from "../lib/radiologyIdentity";
import { isObstetricUsgStudy } from "../lib/usgModality";
import {
  getReportPresentationFreeze,
  resolvePublishedTemplateForSigning,
  signedPresentationRefusalBody,
  SignedPresentationCertificateError,
} from "../lib/presentationTemplateStore";
// The signing certificate itself lives with the in-app doors so all four speak with
// one voice; `patientPortal.ts` and `reportDeliveryTracking.ts` already import a
// helper out of this same route module.
import { freezeSignedReportPresentation } from "./patient-reports";
import { checkPcpndtFormFCompliance } from "../lib/pcpndtCompliance";
import {
  mapBillToStudioStatus,
  isOpenUpiLinkStatus,
  type StudioBillingStatus,
} from "../lib/reportingStudioBilling";
import {
  validateStudioWorklistRow,
  detectSentinels,
  accumulateSentinels,
  emptySentinelCounters,
  buildRowsByModality,
  suppressMachineGhosts,
  type WorklistAuditMeta,
  type SentinelCounters,
} from "../lib/reportingStudioContract";
import {
  accumulateMatchKey,
  emptyMatchKeyCounters,
  resolveBillDeskForWorklistRows,
  type MatchKeyCounters,
} from "../lib/studioWorklistBillJoin";
import {
  WORKLIST_LEGACY_LIMIT,
  buildIncrementalResponse,
  isReportingWorklistIncrementalEnabled,
  parseIncrementalQuery,
} from "../lib/reportingStudioWorklistIncremental";
import {
  buildStudioQuietRejection,
  isStudioQuietAt,
  resolveStudioQuietWindow,
} from "../lib/reportingStudioQuietHours";

const router = Router();

const PENDING_STATUSES = ["STUDY_RECEIVED", "AI_DRAFT_READY", "REPORT_IN_PROGRESS"] as const;
const FINAL_STATUSES = new Set(["REPORT_FINAL", "DELIVERED"]);
const PDF_META_KEY = "reportingStudioPdfUrl";

function requireStudioKey(req: Request, res: Response, next: NextFunction): void {
  const key = process.env["REPORTING_STUDIO_API_KEY"];
  if (!key) {
    res.status(503).json({ error: "REPORTING_STUDIO_API_KEY not configured" });
    return;
  }
  const provided = req.header("x-api-key") ?? "";
  if (!provided || !safeEqual(provided, key)) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  next();
}

router.use(requireStudioKey);

function erpVersion(): string {
  return process.env["ERP_VERSION"] || process.env["npm_package_version"] || "0.0.0";
}

/**
 * Stable studio source id for bridge_sync_log — prefer explicit header so
 * admins can label studios; otherwise fingerprint the API key (never store
 * the raw secret).
 */
export function studioSourceId(req: Request): string {
  const header =
    (req.header("x-studio-id") ?? req.header("x-reporting-studio-source") ?? "").trim();
  if (header) return header.slice(0, 128);
  const key = req.header("x-api-key") ?? "";
  const fingerprint = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return `key:${fingerprint}`;
}

async function recordBridgeSyncLog(input: {
  sourceId: string;
  rowsServed: number;
  rowsByModality: Record<string, number>;
  sentinelCounters: SentinelCounters;
  validationFailures: number;
  statusFilter: string;
}): Promise<void> {
  await db.insert(bridgeSyncLogTable).values({
    sourceId: input.sourceId,
    syncedAt: new Date(),
    rowsServed: input.rowsServed,
    rowsByModality: input.rowsByModality,
    sentinelCounters: input.sentinelCounters,
    validationFailures: input.validationFailures,
    statusFilter: input.statusFilter,
  });
}

function toIsoStudyDate(raw: string | null | undefined): string {
  if (!raw) return new Date(0).toISOString();
  const d = new Date(raw);
  if (!Number.isNaN(d.getTime())) return d.toISOString();
  // Common DICOM / worklist date forms: YYYYMMDD or YYYY-MM-DD
  const compact = raw.replace(/[^0-9]/g, "");
  if (compact.length >= 8) {
    const y = compact.slice(0, 4);
    const m = compact.slice(4, 6);
    const day = compact.slice(6, 8);
    const parsed = new Date(`${y}-${m}-${day}T00:00:00.000Z`);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return raw;
}

/**
 * Highway Rule — Bill Desk is the single source of truth for patient age.
 * Prefer resolveBillDeskForWorklistRows / sanitizePatientAge; this helper
 * remains for legacy call sites and hard-rejects >110 / <0 (never emit 126).
 */
function ageFor(r: {
  age: string | null;
  patientDob: string | null;
  patientAgeValue: number | null;
  patientAgeUnit: string | null;
}): string {
  if (r.patientAgeValue != null && Number.isFinite(r.patientAgeValue)) {
    if (r.patientAgeValue > 110 || r.patientAgeValue < 0) return "";
    const unit = (r.patientAgeUnit ?? "").toLowerCase();
    if (unit.startsWith("month")) return `${r.patientAgeValue}M`;
    if (unit.startsWith("day")) return `${r.patientAgeValue}D`;
    return String(r.patientAgeValue);
  }

  const dob = (r.patientDob ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(dob)) {
    const years = Math.floor((Date.now() - new Date(dob).getTime()) / 31_557_600_000);
    if (years > 0 && years <= 110) return String(years);
    return "";
  }

  // Machine/MWL age only when bill-desk age is absent — hard-reject >110.
  if (r.patientAgeValue == null && r.age && r.age.trim()) {
    const raw = r.age.trim();
    const parsed = Number.parseFloat(raw);
    if (Number.isFinite(parsed) && (parsed > 110 || parsed < 0)) return "";
    return raw;
  }

  return "";
}

function mergePdfUrlIntoMetadata(
  existing: string | null | undefined,
  pdfUrl: string,
): string {
  let meta: Record<string, unknown> = {};
  if (existing && existing.trim()) {
    try {
      const parsed = JSON.parse(existing) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        meta = parsed as Record<string, unknown>;
      }
    } catch {
      meta = { previousDicomMetadata: existing };
    }
  }
  meta[PDF_META_KEY] = pdfUrl;
  return JSON.stringify(meta);
}

function buildReportBody(reportText: {
  technique?: string;
  findings?: string;
  impression?: string;
  recommendation?: string;
}): string {
  const sections: Array<[string, string | undefined]> = [
    ["Technique", reportText.technique],
    ["Findings", reportText.findings],
    ["Impression", reportText.impression],
    ["Recommendation", reportText.recommendation],
  ];
  return sections
    .filter(([, v]) => typeof v === "string" && v.trim().length > 0)
    .map(([h, v]) => `<h3>${h}</h3>\n<p>${String(v).replace(/\n/g, "<br/>")}</p>`)
    .join("\n");
}

async function nextReportNumber(): Promise<string> {
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  const prefix = `RPT-${stamp}-`;
  const [{ n = 0 }] = await db.execute<{ n: number }>(sql`
    SELECT COUNT(*)::int AS n FROM patient_reports WHERE report_number LIKE ${prefix + "%"}
  `).then((r) => (Array.isArray(r) ? r : (r as { rows: unknown[] }).rows ?? [])) as unknown as [{ n: number }];
  return `${prefix}${String(n + 1).padStart(3, "0")}`;
}

async function billingStatusForBillIds(
  billIds: number[],
): Promise<Map<number, StudioBillingStatus>> {
  const out = new Map<number, StudioBillingStatus>();
  if (billIds.length === 0) return out;

  const bills = await db
    .select({ id: billsTable.id, status: billsTable.status })
    .from(billsTable)
    .where(inArray(billsTable.id, billIds));

  const links = await db
    .select({ billId: billPaymentLinksTable.billId, status: billPaymentLinksTable.status })
    .from(billPaymentLinksTable)
    .where(inArray(billPaymentLinksTable.billId, billIds));

  const openUpi = new Set<number>();
  for (const link of links) {
    if (isOpenUpiLinkStatus(link.status)) openUpi.add(link.billId);
  }

  for (const bill of bills) {
    out.set(bill.id, mapBillToStudioStatus(bill.status, openUpi.has(bill.id)));
  }
  return out;
}

// ── GET /ping ────────────────────────────────────────────────────────────────
router.get("/ping", (_req, res) => {
  res.json({ ok: true, version: erpVersion() });
});

// ── GET /worklist ────────────────────────────────────────────────────────────
router.get("/worklist", async (req, res) => {
  // The night window closes the one pull that costs PostgreSQL real work — a page of
  // up to 500 worklist rows through five joins plus per-row billing resolution — which
  // studios fetch on a fixed interval whether or not anyone is reporting. A refusal
  // runs no query and writes no bridge_sync_log row; /ping, /audit, /billing-status
  // and /finalize stay open all night.
  const nowMs = Date.now();
  const quietWindow = resolveStudioQuietWindow(process.env);
  if (quietWindow && isStudioQuietAt(nowMs, quietWindow)) {
    const body = buildStudioQuietRejection(nowMs, quietWindow);
    logger.info(
      {
        sourceId: studioSourceId(req),
        retryAfterSeconds: body.retryAfterSeconds,
        opensAt: body.opensAt,
      },
      "reporting-studio worklist pull suppressed (quiet window)",
    );
    res.set("Retry-After", String(body.retryAfterSeconds));
    res.status(503).json(body);
    return;
  }

  try {
    const statusFilter = String(req.query.status ?? "pending").toLowerCase();
    const incrementalFlag = isReportingWorklistIncrementalEnabled();
    const incrementalQ = parseIncrementalQuery({
      since: typeof req.query.since === "string" ? req.query.since : null,
      limit: typeof req.query.limit === "string" ? req.query.limit : null,
      cursor: typeof req.query.cursor === "string" ? req.query.cursor : null,
    });
    const useIncremental = incrementalFlag && incrementalQ.requested;

    // Legacy path (flag off, or no since/limit/cursor): keep prior since semantics
    // (inclusive gte on updatedAt) and the { rows, meta } envelope.
    const sinceRawLegacy = typeof req.query.since === "string" ? req.query.since.trim() : "";
    const sinceDateLegacy = sinceRawLegacy ? new Date(sinceRawLegacy) : null;
    const sinceValidLegacy =
      sinceDateLegacy && !Number.isNaN(sinceDateLegacy.getTime()) ? sinceDateLegacy : null;

    // v6.14: ?status=all returns the full day's record (pending + final)
    // so the studio can do billing follow-up without flipping tabs.
    // ?status=pending (default) keeps the legacy behaviour.
    // ?status=reported/final/delivered filters to those specific statuses.
    const SUPPORTED = new Set(["pending", "all", "reported", "final", "delivered"]);
    if (!SUPPORTED.has(statusFilter)) {
      res.status(400).json({ error: `Unsupported status '${statusFilter}'. Supported: pending | all | reported | final | delivered` });
      return;
    }

    // Map the filter to the worklist status enum values.
    // PENDING_STATUSES covers the "waiting to be reported" bucket.
    // FINAL_STATUSES covers "REPORT_FINAL" and "DELIVERED".
    const statusValues: string[] =
      statusFilter === "pending" ? [...PENDING_STATUSES]
      : statusFilter === "reported" || statusFilter === "final" ? ["REPORT_FINAL"]
      : statusFilter === "delivered" ? ["DELIVERED"]
      : [...PENDING_STATUSES, "REPORT_FINAL", "DELIVERED"]; // all

    const conds = [inArray(radiologyWorklistTable.status, statusValues)];

    if (useIncremental) {
      // Exclusive watermark on COALESCE(updated_at, created_at); keyset on id.
      if (incrementalQ.since) {
        conds.push(
          sql`COALESCE(${radiologyWorklistTable.updatedAt}, ${radiologyWorklistTable.createdAt}) > ${incrementalQ.since}`,
        );
      }
      if (incrementalQ.cursor != null) {
        conds.push(gt(radiologyWorklistTable.id, incrementalQ.cursor));
      }
    } else if (sinceValidLegacy) {
      conds.push(gte(radiologyWorklistTable.updatedAt, sinceValidLegacy));
    }

    const fetchLimit = useIncremental
      ? incrementalQ.limit + 1 // +1 to detect truncated / nextCursor
      : WORKLIST_LEGACY_LIMIT;

    const rows = await db
      .select({
        id: radiologyWorklistTable.id,
        accessionNumber: radiologyWorklistTable.accessionNumber,
        patientId: radiologyWorklistTable.patientId,
        patientName: radiologyWorklistTable.patientName,
        patientPhone: patientsTable.phone,
        patientAddress: patientsTable.address,
        patientDob: patientsTable.dateOfBirth,
        patientAgeValue: patientsTable.ageValue,
        patientAgeUnit: patientsTable.ageUnit,
        patientGender: patientsTable.gender,
        age: radiologyWorklistTable.age,
        sex: radiologyWorklistTable.sex,
        referringDoctor: radiologyWorklistTable.referringDoctor,
        studyReferringDoctor: radiologyStudiesTable.referringDoctor,
        studyDescription: radiologyWorklistTable.studyDescription,
        modality: radiologyWorklistTable.modality,
        studyDate: radiologyWorklistTable.studyDate,
        studyInstanceUID: radiologyWorklistTable.studyInstanceUID,
        studyId: radiologyWorklistTable.studyId,
        testName: testsTable.name,
        testCode: testsTable.code,
        billId: radiologyStudiesTable.billId,
        billNumber: billsTable.billNumber,
        billedTestName: testsTable.name,
        // v6.14: include worklist status so the studio can freeze REPORTED
        // rows (don't overwrite finalized reports on re-sync).
        status: radiologyWorklistTable.status,
        updatedAt: radiologyWorklistTable.updatedAt,
        createdAt: radiologyWorklistTable.createdAt,
      })
      .from(radiologyWorklistTable)
      .leftJoin(radiologyStudiesTable, eq(radiologyWorklistTable.studyId, radiologyStudiesTable.id))
      .leftJoin(testsTable, eq(radiologyStudiesTable.testId, testsTable.id))
      .leftJoin(patientsTable, eq(radiologyWorklistTable.patientId, patientsTable.id))
      .leftJoin(billsTable, eq(radiologyStudiesTable.billId, billsTable.id))
      .where(and(...conds))
      .orderBy(
        useIncremental
          ? asc(radiologyWorklistTable.id)
          : desc(radiologyWorklistTable.updatedAt),
      )
      .limit(fetchLimit);

    let truncated = false;
    let pageRows = rows;
    let nextCursor: string | null = null;
    if (useIncremental) {
      truncated = rows.length > incrementalQ.limit;
      pageRows = truncated ? rows.slice(0, incrementalQ.limit) : rows;
      nextCursor =
        truncated && pageRows.length > 0
          ? String(pageRows[pageRows.length - 1]!.id)
          : null;
    }

    const billIdsFromStudy = pageRows
      .map((r) => r.billId)
      .filter((id): id is number => typeof id === "number" && Number.isFinite(id));

    const billDeskByWorklist = await resolveBillDeskForWorklistRows(
      pageRows.map((r) => ({
        worklistId: r.id,
        accessionNumber: r.accessionNumber,
        studyId: r.studyId,
        patientId: r.patientId,
        patientName: r.patientName,
        modality: r.modality,
        studyDate: r.studyDate,
      })),
    );

    const resolvedBillIds = [
      ...new Set(
        [
          ...billIdsFromStudy,
          ...[...billDeskByWorklist.values()]
            .map((d) => d.billId)
            .filter((id): id is number => typeof id === "number"),
        ],
      ),
    ];
    const billingMap = await billingStatusForBillIds(resolvedBillIds);

    const sourceId = studioSourceId(req);
    let validationFailures = 0;
    let testNamesFromStudy = 0;
    let testNamesFromBillDesk = 0;
    let testNamesBlank = 0;
    let sentinels = emptySentinelCounters();
    let matchKeys = emptyMatchKeyCounters();

    const payloadRows = pageRows.map((r) => {
      const desk = billDeskByWorklist.get(r.id);
      matchKeys = accumulateMatchKey(matchKeys, desk?.matchedKey ?? null);

      // Bill Desk wins for referrer / age / sex. Never synthesize Self/Walk-in.
      // A blank desk answer falls through to what the worklist and study rows
      // already hold — hard "" here is what the studio renders as "—". ageFor
      // still hard-rejects >110 machine dummies, so the age fallthrough keeps
      // the Highway Rule.
      const referringDoctor =
        (desk?.matchedKey ? desk.referringDoctor : "") ||
        r.referringDoctor ||
        r.studyReferringDoctor ||
        "";
      const referringDoctorWasBlank = !referringDoctor;

      const patientAge = (desk?.matchedKey ? desk.patientAge : "") || ageFor(r);
      const patientGender = desk?.matchedKey
        ? desk.patientSex
        : ((r.sex ?? "") || (r.patientGender ?? ""));

      const billId = desk?.billId ?? r.billId ?? null;
      const billNumber = desk?.billNumber || r.billNumber || "";

      // The study row's own test is the exact answer for THIS scan and names
      // its sub-category (USG THYROID, not just "USG"), so it wins. The bill's
      // single ultrasound line is next — the only place the procedure is
      // written down for a study that reached PACS before its
      // radiology_studies link existed. A bill carrying two ultrasound lines
      // supplies nothing there instead of guessing, and the DICOM description
      // is the last resort.
      const testName =
        r.testName || (desk?.matchedKey ? desk.testName : "") || r.studyDescription || "";
      const testCode = r.testCode || (desk?.matchedKey ? desk.testCode : "") || "";

      const mapped = {
        worklistId: String(r.id),
        accessionNumber: r.accessionNumber ?? "",
        patientName: r.patientName,
        status: r.status,
        patientId: desk?.patientId ?? r.patientId ?? null,
        patientPhone: desk?.matchedKey ? desk.patientPhone : (r.patientPhone ?? ""),
        patientAddress: desk?.matchedKey ? desk.patientAddress : (r.patientAddress ?? ""),
        billNumber,
        patientAge,
        patientGender,
        /** Additive: Bill Desk join key used for this row (null = unmatched). */
        matchedKey: desk?.matchedKey ?? null,
        referringDoctor,
        testName,
        /** Catalog code of that same test (`USG023`), which survives a rename. */
        testCode,
        modality: r.modality,
        studyDate: toIsoStudyDate(r.studyDate),
        studyInstanceUid: r.studyInstanceUID ?? null,
        billingStatus: billId != null ? (billingMap.get(billId) ?? null) : null,
      };

      const validated = validateStudioWorklistRow(mapped);
      if (r.testName) testNamesFromStudy += 1;
      else if (desk?.matchedKey && desk.testName) testNamesFromBillDesk += 1;
      if (!testName) testNamesBlank += 1;
      if (!validated.ok) {
        validationFailures += 1;
        for (const issue of validated.issues) {
          logger.error(
            {
              worklistId: issue.worklistId || mapped.worklistId,
              field: issue.field,
              message: issue.message,
              sourceId,
            },
            "reporting-studio worklist contract validation failed",
          );
        }
      }

      const flags = detectSentinels({
        patientAge: mapped.patientAge,
        sourceAge: r.age,
        patientDob: r.patientDob,
        accessionNumber: mapped.accessionNumber,
        referringDoctor: mapped.referringDoctor,
        referringDoctorWasBlank,
      });
      sentinels = accumulateSentinels(sentinels, flags);

      return mapped;
    });

    // Orthanc→ERP sync can create unbilled "ghost" rows alongside Bill Desk
    // truth for the same patientName. Prefer billed rows; never drop a lone row.
    const { rows: dedupedRows, suppressed: ghostsSuppressed } =
      suppressMachineGhosts(payloadRows);
    if (ghostsSuppressed.length > 0) {
      logger.info(
        {
          sourceId,
          suppressed: ghostsSuppressed.length,
          worklistIds: ghostsSuppressed.map((r) => r.worklistId),
        },
        "reporting-studio suppressed unbilled machine ghost worklist rows",
      );
    }

    const rowsByModality = buildRowsByModality(dedupedRows);
    const syncedAt = new Date().toISOString();
    const serverTime = Date.now();

    logger.info(
      {
        sourceId,
        rowsServed: dedupedRows.length,
        ghostsSuppressed: ghostsSuppressed.length,
        testNamesFromStudy,
        testNamesFromBillDesk,
        testNamesBlank,
        rowsByModality,
        validationFailures,
        sentinels,
        statusFilter,
        incremental: useIncremental,
        truncated: useIncremental ? truncated : undefined,
      },
      "reporting-studio worklist served",
    );

    try {
      await recordBridgeSyncLog({
        sourceId,
        rowsServed: dedupedRows.length,
        rowsByModality,
        sentinelCounters: sentinels,
        validationFailures,
        statusFilter,
      });
    } catch (err) {
      // Audit write must not fail the studio pull — but it must be LOUD.
      logger.error({ err, sourceId }, "reporting-studio bridge_sync_log write failed");
    }

    if (useIncremental) {
      res.json(buildIncrementalResponse(dedupedRows, nextCursor, truncated, serverTime));
      return;
    }

    const meta: WorklistAuditMeta & { matchedBy: MatchKeyCounters } = {
      syncedAt,
      rowsServed: dedupedRows.length,
      rowsByModality,
      validationFailures,
      sentinels,
      sourceId,
      matchedBy: matchKeys,
    };

    // Additive envelope: row objects unchanged; meta is new. Studios that
    // previously expected a bare array should read `.rows` (or ignore `.meta`).
    res.json({ rows: dedupedRows, meta });
  } catch (err) {
    logger.error({ err }, "reporting-studio worklist failed");
    res.status(500).json({ error: "worklist query failed" });
  }
});

// ── GET /audit ───────────────────────────────────────────────────────────────
// Dead-man view: last pull per studio, 24h/7d row counts, sentinel + validation
// totals. Same x-api-key gate as the rest of the bridge.
router.get("/audit", async (_req, res) => {
  try {
    const now = Date.now();
    const since24h = new Date(now - 24 * 60 * 60 * 1000);
    const since7d = new Date(now - 7 * 24 * 60 * 60 * 1000);

    const recent = await db
      .select()
      .from(bridgeSyncLogTable)
      .where(gte(bridgeSyncLogTable.syncedAt, since7d))
      .orderBy(desc(bridgeSyncLogTable.syncedAt))
      .limit(5000);

    const lastBySource = new Map<
      string,
      {
        sourceId: string;
        syncedAt: string;
        minutesAgo: number;
        rowsServed: number;
        validationFailures: number;
        sentinels: SentinelCounters;
        statusFilter: string | null;
      }
    >();

    let rows24h = 0;
    let rows7d = 0;
    let pulls24h = 0;
    let pulls7d = 0;
    const sentinels24h = emptySentinelCounters();
    const sentinels7d = emptySentinelCounters();
    let validationFailures24h = 0;
    let validationFailures7d = 0;

    for (const row of recent) {
      const syncedAt = row.syncedAt instanceof Date ? row.syncedAt : new Date(row.syncedAt);
      const syncedMs = syncedAt.getTime();
      const counters = (row.sentinelCounters ?? emptySentinelCounters()) as SentinelCounters;

      if (!lastBySource.has(row.sourceId)) {
        lastBySource.set(row.sourceId, {
          sourceId: row.sourceId,
          syncedAt: syncedAt.toISOString(),
          minutesAgo: Math.max(0, Math.round((now - syncedMs) / 60_000)),
          rowsServed: row.rowsServed,
          validationFailures: row.validationFailures,
          sentinels: counters,
          statusFilter: row.statusFilter,
        });
      }

      rows7d += row.rowsServed;
      pulls7d += 1;
      validationFailures7d += row.validationFailures;
      sentinels7d.ageSuspicious += counters.ageSuspicious ?? 0;
      sentinels7d.placeholderDob += counters.placeholderDob ?? 0;
      sentinels7d.blankAccession += counters.blankAccession ?? 0;
      sentinels7d.blankReferringDoctor += counters.blankReferringDoctor ?? 0;

      if (syncedMs >= since24h.getTime()) {
        rows24h += row.rowsServed;
        pulls24h += 1;
        validationFailures24h += row.validationFailures;
        sentinels24h.ageSuspicious += counters.ageSuspicious ?? 0;
        sentinels24h.placeholderDob += counters.placeholderDob ?? 0;
        sentinels24h.blankAccession += counters.blankAccession ?? 0;
        sentinels24h.blankReferringDoctor += counters.blankReferringDoctor ?? 0;
      }
    }

    const lastSyncPerStudio = [...lastBySource.values()].sort(
      (a, b) => new Date(b.syncedAt).getTime() - new Date(a.syncedAt).getTime(),
    );

    res.json({
      ok: true,
      asOf: new Date(now).toISOString(),
      lastSyncPerStudio,
      totals24h: {
        pulls: pulls24h,
        rowsServed: rows24h,
        validationFailures: validationFailures24h,
        sentinels: sentinels24h,
      },
      totals7d: {
        pulls: pulls7d,
        rowsServed: rows7d,
        validationFailures: validationFailures7d,
        sentinels: sentinels7d,
      },
    });
  } catch (err) {
    logger.error({ err }, "reporting-studio audit failed");
    res.status(500).json({ error: "audit query failed" });
  }
});

// ── GET /billing-status ──────────────────────────────────────────────────────
router.get("/billing-status", async (req, res) => {
  try {
    const raw = typeof req.query.accessions === "string" ? req.query.accessions : "";
    const accessions = raw
      .split(",")
      .map((a) => a.trim())
      .filter(Boolean);
    if (accessions.length === 0) {
      res.json({});
      return;
    }

    const rows = await db
      .select({
        accessionNumber: radiologyWorklistTable.accessionNumber,
        billId: radiologyStudiesTable.billId,
        studyAccession: radiologyStudiesTable.accessionNumber,
      })
      .from(radiologyWorklistTable)
      .leftJoin(radiologyStudiesTable, eq(radiologyWorklistTable.studyId, radiologyStudiesTable.id))
      .where(inArray(radiologyWorklistTable.accessionNumber, accessions));

    // Also resolve accessions that exist only on radiology_studies (billed, no PACS row).
    const found = new Set(rows.map((r) => r.accessionNumber).filter(Boolean) as string[]);
    const missing = accessions.filter((a) => !found.has(a));
    let studyOnly: Array<{ accessionNumber: string; billId: number | null }> = [];
    if (missing.length > 0) {
      studyOnly = await db
        .select({
          accessionNumber: radiologyStudiesTable.accessionNumber,
          billId: radiologyStudiesTable.billId,
        })
        .from(radiologyStudiesTable)
        .where(inArray(radiologyStudiesTable.accessionNumber, missing));
    }

    const billIds = [...rows, ...studyOnly]
      .map((r) => r.billId)
      .filter((id): id is number => typeof id === "number" && Number.isFinite(id));
    const billingMap = await billingStatusForBillIds([...new Set(billIds)]);

    const result: Record<string, StudioBillingStatus> = {};
    for (const r of rows) {
      if (!r.accessionNumber) continue;
      const status = r.billId != null ? billingMap.get(r.billId) ?? null : null;
      if (status != null) result[r.accessionNumber] = status;
    }
    for (const r of studyOnly) {
      const status = r.billId != null ? billingMap.get(r.billId) ?? null : null;
      if (status != null) result[r.accessionNumber] = status;
    }

    res.json(result);
  } catch (err) {
    logger.error({ err }, "reporting-studio billing-status failed");
    res.status(500).json({ error: "billing-status query failed" });
  }
});

// ── POST /finalize ───────────────────────────────────────────────────────────
router.post("/finalize", async (req, res) => {
  try {
    const b = (req.body ?? {}) as {
      accessionNumber?: string;
      worklistId?: string | number;
      reportText?: {
        technique?: string;
        findings?: string;
        impression?: string;
        recommendation?: string;
      };
      radiologistName?: string;
      radiologistRegNumber?: string;
      finalizedAt?: string;
      pdfUrl?: string;
      /** Owner-approved policy A3: the Studio relay passes this after its own
       * finalize confirmation when the billed examination has no linked images. */
      confirmUnlinked?: boolean;
      /** F2 ruling 3: the same override contract the three in-app doors take —
       * an explicit boolean plus a reason of at least fifteen characters. */
      contentOverride?: boolean;
      contentOverrideReason?: string;
    };

    const accessionNumber = typeof b.accessionNumber === "string" ? b.accessionNumber.trim() : "";
    const worklistIdNum =
      b.worklistId != null && String(b.worklistId).trim() !== ""
        ? Number(b.worklistId)
        : NaN;

    if (!accessionNumber && !Number.isFinite(worklistIdNum)) {
      res.status(400).json({ ok: false, error: "accessionNumber or worklistId is required" });
      return;
    }

    let existing: typeof radiologyWorklistTable.$inferSelect | undefined;
    if (Number.isFinite(worklistIdNum)) {
      const [row] = await db
        .select()
        .from(radiologyWorklistTable)
        .where(eq(radiologyWorklistTable.id, worklistIdNum))
        .limit(1);
      existing = row;
    }
    if (!existing && accessionNumber) {
      const [row] = await db
        .select()
        .from(radiologyWorklistTable)
        .where(eq(radiologyWorklistTable.accessionNumber, accessionNumber))
        .orderBy(desc(radiologyWorklistTable.updatedAt))
        .limit(1);
      existing = row;
    }

    if (!existing) {
      res.status(404).json({ ok: false, error: "Worklist entry not found" });
      return;
    }

    // Idempotent: already finalized → success, no duplicate billing/report.
    if (FINAL_STATUSES.has(existing.status)) {
      if (typeof b.pdfUrl === "string" && b.pdfUrl.trim()) {
        await db
          .update(radiologyWorklistTable)
          .set({
            dicomMetadata: mergePdfUrlIntoMetadata(existing.dicomMetadata, b.pdfUrl.trim()),
            updatedAt: new Date(),
          })
          .where(eq(radiologyWorklistTable.id, existing.id));
      }
      res.json({ ok: true, idempotent: true });
      return;
    }

    // Same billing-link helper the ERP UI uses before finalize.
    const linkResult = await autoLinkBilledStudyForWorklist(existing.id, "reporting-studio");
    if (linkResult.linked && linkResult.studyId) {
      const [refreshed] = await db
        .select()
        .from(radiologyWorklistTable)
        .where(eq(radiologyWorklistTable.id, existing.id))
        .limit(1);
      if (refreshed) existing = refreshed;
    }

    // Owner-approved policy A3 — one classification shared by every finalize gate:
    // APPROVED/GREEN/YELLOW pass (YELLOW was the state that blocked live USG
    // report-back with 409s while billing identity was never in doubt), REJECTED
    // and RED refuse, and an examination with no linked images finalizes only
    // after ONE explicit confirmation relayed as confirmUnlinked.
    const matchClass = classifyFinalizeMatch({
      matchScore: existing.matchScore,
      matchDecision: existing.matchDecision,
      matchWarnings: existing.matchWarnings,
      hasLinkedStudy: existing.studyId != null,
    });
    if (matchClass === "REFUSED" || (matchClass === "CONFIRM_UNLINKED" && b.confirmUnlinked !== true)) {
      const code = matchClass === "CONFIRM_UNLINKED" ? "UNLINKED_CONFIRM_REQUIRED" : "MATCH_GATE_BLOCKED";
      const error = matchClass === "CONFIRM_UNLINKED"
        ? "This worklist row is not linked to a billed examination, so its images cannot be verified against it. Relink the study in the ERP, or confirm once to finalize without images."
        : "Match Center identity is unresolved. The recorded match contradicts this study (possible wrong patient or examination). Resolve it in the ERP before finalizing from Studio.";
      res.status(409).json({ ok: false, error, code, worklistId: existing.id, matchScore: existing.matchScore });
      return;
    }

    if (isObstetricUsgStudy(existing.modality, existing.studyDescription)) {
      const compliance = await checkPcpndtFormFCompliance(existing.patientId);
      if (!compliance.compliant) {
        res.status(409).json({
          ok: false,
          error:
            "Obstetric/fetal ultrasound requires a complete PCPNDT Form F before finalize. Complete Form F in the ERP, then retry.",
        });
        return;
      }
    }

    // PR-1 (F1) requirement 4 — this relay writes status='pending_verification'
    // and a signedAt directly, so it is a signing door and gets the same
    // certificate. Refused here it writes NOTHING: no report row, no worklist
    // stamp, no audit — the Studio retry is safe.
    //
    // The certificate is asked twice on purpose. Once now, cheaply, before any
    // work, so a clinic with nothing published is refused up front; once more
    // inside the insert transaction below, where the freeze also captures the
    // patient identity — the half that can only be checked against the row this
    // request is creating.
    const certificate = await resolvePublishedTemplateForSigning({ copyType: "standard" });
    if (!certificate.ok) {
      res.status(409).json({
        ok: false,
        worklistId: existing.id,
        ...signedPresentationRefusalBody("template", certificate.templateKey),
      });
      return;
    }

    // The Studio authenticates with a shared service key, so there is no
    // session and no person here to derive identity or time from — the relay's
    // own values are the only candidates. They are therefore bounded rather
    // than trusted: the name is length-capped and whitespace-collapsed so it
    // cannot smuggle content into a signature block, and the instant is refused
    // if it is unparseable or in the future, because a future-dated signature
    // post-dates the evidence for whatever it signs. The server's own receipt
    // time is always recorded alongside, so the stored instant is never the
    // only authority on when this became a signed artifact.
    const serverReceivedAt = new Date();
    const radiologistName = boundRelayedPersonName(b.radiologistName, "Reporting Studio");
    const relayedInstant = resolveRelayedInstant(b.finalizedAt, serverReceivedAt);
    const finalizedAt = relayedInstant.at;
    const reportText = b.reportText ?? {};
    const bodyHtml = buildReportBody(reportText);
    const impression =
      typeof reportText.impression === "string" ? reportText.impression.trim() : "";

    // F2 (owner ruling 3, 2026-11-06) — the fourth signing door. This relay
    // writes `status='pending_verification'` and a `signedAt` itself, so it
    // issues a signed clinical document, and until now it was the one door with
    // no content check on it: PR-1 gave it the presentation certificate and the
    // blank-body guard never came this way. `buildReportBody` drops an empty
    // section rather than drawing its heading, so a Studio finalize that
    // dictated an Impression and left Findings out is precisely the report the
    // ruling names — signed paper that says nothing about the examination.
    //
    // Same contract as the three in-app doors, override included, because a
    // refusal the Studio cannot answer is a dead end for the clinic rather than
    // a control. The reason is mandatory and fifteen characters minimum, and it
    // is audited here under the same action a reviewer already reads elsewhere.
    // What is NOT the same: this door authenticates with a shared service key,
    // so the override arrives on the relay's word and names no person — the
    // audit row is therefore scoped to the worklist, and says
    // `source: "reporting-studio"` instead of pretending to be a signer's
    // statement.
    const studioContent = classifySignedReportBody(bodyHtml);
    const studioOverride = studioContent.level === "ok"
      ? null
      : readContentOverride({
        contentOverride: b.contentOverride,
        contentOverrideReason: b.contentOverrideReason,
      });
    if (studioContent.level !== "ok" && !studioOverride) {
      await auditLog({
        userId: null,
        userName: "reporting-studio",
        role: "service",
        action: "report_content_finalize_rejected",
        module: "radiology",
        entityType: "radiology_worklist",
        entityId: String(existing.id),
        newValue: JSON.stringify({
          level: studioContent.level,
          placeholders: studioContent.placeholders,
          sections: studioContent.emptySections,
          bodyLength: bodyHtml.length,
          accessionNumber: existing.accessionNumber ?? null,
          source: "reporting-studio",
        }),
        reason: `report_content_${studioContent.level}`,
      });
      res.status(409).json({
        ok: false,
        worklistId: existing.id,
        ...signedContentRefusal(studioContent),
      });
      return;
    }
    if (studioOverride) {
      await auditLog({
        userId: null,
        userName: "reporting-studio",
        role: "service",
        action: "signed_content_override",
        module: "radiology",
        entityType: "radiology_worklist",
        entityId: String(existing.id),
        newValue: JSON.stringify({
          level: studioContent.level,
          placeholders: studioContent.placeholders,
          sections: studioContent.emptySections,
          bodyLength: bodyHtml.length,
          accessionNumber: existing.accessionNumber ?? null,
          source: "reporting-studio",
        }),
        reason: studioOverride,
      });
    }

    let reportId: number | null = existing.reportId ?? null;
    // True only when THIS request inserted the signed row — the freeze-at-sign
    // below belongs to the request that created the artifact, not to an
    // idempotent replay against a report signed earlier.
    let createdReport = false;

    // Create patient_reports when a billed study (patient + test) is linked —
    // mirrors radiologyReportLifecycle.finalizeRadiologyReport.
    if (!reportId && existing.studyId) {
      const [study] = await db
        .select()
        .from(radiologyStudiesTable)
        .where(eq(radiologyStudiesTable.id, existing.studyId))
        .limit(1);

      if (study?.patientId && study.testId) {
        const [test] = await db
          .select({ name: testsTable.name })
          .from(testsTable)
          .where(eq(testsTable.id, study.testId))
          .limit(1);

        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const reportNumber = await nextReportNumber();
            // The signed row and its presentation freeze commit together or not at
            // all. Written as two auto-committing statements, a freeze failure left a
            // report stamped `pending_verification` with no frozen half — a signed
            // document whose print surface re-derives from live configuration, which
            // is exactly the state this PR exists to make unreachable. Riding the
            // insert also means the identity check sees the row as this request
            // created it, and a refusal rolls back to nothing so the Studio's retry
            // starts clean instead of creating a second report.
            const created = await db.transaction(async (tx) => {
              const [row] = await tx
                .insert(patientReportsTable)
                .values({
                reportNumber,
                type: "radiology",
                patientId: study.patientId,
                testId: study.testId,
                orderTestId: study.orderTestId,
                orderId: study.orderId,
                billId: study.billId,
                studyId: existing.id,
                title: `${test?.name ?? study.modality} — Report`,
                body: bodyHtml,
                impression: impression || null,
                status: "pending_verification",
                signedByName: radiologistName,
                signedAt: finalizedAt,
                createdBy: radiologistName,
                parameters: JSON.stringify({
                  modality: existing.modality,
                  studyDescription: existing.studyDescription,
                  accessionNumber: existing.accessionNumber,
                  studyInstanceUID: existing.studyInstanceUID,
                  radiologistRegNumber: b.radiologistRegNumber ?? null,
                  source: "reporting-studio",
                  // Authoritative receipt time, recorded next to the relayed
                  // `signedAt` so a signed row always carries a server-side
                  // instant even when the Studio supplied its own.
                  serverReceivedAt: serverReceivedAt.toISOString(),
                  ...(typeof b.pdfUrl === "string" && b.pdfUrl.trim()
                    ? { reportingStudioPdfUrl: b.pdfUrl.trim() }
                    : {}),
                }),
              })
                .returning();
              await freezeSignedReportPresentation(row.id, tx);
              return row;
            });
            reportId = created.id;
            createdReport = true;

            // Mirror peerReview.finalizeReport on the billed study row.
            await db
              .update(radiologyStudiesTable)
              .set({
                finalReport: bodyHtml,
                finalReportedBy: radiologistName,
                finalReportedAt: finalizedAt,
                status: "reported_final",
                updatedAt: new Date(),
              })
              .where(eq(radiologyStudiesTable.id, study.id));
            break;
          } catch (err) {
            // The certificate refused the freeze, so the transaction rolled back and
            // NOTHING was written: no report row, no worklist stamp, no audit. That
            // is a 409 in the same words the three in-app doors use, and it has to
            // be answered before the duplicate-key test below — an insert whose
            // freeze was refused fails identically on every retry, so falling
            // through would trade an actionable refusal for three pointless attempts
            // and a 500 that says "Failed to create patient report".
            if (err instanceof SignedPresentationCertificateError) {
              logger.warn(
                { fault: err.fault, templateKey: err.templateKey, worklistId: existing.id },
                "reporting-studio finalize refused by the signing certificate",
              );
              res.status(409).json({
                ok: false,
                worklistId: existing.id,
                ...signedPresentationRefusalBody(err.fault, err.templateKey),
              });
              return;
            }
            const msg = err instanceof Error ? err.message : String(err);
            if (!/duplicate key|unique/i.test(msg) || attempt === 2) {
              logger.error({ err }, "reporting-studio patient_reports insert failed");
              res.status(500).json({ ok: false, error: "Failed to create patient report" });
              return;
            }
          }
        }
      }
    }

    // The freeze above belongs to the request that SIGNED. A row this request did
    // not create is the other case: the worklist can already point at a report an
    // earlier relay signed — before this gate existed, so possibly with no frozen
    // half at all, which is the state this PR exists to make unreachable. The
    // freeze is therefore offered here too, and it is idempotent by construction
    // (unique report_id + `onConflictDoNothing`): a row that already has one keeps
    // its first snapshot, and a linked row that was never signed is left alone
    // rather than pinned to a presentation it did not agree to. Best-effort and
    // LOUD, by the same rule as the image freeze below — refusing here could not
    // un-sign a row an earlier request already signed; it would only wedge the
    // Studio's retry against a document that is already delivered.
    if (!createdReport && reportId) {
      try {
        const [prior] = await db
          .select({ signedAt: patientReportsTable.signedAt })
          .from(patientReportsTable)
          .where(eq(patientReportsTable.id, reportId))
          .limit(1);
        if (prior?.signedAt && !(await getReportPresentationFreeze(reportId))) {
          await freezeSignedReportPresentation(reportId);
          logger.warn(
            { reportId, worklistId: existing.id },
            "studio relay healed a signed report that had no presentation freeze",
          );
        }
      } catch (err) {
        logger.error(
          { err, reportId, worklistId: existing.id },
          "signed report has no presentation freeze and could not be healed — its print surface re-derives from live configuration",
        );
      }
    }

    const updates: Partial<typeof radiologyWorklistTable.$inferInsert> = {
      status: "REPORT_FINAL",
      deliveryStatus: "READY_TO_SEND",
      assignedRadiologist: radiologistName,
      updatedAt: new Date(),
      lockUserId: null,
      lockUserName: null,
      lockTime: null,
      lockLastActivityAt: null,
      lockWorkstation: null,
    };
    if (reportId) updates.reportId = reportId;
    if (typeof b.pdfUrl === "string" && b.pdfUrl.trim()) {
      updates.dicomMetadata = mergePdfUrlIntoMetadata(existing.dicomMetadata, b.pdfUrl.trim());
    }

    const [updated] = await db
      .update(radiologyWorklistTable)
      .set(updates)
      .where(
        and(
          eq(radiologyWorklistTable.id, existing.id),
          notInArray(radiologyWorklistTable.status, ["REPORT_FINAL", "DELIVERED"]),
        ),
      )
      .returning();

    if (!updated) {
      // Concurrent finalize won the race — still idempotent success.
      res.json({ ok: true, idempotent: true });
      return;
    }

    await db.insert(radiologyAuditLogTable).values({
      worklistId: existing.id,
      accessionNumber: existing.accessionNumber,
      action: "REPORT_FINAL",
      actor: radiologistName,
      details: JSON.stringify({
        source: "reporting-studio",
        reportId,
        radiologistRegNumber: b.radiologistRegNumber ?? null,
        finalizedAt: finalizedAt.toISOString(),
        // Provenance of the two relayed values that became the signature:
        // whether the instant came from the Studio or was replaced by the
        // server clock, and why. `identitySource: "relay"` is recorded rather
        // than disguised as a session — a shared key carries no person.
        serverReceivedAt: serverReceivedAt.toISOString(),
        finalizedAtSource: relayedInstant.source,
        finalizedAtRejected: relayedInstant.rejected,
        identitySource: "relay",
        pdfUrl: typeof b.pdfUrl === "string" ? b.pdfUrl : null,
        linkedStudyId: linkResult.studyId ?? existing.studyId ?? null,
      }),
    });

    // The same freeze-at-sign the three in-app signing paths perform
    // (#1158/#1160): a mixed workflow that attaches report images in the ERP
    // workspace and finalizes from the Studio would otherwise sign a report
    // whose picker refs vanish from the delivered print/PDF (case C is
    // frozen-only). Best-effort by the same rule — a failure degrades to the
    // old behavior and is logged, never thrown over a signed report.
    if (createdReport) {
      try {
        const [relayDraft] = await db
          .select({ id: radiologyReportDraftsTable.id })
          .from(radiologyReportDraftsTable)
          .where(eq(radiologyReportDraftsTable.worklistId, existing.id))
          .orderBy(desc(radiologyReportDraftsTable.updatedAt), desc(radiologyReportDraftsTable.id))
          .limit(1);
        if (relayDraft) {
          await freezeUncoveredImageRefsForSign(relayDraft.id, {
            studyId: existing.studyId ?? null,
            patientId: existing.patientId ?? null,
            accessionNumber: existing.accessionNumber ?? null,
            createdBy: radiologistName,
          });
        }
      } catch (err) {
        logger.error({ err, worklistId: existing.id }, "freeze-at-studio-relay failed (signed report unaffected)");
      }
    }

    res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, "reporting-studio finalize failed");
    const message = err instanceof Error ? err.message : "finalize failed";
    res.status(500).json({ ok: false, error: message });
  }
});

export default router;
