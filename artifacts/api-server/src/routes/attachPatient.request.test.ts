/**
 * One press from a PACS film with no patient to the patient it belongs to.
 *
 * WHY THIS FILE EXISTS
 * `radiologyIdentity.ts:257` refuses to finalize a worklist row whose `patient_id`
 * is null (409 `PATIENT_UNMATCHED`), and until this lane the only door that could
 * clear it took a `studyId` and copied THAT study's patient — so an arrival with no
 * bill had nowhere to go. The unit tests in `lib/pacs/patientAttach.test.ts` prove
 * the ranking and the gate as pure functions. They cannot prove the four things a
 * route test is for:
 *
 *   1. that the pool SQL actually finds the real rows a DICOM name refers to
 *      (`SUNDAR^R^` in the film, `R. Sundaram` in the master) and that a numeric
 *      DICOM PatientID is compared to `patients.patient_id` (the UHID) and NEVER
 *      read as `patients.id`;
 *   2. that the write lands on the row the press named, and that a refusal writes
 *      nothing at all — the wrong-patient attach is the worst outcome here, so the
 *      refusal's silence is the property, not the message;
 *   3. that the audit row carries the from/to patient ids and the evidence the
 *      SERVER recomputed, because that is the only record left once the candidate
 *      list is gone;
 *   4. that `runMatchingEngineForWorklist`, which the press calls last, does not
 *      walk over the identity the press just wrote.
 *
 * WHAT IS REAL HERE
 * Every request goes over HTTP through the production router chain
 * (`requireStaffAuth` → `requireStaffPermission("/radiology")` → the handler) against
 * PostgreSQL, with a signed-in radiologist session made the same way
 * `aiPatientIdentityFlow.request.test.ts` makes one. The patients, the worklist rows,
 * the billed study and the audit rows are read back from the database, not from the
 * response.
 *
 * The names are synthetic and marker-scoped; the UHIDs are numbers that cannot belong
 * to the clinic's register, and everything this file writes is deleted afterwards.
 *
 * Skipped without DATABASE_URL (see testSupport/apiTestApp.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  patientsTable,
  portalSessionsTable,
  radiologyAuditLogTable,
  radiologyStudiesTable,
  radiologyWorklistTable,
  testsTable,
  usersTable,
} from "@workspace/db/schema";
import { hasDatabaseUrl } from "../testSupport/apiTestApp";
import { ATTACH_PATIENT_MISMATCH } from "../lib/pacs/patientAttach";

const maybe = hasDatabaseUrl() ? describe : describe.skip;

/** Six digits past any UHID the register can have reached, plus a shuffle, so two
 *  runs of this file on one database cannot collide on the unique `patient_id`. */
function syntheticUhid(offset: number): string {
  return String(900000 + ((Date.now() + offset * 7919) % 90000));
}

function dobYearsAgo(years: number): string {
  return new Date(Date.now() - years * 365.25 * 24 * 3600 * 1000).toISOString().slice(0, 10);
}

interface AttachRow {
  patientId: number | null;
  patientMatchStatus: string | null;
  matchScore: string | null;
  matchWarnings: string | null;
}

maybe("POST /api/radiology/pacs-worklist/:id/attach-patient", () => {
  const marker = `att${randomUUID().replace(/-/g, "").slice(0, 10)}`;
  const acc = (tag: string) => `${marker}-${tag}`;
  const uid = (tag: string) => `1.2.826.0.1.31821.${marker}.${tag}`;

  const UHID_IYER = syntheticUhid(1);
  const UHID_IYENGAR = syntheticUhid(2);
  const UHID_VANDANA = syntheticUhid(3);

  let app: Awaited<ReturnType<typeof import("../testSupport/apiTestApp").createTestApp>>;

  let doctorToken = "";
  let deskToken = "";

  let iyerId = 0;
  let iyengarId = 0;
  let vandanaId = 0;

  let plainWorklistId = 0;
  let heldWorklistId = 0;
  let billWorklistId = 0;
  let numericIdWorklistId = 0;

  let studyId = 0;
  let testId = 0;

  const createdPatientIds: number[] = [];
  const createdWorklistIds: number[] = [];
  const createdUsernames: string[] = [];
  const createdTokens: string[] = [];

  const asDoctor = () => ({ Authorization: `Bearer ${doctorToken}` });
  const asDesk = () => ({ Authorization: `Bearer ${deskToken}` });

  async function readWorklist(id: number): Promise<AttachRow | null> {
    const [row] = await db
      .select({
        patientId: radiologyWorklistTable.patientId,
        patientMatchStatus: radiologyWorklistTable.patientMatchStatus,
        matchScore: radiologyWorklistTable.matchScore,
        matchWarnings: radiologyWorklistTable.matchWarnings,
      })
      .from(radiologyWorklistTable)
      .where(eq(radiologyWorklistTable.id, id))
      .limit(1);
    return row ?? null;
  }

  async function auditRows(id: number, action: string) {
    return db
      .select({
        id: radiologyAuditLogTable.id,
        action: radiologyAuditLogTable.action,
        actor: radiologyAuditLogTable.actor,
        accessionNumber: radiologyAuditLogTable.accessionNumber,
        details: radiologyAuditLogTable.details,
      })
      .from(radiologyAuditLogTable)
      .where(and(
        eq(radiologyAuditLogTable.worklistId, id),
        eq(radiologyAuditLogTable.action, action),
      ));
  }

  /** The stored details, parsed — a JSON string in a text column is the house shape,
   *  and the whole value of this audit is in its keys. */
  async function lastAuditDetails(id: number, action: string) {
    const rows = await auditRows(id, action);
    const last = rows[rows.length - 1];
    return last ? { actor: last.actor, accession: last.accessionNumber, ...JSON.parse(String(last.details)) } : null;
  }

  async function insertPatient(input: {
    uhid: string;
    firstName: string;
    lastName: string;
    gender: "male" | "female";
    ageYears: number;
    phone: string;
  }): Promise<number> {
    const [row] = await db
      .insert(patientsTable)
      .values({
        patientId: input.uhid,
        firstName: input.firstName,
        lastName: input.lastName,
        dateOfBirth: dobYearsAgo(input.ageYears),
        gender: input.gender,
        phone: input.phone,
        ageValue: input.ageYears,
        ageUnit: "years",
      })
      .returning({ id: patientsTable.id });
    createdPatientIds.push(row.id);
    return row.id;
  }

  async function insertWorklist(input: {
    tag: string;
    patientName: string;
    dicomPatientId: string | null;
    age: string | null;
    sex: string | null;
    patientId?: number | null;
    studyId?: number | null;
  }): Promise<number> {
    const [row] = await db
      .insert(radiologyWorklistTable)
      .values({
        accessionNumber: acc(input.tag),
        studyInstanceUID: uid(input.tag),
        patientName: input.patientName,
        dicomPatientId: input.dicomPatientId,
        age: input.age,
        sex: input.sex,
        modality: "MR",
        studyDescription: "MRI BRAIN WITH CONTRAST",
        patientId: input.patientId ?? null,
        patientMatchStatus: input.patientId ? "MATCHED" : "UNMATCHED",
        studyId: input.studyId ?? null,
      })
      .returning({ id: radiologyWorklistTable.id });
    createdWorklistIds.push(row.id);
    return row.id;
  }

  beforeAll(async () => {
    app = await import("../testSupport/apiTestApp").then((m) => m.createTestApp());

    // Two spellings of one man, the way the modality and the desk really differ, plus
    // an unrelated woman who must only show up when she is searched for.
    iyerId = await insertPatient({
      uhid: UHID_IYER, firstName: "Ramaswamy", lastName: "Iyer",
      gender: "male", ageYears: 58, phone: "9000000011",
    });
    iyengarId = await insertPatient({
      uhid: UHID_IYENGAR, firstName: "Ramaswamy", lastName: "Iyengar",
      gender: "male", ageYears: 61, phone: "9000000012",
    });
    vandanaId = await insertPatient({
      uhid: UHID_VANDANA, firstName: "Vandana", lastName: "Rao",
      gender: "female", ageYears: 34, phone: "9000000013",
    });

    const [staff] = await db
      .insert(usersTable)
      .values({
        name: `Rad. Attach ${marker}`,
        email: `rad-${marker}@vitest.invalid`,
        username: `rad-${marker}`,
        role: "doctor",
        permissions: JSON.stringify(["ai_reporting.use", "/radiology"]),
        pin: "0000",
        isActive: true,
      })
      .returning({ id: usersTable.id, name: usersTable.name });
    doctorToken = `vitest-attach-${randomUUID()}`;
    createdTokens.push(doctorToken);
    createdUsernames.push(`rad-${marker}`);
    await db.insert(portalSessionsTable).values({
      token: doctorToken,
      scope: "staff",
      subjectId: staff.id,
      subjectName: staff.name,
      expiresAt: new Date(Date.now() + 3600_000),
    });

    // The registration desk signs in fine and may open the radiology module, but is
    // not the one who signs a report, so the attach door stays shut.
    const [desk] = await db
      .insert(usersTable)
      .values({
        name: `Desk Attach ${marker}`,
        email: `desk-${marker}@vitest.invalid`,
        username: `desk-${marker}`,
        role: "reception",
        permissions: JSON.stringify(["/radiology"]),
        pin: "0000",
        isActive: true,
      })
      .returning({ id: usersTable.id, name: usersTable.name });
    deskToken = `vitest-attach-desk-${randomUUID()}`;
    createdTokens.push(deskToken);
    createdUsernames.push(`desk-${marker}`);
    await db.insert(portalSessionsTable).values({
      token: deskToken,
      scope: "staff",
      subjectId: desk.id,
      subjectName: desk.name,
      expiresAt: new Date(Date.now() + 3600_000),
    });

    // A billed examination for the woman, used only for the leg where the row is
    // silent about its patient but the bill is not.
    const [test] = await db
      .insert(testsTable)
      .values({
        code: `${marker}-T`,
        name: "MRI Brain (vitest attach lane)",
        category: "Radiology",
        price: "1500.00",
        duration: "45",
        department: "MRI",
      })
      .returning({ id: testsTable.id });
    testId = test.id;

    const [study] = await db
      .insert(radiologyStudiesTable)
      .values({
        accessionNumber: acc("bill"),
        patientId: vandanaId,
        testId,
        modality: "MR",
        status: "in_progress",
        studyInstanceUid: uid("bill"),
      })
      .returning({ id: radiologyStudiesTable.id });
    studyId = study.id;

    // An un-billed walk-in: the film arrived, the registration never did.
    plainWorklistId = await insertWorklist({
      tag: "plain",
      patientName: "RAMASWAMY^IYER^",
      dicomPatientId: null,
      age: "58 Y",
      sex: "M",
    });
    // A row that already names a patient — the correction case, and the gate's.
    heldWorklistId = await insertWorklist({
      tag: "held",
      patientName: "RAMASWAMY^IYER^",
      dicomPatientId: UHID_IYER,
      age: "58 Y",
      sex: "M",
      patientId: iyerId,
    });
    // No patient on the row, but the linked bill already has one.
    billWorklistId = await insertWorklist({
      tag: "bill",
      patientName: "VANDANA^RAO^",
      dicomPatientId: UHID_VANDANA,
      age: "34 Y",
      sex: "F",
      studyId,
    });
    // A film whose PatientID is a number that happens to be a patients.id somewhere.
    numericIdWorklistId = await insertWorklist({
      tag: "numeric",
      patientName: "RAMASWAMY^IYER^",
      dicomPatientId: String(iyengarId),
      age: "58 Y",
      sex: "M",
    });
  }, 180_000);

  afterAll(async () => {
    for (const id of createdWorklistIds) {
      await db.delete(radiologyAuditLogTable).where(eq(radiologyAuditLogTable.worklistId, id)).catch(() => {});
      await db.delete(radiologyWorklistTable).where(eq(radiologyWorklistTable.id, id)).catch(() => {});
    }
    if (studyId) {
      await db.delete(radiologyStudiesTable).where(eq(radiologyStudiesTable.id, studyId)).catch(() => {});
    }
    if (testId) await db.delete(testsTable).where(eq(testsTable.id, testId)).catch(() => {});
    for (const id of createdPatientIds) {
      await db.delete(patientsTable).where(eq(patientsTable.id, id)).catch(() => {});
    }
    for (const token of createdTokens) {
      await db.delete(portalSessionsTable).where(eq(portalSessionsTable.token, token)).catch(() => {});
    }
    for (const name of createdUsernames) {
      await db.delete(usersTable).where(eq(usersTable.username, name)).catch(() => {});
    }
  }, 60_000);

  // ── who is allowed to open the door ───────────────────────────────────────────

  it("refuses a request with no staff session, on both legs", async () => {
    const get = await request(app).get(`/api/radiology/pacs-worklist/${plainWorklistId}/patient-candidates`);
    const post = await request(app)
      .post(`/api/radiology/pacs-worklist/${plainWorklistId}/attach-patient`)
      .send({ patientId: iyerId });
    expect(get.status).toBe(401);
    expect(post.status).toBe(401);
    // And nothing moved while the door was shut.
    expect((await readWorklist(plainWorklistId))?.patientId).toBeNull();
  });

  it("refuses the registration desk, which may open radiology but not sign its reports", async () => {
    const get = await request(app)
      .get(`/api/radiology/pacs-worklist/${plainWorklistId}/patient-candidates`).set(asDesk());
    const post = await request(app)
      .post(`/api/radiology/pacs-worklist/${plainWorklistId}/attach-patient`).set(asDesk())
      .send({ patientId: iyerId });
    expect(get.status).toBe(403);
    expect(post.status).toBe(403);
    expect(get.body.error).toMatch(/radiologist|admin/i);
    expect((await readWorklist(plainWorklistId))?.patientId).toBeNull();
  });

  it("404s a worklist id that is not there, instead of guessing one", async () => {
    const get = await request(app)
      .get("/api/radiology/pacs-worklist/999999999/patient-candidates").set(asDoctor());
    const post = await request(app)
      .post("/api/radiology/pacs-worklist/999999999/attach-patient").set(asDoctor())
      .send({ patientId: iyerId });
    expect(get.status).toBe(404);
    expect(post.status).toBe(404);
  });

  it("400s a patientId that is not a positive integer, before touching a row", async () => {
    for (const bad of [0, -7, "abc", null, 12.5]) {
      const res = await request(app)
        .post(`/api/radiology/pacs-worklist/${plainWorklistId}/attach-patient`).set(asDoctor())
        .send({ patientId: bad });
      expect(res.status).toBe(400);
    }
    expect((await readWorklist(plainWorklistId))?.patientId).toBeNull();
  });

  it("404s a patient id the register no longer holds, and says to search again", async () => {
    const res = await request(app)
      .post(`/api/radiology/pacs-worklist/${plainWorklistId}/attach-patient`).set(asDoctor())
      .send({ patientId: 999999999 });
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/search again/i);
  });

  // ── the pool the doctor picks from ────────────────────────────────────────────

  it("finds both Iyer spellings from the film's DICOM name, and ranks the exact one first", async () => {
    const res = await request(app)
      .get(`/api/radiology/pacs-worklist/${plainWorklistId}/patient-candidates`).set(asDoctor());
    expect(res.status).toBe(200);
    const ids = res.body.candidates.map((c: { patientId: number }) => c.patientId);
    expect(ids).toContain(iyerId);
    expect(ids).toContain(iyengarId);
    // The unrelated woman is not a match for this film and must not appear at all.
    expect(ids).not.toContain(vandanaId);
    expect(res.body.candidates[0].patientId).toBe(iyerId);
    const top = res.body.candidates[0];
    expect(top.reasons).toContain("name is the same");
    expect(top.score).toBeGreaterThan(res.body.candidates[1].score);
    // What the server searched for, so a wrong list is diagnosable without a repro.
    expect(res.body.searched.tokens).toEqual(expect.arrayContaining(["RAMASWAMY", "IYER"]));
    expect(res.body.searched.hasQuery).toBe(false);
  });

  it("puts the UHID the film carries above the better name, and never attaches by itself", async () => {
    // Same film demographics as the row above, but this PatientID is the OTHER man's.
    const id = await insertWorklist({
      tag: "uhid",
      patientName: "RAMASWAMY^IYER^",
      dicomPatientId: UHID_IYENGAR,
      age: "58 Y",
      sex: "M",
    });
    const res = await request(app)
      .get(`/api/radiology/pacs-worklist/${id}/patient-candidates`).set(asDoctor());
    expect(res.status).toBe(200);
    const top = res.body.candidates[0];
    expect(top.patientId).toBe(iyengarId);
    expect(top.reasons.some((r: string) => /is the PatientID on the film/.test(r))).toBe(true);
    // The name still says which is which, and says it out loud on the other row.
    const byId = (pid: number) => res.body.candidates.find((c: { patientId: number }) => c.patientId === pid);
    expect(byId(iyerId).reasons).toContain("name is the same");
    expect(byId(iyengarId).score).toBeGreaterThan(byId(iyerId).score);
  });

  it("never reads a numeric DICOM PatientID as patients.id", async () => {
    // The film's PatientID is set to iyengar's ROW ID, which is a small serial the
    // clinic's UHIDs never look like. If any code path compared it to patients.id,
    // the patient would be named by an identifier the modality invented.
    const res = await request(app)
      .get(`/api/radiology/pacs-worklist/${numericIdWorklistId}/patient-candidates`).set(asDoctor());
    expect(res.status).toBe(200);
    for (const c of res.body.candidates) {
      expect(c.reasons.some((r: string) => /is the PatientID on the film/.test(r))).toBe(false);
    }
    // It still finds the men by name, which is the only honest evidence here.
    expect(res.body.candidates.map((c: { patientId: number }) => c.patientId)).toContain(iyerId);
  });

  it("adds the typed query to the search instead of replacing the film's own name", async () => {
    const res = await request(app)
      .get(`/api/radiology/pacs-worklist/${plainWorklistId}/patient-candidates?q=Vandana%20Rao`).set(asDoctor());
    expect(res.status).toBe(200);
    const ids = res.body.candidates.map((c: { patientId: number }) => c.patientId);
    expect(ids).toContain(vandanaId);
    expect(ids).toContain(iyerId);
    const vandana = res.body.candidates.find((c: { patientId: number }) => c.patientId === vandanaId);
    expect(vandana.reasons).toContain("matches the name you searched");
    expect(res.body.searched.hasQuery).toBe(true);
  });

  it("escapes a query that is an ILIKE wildcard instead of matching the whole register", async () => {
    const res = await request(app)
      .get(`/api/radiology/pacs-worklist/${plainWorklistId}/patient-candidates?q=%25`).set(asDoctor());
    expect(res.status).toBe(200);
    // `%` on its own is not a name token (under two characters are dropped), so the
    // pool is built from the film alone — and a wildcard query must not widen it.
    expect(res.body.candidates.map((c: { patientId: number }) => c.patientId)).not.toContain(vandanaId);
  });

  it("reports what the row already holds, so the dialog can say what the press changes", async () => {
    const held = await request(app)
      .get(`/api/radiology/pacs-worklist/${heldWorklistId}/patient-candidates`).set(asDoctor());
    expect(held.body.heldPatient).toEqual({ patientId: iyerId, name: "Ramaswamy Iyer" });
    expect(held.body.linkedBillPatient).toBeNull();

    const billed = await request(app)
      .get(`/api/radiology/pacs-worklist/${billWorklistId}/patient-candidates`).set(asDoctor());
    expect(billed.body.heldPatient).toBeNull();
    expect(billed.body.linkedBillPatient).toEqual({ patientId: vandanaId, name: "Vandana Rao" });

    const plain = await request(app)
      .get(`/api/radiology/pacs-worklist/${plainWorklistId}/patient-candidates`).set(asDoctor());
    expect(plain.body.heldPatient).toBeNull();
    expect(plain.body.linkedBillPatient).toBeNull();
  });

  it("answers with the film's demographics as the server reads them", async () => {
    const res = await request(app)
      .get(`/api/radiology/pacs-worklist/${plainWorklistId}/patient-candidates`).set(asDoctor());
    expect(res.body.arrival).toEqual({
      patientName: "RAMASWAMY^IYER^",
      dicomPatientId: null,
      age: "58 Y",
      sex: "M",
    });
  });

  // ── the write, and the refusals around it ─────────────────────────────────────

  it("attaches an un-billed arrival in one press and audits the evidence it recomputed", async () => {
    const res = await request(app)
      .post(`/api/radiology/pacs-worklist/${plainWorklistId}/attach-patient`).set(asDoctor())
      .send({ patientId: iyerId });
    expect(res.status).toBe(200);
    expect(res.body.overridden).toBe(false);

    const row = await readWorklist(plainWorklistId);
    expect(row?.patientId).toBe(iyerId);
    expect(row?.patientMatchStatus).toBe("MATCHED");

    const details = await lastAuditDetails(plainWorklistId, "ATTACH_PATIENT");
    expect(details).not.toBeNull();
    expect(details!.patientId).toBe(iyerId);
    expect(details!.patientFrom).toBeNull();
    expect(details!.patientTo).toBe(iyerId);
    expect(details!.uhid).toBe(UHID_IYER);
    expect(details!.accession).toBe(acc("plain"));
    expect(details!.actor).toBe(`Rad. Attach ${marker}`);
    expect(details!.reasons).toContain("name is the same");
    expect(details!.nameSimilarity).toBeGreaterThan(0.9);
    // Not a client assertion: the reason text came from the server's own scoring.
    expect(details!.overrideReason).toBeUndefined();
  });

  it("re-runs the matcher without walking over the identity the press wrote", async () => {
    const row = await readWorklist(plainWorklistId);
    // No linked study, so the engine says so — which is the CONFIRM_UNLINKED arm the
    // finalize screen already offers, not the PATIENT_UNMATCHED dead end it was.
    expect(row?.matchScore).toBe("RED");
    expect(String(row?.matchWarnings)).toContain("NO_LINKED_STUDY");
    // The invariant: the engine re-scores the link, it does not re-decide the patient.
    expect(row?.patientMatchStatus).toBe("MATCHED");
    expect(row?.patientId).toBe(iyerId);
  });

  it("accepts the patient the row already holds, so a re-press cannot be refused as a change", async () => {
    const res = await request(app)
      .post(`/api/radiology/pacs-worklist/${heldWorklistId}/attach-patient`).set(asDoctor())
      .send({ patientId: iyerId });
    expect(res.status).toBe(200);
    expect(res.body.overridden).toBe(false);
    expect((await readWorklist(heldWorklistId))?.patientId).toBe(iyerId);
    expect(await auditRows(heldWorklistId, "ATTACH_PATIENT_OVERRIDE")).toHaveLength(0);
    // The re-press is audited as a confirmation, and reads as one: the row's own
    // `from`/`to` pair is the only thing that tells a looked-at-and-kept press apart
    // from a move, so a census of hand-attached arrivals must read those two fields
    // and not count rows.
    const confirmations = await auditRows(heldWorklistId, "ATTACH_PATIENT");
    expect(confirmations).toHaveLength(1);
    const kept = JSON.parse(String(confirmations[0].details));
    expect(kept.patientFrom).toBe(iyerId);
    expect(kept.patientTo).toBe(iyerId);
  });

  it("refuses to move a row that already names a patient, and writes nothing when it does", async () => {
    const before = await readWorklist(heldWorklistId);
    const attachCount = (await auditRows(heldWorklistId, "ATTACH_PATIENT")).length;

    const res = await request(app)
      .post(`/api/radiology/pacs-worklist/${heldWorklistId}/attach-patient`).set(asDoctor())
      .send({ patientId: iyengarId });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe(ATTACH_PATIENT_MISMATCH);
    expect(res.body.error).toMatch(/Nothing was attached/i);
    expect(res.body.error).toMatch(/overrideReason/);

    const after = await readWorklist(heldWorklistId);
    expect(after?.patientId).toBe(before?.patientId);
    expect(after?.patientMatchStatus).toBe(before?.patientMatchStatus);
    // A refusal must not even leave a trace that reads like a decision.
    expect((await auditRows(heldWorklistId, "ATTACH_PATIENT")).length).toBe(attachCount);
    expect(await auditRows(heldWorklistId, "ATTACH_PATIENT_OVERRIDE")).toHaveLength(0);
  });

  it("takes a written reason for the move and files it beside the from/to ids", async () => {
    const res = await request(app)
      .post(`/api/radiology/pacs-worklist/${heldWorklistId}/attach-patient`).set(asDoctor())
      .send({ patientId: iyengarId, overrideReason: "Compared the old MRIs: same post-operative left temporal cavity." });
    expect(res.status).toBe(200);
    expect(res.body.overridden).toBe(true);
    expect((await readWorklist(heldWorklistId))?.patientId).toBe(iyengarId);

    const details = await lastAuditDetails(heldWorklistId, "ATTACH_PATIENT_OVERRIDE");
    expect(details!.overrideReason).toBe("Compared the old MRIs: same post-operative left temporal cavity.");
    expect(details!.patientFrom).toBe(iyerId);
    expect(details!.patientTo).toBe(iyengarId);
    // The move is filed under the override action alone; the confirmation from the
    // test above is still the only plain ATTACH_PATIENT row this row has.
    expect(await auditRows(heldWorklistId, "ATTACH_PATIENT_OVERRIDE")).toHaveLength(1);
    expect(await auditRows(heldWorklistId, "ATTACH_PATIENT")).toHaveLength(1);
  });

  it("counts a reason of dots or a letter as no reason at all", async () => {
    for (const weak of ["", "   ", "x", "ab", 42, { reason: "long enough" }, ["a list of reasons"]]) {
      const res = await request(app)
        .post(`/api/radiology/pacs-worklist/${heldWorklistId}/attach-patient`).set(asDoctor())
        .send({ patientId: iyerId, overrideReason: weak });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe(ATTACH_PATIENT_MISMATCH);
    }
    expect((await readWorklist(heldWorklistId))?.patientId).toBe(iyengarId);
  });

  it("refuses to attach someone other than the billed examination's own patient", async () => {
    // The row is silent (patient_id NULL) but its linked study bills Vandana Rao.
    // Attaching Iyer here used to succeed and then die at finalize on
    // STUDY_PATIENT_MISMATCH — a harder place to be than the one this door opens.
    const res = await request(app)
      .post(`/api/radiology/pacs-worklist/${billWorklistId}/attach-patient`).set(asDoctor())
      .send({ patientId: iyerId });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe(ATTACH_PATIENT_MISMATCH);
    expect(res.body.error).toMatch(/the linked bill records Vandana Rao/i);
    expect(res.body.error).toMatch(/STUDY_PATIENT_MISMATCH/);
    expect((await readWorklist(billWorklistId))?.patientId).toBeNull();
  });

  it("heals a silent row onto its own bill without asking for a reason", async () => {
    const res = await request(app)
      .post(`/api/radiology/pacs-worklist/${billWorklistId}/attach-patient`).set(asDoctor())
      .send({ patientId: vandanaId });
    expect(res.status).toBe(200);
    expect(res.body.overridden).toBe(false);
    const row = await readWorklist(billWorklistId);
    expect(row?.patientId).toBe(vandanaId);
    expect(row?.patientMatchStatus).toBe("MATCHED");
    const details = await lastAuditDetails(billWorklistId, "ATTACH_PATIENT");
    expect(details!.billPatientId).toBe(vandanaId);
    expect(details!.linkedStudyId).toBe(studyId);
  });
});
