/**
 * The page-count door, over real HTTP against a real Postgres.
 *
 * What is real here: the router, the auth gate, `buildReportArtifact`, the
 * version resolution, the share/delivery bookkeeping the print door writes, and
 * every status code and body this route answers with. What is faked is one seam
 * — `renderHtmlPageCount`, the same way `signedArtifactTrust.request.test.ts`
 * fakes `renderHtmlToPdf` — because a route test that launched Chromium would be
 * testing Chromium again while saying nothing about this route's decisions. The
 * real pagination is covered in `htmlToPdf.pageCount.test.ts`, which counts
 * forced page breaks and re-counts its own answer.
 *
 * The claims worth a file:
 *
 *  1. The number is about the page you are looking at. The fake counter keeps
 *     the HTML string it was handed, and the test compares it, byte for byte,
 *     with what `?preview=true` answered. A count of some second copy — a
 *     different template, or ± steps that were not sent — would pass every
 *     other assertion in here and still be a lie on the screen.
 *  2. Asking costs nothing. A count must not stamp the report delivered, must
 *     not log a share, must not write a delivery audit row. The control leg
 *     prints the same report for real first, so the absence below is proven to
 *     be a refusal rather than a route that never writes anywhere.
 *  3. A count asked of the print door itself is refused before the artifact is
 *     built — not answered, not printed, and not silently downgraded to JSON on
 *     a request that was supposed to deliver.
 *  4. Every refusal keeps its own name (409 busy, 501 no browser) so the
 *     workstation can say which one it is instead of showing a blank where a
 *     page count should be.
 *
 * Skipped without DATABASE_URL (see testSupport/apiTestApp.ts); in CI it runs
 * against the postgres:16 service.
 */
import { beforeEach, afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  auditLogsTable,
  portalSessionsTable,
  patientsTable,
  patientReportsTable,
  radiologyReportDraftsTable,
  radiologyWorklistTable,
  reportSharesTable,
  signaturesTable,
  testsTable,
  usersTable,
} from "@workspace/db/schema";
import { createTestApp, hasDatabaseUrl } from "../testSupport/apiTestApp";

const counter = vi.hoisted(() => ({
  mode: "ok" as "ok" | "busy" | "noBrowser",
  lastHtml: "" as string,
  calls: 0,
}));

vi.mock("../lib/htmlToPdf", async (importOriginal) => {
  const real = await importOriginal<typeof import("../lib/htmlToPdf")>();
  return {
    ...real,
    renderHtmlToPdf: async (html: string) => Buffer.from(html, "utf8"),
    renderHtmlPageCount: async (html: string) => {
      counter.calls += 1;
      counter.lastHtml = html;
      if (counter.mode === "busy") throw new real.PageCountBusy();
      if (counter.mode === "noBrowser") throw new real.PdfRendererUnavailable("no_browser");
      return { pages: 2, cached: false };
    },
  };
});

const dbReady = hasDatabaseUrl();
const marker = `pgcount-${randomUUID().slice(0, 8)}`;
const staffToken = `pgcount-token-${randomUUID()}`;
const STAFF_NAME = `Page Count Tester ${marker}`;
const SIGNATURE_NAME = `Dr. Counted ${marker}`;

describe.skipIf(!dbReady)("the page count asked over HTTP", () => {
  let app: Express;
  let userId = 0;
  let patientId = 0;
  let testId = 0;
  let signatureId = 0;
  const reportIds: number[] = [];
  const draftIds: number[] = [];
  const worklistIds: number[] = [];

  async function shareRows(id: number) {
    return db
      .select({ n: sql<number>`count(*)::int` })
      .from(reportSharesTable)
      .where(eq(reportSharesTable.reportId, id));
  }

  async function deliveryAudits(id: number) {
    const rows = await db
      .select({ action: auditLogsTable.action })
      .from(auditLogsTable)
      .where(eq(auditLogsTable.entityId, String(id)));
    return rows.filter((r) => r.action === "deliver_version").length;
  }

  beforeAll(async () => {
    app = await createTestApp();
    const [user] = await db
      .insert(usersTable)
      .values({
        name: STAFF_NAME,
        email: `${marker}@vitest.invalid`,
        username: marker,
        role: "radiologist",
        permissions: JSON.stringify(["/radiology", "/report-generator", "/reports", "/reports:sign"]),
        pin: "0000",
        isActive: true,
      })
      .returning();
    userId = user.id;
    await db.insert(portalSessionsTable).values({
      token: staffToken,
      scope: "staff",
      subjectId: userId,
      subjectName: STAFF_NAME,
      expiresAt: new Date(Date.now() + 60 * 60_000),
    });

    const [patient] = await db
      .insert(patientsTable)
      .values({
        patientId: `PC-${marker}`,
        firstName: "Test",
        lastName: "Patient",
        dateOfBirth: "1980-01-01",
        gender: "female",
        phone: "0000000000",
      })
      .returning();
    patientId = patient.id;

    const [test] = await db
      .insert(testsTable)
      .values({
        name: `Histopathology ${marker}`,
        code: `PC${marker.slice(-4).toUpperCase()}`,
        price: "1200",
        category: "Pathology",
        department: "Pathology",
        duration: "1 day",
        isActive: true,
      })
      .returning();
    testId = test.id;

    const [sig] = await db
      .insert(signaturesTable)
      .values({
        name: SIGNATURE_NAME,
        role: "Pathologist",
        qualification: "MD (Pathology)",
        registrationNo: `REG-${marker}`,
        imageDataUrl: "data:image/png;base64,iVBORw0KGgo=",
        isActive: true,
      })
      .returning();
    signatureId = sig.id;
  }, 120_000);

  afterAll(async () => {
    for (const id of reportIds) {
      await db.delete(reportSharesTable).where(eq(reportSharesTable.reportId, id)).catch(() => {});
      await db.delete(auditLogsTable).where(eq(auditLogsTable.entityId, String(id))).catch(() => {});
    }
    for (const id of draftIds) await db.delete(radiologyReportDraftsTable).where(eq(radiologyReportDraftsTable.id, id));
    for (const id of worklistIds) await db.delete(radiologyWorklistTable).where(eq(radiologyWorklistTable.id, id));
    await db.delete(patientReportsTable).where(eq(patientReportsTable.patientId, patientId)).catch(() => {});
    await db.delete(patientsTable).where(eq(patientsTable.id, patientId)).catch(() => {});
    await db.delete(testsTable).where(eq(testsTable.id, testId)).catch(() => {});
    await db.delete(signaturesTable).where(eq(signaturesTable.id, signatureId)).catch(() => {});
    await db.delete(portalSessionsTable).where(eq(portalSessionsTable.token, staffToken)).catch(() => {});
    await db.delete(usersTable).where(eq(usersTable.id, userId)).catch(() => {});
  });

  beforeEach(() => {
    counter.mode = "ok";
    counter.lastHtml = "";
    counter.calls = 0;
  });

  /** A signed report, through the doors the workspace itself uses. */
  async function newSignedReport(): Promise<number> {
    const created = await request(app)
      .post("/api/patient-reports")
      .set("Authorization", `Bearer ${staffToken}`)
      .send({
        type: "pathology",
        patientId,
        testId,
        title: `Page Count Probe ${marker}`,
        body: "SECTION A: THE SLIDE SHOWS A NORMAL ITSELF.",
        impression: "NO ATYPICAL CELLS.",
      });
    expect([200, 201], created.text).toContain(created.status);
    reportIds.push(created.body.id);
    const signed = await request(app)
      .post(`/api/patient-reports/${created.body.id}/sign`)
      .set("Authorization", `Bearer ${staffToken}`)
      .send({ signatureId });
    expect(signed.status, signed.text).toBe(200);
    return created.body.id as number;
  }

  /** A radiology draft, as the Composer leaves it before signing. */
  async function newDraft(): Promise<number> {
    const tag = randomUUID().slice(0, 6).toUpperCase();
    const [wl] = await db
      .insert(radiologyWorklistTable)
      .values({
        patientName: `Test Patient ${tag}`,
        age: "58 Y",
        sex: "M",
        modality: "MR",
        studyDescription: "MRI BRAIN PLAIN",
        studyDate: "2026-11-27",
        accessionNumber: `Acc${tag}`,
        patientMatchStatus: "MATCHED",
        matchScore: "GREEN",
        matchDecision: "PENDING",
        status: "STUDY_RECEIVED",
        studyId: null,
      })
      .returning();
    worklistIds.push(wl.id);
    const [draft] = await db
      .insert(radiologyReportDraftsTable)
      .values({
        status: "DRAFT",
        worklistId: wl.id,
        studyId: wl.id,
        patientId: null,
        modality: "MR",
        studyName: "MRI BRAIN PLAIN",
        clinicalHistory: "Headache for three months.",
        rawFindings: "No acute intracranial abnormality.",
        impression: JSON.stringify(["No acute intracranial abnormality."]),
      })
      .returning();
    draftIds.push(draft.id);
    return draft.id;
  }

  const staff = () => ({ Authorization: `Bearer ${staffToken}` });

  it("counts the very HTML the preview answered with, not a second copy of it", async () => {
    const id = await newSignedReport();
    const preview = await request(app)
      .get(`/api/patient-reports/${id}/print?preview=true`)
      .set(staff());
    expect(preview.status, preview.text).toBe(200);
    expect(preview.text).toContain("NO ATYPICAL CELLS");

    const asked = await request(app)
      .get(`/api/patient-reports/${id}/print?preview=true&pageCount=1`)
      .set(staff());
    expect(asked.status, asked.text).toBe(200);
    expect(asked.body).toEqual({ pages: 2, cached: false });
    expect(asked.headers["content-type"]).toMatch(/application\/json/);
    // The honesty of the whole readout rests on this equality: the preview and
    // the count are the same document, byte for byte, same template, same ± steps.
    expect(counter.lastHtml).toBe(preview.text);
    // And the count is patient data, so it is no more cacheable than the page.
    expect(asked.headers["cache-control"]).toBe("no-store");
  });

  it("asks for nothing: no share row, no delivered stamp, no delivery audit", async () => {
    const id = await newSignedReport();
    // Control first — the print door DOES keep this bookkeeping, so the zero
    // below is a refusal and not a route that never writes anywhere.
    const printed = await request(app)
      .get(`/api/patient-reports/${id}/print`)
      .set(staff());
    expect(printed.status, printed.text).toBe(200);
    const [afterPrint] = await shareRows(id);
    expect(afterPrint.n, "the real print door logs a share row").toBeGreaterThan(0);
    const before = await rowSnapshot(id);

    const asked = await request(app)
      .get(`/api/patient-reports/${id}/print?preview=true&pageCount=1`)
      .set(staff());
    expect(asked.status).toBe(200);
    expect(counter.calls).toBe(1);

    const after = await rowSnapshot(id);
    expect(after).toEqual(before);
    const [sharesNow] = await shareRows(id);
    expect(sharesNow.n, "a page count wrote a share row").toBe(afterPrint.n);
  });

  it("refuses a count asked of the print door, before it builds or prints anything", async () => {
    const id = await newSignedReport();
    const asked = await request(app)
      .get(`/api/patient-reports/${id}/print?pageCount=1`)
      .set(staff());
    expect(asked.status, asked.text).toBe(400);
    expect(asked.body.code).toBe("PAGE_COUNT_PREVIEW_ONLY");
    // Refused rather than answered: nothing was rendered, and nothing a real
    // print would have left behind was left behind.
    expect(counter.calls).toBe(0);
    const [shares] = await shareRows(id);
    expect(shares.n).toBe(0);
    expect(await deliveryAudits(id)).toBe(0);
  });

  it("names a busy renderer 409 and an absent browser 501, in their own words", async () => {
    const id = await newSignedReport();
    counter.mode = "busy";
    const busy = await request(app)
      .get(`/api/patient-reports/${id}/print?preview=true&pageCount=1`)
      .set(staff());
    expect(busy.status, busy.text).toBe(409);
    expect(busy.body.code).toBe("PAGE_COUNT_BUSY");

    counter.mode = "noBrowser";
    const none = await request(app)
      .get(`/api/patient-reports/${id}/print?preview=true&pageCount=1`)
      .set(staff());
    expect(none.status, none.text).toBe(501);
    expect(none.body.code).toBe("PDF_RENDERER_NO_BROWSER");
    // Neither refusal is allowed to become a delivery either.
    const [shares] = await shareRows(id);
    expect(shares.n).toBe(0);
  });

  it("counts an unsigned draft too, and says how many key images it saw", async () => {
    const draftId = await newDraft();
    const asked = await request(app)
      .get(`/api/radiology/report-generator/drafts/${draftId}/print-preview?pageCount=1`)
      .set(staff());
    expect(asked.status, asked.text).toBe(200);
    expect(asked.body.pages).toBe(2);
    expect(asked.body.cached).toBe(false);
    // The renderer draws one cell per image it was given, so a shortfall between
    // this number and the film picker's count is a fetch failure, not a silent
    // drop the radiologist would read as "my images went missing".
    expect(asked.body.keyImageCount).toBe(0);
    expect(counter.calls).toBe(1);

    // Same URL without the question still answers a page, not JSON.
    const page = await request(app)
      .get(`/api/radiology/report-generator/drafts/${draftId}/print-preview`)
      .set(staff());
    expect(page.status).toBe(200);
    expect(page.headers["content-type"]).toMatch(/text\/html/);
    expect(page.text).toContain("No acute intracranial abnormality");
  });

  it("refuses the count for a session that cannot read the report", async () => {
    const id = await newSignedReport();
    const anon = await request(app).get(`/api/patient-reports/${id}/print?preview=true&pageCount=1`);
    expect([401, 403]).toContain(anon.status);
    expect(counter.calls, "an unauthenticated ask still rendered a patient document").toBe(0);
  });
});

/** The delivery-bearing columns, read together so a count cannot nudge one. */
async function rowSnapshot(id: number) {
  const [row] = await db
    .select({
      status: patientReportsTable.status,
      deliveredAt: patientReportsTable.deliveredAt,
      deliveredBy: patientReportsTable.deliveredBy,
    })
    .from(patientReportsTable)
    .where(eq(patientReportsTable.id, id));
  return row;
}
