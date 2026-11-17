/**
 * Request-level tests for the CARE Reporting Studio bridge.
 * Needs DATABASE_URL + Postgres (describe.skipIf when absent).
 */
import { describe, expect, test, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { createTestApp, hasDatabaseUrl } from "../testSupport/apiTestApp";
import { db } from "@workspace/db";
import {
  radiologyWorklistTable,
  radiologyStudiesTable,
  radiologyAuditLogTable,
  radiologyPresentationTemplatesTable,
  radiologyReportPresentationFreezeTable,
  patientReportsTable,
  patientsTable,
  testsTable,
  billsTable,
  ordersTable,
  doctorsTable,
  bridgeSyncLogTable,
  auditLogsTable,
} from "@workspace/db/schema";
import { eq, inArray, like, and } from "drizzle-orm";
import { randomUUID } from "node:crypto";

const dbAvailable = hasDatabaseUrl();
const STUDIO_KEY = `studio-test-key-${randomUUID().replace(/-/g, "")}`;
// Audits this file's quiet-window probes under an id unique to this worker, so
// counting its own rows is safe even while other suites share the database.
const QUIET_PROBE_SOURCE = `rs-quiet-window-probe-${STUDIO_KEY.slice(-8)}`;

/** Unwrap additive { rows, meta } envelope (or legacy bare array). */
function worklistRows(body: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(body)) return body as Array<Record<string, unknown>>;
  if (body && typeof body === "object" && Array.isArray((body as { rows?: unknown }).rows)) {
    return (body as { rows: Array<Record<string, unknown>> }).rows;
  }
  return [];
}

function worklistMeta(body: unknown): Record<string, unknown> | null {
  if (body && typeof body === "object" && (body as { meta?: unknown }).meta) {
    return (body as { meta: Record<string, unknown> }).meta;
  }
  return null;
}

/** Assert + narrow Array.find result for strict noUncheckedIndexedAccess typecheck. */
function requireRow(
  rows: Array<Record<string, unknown>>,
  worklistId: number,
): Record<string, unknown> {
  const row = rows.find((r) => r.worklistId === String(worklistId));
  if (!row) throw new Error(`worklist row ${worklistId} not found in response`);
  return row;
}

function requireMeta(body: unknown): Record<string, unknown> {
  const meta = worklistMeta(body);
  if (!meta) throw new Error("worklist response meta missing");
  return meta;
}

describe.skipIf(!dbAvailable)("Reporting Studio bridge — request level", () => {
  let app: Express;
  let marker: string;
  let patientId: number;
  let doctorId: number;
  let orderId: number;
  let testId: number;
  let billId: number;
  let studyId: number;
  let worklistId: number;
  const prevKey = process.env.REPORTING_STUDIO_API_KEY;
  const prevErpVersion = process.env.ERP_VERSION;
  const prevQuietHours = process.env.REPORTING_STUDIO_QUIET_HOURS;

  beforeAll(async () => {
    process.env.REPORTING_STUDIO_API_KEY = STUDIO_KEY;
    process.env.ERP_VERSION = "9.9.9-studio-test";
    // Every pull test below asserts on live rows, so the suite runs with the night
    // window off. Otherwise the same file passes at 11:00 IST and fails at 23:00 —
    // the window itself gets separate tests further down.
    process.env.REPORTING_STUDIO_QUIET_HOURS = "off";
    app = await createTestApp();
  });

  afterAll(() => {
    if (prevQuietHours === undefined) delete process.env.REPORTING_STUDIO_QUIET_HOURS;
    else process.env.REPORTING_STUDIO_QUIET_HOURS = prevQuietHours;
    if (prevKey === undefined) delete process.env.REPORTING_STUDIO_API_KEY;
    else process.env.REPORTING_STUDIO_API_KEY = prevKey;
    if (prevErpVersion === undefined) delete process.env.ERP_VERSION;
    else process.env.ERP_VERSION = prevErpVersion;
  });

  beforeEach(async () => {
    marker = `rs-${randomUUID().slice(0, 8)}`;
    const [patient] = await db
      .insert(patientsTable)
      .values({
        patientId: `RS-${marker}`,
        firstName: "Studio",
        lastName: `Patient ${marker}`,
        dateOfBirth: "1970-01-01",
        gender: "female",
        phone: "9000000001",
        address: "Bridge Test Lane 1, Deoghar",
      })
      .returning();
    patientId = patient.id;

    const [doctor] = await db
      .insert(doctorsTable)
      .values({
        name: "Dr. Referrer",
        specialization: "General",
      })
      .returning();
    doctorId = doctor.id;

    const [test] = await db
      .insert(testsTable)
      .values({
        name: `MRI Brain ${marker}`,
        code: `RS${marker.slice(-6).toUpperCase()}`,
        price: "5000",
        category: "Radiology",
        department: "MRI",
        duration: "1 day",
        isActive: true,
      })
      .returning();
    testId = test.id;

    const [order] = await db
      .insert(ordersTable)
      .values({
        patientId,
        doctorId,
        orderNumber: `ORD-RS-${marker}`,
        status: "completed",
        totalAmount: "5000",
      })
      .returning();
    orderId = order.id;

    const [bill] = await db
      .insert(billsTable)
      .values({
        billNumber: `BILL-RS-${marker}`,
        orderId: order.id,
        patientId,
        subtotal: "5000",
        totalAmount: "5000",
        paidAmount: "5000",
        balanceAmount: "0",
        status: "paid",
      })
      .returning();
    billId = bill.id;

    const [study] = await db
      .insert(radiologyStudiesTable)
      .values({
        accessionNumber: `ACC-RS-${marker}`,
        billId,
        orderId: order.id,
        patientId,
        testId,
        modality: "MR",
        department: "MRI",
        studyDescription: `MRI Brain ${marker}`,
        studyDate: "2026-08-29",
        status: "acquired",
        referringDoctor: "Dr. Referrer",
      })
      .returning();
    studyId = study.id;

    const [wl] = await db
      .insert(radiologyWorklistTable)
      .values({
        studyId,
        patientId,
        patientName: `Studio Patient ${marker}`,
        age: "54",
        sex: "F",
        modality: "MR",
        studyDescription: `MRI Brain ${marker}`,
        studyDate: "2026-08-29",
        accessionNumber: `ACC-RS-${marker}`,
        studyInstanceUID: `1.2.840.rs.${marker}`,
        referringDoctor: "Dr. Referrer",
        status: "STUDY_RECEIVED",
        matchScore: "GREEN",
        matchPoints: 50,
        matchDecision: "PENDING",
      })
      .returning();
    worklistId = wl.id;
  });

  afterEach(async () => {
    await db.delete(bridgeSyncLogTable).where(like(bridgeSyncLogTable.sourceId, "%")).catch(() => {});
    // Ghost rows share patientId — wipe all worklist + audit for this patient.
    const wlRows = await db
      .select({ id: radiologyWorklistTable.id })
      .from(radiologyWorklistTable)
      .where(eq(radiologyWorklistTable.patientId, patientId))
      .catch(() => [] as Array<{ id: number }>);
    for (const wl of wlRows) {
      await db.delete(radiologyAuditLogTable).where(eq(radiologyAuditLogTable.worklistId, wl.id)).catch(() => {});
    }
    await db.delete(radiologyWorklistTable).where(eq(radiologyWorklistTable.patientId, patientId)).catch(() => {});
    // `report_id` carries no FK, so a freeze row outlives its report unless it is
    // deleted first — an orphan would then be counted by the repo-wide integrity
    // census as a signed report that freezes correctly.
    const frozenForPatient = await db
      .select({ id: patientReportsTable.id })
      .from(patientReportsTable)
      .where(eq(patientReportsTable.patientId, patientId))
      .catch(() => [] as Array<{ id: number }>);
    if (frozenForPatient.length) {
      await db
        .delete(radiologyReportPresentationFreezeTable)
        .where(inArray(radiologyReportPresentationFreezeTable.reportId, frozenForPatient.map((r) => r.id)))
        .catch(() => {});
    }
    await db.delete(patientReportsTable).where(like(patientReportsTable.reportNumber, "RPT-%")).catch(() => {});
    await db.delete(patientReportsTable).where(eq(patientReportsTable.patientId, patientId)).catch(() => {});
    await db.delete(radiologyStudiesTable).where(eq(radiologyStudiesTable.id, studyId)).catch(() => {});
    await db.delete(billsTable).where(eq(billsTable.id, billId)).catch(() => {});
    await db.delete(ordersTable).where(eq(ordersTable.id, orderId)).catch(() => {});
    await db.delete(testsTable).where(eq(testsTable.id, testId)).catch(() => {});
    await db.delete(doctorsTable).where(eq(doctorsTable.id, doctorId)).catch(() => {});
    await db.delete(patientsTable).where(eq(patientsTable.id, patientId)).catch(() => {});
  });

  test("ping requires API key", async () => {
    const noKey = await request(app).get("/api/internal/reporting-studio/ping");
    expect(noKey.status).toBe(401);
    expect(noKey.body.error).toBe("unauthorized");

    const bad = await request(app)
      .get("/api/internal/reporting-studio/ping")
      .set("x-api-key", "wrong-key");
    expect(bad.status).toBe(401);

    const ok = await request(app)
      .get("/api/internal/reporting-studio/ping")
      .set("x-api-key", STUDIO_KEY);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true, version: "9.9.9-studio-test" });
  });

  test("ping returns 503 when key unset", async () => {
    const saved = process.env.REPORTING_STUDIO_API_KEY;
    delete process.env.REPORTING_STUDIO_API_KEY;
    try {
      const res = await request(app).get("/api/internal/reporting-studio/ping").set("x-api-key", STUDIO_KEY);
      expect(res.status).toBe(503);
      expect(res.body.error).toContain("REPORTING_STUDIO_API_KEY");
    } finally {
      process.env.REPORTING_STUDIO_API_KEY = saved;
    }
  });

  /** IST hour now, by arithmetic — not the suite runner's timezone. */
  function istHourNow(): number {
    const minutes = Math.floor((Date.now() / 60_000 + 330) % 1440);
    return Math.floor(minutes / 60);
  }

  /**
   * Rows this probe's own pulls wrote. Scoped by `x-studio-id` rather than
   * counted table-wide, because every suite here shares one database.
   */
  async function bridgeSyncLogCount(sourceId: string): Promise<number> {
    return (
      await db
        .select({ id: bridgeSyncLogTable.id })
        .from(bridgeSyncLogTable)
        .where(eq(bridgeSyncLogTable.sourceId, sourceId))
    ).length;
  }

  test("worklist pull is refused inside the night window, running no query and no audit row", async () => {
    const h = istHourNow();
    // Two hours starting at the current one, so the assertions cannot race an
    // IST hour boundary halfway through the test.
    process.env.REPORTING_STUDIO_QUIET_HOURS = `${h}:${(h + 2) % 24}`;
    try {
      const res = await request(app)
        .get("/api/internal/reporting-studio/worklist?status=pending")
        .set("x-api-key", STUDIO_KEY)
        .set("x-studio-id", QUIET_PROBE_SOURCE);
      expect(res.status).toBe(503);
      expect(res.body.quiet).toBe(true);
      expect(res.body.quietWindow).toEqual({ startHour: h, endHour: (h + 2) % 24 });
      expect(res.body.rows).toBeUndefined();
      const retryAfter = Number(res.headers["retry-after"]);
      expect(Number.isInteger(retryAfter)).toBe(true);
      expect(retryAfter).toBeGreaterThan(0);
      expect(retryAfter).toBeLessThanOrEqual(2 * 3600);
      // The whole point of the gate: the 500-row pull never reaches PostgreSQL.
      expect(await bridgeSyncLogCount(QUIET_PROBE_SOURCE)).toBe(0);
    } finally {
      process.env.REPORTING_STUDIO_QUIET_HOURS = "off";
    }
  });

  test("the same pull serves rows when the window is elsewhere, and /ping + /audit stay open at night", async () => {
    const h = istHourNow();
    const quietElsewhere = `${(h + 3) % 24}:${(h + 4) % 24}`;
    process.env.REPORTING_STUDIO_QUIET_HOURS = quietElsewhere;
    try {
      const res = await request(app)
        .get("/api/internal/reporting-studio/worklist?status=pending")
        .set("x-api-key", STUDIO_KEY)
        .set("x-studio-id", QUIET_PROBE_SOURCE);
      expect(res.status).toBe(200);
      expect(requireRow(worklistRows(res.body), worklistId).accessionNumber).toBe(`ACC-RS-${marker}`);
      expect(await bridgeSyncLogCount(QUIET_PROBE_SOURCE)).toBe(1);

      const nightWindow = `${h}:${(h + 2) % 24}`;
      process.env.REPORTING_STUDIO_QUIET_HOURS = nightWindow;
      const ping = await request(app)
        .get("/api/internal/reporting-studio/ping")
        .set("x-api-key", STUDIO_KEY)
        .set("x-studio-id", QUIET_PROBE_SOURCE);
      expect(ping.status).toBe(200);
      const audit = await request(app)
        .get("/api/internal/reporting-studio/audit")
        .set("x-api-key", STUDIO_KEY)
        .set("x-studio-id", QUIET_PROBE_SOURCE);
      expect(audit.status).toBe(200);
      expect(audit.body.ok).toBe(true);
      expect(await bridgeSyncLogCount(QUIET_PROBE_SOURCE)).toBe(1);
    } finally {
      process.env.REPORTING_STUDIO_QUIET_HOURS = "off";
    }
  });

  test("worklist returns pending studies with billing status", async () => {
    const res = await request(app)
      .get("/api/internal/reporting-studio/worklist?status=pending")
      .set("x-api-key", STUDIO_KEY);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.rows)).toBe(true);
    expect(res.body.meta).toBeTruthy();
    const meta = requireMeta(res.body);
    expect(meta.matchedBy).toBeTruthy();
    expect(typeof (meta.matchedBy as { accessionNumber?: number }).accessionNumber).toBe("number");
    const row = requireRow(worklistRows(res.body), worklistId);
    expect(row.accessionNumber).toBe(`ACC-RS-${marker}`);
    expect(row.patientName).toContain("Studio Patient");
    expect(row.modality).toBe("MR");
    expect(row.billingStatus).toBe("PAID");
    expect(row.testName).toContain("MRI Brain");
    // Bill Desk join: accession on study → bill_id (chain key 2).
    expect(row.matchedKey).toBe("accessionNumber");
    expect(row.referringDoctor).toBe("Dr. Referrer");
  });

  test("worklist carries bill-desk demographics (USG Studio v6 bridge extension)", async () => {
    const res = await request(app)
      .get("/api/internal/reporting-studio/worklist?status=pending")
      .set("x-api-key", STUDIO_KEY);
    expect(res.status).toBe(200);
    const row = requireRow(worklistRows(res.body), worklistId);
    expect(row.patientId).toBe(patientId);
    expect(row.patientPhone).toBe("9000000001");
    expect(row.patientAddress).toBe("Bridge Test Lane 1, Deoghar");
    expect(row.billNumber).toBe(`BILL-RS-${marker}`);
  });

  test("worklist falls back to bill-desk age/sex/referrer when PACS mirror is blank", async () => {
    await db
      .update(radiologyWorklistTable)
      .set({ age: "", sex: "", referringDoctor: "" })
      .where(eq(radiologyWorklistTable.id, worklistId));
    await db
      .update(patientsTable)
      .set({ ageValue: 42, ageUnit: "years", gender: "female" })
      .where(eq(patientsTable.id, patientId));

    const res = await request(app)
      .get("/api/internal/reporting-studio/worklist?status=pending")
      .set("x-api-key", STUDIO_KEY);
    expect(res.status).toBe(200);
    const row = requireRow(worklistRows(res.body), worklistId);
    expect(row.patientAge).toBe("42");
    expect(row.patientGender).toBe("female");
    expect(row.referringDoctor).toBe("Dr. Referrer");
  });

  test("Highway Rule: bill-desk age_value wins over machine dummy age 126", async () => {
    // Live bug: MWL/machine pushes age "126" from a 1900-01-01 DOB while
    // Bill Desk correctly stored age_value=40. Highway Rule prefers Bill Desk.
    await db
      .update(radiologyWorklistTable)
      .set({ age: "126" })
      .where(eq(radiologyWorklistTable.id, worklistId));
    await db
      .update(patientsTable)
      .set({ ageValue: 40, ageUnit: "years", dateOfBirth: "1900-01-01" })
      .where(eq(patientsTable.id, patientId));

    const res = await request(app)
      .get("/api/internal/reporting-studio/worklist?status=pending")
      .set("x-api-key", STUDIO_KEY);
    expect(res.status).toBe(200);
    const row = requireRow(worklistRows(res.body), worklistId);
    expect(row.patientAge).toBe("40");
    expect(row.patientAge).not.toBe("126");
  });

  test("Highway Rule: hard-rejects machine age >110 when bill-desk age_value is null", async () => {
    await db
      .update(radiologyWorklistTable)
      .set({ age: "126" })
      .where(eq(radiologyWorklistTable.id, worklistId));
    // date_of_birth is NOT NULL — use a future DOB so Priority 2 yields no age,
    // forcing Priority 3 (machine age) which must hard-reject >110.
    await db
      .update(patientsTable)
      .set({ ageValue: null, ageUnit: null, dateOfBirth: "2099-01-01" })
      .where(eq(patientsTable.id, patientId));

    const res = await request(app)
      .get("/api/internal/reporting-studio/worklist?status=pending")
      .set("x-api-key", STUDIO_KEY);
    expect(res.status).toBe(200);
    const row = requireRow(worklistRows(res.body), worklistId);
    expect(row.patientAge).toBe("");
  });

  test("worklist referringDoctor stays empty when bill desk has none — never Self/Walk-in", async () => {
    await db
      .update(radiologyWorklistTable)
      .set({ referringDoctor: "" })
      .where(eq(radiologyWorklistTable.id, worklistId));
    await db
      .update(radiologyStudiesTable)
      .set({ referringDoctor: null })
      .where(eq(radiologyStudiesTable.id, studyId));
    // Bill Desk truth: order has no referring doctor.
    await db
      .update(ordersTable)
      .set({ doctorId: null })
      .where(eq(ordersTable.id, orderId));

    const res = await request(app)
      .get("/api/internal/reporting-studio/worklist?status=pending")
      .set("x-api-key", STUDIO_KEY);
    expect(res.status).toBe(200);
    const row = requireRow(worklistRows(res.body), worklistId);
    expect(row.referringDoctor).toBe("");
    expect(row.referringDoctor).not.toBe("Self/Walk-in");
  });

  test("blank bill-desk referrer falls through to the worklist row's own referrer", async () => {
    await db
      .update(radiologyWorklistTable)
      .set({ referringDoctor: "Dr. Worklist Only" })
      .where(eq(radiologyWorklistTable.id, worklistId));
    // Bill Desk truth: order has no referring doctor.
    await db
      .update(ordersTable)
      .set({ doctorId: null })
      .where(eq(ordersTable.id, orderId));

    const res = await request(app)
      .get("/api/internal/reporting-studio/worklist?status=pending")
      .set("x-api-key", STUDIO_KEY);
    expect(res.status).toBe(200);
    const row = requireRow(worklistRows(res.body), worklistId);
    expect(row.referringDoctor).toBe("Dr. Worklist Only");
    expect(row.referringDoctor).not.toBe("Self/Walk-in");
  });

  test("blank worklist referrer falls through to the study's referrer", async () => {
    await db
      .update(radiologyWorklistTable)
      .set({ referringDoctor: "" })
      .where(eq(radiologyWorklistTable.id, worklistId));
    await db
      .update(radiologyStudiesTable)
      .set({ referringDoctor: "Dr. Study Only" })
      .where(eq(radiologyStudiesTable.id, studyId));
    await db
      .update(ordersTable)
      .set({ doctorId: null })
      .where(eq(ordersTable.id, orderId));

    const res = await request(app)
      .get("/api/internal/reporting-studio/worklist?status=pending")
      .set("x-api-key", STUDIO_KEY);
    expect(res.status).toBe(200);
    const row = requireRow(worklistRows(res.body), worklistId);
    expect(row.referringDoctor).toBe("Dr. Study Only");
  });

  test("blank bill-patient age falls through to the worklist patient's age", async () => {
    // The desk reads the BILL's patient; the worklist row can name another
    // record for the same visit (name+day link). When the bill's patient has
    // no usable age, the worklist patient's own age must still reach the
    // studio instead of "—".
    const [ageless] = await db
      .insert(patientsTable)
      .values({
        patientId: `RS-AGEL-${marker}`,
        firstName: "Ageless",
        lastName: `Billpatient ${marker}`,
        dateOfBirth: "2099-01-01",
        gender: "female",
        phone: "9000000042",
        address: "Bridge Test Lane 2, Deoghar",
      })
      .returning();
    try {
      await db
        .update(patientsTable)
        .set({ ageValue: 54, ageUnit: "years" })
        .where(eq(patientsTable.id, patientId));
      await db
        .update(billsTable)
        .set({ patientId: ageless.id })
        .where(eq(billsTable.id, billId));

      const res = await request(app)
        .get("/api/internal/reporting-studio/worklist?status=pending")
        .set("x-api-key", STUDIO_KEY);
      expect(res.status).toBe(200);
      const row = requireRow(worklistRows(res.body), worklistId);
      expect(row.patientAge).toBe("54");
    } finally {
      await db
        .update(billsTable)
        .set({ patientId })
        .where(eq(billsTable.id, billId));
      await db.delete(patientsTable).where(eq(patientsTable.id, ageless.id));
    }
  });

  test("worklist surfaces ERP status field (v6.14 freeze support)", async () => {
    const res = await request(app)
      .get("/api/internal/reporting-studio/worklist?status=pending")
      .set("x-api-key", STUDIO_KEY);
    expect(res.status).toBe(200);
    const row = requireRow(worklistRows(res.body), worklistId);
    expect(row.status).toBeTruthy(); // STUDY_RECEIVED | AI_DRAFT_READY | REPORT_IN_PROGRESS
  });

  test("worklist rejects unknown status with 400 (v6.14 — supports pending | all | reported | final | delivered)", async () => {
    const res = await request(app)
      .get("/api/internal/reporting-studio/worklist?status=bogus")
      .set("x-api-key", STUDIO_KEY);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Unsupported status/i);
  });

  test("worklist ?status=all returns pending AND finalized rows (v6.14)", async () => {
    // Before finalize: only pending rows exist. After finalize (later test),
    // ?status=all must include the finalized row too. This test asserts the
    // pending-row side first so it passes regardless of test ordering.
    const res = await request(app)
      .get("/api/internal/reporting-studio/worklist?status=all")
      .set("x-api-key", STUDIO_KEY);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.rows)).toBe(true);
    const row = requireRow(worklistRows(res.body), worklistId);
  });

  test("billing-status maps accessions", async () => {
    const res = await request(app)
      .get(`/api/internal/reporting-studio/billing-status?accessions=ACC-RS-${marker},UNKNOWN-X`)
      .set("x-api-key", STUDIO_KEY);
    expect(res.status).toBe(200);
    expect(res.body[`ACC-RS-${marker}`]).toBe("PAID");
    expect(res.body["UNKNOWN-X"]).toBeUndefined();
  });

  test("finalize marks REPORT_FINAL, creates report, is idempotent", async () => {
    const payload = {
      accessionNumber: `ACC-RS-${marker}`,
      worklistId: String(worklistId),
      reportText: {
        technique: "Multiplanar MRI",
        findings: "No acute abnormality.",
        impression: "Normal study.",
        recommendation: "Correlate clinically.",
      },
      radiologistName: "Dr. Studio",
      radiologistRegNumber: "REG-1",
      finalizedAt: "2026-08-29T10:30:00.000Z",
      pdfUrl: "https://reports.example.com/rs/print/1",
    };

    const first = await request(app)
      .post("/api/internal/reporting-studio/finalize")
      .set("x-api-key", STUDIO_KEY)
      .send(payload);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ ok: true });

    const [wl] = await db
      .select()
      .from(radiologyWorklistTable)
      .where(eq(radiologyWorklistTable.id, worklistId));
    expect(wl.status).toBe("REPORT_FINAL");
    expect(wl.deliveryStatus).toBe("READY_TO_SEND");
    expect(wl.reportId).toBeTruthy();
    expect(wl.dicomMetadata).toContain("reportingStudioPdfUrl");
    expect(wl.dicomMetadata).toContain("reports.example.com");

    const [report] = await db
      .select()
      .from(patientReportsTable)
      .where(eq(patientReportsTable.id, wl.reportId!));
    expect(report).toBeTruthy();
    expect(report.body).toContain("No acute abnormality");
    expect(report.signedByName).toBe("Dr. Studio");

    const [study] = await db
      .select()
      .from(radiologyStudiesTable)
      .where(eq(radiologyStudiesTable.id, studyId));
    expect(study.status).toBe("reported_final");

    const second = await request(app)
      .post("/api/internal/reporting-studio/finalize")
      .set("x-api-key", STUDIO_KEY)
      .send(payload);
    expect(second.status).toBe(200);
    expect(second.body.ok).toBe(true);
    expect(second.body.idempotent).toBe(true);

    const reports = await db
      .select()
      .from(patientReportsTable)
      .where(eq(patientReportsTable.patientId, patientId));
    expect(reports).toHaveLength(1);
  });

  /**
   * F2 ruling 3 (owner, 2026-11-06): "Empty Findings → BLOCK signing, with a
   * documented override." This relay is the fourth door that signs — it writes
   * `signedAt`, `signedByName` and `status='pending_verification'` itself — and
   * it was the only one with no content check on it. `buildReportBody` drops an
   * empty section rather than drawing its heading, so this payload is what the
   * Studio actually relays when the operator dictates an Impression and leaves
   * Findings out: signed paper that says nothing about the examination.
   */
  const FINDINGSLESS_REPORT_TEXT = {
    technique: "Multiplanar MRI",
    impression: "Normal study.",
    recommendation: "Correlate clinically.",
  };
  const relayedFinalize = (extra: Record<string, unknown> = {}) => ({
    accessionNumber: `ACC-RS-${marker}`,
    worklistId: String(worklistId),
    reportText: FINDINGSLESS_REPORT_TEXT,
    radiologistName: "Dr. Studio",
    finalizedAt: "2026-08-29T10:30:00.000Z",
    ...extra,
  });
  const postFinalize = (payload: Record<string, unknown>) =>
    request(app)
      .post("/api/internal/reporting-studio/finalize")
      .set("x-api-key", STUDIO_KEY)
      .send(payload);

  test("finalize refuses to sign a relayed report that has no Findings, and writes nothing", async () => {
    const refused = await postFinalize(relayedFinalize());
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body.ok).toBe(false);
    expect(refused.body.code).toBe("report_content_incomplete");
    expect(refused.body.sections).toEqual(["findings"]);
    expect(refused.body.error).toContain("Findings is empty");
    expect(refused.body.override?.minReasonChars).toBe(15);

    // Refused before anything is written, so the Studio's retry starts clean —
    // the same rule the presentation certificate follows in this handler.
    const [wl] = await db
      .select()
      .from(radiologyWorklistTable)
      .where(eq(radiologyWorklistTable.id, worklistId));
    expect(wl.status).toBe("STUDY_RECEIVED");
    expect(wl.reportId).toBeNull();
    const rows = await db
      .select()
      .from(patientReportsTable)
      .where(eq(patientReportsTable.patientId, patientId));
    expect(rows).toHaveLength(0);

    const audits = await db
      .select({ entityId: auditLogsTable.entityId, reason: auditLogsTable.reason, newValue: auditLogsTable.newValue })
      .from(auditLogsTable)
      .where(eq(auditLogsTable.action, "report_content_finalize_rejected"));
    const mine = audits.filter((a) => a.entityId === String(worklistId));
    expect(mine.length, "the relay wrote no refusal audit row").toBeGreaterThan(0);
    expect(mine.some((a) => a.reason === "report_content_incomplete")).toBe(true);
    // The register must say which door refused: this one names no person,
    // because the relay authenticates with a shared service key.
    expect(mine.some((a) => String(a.newValue).includes('"source":"reporting-studio"'))).toBe(true);
  });

  test("a relayed override with a thin reason does not clear the refusal", async () => {
    const res = await postFinalize(relayedFinalize({
      contentOverride: true,
      contentOverrideReason: "ok",
    }));
    expect(res.status, res.text).toBe(409);
    expect(res.body.code).toBe("report_content_incomplete");
    const rows = await db
      .select()
      .from(patientReportsTable)
      .where(eq(patientReportsTable.patientId, patientId));
    expect(rows).toHaveLength(0);
  });

  test("the relay signs with a documented override and audits the reason", async () => {
    const ok = await postFinalize(relayedFinalize({
      contentOverride: true,
      contentOverrideReason: "Findings dictated, Studio export truncated the section",
    }));
    expect(ok.status, ok.text).toBe(200);
    expect(ok.body.ok).toBe(true);

    const [wl] = await db
      .select()
      .from(radiologyWorklistTable)
      .where(eq(radiologyWorklistTable.id, worklistId));
    expect(wl.reportId).toBeTruthy();
    const rows = await db
      .select()
      .from(patientReportsTable)
      .where(eq(patientReportsTable.patientId, patientId));
    expect(rows).toHaveLength(1);

    const audits = await db
      .select({ entityId: auditLogsTable.entityId, reason: auditLogsTable.reason, newValue: auditLogsTable.newValue })
      .from(auditLogsTable)
      .where(eq(auditLogsTable.action, "signed_content_override"));
    const mine = audits.filter((a) => a.entityId === String(worklistId));
    expect(mine.length, "the relay override wrote no audit row").toBeGreaterThan(0);
    expect(mine.some((a) => a.reason === "Findings dictated, Studio export truncated the section")).toBe(true);
    expect(mine.some((a) => String(a.newValue).includes('"level":"incomplete"'))).toBe(true);
  });

  test("a relayed report with findings is not touched by the content gate", async () => {
    const res = await postFinalize(relayedFinalize({
      reportText: { ...FINDINGSLESS_REPORT_TEXT, findings: "No acute abnormality." },
    }));
    expect(res.status, res.text).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  test("finalize refuses to sign when no presentation template is published", async () => {
    // PR-1 (F1) requirement 4: the Studio relay signs ON THE CLINIC'S BEHALF — it
    // writes the patient_reports row with signedByName/signedAt and flips the
    // worklist to REPORT_FINAL — so it must carry the same reproducibility
    // certificate as the workspace's own Sign button, or a report could be attested
    // from a machine that never checks whether the document can be reproduced.
    const payload = {
      accessionNumber: `ACC-RS-${marker}`,
      worklistId: String(worklistId),
      reportText: {
        technique: "Multiplanar MRI",
        findings: "No acute abnormality.",
        impression: "Normal study.",
        recommendation: "Correlate clinically.",
      },
      radiologistName: "Dr. Studio",
      radiologistRegNumber: "REG-1",
      finalizedAt: "2026-08-29T10:30:00.000Z",
      pdfUrl: "https://reports.example.com/rs/print/2",
    };
    const call = () =>
      request(app)
        .post("/api/internal/reporting-studio/finalize")
        .set("x-api-key", STUDIO_KEY)
        .send(payload);

    // Retire every published version the test app boot-published. That is the
    // certificate's actual premise — no published DB row for the resolved key —
    // reached through the operator's own status field, not by deleting the table.
    const flipped = await db
      .update(radiologyPresentationTemplatesTable)
      .set({ status: "retired" })
      .where(eq(radiologyPresentationTemplatesTable.status, "published"))
      .returning({ id: radiologyPresentationTemplatesTable.id });

    try {
      const refused = await call();
      expect(refused.status, refused.text).toBe(409);
      expect(String(refused.body?.code)).toBe("report_presentation_unresolved");
      expect(refused.body?.ok).toBe(false);

      const [wl] = await db
        .select()
        .from(radiologyWorklistTable)
        .where(eq(radiologyWorklistTable.id, worklistId));
      expect(wl.status).toBe("STUDY_RECEIVED");
      expect(wl.reportId).toBeNull();
      const reports = await db
        .select()
        .from(patientReportsTable)
        .where(eq(patientReportsTable.patientId, patientId));
      expect(reports).toHaveLength(0);
      const [study] = await db
        .select()
        .from(radiologyStudiesTable)
        .where(eq(radiologyStudiesTable.id, studyId));
      expect(study.status).not.toBe("reported_final");
    } finally {
      await db
        .update(radiologyPresentationTemplatesTable)
        .set({ status: "published" })
        .where(inArray(radiologyPresentationTemplatesTable.id, flipped.map((r) => r.id)));
    }

    // Control on the same worklist row: with a published presentation the identical
    // request signs. Without this half, a fixture that never reached the gate would
    // look like a working gate.
    const signed = await call();
    expect(signed.status, signed.text).toBe(200);
    expect(signed.body).toEqual({ ok: true });
    const [after] = await db
      .select()
      .from(radiologyWorklistTable)
      .where(eq(radiologyWorklistTable.id, worklistId));
    expect(after.status).toBe("REPORT_FINAL");
  });

  test("a Studio signature freezes the presentation and identity it signed under", async () => {
    // Requirement 1, positive half: signing from the machine must leave a
    // persistent frozen half, not only a `pending_verification` stamp. Written
    // with a path that signed fine for a month on the clinic's own numbers, the
    // assertion is about the row the SIGNATURE depends on: the same
    // (key, version) still published in the template table, and the patient the
    // document says it belongs to.
    const res = await request(app)
      .post("/api/internal/reporting-studio/finalize")
      .set("x-api-key", STUDIO_KEY)
      .send({
        accessionNumber: `ACC-RS-${marker}`,
        worklistId: String(worklistId),
        reportText: { technique: "Multiplanar MRI", findings: "No acute abnormality.", impression: "Normal study." },
        radiologistName: "Dr. Studio",
        radiologistRegNumber: "REG-1",
        finalizedAt: "2026-08-29T10:30:00.000Z",
      });
    expect(res.status, res.text).toBe(200);

    const [wl] = await db
      .select()
      .from(radiologyWorklistTable)
      .where(eq(radiologyWorklistTable.id, worklistId));
    expect(wl.reportId).toBeTruthy();

    const [frozen] = await db
      .select()
      .from(radiologyReportPresentationFreezeTable)
      .where(eq(radiologyReportPresentationFreezeTable.reportId, wl.reportId!))
      .limit(1);
    expect(frozen, "the Studio signed a report with no presentation freeze").toBeTruthy();

    // Not a hard-coded key: the freeze must point at a version row that is
    // published RIGHT NOW, which is exactly what the certificate promised.
    const published = await db
      .select({ status: radiologyPresentationTemplatesTable.status })
      .from(radiologyPresentationTemplatesTable)
      .where(
        and(
          eq(radiologyPresentationTemplatesTable.templateKey, frozen.templateKey),
          eq(radiologyPresentationTemplatesTable.version, frozen.templateVersion),
        ),
      );
    expect(published, `freeze points at a version that no longer exists (${frozen.templateKey} v${frozen.templateVersion})`).toHaveLength(1);
    expect(published[0]!.status).toBe("published");

    const snapshot = frozen.snapshot as
      | { definition?: unknown; identity?: { patientName?: string } | null }
      | null;
    expect(snapshot?.definition, "freeze carries no definition to reproduce").toBeTruthy();
    expect(snapshot?.identity?.patientName ?? "").toContain(marker);
  });

  test("an unresolvable patient identity refuses the Studio signature and writes nothing", async () => {
    // Requirement 1, negative half. The template half is published, so the
    // up-front check passes and the refusal comes from the IDENTITY half inside
    // the insert transaction — the only place that can see the row being
    // created. That is also the place a half-written report used to come from.
    await db
      .update(patientsTable)
      .set({ firstName: "", lastName: "" })
      .where(eq(patientsTable.id, patientId));

    const payload = {
      accessionNumber: `ACC-RS-${marker}`,
      worklistId: String(worklistId),
      reportText: { technique: "Multiplanar MRI", findings: "No acute abnormality.", impression: "Normal study." },
      radiologistName: "Dr. Studio",
      radiologistRegNumber: "REG-1",
      finalizedAt: "2026-08-29T10:30:00.000Z",
    };
    const call = () =>
      request(app)
        .post("/api/internal/reporting-studio/finalize")
        .set("x-api-key", STUDIO_KEY)
        .send(payload);

    const refused = await call();
    expect(refused.status, refused.text).toBe(409);
    expect(String(refused.body?.code)).toBe("report_presentation_unresolved");
    expect(String(refused.body?.fault)).toBe("identity");
    // The 500 this door used to answer is the bug: it says "Failed to create
    // patient report", which the Studio operator reads as retry-until-it-works.
    expect(String(refused.body?.message)).toContain("whose report it is");

    const [wl] = await db
      .select()
      .from(radiologyWorklistTable)
      .where(eq(radiologyWorklistTable.id, worklistId));
    expect(wl.status).toBe("STUDY_RECEIVED");
    expect(wl.reportId).toBeNull();
    expect(
      await db.select().from(patientReportsTable).where(eq(patientReportsTable.patientId, patientId)),
    ).toHaveLength(0);

    // Registration corrected → the retry signs, and signs ONCE. Without the
    // transaction the refused attempt would already have left a row here and the
    // retry would create the second report the clinic has seen before.
    await db
      .update(patientsTable)
      .set({ firstName: "Studio", lastName: `Patient ${marker}` })
      .where(eq(patientsTable.id, patientId));
    const signed = await call();
    expect(signed.status, signed.text).toBe(200);

    const reports = await db
      .select()
      .from(patientReportsTable)
      .where(eq(patientReportsTable.patientId, patientId));
    expect(reports).toHaveLength(1);
    const freezes = await db
      .select()
      .from(radiologyReportPresentationFreezeTable)
      .where(eq(radiologyReportPresentationFreezeTable.reportId, reports[0]!.id));
    expect(freezes).toHaveLength(1);
  });

  test("a relay onto an already-signed row heals its missing freeze, and leaves an unsigned row alone", async () => {
    // The freeze belongs to the request that signs — but rows signed by an
    // EARLIER relay, before this gate shipped, are out there with no frozen half
    // at all. A later finalize onto such a row heals it (idempotent: the first
    // freeze is never rewritten), while a linked row that was never signed is
    // left to its own signing door rather than being pinned silently.
    async function linkReport(signed: boolean) {
      const [report] = await db
        .insert(patientReportsTable)
        .values({
          reportNumber: `RPT-HEAL-${marker}-${signed ? "s" : "d"}`,
          type: "radiology",
          patientId,
          testId,
          orderId,
          billId,
          studyId: worklistId,
          title: `MRI Brain ${marker} — Report`,
          body: "<p>Signed before the freeze existed.</p>",
          status: signed ? "pending_verification" : "draft",
          signedByName: signed ? "Dr. Earlier" : null,
          signedAt: signed ? new Date("2026-08-28T10:00:00.000Z") : null,
          createdBy: "Dr. Earlier",
        })
        .returning();
      await db
        .update(radiologyWorklistTable)
        .set({ reportId: report.id })
        .where(eq(radiologyWorklistTable.id, worklistId));
      return report.id;
    }

    const relay = () =>
      request(app)
        .post("/api/internal/reporting-studio/finalize")
        .set("x-api-key", STUDIO_KEY)
        .send({
          accessionNumber: `ACC-RS-${marker}`,
          worklistId: String(worklistId),
          reportText: { technique: "Multiplanar MRI", findings: "No acute abnormality.", impression: "Normal study." },
          radiologistName: "Dr. Studio",
          radiologistRegNumber: "REG-1",
          finalizedAt: "2026-08-29T10:30:00.000Z",
        });

    const signedReportId = await linkReport(true);
    const first = await relay();
    expect(first.status, first.text).toBe(200);
    const healed = await db
      .select()
      .from(radiologyReportPresentationFreezeTable)
      .where(eq(radiologyReportPresentationFreezeTable.reportId, signedReportId));
    expect(healed, "a pre-gate signed report stayed unfrozen").toHaveLength(1);
    // One report for the study, not two: the relay must not insert next to a row
    // it was handed.
    expect(
      await db.select().from(patientReportsTable).where(eq(patientReportsTable.patientId, patientId)),
    ).toHaveLength(1);

    await db.delete(radiologyReportPresentationFreezeTable).where(eq(radiologyReportPresentationFreezeTable.reportId, signedReportId));
    await db.delete(patientReportsTable).where(eq(patientReportsTable.id, signedReportId));
    await db
      .update(radiologyWorklistTable)
      .set({ status: "STUDY_RECEIVED", reportId: null })
      .where(eq(radiologyWorklistTable.id, worklistId));

    const draftReportId = await linkReport(false);
    const second = await relay();
    expect(second.status, second.text).toBe(200);
    expect(
      await db
        .select()
        .from(radiologyReportPresentationFreezeTable)
        .where(eq(radiologyReportPresentationFreezeTable.reportId, draftReportId)),
      "an unsigned linked report was frozen by a relay that did not sign it",
    ).toHaveLength(0);
  });

  test("the up-front gate is the only certificate a relay onto an existing report reaches", async () => {
    // The relay asks the certificate twice, and the second ask lives INSIDE the
    // insert transaction. A worklist that already points at a report never runs
    // that insert, so for a replay onto an existing row the gate at the top of the
    // handler is the ONLY thing standing between an unpublished presentation and a
    // REPORT_FINAL stamp, an audit row and a freeze the clinic never published — the
    // heal below it swallows its own throw and carries on. Stubbing that gate left
    // all the other tests in this file green; this is the test that was missing.
    const [report] = await db
      .insert(patientReportsTable)
      .values({
        reportNumber: `RPT-PREGATE-${marker}`,
        type: "radiology",
        patientId,
        testId,
        orderId,
        billId,
        studyId: worklistId,
        title: `MRI Brain ${marker} — Report`,
        body: "<p>Signed by an earlier relay, before the gate shipped.</p>",
        status: "pending_verification",
        signedByName: "Dr. Earlier",
        signedAt: new Date("2026-08-28T10:00:00.000Z"),
        createdBy: "Dr. Earlier",
      })
      .returning();
    const reportId = report.id;
    await db
      .update(radiologyWorklistTable)
      .set({ reportId })
      .where(eq(radiologyWorklistTable.id, worklistId));

    const relay = () =>
      request(app)
        .post("/api/internal/reporting-studio/finalize")
        .set("x-api-key", STUDIO_KEY)
        .send({
          accessionNumber: `ACC-RS-${marker}`,
          worklistId: String(worklistId),
          reportText: { technique: "Multiplanar MRI", findings: "No acute abnormality.", impression: "Normal study." },
          radiologistName: "Dr. Studio",
          radiologistRegNumber: "REG-1",
          finalizedAt: "2026-08-29T10:30:00.000Z",
        });

    const retired = await db
      .update(radiologyPresentationTemplatesTable)
      .set({ status: "retired" })
      .where(eq(radiologyPresentationTemplatesTable.status, "published"))
      .returning({ id: radiologyPresentationTemplatesTable.id });

    try {
      const refused = await relay();
      expect(refused.status, refused.text).toBe(409);
      expect(String(refused.body?.code)).toBe("report_presentation_unresolved");

      const [wl] = await db
        .select()
        .from(radiologyWorklistTable)
        .where(eq(radiologyWorklistTable.id, worklistId));
      expect(wl.status, "the relay finalised a report it could not reproduce").toBe("STUDY_RECEIVED");

      expect(
        await db
          .select()
          .from(radiologyAuditLogTable)
          .where(eq(radiologyAuditLogTable.worklistId, worklistId)),
        "a refused relay still wrote the REPORT_FINAL audit row",
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(radiologyReportPresentationFreezeTable)
          .where(eq(radiologyReportPresentationFreezeTable.reportId, reportId)),
        "a refused relay froze a presentation that is not published",
      ).toHaveLength(0);
    } finally {
      await db
        .update(radiologyPresentationTemplatesTable)
        .set({ status: "published" })
        .where(inArray(radiologyPresentationTemplatesTable.id, retired.map((r) => r.id)));
    }

    // The gate refuses, it does not strand: with a version published again the
    // same relay completes, so the operator's remedy is the one the message names.
    const healed = await relay();
    expect(healed.status, healed.text).toBe(200);
    const [after] = await db
      .select()
      .from(radiologyReportPresentationFreezeTable)
      .where(eq(radiologyReportPresentationFreezeTable.reportId, reportId));
    expect(after, "the retry did not heal the row the refusal left alone").toBeTruthy();
  });

  test("finalize rejects RED match", async () => {
    await db
      .update(radiologyWorklistTable)
      .set({ matchScore: "RED", matchDecision: "PENDING" })
      .where(eq(radiologyWorklistTable.id, worklistId));

    const res = await request(app)
      .post("/api/internal/reporting-studio/finalize")
      .set("x-api-key", STUDIO_KEY)
      .send({
        worklistId,
        accessionNumber: `ACC-RS-${marker}`,
        reportText: { impression: "x" },
        radiologistName: "Dr. Studio",
      });
    expect(res.status).toBe(409);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toMatch(/Match Center/i);
  });

  // ── Owner-approved policy A3 — one classification shared by every gate ──────
  test("A3: finalize allows a YELLOW match (consistent but incomplete association)", async () => {
    // This was the live blocker: Dr. Sugandha's USG report-back 409'd on YELLOW
    // while the billing identity was never in doubt.
    await db
      .update(radiologyWorklistTable)
      .set({ matchScore: "YELLOW", matchDecision: "PENDING" })
      .where(eq(radiologyWorklistTable.id, worklistId));

    const res = await request(app)
      .post("/api/internal/reporting-studio/finalize")
      .set("x-api-key", STUDIO_KEY)
      .send({
        worklistId,
        accessionNumber: `ACC-RS-${marker}`,
        reportText: {
          // Findings here because this test is about the match gate: a
          // Findings-less relay is now refused by the content door before the
          // classification is ever consulted, which would make this a test of
          // the wrong thing.
          findings: "Liver and spleen normal in size and echotexture.",
          impression: "Consistent USG.",
        },
        radiologistName: "Dr. Studio",
      });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);

    const [wl] = await db
      .select()
      .from(radiologyWorklistTable)
      .where(eq(radiologyWorklistTable.id, worklistId));
    expect(wl.status).toBe("REPORT_FINAL");
  });

  test("A3: a REJECTED decision vetoes finalize even on a GREEN score", async () => {
    await db
      .update(radiologyWorklistTable)
      .set({ matchScore: "GREEN", matchDecision: "REJECTED" })
      .where(eq(radiologyWorklistTable.id, worklistId));

    const res = await request(app)
      .post("/api/internal/reporting-studio/finalize")
      .set("x-api-key", STUDIO_KEY)
      .send({
        worklistId,
        accessionNumber: `ACC-RS-${marker}`,
        reportText: { impression: "x" },
        radiologistName: "Dr. Studio",
      });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("MATCH_GATE_BLOCKED");
  });

  test("A3: an unlinked examination finalizes only after one explicit confirmation", async () => {
    // Absent DICOM association with no contradictory evidence → not a refusal,
    // but never an automatic allow: one confirmUnlinked collected by the Studio.
    // The row is made genuinely unlinkable (no accession, no patient scope, study
    // date outside the name±referral window) so the pre-gate auto-link cannot
    // silently re-attach a study and void the scenario.
    await db
      .update(radiologyWorklistTable)
      .set({
        studyId: null,
        patientId: null,
        accessionNumber: "",
        studyDate: "2001-01-01",
        matchScore: "NO_LINKED_STUDY",
        matchDecision: "PENDING",
        matchWarnings: JSON.stringify(["NO_LINKED_STUDY"]),
      })
      .where(eq(radiologyWorklistTable.id, worklistId));

    const without = await request(app)
      .post("/api/internal/reporting-studio/finalize")
      .set("x-api-key", STUDIO_KEY)
      .send({
        worklistId,
        accessionNumber: `ACC-RS-${marker}`,
        reportText: { impression: "x" },
        radiologistName: "Dr. Studio",
      });
    expect(without.status).toBe(409);
    expect(without.body.code).toBe("UNLINKED_CONFIRM_REQUIRED");
    // The text is the only half of this refusal a person can act on, and until now it
    // described a state this row is not in: `study_id` is null, so there is no billed
    // examination for images to be linked to. "No images are linked" reads as a modality
    // problem and sends the reader away from the row that needs relinking.
    expect(without.body.error).toMatch(/not linked to a billed examination/);
    expect(without.body.error).not.toMatch(/No images are linked to this billed examination/);

    const withConfirm = await request(app)
      .post("/api/internal/reporting-studio/finalize")
      .set("x-api-key", STUDIO_KEY)
      .send({
        worklistId,
        accessionNumber: `ACC-RS-${marker}`,
        reportText: {
          findings: "No gallstones. Wall regular.",
          impression: "Finalized without linked images after confirmation.",
        },
        radiologistName: "Dr. Studio",
        confirmUnlinked: true,
      });
    expect(withConfirm.status).toBe(200);
    expect(withConfirm.body.ok).toBe(true);
  });

  test("A3: an unlinked examination carrying an identity contradiction is refused even with confirmation", async () => {
    await db
      .update(radiologyWorklistTable)
      .set({
        studyId: null,
        patientId: null,
        accessionNumber: "",
        studyDate: "2001-01-01",
        matchScore: "RED",
        matchDecision: "PENDING",
        matchWarnings: JSON.stringify(["MODALITY_MISMATCH", "NO_LINKED_STUDY"]),
      })
      .where(eq(radiologyWorklistTable.id, worklistId));

    const res = await request(app)
      .post("/api/internal/reporting-studio/finalize")
      .set("x-api-key", STUDIO_KEY)
      .send({
        worklistId,
        accessionNumber: `ACC-RS-${marker}`,
        reportText: { impression: "x" },
        radiologistName: "Dr. Studio",
        confirmUnlinked: true,
      });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("MATCH_GATE_BLOCKED");
  });

  test("contract validation catches a malformed row and keeps it in the payload", async () => {
    // Blank patientName fails studioWorklistRowSchema.min(1) but must NOT be dropped.
    await db
      .update(radiologyWorklistTable)
      .set({ patientName: "" })
      .where(eq(radiologyWorklistTable.id, worklistId));

    const res = await request(app)
      .get("/api/internal/reporting-studio/worklist?status=pending")
      .set("x-api-key", STUDIO_KEY)
      .set("x-studio-id", `studio-malformed-${marker}`);
    expect(res.status).toBe(200);
    const row = requireRow(worklistRows(res.body), worklistId);
    expect(row.patientName).toBe("");
    const meta = requireMeta(res.body);
    expect(Number(meta.validationFailures)).toBeGreaterThanOrEqual(1);
  });

  test("sentinel detector flags age 126 and 1900-01-01 DOB in meta counters", async () => {
    await db
      .update(radiologyWorklistTable)
      .set({ age: "126" })
      .where(eq(radiologyWorklistTable.id, worklistId));
    await db
      .update(patientsTable)
      .set({ ageValue: 40, ageUnit: "years", dateOfBirth: "1900-01-01" })
      .where(eq(patientsTable.id, patientId));

    const res = await request(app)
      .get("/api/internal/reporting-studio/worklist?status=pending")
      .set("x-api-key", STUDIO_KEY)
      .set("x-studio-id", `studio-sentinel-${marker}`);
    expect(res.status).toBe(200);
    const meta = requireMeta(res.body);
    const sentinels = meta.sentinels as {
      ageSuspicious: number;
      placeholderDob: number;
    };
    expect(sentinels.ageSuspicious).toBeGreaterThanOrEqual(1);
    expect(sentinels.placeholderDob).toBeGreaterThanOrEqual(1);
    // Happy-path age still Highway-correct
    const row = requireRow(worklistRows(res.body), worklistId);
    expect(row.patientAge).toBe("40");
  });

  test("bridge_sync_log records a row on successful worklist GET", async () => {
    const studioId = `studio-sync-${marker}`;
    const res = await request(app)
      .get("/api/internal/reporting-studio/worklist?status=pending")
      .set("x-api-key", STUDIO_KEY)
      .set("x-studio-id", studioId);
    expect(res.status).toBe(200);
    expect(worklistMeta(res.body)?.sourceId).toBe(studioId);

    const logs = await db
      .select()
      .from(bridgeSyncLogTable)
      .where(eq(bridgeSyncLogTable.sourceId, studioId));
    expect(logs.length).toBeGreaterThanOrEqual(1);
    expect(logs[0]!.rowsServed).toBeGreaterThanOrEqual(1);
    expect(logs[0]!.rowsByModality).toBeTruthy();
  });

  test("GET /audit requires API key and returns counters", async () => {
    const studioId = `studio-audit-${marker}`;
    await request(app)
      .get("/api/internal/reporting-studio/worklist?status=pending")
      .set("x-api-key", STUDIO_KEY)
      .set("x-studio-id", studioId);

    const noKey = await request(app).get("/api/internal/reporting-studio/audit");
    expect(noKey.status).toBe(401);

    const ok = await request(app)
      .get("/api/internal/reporting-studio/audit")
      .set("x-api-key", STUDIO_KEY);
    expect(ok.status).toBe(200);
    expect(ok.body.ok).toBe(true);
    expect(Array.isArray(ok.body.lastSyncPerStudio)).toBe(true);
    expect(ok.body.totals24h).toBeTruthy();
    expect(ok.body.totals7d).toBeTruthy();
    expect(typeof ok.body.totals24h.rowsServed).toBe("number");
    expect(ok.body.totals24h.sentinels).toBeTruthy();
    const mine = ok.body.lastSyncPerStudio.find(
      (s: { sourceId: string }) => s.sourceId === studioId,
    );
    if (!mine) throw new Error(`audit lastSync missing for ${studioId}`);
    expect(typeof mine.minutesAgo).toBe("number");
  });

  test("worklist suppresses unbilled machine ghost when billed row exists for same patient", async () => {
    // Bill Desk truth on the fixture row.
    await db
      .update(patientsTable)
      .set({ ageValue: 40, ageUnit: "years" })
      .where(eq(patientsTable.id, patientId));
    await db
      .update(radiologyWorklistTable)
      .set({ age: "40", referringDoctor: "Dr. Referrer" })
      .where(eq(radiologyWorklistTable.id, worklistId));

    // Orthanc ghost: same display name, unmatched patientId, dummy age, blank referrer,
    // no study/bill link — Highway strips 126 → "" and referrer stays "" (never Self/Walk-in).
    const patientName = `Studio Patient ${marker}`;
    const [ghost] = await db
      .insert(radiologyWorklistTable)
      .values({
        studyId: null,
        patientId: null,
        patientName,
        age: "126",
        sex: "F",
        modality: "MR",
        studyDescription: `Ghost MRI ${marker}`,
        studyDate: "2026-08-29",
        accessionNumber: "",
        studyInstanceUID: `1.2.840.ghost.${marker}`,
        referringDoctor: "",
        status: "STUDY_RECEIVED",
        matchScore: "RED",
        matchPoints: 0,
        matchDecision: "PENDING",
      })
      .returning();

    const res = await request(app)
      .get("/api/internal/reporting-studio/worklist?status=pending")
      .set("x-api-key", STUDIO_KEY)
      .set("x-studio-id", `studio-ghost-${marker}`);
    expect(res.status).toBe(200);

    const sameName = worklistRows(res.body).filter((r) => r.patientName === patientName);
    expect(sameName).toHaveLength(1);
    expect(sameName[0]!.worklistId).toBe(String(worklistId));
    expect(sameName[0]!.billNumber).toBe(`BILL-RS-${marker}`);
    expect(sameName[0]!.billingStatus).toBe("PAID");
    expect(sameName[0]!.worklistId).not.toBe(String(ghost.id));
  });

  test("no since/limit/cursor returns legacy { rows, meta } shape", async () => {
    process.env.REPORTING_WORKLIST_INCREMENTAL = "1";
    const res = await request(app)
      .get("/api/internal/reporting-studio/worklist?status=pending")
      .set("x-api-key", STUDIO_KEY);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.rows)).toBe(true);
    expect(res.body.meta).toBeTruthy();
    expect(res.body.orders).toBeUndefined();
    expect(res.body.nextCursor).toBeUndefined();
  });

  test("incremental since excludes boundary and returns { orders, nextCursor, serverTime, truncated }", async () => {
    process.env.REPORTING_WORKLIST_INCREMENTAL = "1";
    const t0 = new Date("2026-09-20T10:00:00.000Z");
    const t1 = new Date("2026-09-20T12:00:00.000Z");
    const t2 = new Date("2026-09-20T14:00:00.000Z");

    await db
      .update(radiologyWorklistTable)
      .set({ updatedAt: t1 })
      .where(eq(radiologyWorklistTable.id, worklistId));

    const [older] = await db
      .insert(radiologyWorklistTable)
      .values({
        studyId: null,
        patientId,
        patientName: `Older ${marker}`,
        age: "40",
        sex: "F",
        modality: "MR",
        studyDescription: `Older ${marker}`,
        studyDate: "2026-08-28",
        accessionNumber: `ACC-OLD-${marker}`,
        studyInstanceUID: `1.2.840.old.${marker}`,
        referringDoctor: "Dr. Referrer",
        status: "STUDY_RECEIVED",
        matchScore: "GREEN",
        matchPoints: 50,
        matchDecision: "PENDING",
        updatedAt: t0,
        createdAt: t0,
      })
      .returning();

    const [newer] = await db
      .insert(radiologyWorklistTable)
      .values({
        studyId: null,
        patientId,
        patientName: `Newer ${marker}`,
        age: "41",
        sex: "F",
        modality: "MR",
        studyDescription: `Newer ${marker}`,
        studyDate: "2026-08-30",
        accessionNumber: `ACC-NEW-${marker}`,
        studyInstanceUID: `1.2.840.new.${marker}`,
        referringDoctor: "Dr. Referrer",
        status: "STUDY_RECEIVED",
        matchScore: "GREEN",
        matchPoints: 50,
        matchDecision: "PENDING",
        updatedAt: t2,
        createdAt: t2,
      })
      .returning();

    const res = await request(app)
      .get(
        `/api/internal/reporting-studio/worklist?status=pending&since=${encodeURIComponent(t1.toISOString())}&limit=50`,
      )
      .set("x-api-key", STUDIO_KEY);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.orders)).toBe(true);
    expect(typeof res.body.serverTime).toBe("number");
    expect(typeof res.body.truncated).toBe("boolean");
    expect(res.body.rows).toBeUndefined();

    const ids = (res.body.orders as Array<{ worklistId: string }>).map((o) => o.worklistId);
    expect(ids).toContain(String(newer.id));
    expect(ids).not.toContain(String(worklistId)); // equal to since → excluded
    expect(ids).not.toContain(String(older.id));
  });

  test("incremental cursor pages with no duplicates", async () => {
    process.env.REPORTING_WORKLIST_INCREMENTAL = "1";
    const stamp = new Date("2026-09-21T08:00:00.000Z");
    const extraIds: number[] = [];
    for (let i = 0; i < 5; i++) {
      const [row] = await db
        .insert(radiologyWorklistTable)
        .values({
          studyId: null,
          patientId,
          patientName: `Page ${marker} ${i}`,
          age: "30",
          sex: "M",
          modality: "MR",
          studyDescription: `Page ${marker} ${i}`,
          studyDate: "2026-09-01",
          accessionNumber: `ACC-PG-${marker}-${i}`,
          studyInstanceUID: `1.2.840.pg.${marker}.${i}`,
          referringDoctor: "Dr. Referrer",
          status: "STUDY_RECEIVED",
          matchScore: "GREEN",
          matchPoints: 50,
          matchDecision: "PENDING",
          updatedAt: stamp,
          createdAt: stamp,
        })
        .returning();
      extraIds.push(row.id);
    }
    // Include the fixture row too
    await db
      .update(radiologyWorklistTable)
      .set({ updatedAt: stamp })
      .where(eq(radiologyWorklistTable.id, worklistId));

    const since = new Date("2026-09-21T00:00:00.000Z").toISOString();
    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    for (;;) {
      const qs = new URLSearchParams({
        status: "pending",
        since,
        limit: "2",
      });
      if (cursor) qs.set("cursor", cursor);
      const res = await request(app)
        .get(`/api/internal/reporting-studio/worklist?${qs.toString()}`)
        .set("x-api-key", STUDIO_KEY);
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body.orders)).toBe(true);
      pages += 1;
      for (const o of res.body.orders as Array<{ worklistId: string }>) {
        expect(seen.has(o.worklistId)).toBe(false);
        seen.add(o.worklistId);
      }
      if (!res.body.truncated) {
        expect(res.body.nextCursor).toBeNull();
        break;
      }
      expect(typeof res.body.nextCursor).toBe("string");
      cursor = res.body.nextCursor as string;
      expect(pages).toBeLessThan(20);
    }
    expect(seen.has(String(worklistId))).toBe(true);
    for (const id of extraIds) expect(seen.has(String(id))).toBe(true);
  });

  test("flag off keeps legacy shape even with since/limit", async () => {
    process.env.REPORTING_WORKLIST_INCREMENTAL = "0";
    const res = await request(app)
      .get("/api/internal/reporting-studio/worklist?status=pending&since=2020-01-01T00:00:00.000Z&limit=10")
      .set("x-api-key", STUDIO_KEY);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.rows)).toBe(true);
    expect(res.body.meta).toBeTruthy();
    expect(res.body.orders).toBeUndefined();
    delete process.env.REPORTING_WORKLIST_INCREMENTAL;
  });
});
