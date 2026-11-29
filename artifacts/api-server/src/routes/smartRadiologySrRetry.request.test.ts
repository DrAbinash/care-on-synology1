/**
 * Request-level proof for the DICOM SR export queue's retry door.
 *
 * `PATCH /api/smart-radiology/dicom-sr-export/:id/retry` is the control the queue hands an
 * operator when a send did not go: the sentence PR #1513 writes into a reused press points at
 * it ("retry that row to send it again"). Behind it there is no consumer — nothing in this
 * repository drains the queue, and production holds 0 rows — so what this door owes the clinic
 * is an honest answer rather than a delivery it cannot make.
 *
 * It did not give one. Measured on a scratch Postgres against the shipped handler:
 *
 * | press | returned |
 * | --- | --- |
 * | unknown id | **200**, empty body — the UPDATE matched 0 rows and `res.json(undefined)` |
 * | id `not-a-row` | **500** — `Number()` gives NaN and Postgres refuses an integer called NaN |
 * | a real pending row | 200, `retrying`, attempt 1 — the write worked, and nothing said so |
 * | any successful retry | no audit row: the attempt count rose with no record of who asked |
 *
 * So the door answered a mistaken press with the same status a real one gets, and the one case
 * that did work was indistinguishable from the two that did nothing. These cases are written
 * against the behaviour the door should have.
 *
 * Over real HTTP through the production router, because the two things being fixed — a status
 * code and a body a toast can read — only exist at the wire.
 */
import { randomUUID } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { createTestApp, hasDatabaseUrl } from "../testSupport/apiTestApp";
import { db } from "@workspace/db";
import {
  usersTable, portalSessionsTable, radiologyStudiesTable, dicomSrExportQueueTable,
  dicomStudyAuditLogTable,
} from "@workspace/db/schema";
import { and, asc, eq, inArray } from "drizzle-orm";

const SUITE = hasDatabaseUrl() ? describe : describe.skip;

const marker = `vitest-srr-${randomUUID().slice(0, 8)}`;
const PATH = "/api/smart-radiology/dicom-sr-export";
const MEASUREMENTS = JSON.stringify({ findings: ["L4-5 diffuse disc bulge."], impression: "Degenerative change." });
const ACTION = "sr_export_retried";

let app: Express;
let token = "";
let userId = 0;
const sessionTokens: string[] = [];
const userIds: number[] = [];
const createdStudyIds: number[] = [];

async function makeStaff(tag: string, permissions: string[]): Promise<string> {
  const name = `Vitest SRR ${tag} ${marker}`;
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
  const t = `vitest-srr-${tag}-${randomUUID()}`;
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
      accessionNumber: `SRR-${marker}-${tag}`,
      patientId: 990001,
      testId: 990002,
      modality: "MR",
      studyInstanceUid: `1.2.840.srr.${marker}.${tag}`,
    })
    .returning({ id: radiologyStudiesTable.id });
  createdStudyIds.push(row.id);
  return row.id;
}

/** Queue a row through the real POST door, so the retry is tested against a row the shipped
 *  insert path writes rather than a hand-made one. */
async function queueRow(studyId: number) {
  const res = await request(app)
    .post(PATH)
    .set("Authorization", `Bearer ${token}`)
    .send({ studyId, measurementsJson: MEASUREMENTS });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

function patchRetry(id: number | string, bearer = token) {
  const r = request(app).patch(`${PATH}/${id}/retry`);
  return bearer ? r.set("Authorization", `Bearer ${bearer}`) : r;
}

async function row(id: number) {
  const [found] = await db
    .select()
    .from(dicomSrExportQueueTable)
    .where(eq(dicomSrExportQueueTable.id, id))
    .limit(1);
  return found;
}

async function auditRows(studyId: number) {
  return db
    .select()
    .from(dicomStudyAuditLogTable)
    .where(and(eq(dicomStudyAuditLogTable.studyId, studyId), eq(dicomStudyAuditLogTable.action, ACTION)))
    .orderBy(asc(dicomStudyAuditLogTable.id));
}

SUITE("the SR queue's retry door says what the press did", () => {
  beforeAll(async () => {
    app = await createTestApp();
    token = await makeStaff("desk", ["/radiology"]);
    userId = userIds[userIds.length - 1];
  }, 180_000);

  afterAll(async () => {
    for (const id of createdStudyIds) {
      await db.delete(dicomStudyAuditLogTable).where(eq(dicomStudyAuditLogTable.studyId, id)).catch(() => {});
      await db.delete(dicomSrExportQueueTable).where(eq(dicomSrExportQueueTable.studyId, id)).catch(() => {});
      await db.delete(radiologyStudiesTable).where(eq(radiologyStudiesTable.id, id)).catch(() => {});
    }
    if (sessionTokens.length) await db.delete(portalSessionsTable).where(inArray(portalSessionsTable.token, sessionTokens));
    if (userIds.length) await db.delete(usersTable).where(inArray(usersTable.id, userIds));
  });

  it("retries a queued row and counts the attempt", async () => {
    const study = await seedStudy("retry");
    const id = await queueRow(study);

    const res = await patchRetry(id);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(id);
    expect(res.body.exportStatus).toBe("retrying");
    expect(res.body.exportAttemptCount).toBe(1);
    // The operator needs the row and the attempt count back, because that number is the only
    // evidence the press reached the queue at all.
    expect(String(res.body.note)).toMatch(/row #/i);
    expect(String(res.body.note)).toMatch(/attempt 1/i);

    const stored = await row(id);
    expect(stored.exportStatus).toBe("retrying");
    expect(stored.exportAttemptCount).toBe(1);
    expect(stored.lastAttemptedAt).toBeInstanceOf(Date);
  });

  it("refuses a row that is not in the queue instead of reporting success", async () => {
    const study = await seedStudy("absent");
    const id = await queueRow(study);
    const missing = id + 100_000;

    const res = await patchRetry(missing);
    // 200 with an empty body is the bug: it is indistinguishable from a retry that worked,
    // and it is the answer to the common mistaken press (a row already deleted, a typo).
    expect(res.status).toBe(404);
    expect(typeof res.body.error).toBe("string");
    expect(String(res.body.error)).toContain(String(missing));
    expect(String(res.body.error)).toMatch(/nothing was retried/i);

    // And the refusal must not have touched the row that does exist.
    expect((await row(id)).exportStatus).toBe("pending");
    expect(await auditRows(study)).toHaveLength(0);
  });

  it("refuses an id that is not a number", async () => {
    const study = await seedStudy("badid");
    const id = await queueRow(study);

    const res = await patchRetry("not-a-row");
    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe("string");
    // A machine token in a toast tells the operator nothing; the sentence has to say what a
    // row id looks like. `Number("not-a-row")` is NaN, which is how the shipped handler ends
    // up asking Postgres for an integer called NaN.
    expect(String(res.body.error)).toMatch(/numbers?/i);
    expect((await row(id)).exportStatus).toBe("pending");
  });

  it("records who retried, which the queue row cannot", async () => {
    const study = await seedStudy("audit");
    const id = await queueRow(study);

    const res = await patchRetry(id);
    expect(res.status).toBe(200);

    const logs = await auditRows(study);
    expect(logs).toHaveLength(1);
    expect(logs[0].actorId).toBe(userId);
    const details = JSON.parse(String(logs[0].details)) as Record<string, unknown>;
    expect(details.queueRowId).toBe(id);
    expect(details.exportAttemptCount).toBe(1);
  });

  it("counts two presses as two attempts, on purpose", async () => {
    // The opposite pin of PR #1512/#1513. A repeated *export* press is a duplicate and must
    // write one row; a repeated *retry* is an operator insisting the send be attempted again,
    // and its attempt count is what a worker uses to stop after N tries. De-duplicating here
    // would silently defeat that backoff, so this case exists to be broken deliberately.
    const study = await seedStudy("twice");
    const id = await queueRow(study);

    const first = await patchRetry(id);
    const second = await patchRetry(id);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.exportAttemptCount).toBe(2);
    expect((await row(id)).exportAttemptCount).toBe(2);
    expect(await auditRows(study)).toHaveLength(2);
  });

  it("changes nothing for a caller the gate refuses", async () => {
    const study = await seedStudy("unauth");
    const id = await queueRow(study);

    const noToken = await patchRetry(id, "");
    expect(noToken.status).toBe(401);
    expect((await row(id)).exportStatus).toBe("pending");
    expect((await row(id)).exportAttemptCount).toBe(0);
  });
});
