/**
 * Request-level proof for the DICOM SR export queue's second write door.
 *
 * `POST /api/smart-radiology/dicom-sr-export` is the endpoint the "DICOM SR Export Queue"
 * card is built around
 * (`diagnostic-erp/src/components/smartRadiology/SmartRadiologyCards.tsx:546`). Measured:
 * that card is exported and imported by no page, so the door is HTTP-only today — staff-auth
 * plus the `/radiology` permission (`routes/index.ts:862`) is the only thing between a
 * caller and it. Like the AI interop lane before it, it inserted unconditionally: one queue
 * row per press, each row the durable record of one send.
 *
 * These cases go over real HTTP through the production router because the endpoint is a route:
 * a source grep cannot see a 500, a missing `await`, or the middleware that has to refuse an
 * unauthenticated press before any of this runs.
 */
import { randomUUID } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { createTestApp, hasDatabaseUrl } from "../testSupport/apiTestApp";
import { db } from "@workspace/db";
import {
  usersTable, portalSessionsTable, radiologyStudiesTable, dicomSrExportQueueTable,
} from "@workspace/db/schema";
import { asc, eq, inArray } from "drizzle-orm";

const SUITE = hasDatabaseUrl() ? describe : describe.skip;

const marker = `vitest-srq-${randomUUID().slice(0, 8)}`;
const PATH = "/api/smart-radiology/dicom-sr-export";
const MEASUREMENTS = JSON.stringify({ findings: ["L4-5 diffuse disc bulge."], impression: "Degenerative change." });

let app: Express;
let token = "";
let userId = 0;
let studyRowId = 0;
const sessionTokens: string[] = [];
const userIds: number[] = [];
const createdStudyIds: number[] = [];

async function makeStaff(tag: string, permissions: string[]): Promise<string> {
  const name = `Vitest SRQ ${tag} ${marker}`;
  const [user] = await db
    .insert(usersTable)
    .values({
      name,
      email: `${marker}.${tag}@vitest.invalid`,
      username: `${marker}.${tag}`,
      role: "admin",
      permissions: JSON.stringify(permissions),
      pin: "0000",
      isActive: true,
    })
    .returning();
  userIds.push(user.id);
  const t = `vitest-srq-${tag}-${randomUUID()}`;
  await db.insert(portalSessionsTable).values({
    token: t,
    scope: "staff",
    subjectId: user.id,
    subjectName: user.name,
    expiresAt: new Date(Date.now() + 3600_000),
  });
  sessionTokens.push(t);
  return t;
}

async function seedStudy(tag: string): Promise<number> {
  const [row] = await db
    .insert(radiologyStudiesTable)
    .values({
      accessionNumber: `SRQ-${marker}-${tag}`,
      patientId: 990001,
      testId: 990002,
      modality: "MR",
      studyInstanceUid: `1.2.840.srq.${marker}.${tag}`,
    })
    .returning({ id: radiologyStudiesTable.id });
  createdStudyIds.push(row.id);
  return row.id;
}

async function queueRows(studyId: number) {
  return db
    .select({
      id: dicomSrExportQueueTable.id,
      exportStatus: dicomSrExportQueueTable.exportStatus,
      measurementsJson: dicomSrExportQueueTable.measurementsJson,
      ae: dicomSrExportQueueTable.pacsDestinationAeTitle,
      requestedById: dicomSrExportQueueTable.requestedById,
    })
    .from(dicomSrExportQueueTable)
    .where(eq(dicomSrExportQueueTable.studyId, studyId))
    .orderBy(asc(dicomSrExportQueueTable.id));
}

function post(studyId: number, body: Record<string, unknown>, bearer = token) {
  return request(app).post(PATH).set("Authorization", `Bearer ${bearer}`).send(body);
}

SUITE("the SR export queue's own POST writes one send per distinct request", () => {
  beforeAll(async () => {
    app = await createTestApp();
    token = await makeStaff("desk", ["/radiology"]);
    studyRowId = await seedStudy("linked");
  }, 180_000);

  afterAll(async () => {
    for (const id of createdStudyIds) {
      await db.delete(dicomSrExportQueueTable).where(eq(dicomSrExportQueueTable.studyId, id)).catch(() => {});
      await db.delete(radiologyStudiesTable).where(eq(radiologyStudiesTable.id, id)).catch(() => {});
    }
    if (sessionTokens.length) await db.delete(portalSessionsTable).where(inArray(portalSessionsTable.token, sessionTokens));
    if (userIds.length) await db.delete(usersTable).where(inArray(usersTable.id, userIds));
  });

  it("presses twice and queues one C-STORE, and says which row it reused", async () => {
    // Measured before the fix on a scratch cluster: 2 rows, both `pending`, one distinct
    // send. Production holds 0 rows in this table, so nothing was ever doubled in a PACS.
    const first = await post(studyRowId, { studyId: studyRowId, measurementsJson: MEASUREMENTS });
    expect(first.status).toBe(201);
    const second = await post(studyRowId, { studyId: studyRowId, measurementsJson: MEASUREMENTS });

    expect(second.status).toBe(200);
    expect(second.body.id).toBe(first.body.id);
    expect(second.body.reused).toBe(true);
    expect(String(second.body.note)).toMatch(/#?row .*already/i);
    expect(await queueRows(studyRowId)).toHaveLength(1);
  });

  it("writes once even when two presses are in flight together", async () => {
    const study = await seedStudy("race");
    const both = await Promise.all([
      post(study, { studyId: study, measurementsJson: MEASUREMENTS }),
      post(study, { studyId: study, measurementsJson: MEASUREMENTS }),
    ]);
    expect(both.every((r) => r.status === 201 || r.status === 200)).toBe(true);
    expect(new Set(both.map((r) => r.body.id)).size).toBe(1);
    expect(await queueRows(study)).toHaveLength(1);
  });

  it("queues a genuinely different measurement set", async () => {
    const study = await seedStudy("content");
    await post(study, { studyId: study, measurementsJson: MEASUREMENTS });
    const other = await post(study, {
      studyId: study,
      measurementsJson: JSON.stringify({ findings: ["No acute intracranial process."] }),
    });
    expect(other.status).toBe(201);
    expect(await queueRows(study)).toHaveLength(2);
  });

  it("still queues the same content aimed at a different PACS destination", async () => {
    // A queue row is a SEND, and a send is content + destination. Reusing across them would
    // answer a press meant for the default archive with a row bound to a second PACS.
    const study = await seedStudy("target");
    const a = await post(study, { studyId: study, measurementsJson: MEASUREMENTS });
    const b = await post(study, {
      studyId: study,
      measurementsJson: MEASUREMENTS,
      pacsDestinationAeTitle: "HOPE_PACS_B",
    });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.body.id).not.toBe(a.body.id);
    const rows = await queueRows(study);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.ae)).toEqual([null, "HOPE_PACS_B"]);
  });

  it("queues again when the agent failed the row, because a failure must stay retryable", async () => {
    const study = await seedStudy("failed");
    const first = await post(study, { studyId: study, measurementsJson: MEASUREMENTS });
    await db
      .update(dicomSrExportQueueTable)
      .set({ exportStatus: "failed", lastError: "agent refused" })
      .where(eq(dicomSrExportQueueTable.id, first.body.id as number));

    const again = await post(study, { studyId: study, measurementsJson: MEASUREMENTS });
    expect(again.status).toBe(201);
    expect(again.body.id).not.toBe(first.body.id);
    expect(await queueRows(study)).toHaveLength(2);
  });

  it("records who pressed on the row that carries the send", async () => {
    const study = await seedStudy("audit");
    const other = await makeStaff("second", ["/radiology"]);
    const a = await post(study, { studyId: study, measurementsJson: MEASUREMENTS });
    const b = await post(study, { studyId: study, measurementsJson: MEASUREMENTS }, other);
    expect(b.body.reused).toBe(true);
    const rows = await queueRows(study);
    expect(rows).toHaveLength(1);
    // The first press's attribution survives a second press; the second press did not
    // rewrite the row to name itself.
    expect(rows[0].requestedById).toBe(a.body.requestedById);
  });

  it("reuses when neither press typed measurements, because NULL is the value", async () => {
    // Every column this route compares is nullable. With plain `=`, `NULL = NULL` is NULL,
    // so the blank-input press — the one that asks the agent to encode whatever the study
    // already holds — would never match its own earlier row and would duplicate forever.
    const before = await queueRows(studyRowId);
    const a = await post(studyRowId, { studyId: studyRowId });
    const b = await post(studyRowId, { studyId: studyRowId });
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.body.id).toBe(a.body.id);
    expect(await queueRows(studyRowId)).toHaveLength(before.length + 1);
  });

  it("treats a reformatted paste as a different send, because the column is free text", async () => {
    // A DOCUMENTED LIMIT, pinned so the next reader knows it was measured and not missed.
    // `measurements_json` is TEXT the operator types or pastes, so identity is the text as
    // typed: same JSON with different whitespace or key order writes a second row. A
    // `::jsonb` comparison would close that, and would also raise on any row that is not
    // valid JSON — which this column can hold — turning the press into a 500.
    const study = await seedStudy("format");
    const a = await post(study, { studyId: study, measurementsJson: '{"a":1,"b":2}' });
    const b = await post(study, { studyId: study, measurementsJson: '{ "a" : 1, "b" : 2 }' });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(await queueRows(study)).toHaveLength(2);
  });

  it("refuses an unauthenticated press before touching the queue", async () => {
    const study = await seedStudy("anon");
    const before = await queueRows(study);
    const anon = await request(app).post(PATH).send({ studyId: study, measurementsJson: MEASUREMENTS });
    expect([401, 403]).toContain(anon.status);
    expect(await queueRows(study)).toHaveLength(before.length);
  });

  it("rejects a study id that is not a number instead of writing a row", async () => {
    const study = await seedStudy("badid");
    const before = await queueRows(study);
    const res = await post(study, { studyId: "abc" });
    expect(res.status).toBe(400);
    expect(await queueRows(study)).toHaveLength(before.length);
  });
});
