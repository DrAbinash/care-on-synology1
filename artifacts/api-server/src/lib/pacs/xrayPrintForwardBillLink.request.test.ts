/**
 * X-ray films that arrive with no accession must still reach their bill, and the
 * referring doctor the matcher compares must come from the doctor master.
 *
 * WHY THIS FILE EXISTS
 * Measured on production for the 30 days to 7 Nov 2026: 172 X-ray rows reached
 * intake unbilled-linked — 142 labelled DX from the console's own auto-send and
 * 30 print forwards labelled OT — and every one of them had `accession_number`
 * blank AND `study_id` NULL AND `patient_id` NULL. The CS-7 refuses C-FIND, so
 * there is no accession for it to echo back and the patient-scoped lane cannot
 * see a row with no patient. Intake ran the bill matcher for ultrasound only
 * (`isUltrasoundModality`), so none of these rows was ever even attempted: the
 * Match Center showed a film with no bill and no explanation.
 *
 * The second half is the referrer. Rule 3b and the doctor-conflict veto both
 * read `radiology_studies.referring_doctor`, which the same census shows is
 * filled on 2 of 544 billed X-rays (the bill desk's optional DICOM prompts go
 * empty). The clinic's referral record is `orders.doctor_id` → the Settings →
 * Doctors master, which resolves 498 of those 544. Reading the column alone made
 * the rule inert; reading the master alone would overrule the desk when it did
 * type something. Both tests below therefore separate the two legs by giving the
 * two same-name bills different doctors, on the master and on the row.
 *
 * Every case is behavioural: it posts real DICOM intake or calls the real
 * linker and reads back the row and the audit trail. A source-text grep would
 * stay green with the gate closed, with the joins dropped, or with the COALESCE
 * reversed.
 *
 * The last five cases cover the owner's trial ruling of 7 Nov 2026: an X-ray
 * whose name, body area and referring doctor all point at one bill links with no
 * review step (GREEN, method `name-referral-xray-auto`), and each of the four
 * ways that is refused — switch off, no area, ultrasound, and the score the
 * screen actually reads — is asserted separately.
 *
 * THE 18 NOV WIDENING (owner: "do a+b and reconciler at 7 pm", "look for the
 * xray too"), and why this file is where it is pinned
 * Measured on production for the 10 days to 19 Nov: of 1,241 worklist arrivals,
 * 251 ended with `study_id` NULL. All 251 carry NO_LINKED_STUDY and 0 match
 * points, and the badge cannot separate the two failures underneath it: 140 of
 * the 251 had been put to the name±referral lane and refused for want of one
 * confident candidate, while 111 had never been asked at all, because the intake
 * gate read `isUltrasoundModality() || isXrayModality()`. The never-asked ones
 * are MR 27 of 150 unlinked, CT 48 of 201, DX 65 of 107 and OT 55 of 62. X-ray
 * had already been opened by the 7 Nov work, which is why DX and OT sit so far
 * apart on identical equipment.
 *
 * Two of those modalities needed more than the gate. OT is DICOM for "Other",
 * and here it is always the X-ray console: every one of the 62 OT rows in the
 * window carries `study_description` "Print Job dicom:<uid>" or "SELFTEST only",
 * because the CS-7 refuses C-FIND and its films reach CARE only as print-SCP
 * forwards, which Orthanc relabels OT. Those forwards were being scored against
 * their own bills as a critical modality contradiction — 117 of 117 OT candidate
 * pairs failed the engine's modality leg, and 57 of those pairs are OT against a
 * CR bill, i.e. the film and the bill are the same examination — so `modMap` now
 * reads OT as X-ray. MR and CT needed nothing of the kind: 36 MR and 32 CT pairs
 * already clear that leg, they were simply never being asked. That is why the
 * last cases below test the lane and the modality map together, and why one of
 * them tests the refusal that survives the change (OT against an MRI bill).
 *
 * DATABASE_ONLY: skipped without DATABASE_URL, like every *.request.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { randomUUID } from "node:crypto";
import { db } from "@workspace/db";
import {
  doctorsTable,
  ordersTable,
  pacsSettingsTable,
  patientsTable,
  portalSessionsTable,
  radiologyAuditLogTable,
  radiologyStudiesTable,
  radiologyWorklistTable,
  testsTable,
  usersTable,
} from "@workspace/db/schema";
import { and, eq, inArray, like, notInArray, sql } from "drizzle-orm";
import { createTestApp, hasDatabaseUrl } from "../../testSupport/apiTestApp";
import { autoLinkBilledStudyForWorklist } from "./worklistBillingLink";
import { runMatchingEngineForWorklist } from "../../routes/internal-radiology";
import { XRAY_AUTO_GREEN_METHOD, XRAY_AUTO_GREEN_SETTING_KEY } from "./xrayAutoGreen";
import { ACCESSION_PROVENANCE } from "./accessionProvenance";

const dbAvailable = hasDatabaseUrl();
const RUN = randomUUID().slice(0, 8);

/** Fixed window nobody else's fixture sits in; ±1 day is what the lane reads. */
const WINDOW_ISO = "2026-03-15";
const WINDOW_DICOM = "20260315";

/**
 * Three invented referring doctors, each with its OWN uniqueness token. They must
 * share no token and no substring: the matcher scores doctor names with the same
 * fuzzy cleaner it uses for patients, so two doctors that both end in the run
 * marker read as 64% the same person — which is above the conflict threshold and
 * below the match bonus, so neither the +5 nor the veto fires and every case
 * collapses into an ambiguous tie. Measured, twice.
 */
const DOC_MASTER_A = `Nirmal Ghosh ${randomUUID().slice(0, 6)}`;
const DOC_MASTER_B = `Zoraimthana Lunglen ${randomUUID().slice(0, 6)}`;
const DOC_TYPED_ON_B = `Bankyawati Saren ${randomUUID().slice(0, 6)}`;

/**
 * One doctor per single-candidate fixture below, for the same reason: a shared
 * name across two fixtures makes both candidates equally eligible and a 5-point
 * referrer gap cannot separate them, so the matcher refuses for the wrong reason.
 */
const DOC_LONE_GREEN = `Thoidingam Mitul ${randomUUID().slice(0, 6)}`;
const DOC_LONE_SWITCH = `Bijayanti Toppo ${randomUUID().slice(0, 6)}`;
const DOC_LONE_NOAREA = `Kameshwar Bagha ${randomUUID().slice(0, 6)}`;
const DOC_LONE_US = `Suranjita Beso ${randomUUID().slice(0, 6)}`;
const DOC_LONE_INTAKE = `Dhruvanand Bhoi ${randomUUID().slice(0, 6)}`;
const DOC_LONE_OT = `Haria Mannan ${randomUUID().slice(0, 6)}`;
const DOC_LONE_OT_VS_MR = `Bhonglibalari Naik ${randomUUID().slice(0, 6)}`;
const DOC_LONE_MR_INTAKE = `Ibotembamacha Chanu ${randomUUID().slice(0, 6)}`;
const DOC_LONE_CARRY = `Dhaneswar Bora ${randomUUID().slice(0, 6)}`;
const DOC_LONE_CARRY_INTAKE = `Khagen Mahato ${randomUUID().slice(0, 6)}`;
const DOC_LONE_CARRY_REAL = `Rashmi Kisku ${randomUUID().slice(0, 6)}`;
const DOC_LONE_CARRY_DETACH = `Basanti Murmu ${randomUUID().slice(0, 6)}`;

/** One shared token set so rule 5 fires identically on every candidate. */
const EXAM_DESC = `Chest PA ${RUN}`;
const XRAY_TEST_NAME = `X-RAY ${EXAM_DESC}`;
const MR_TEST_NAME = `MRI BRAIN ${RUN}`;
const MR_DESC = `Brain ${RUN}`;
const US_TEST_NAME = `USG ABDOMEN ${RUN}`;
const US_DESC = `Abdomen ${RUN}`;
/**
 * An arriving film that names an exam the bill does not: shares no word with
 * `XRAY_TEST_NAME`, so rule 5 cannot fire and the body-area leg is genuinely
 * absent. Deliberately carries no run marker — the marker is a word the billed
 * test name also contains, and rule 5 would count it as agreement.
 */
const DESC_WITHOUT_AREA = "Shoulder Oblique";

const XRAY_TEST_CODE = `XPL-${RUN}-X`;
const MR_TEST_CODE = `XPL-${RUN}-M`;
const US_TEST_CODE = `XPL-${RUN}-U`;

/**
 * How a billed study row is built for each kind of bill a fixture can be. An
 * MRI bill is here because MR is now in the name±referral lane, and the case
 * that proves it needs the modality legs of the score to agree.
 */
type BillKind = "xray" | "us" | "mr";
const BILL_SHAPE: Record<BillKind, { code: string; modality: string; department: string; description: string }> = {
  xray: { code: XRAY_TEST_CODE, modality: "CR", department: "X-Ray", description: EXAM_DESC },
  us: { code: US_TEST_CODE, modality: "US", department: "USG", description: US_DESC },
  mr: { code: MR_TEST_CODE, modality: "MR", department: "MRI", description: MR_DESC },
};

/**
 * One DISTINCT invented given name per fixture. Both patients inside a fixture
 * share it (that is the homonym being tested) while fixtures stay far apart:
 * the matcher scores names fuzzily, so two fixtures that differ only in a
 * 2-character suffix come out 92% similar and pile up into one ambiguous
 * candidate pool — measured, and it made every case in this file fail for the
 * wrong reason.
 */
const PEOPLE: Record<string, string> = {
  r1: "Sunita",
  r2: "Anupa",
  r3: "Kalpana",
  g1: "Meera",
  g2: "Radha",
  g3: "Sabita",
  a1: "Hemlata",
  a2: "Jharna",
  a3: "Pratima",
  a4: "Sanjoni",
  a5: "Basanti",
  a6: "Mamta",
  a7: "Lakshmi",
  a8: "Jyoshna",
  a9: "Topseni",
  b1: "Debarati",
  b2: "Khukumbar",
  b3: "Ibeton",
  c1: "Chandramala",
  c2: "Dipali",
  c2b: "Girja",
  c3: "Euphrosia",
  c4: "Falguni",
};

const cleanupWorklistIds: number[] = [];
const doctorIds: number[] = [];
const staffSessionTokens: string[] = [];
let staffUserId = 0;

type BillFixture = {
  tag: string;
  patientName: string;
  patientIdA: number;
  patientIdB: number;
  studyIdA: number;
  studyIdB: number;
  accessionA: string;
  accessionB: string;
};

/**
 * Two DIFFERENT patients with the SAME display name, the SAME age and the SAME
 * sex, each with one billed study on the same date and the same test name. Every
 * scoring rule except the referring doctor is deliberately tied, so a link here
 * can only come from the referrer — and a refusal can only come from the tie.
 * This is the homonym case the referral key exists for: 3 of the 172 real X-ray
 * rows land in a same-name group that name alone cannot separate.
 *
 * `shape` picks which half of the COALESCE is being exercised:
 *  - "master": both study rows leave referring_doctor NULL, and the two orders
 *    name different doctors. Only orders.doctor_id → doctors.name can separate
 *    them (measured: that column is filled on 2 of 544 real X-ray bills, the
 *    master resolves 498).
 *  - "typed": both orders name the SAME doctor and patient B's study row carries
 *    a typed referrer. Only "typed value wins over the master" separates them.
 */
async function makeHomonymBills(
  tag: string,
  modality: "CR" | "MR",
  shape: "master" | "typed" = "master",
): Promise<BillFixture> {
  const wantedCode = modality === "CR" ? XRAY_TEST_CODE : MR_TEST_CODE;
  const [[testRow], [doctorA], [doctorB], [doctorC]] = await Promise.all([
    db.select({ id: testsTable.id }).from(testsTable).where(eq(testsTable.code, wantedCode)).limit(1),
    db.select({ id: doctorsTable.id }).from(doctorsTable).where(eq(doctorsTable.name, DOC_MASTER_A)).limit(1),
    db.select({ id: doctorsTable.id }).from(doctorsTable).where(eq(doctorsTable.name, DOC_MASTER_B)).limit(1),
    db.select({ id: doctorsTable.id }).from(doctorsTable).where(eq(doctorsTable.name, DOC_TYPED_ON_B)).limit(1),
  ]);
  if (!testRow || !doctorA || !doctorB || !doctorC) throw new Error("fixture prerequisites missing");
  const who = PEOPLE[tag];
  if (!who) throw new Error(`no fixture person for tag ${tag}`);
  const patientName = `${who} Barman ${RUN}${tag}`;

  const patients = await db
    .insert(patientsTable)
    .values([
      {
        patientId: `XPL-${RUN}-P${tag}A`,
        firstName: who,
        lastName: `Barman ${RUN}${tag}`,
        dateOfBirth: "1988-06-11",
        gender: "female",
        ageValue: 35,
        ageUnit: "years",
        phone: "9000000001",
      },
      {
        patientId: `XPL-${RUN}-P${tag}B`,
        firstName: who,
        lastName: `Barman ${RUN}${tag}`,
        dateOfBirth: "1989-02-03",
        gender: "female",
        ageValue: 36,
        ageUnit: "years",
        phone: "9000000002",
      },
    ])
    .returning();

  const orders = await db
    .insert(ordersTable)
    .values([
      { orderNumber: `XPL-${RUN}-O${tag}A`, patientId: patients[0]!.id, doctorId: doctorA.id, status: "completed" },
      // "master": B is ordered under a different doctor.
      // "typed": B is ordered under the SAME doctor as A, and only the value the
      // desk typed on the study row distinguishes them.
      {
        orderNumber: `XPL-${RUN}-O${tag}B`,
        patientId: patients[1]!.id,
        doctorId: shape === "master" ? doctorB.id : doctorA.id,
        status: "completed",
      },
    ])
    .returning();

  const studies = await db
    .insert(radiologyStudiesTable)
    .values([
      {
        accessionNumber: `XPL-${RUN}-A${tag}A`,
        orderId: orders[0]!.id,
        patientId: patients[0]!.id,
        testId: testRow.id,
        modality,
        department: modality === "CR" ? "X-RAY" : "MRI",
        studyDate: WINDOW_ISO,
        studyDescription: modality === "CR" ? EXAM_DESC : MR_DESC,
        referringDoctor: null,
        status: "scheduled",
      },
      {
        accessionNumber: `XPL-${RUN}-A${tag}B`,
        orderId: orders[1]!.id,
        patientId: patients[1]!.id,
        testId: testRow.id,
        modality,
        department: modality === "CR" ? "X-RAY" : "MRI",
        studyDate: WINDOW_ISO,
        studyDescription: modality === "CR" ? EXAM_DESC : MR_DESC,
        referringDoctor: shape === "typed" ? DOC_TYPED_ON_B : null,
        status: "scheduled",
      },
    ])
    .returning();

  return {
    tag,
    patientName,
    patientIdA: patients[0]!.id,
    patientIdB: patients[1]!.id,
    studyIdA: studies[0]!.id,
    studyIdB: studies[1]!.id,
    accessionA: studies[0]!.accessionNumber,
    accessionB: studies[1]!.accessionNumber,
  };
}

/** A worklist row as the console/print-SCP leaves it: no accession, no patient. */
async function makeArrival(
  fixture: Pick<BillFixture, "tag" | "patientName">,
  opts: { modality?: string; referringDoctor?: string | null; description?: string | null },
): Promise<number> {
  const modality = opts.modality ?? "DX";
  const [row] = await db
    .insert(radiologyWorklistTable)
    .values({
      patientName: fixture.patientName,
      age: "35Y",
      sex: "F",
      modality,
      studyDescription: opts.description ?? (modality === "MR" ? MR_DESC : EXAM_DESC),
      studyDate: WINDOW_DICOM,
      accessionNumber: "",
      referringDoctor: opts.referringDoctor ?? null,
      studyInstanceUID: `1.2.826.xpl.${RUN}.${modality}.${fixture.tag}`,
      status: "STUDY_RECEIVED",
    })
    .returning();
  cleanupWorklistIds.push(row.id);
  return row.id;
}

/**
 * One patient, one bill, one referring doctor — the shape a real single X-ray
 * has. The homonym fixture above is for refusals; to test what happens when the
 * matcher DOES win there must be exactly one candidate, or the gap rule refuses
 * first and the promotion is never reached.
 */
async function makeLoneBill(
  tag: string,
  opts: { kind: BillKind; doctor: string },
): Promise<{ patientId: number; studyId: number; patientName: string; accessionNumber: string }> {
  const shape = BILL_SHAPE[opts.kind];
  const [[testRow], [doctor]] = await Promise.all([
    db
      .select({ id: testsTable.id })
      .from(testsTable)
      .where(eq(testsTable.code, shape.code))
      .limit(1),
    db.select({ id: doctorsTable.id }).from(doctorsTable).where(eq(doctorsTable.name, opts.doctor)).limit(1),
  ]);
  if (!testRow || !doctor) throw new Error("fixture prerequisites missing");
  const who = PEOPLE[tag];
  if (!who) throw new Error(`no fixture person for tag ${tag}`);

  const [patient] = await db
    .insert(patientsTable)
    .values({
      patientId: `XPL-${RUN}-P${tag}`,
      firstName: who,
      lastName: `Barman ${RUN}${tag}`,
      dateOfBirth: "1988-06-11",
      gender: "female",
      ageValue: 35,
      ageUnit: "years",
      phone: "9000000003",
    })
    .returning();
  const [order] = await db
    .insert(ordersTable)
    .values({ orderNumber: `XPL-${RUN}-O${tag}`, patientId: patient!.id, doctorId: doctor!.id, status: "completed" })
    .returning();
  const [study] = await db
    .insert(radiologyStudiesTable)
    .values({
      accessionNumber: `XPL-${RUN}-A${tag}`,
      orderId: order!.id,
      patientId: patient!.id,
      testId: testRow.id,
      modality: shape.modality,
      department: shape.department,
      studyDate: WINDOW_ISO,
      studyDescription: shape.description,
      referringDoctor: null,
      status: "scheduled",
    })
    .returning();

  return {
    patientId: patient!.id,
    studyId: study!.id,
    patientName: `${who} Barman ${RUN}${tag}`,
    accessionNumber: study!.accessionNumber,
  };
}

/**
 * The Settings → Worklist (MWL) kill switch, written the way the settings route
 * writes it (category "mwl", upsert by key). `null` deletes the row, which is
 * the unset state the trial defaults from.
 */
async function setKillSwitch(value: string | null): Promise<void> {
  await db.delete(pacsSettingsTable).where(eq(pacsSettingsTable.key, XRAY_AUTO_GREEN_SETTING_KEY));
  if (value === null) return;
  await db
    .insert(pacsSettingsTable)
    .values({ key: XRAY_AUTO_GREEN_SETTING_KEY, value, category: "mwl", isSecret: false });
}

/**
 * Remove every still-unlinked bill this run created, so a test that needs one
 * candidate has literally one. The homonym fixtures from the earlier cases stay
 * in the window and their names are all >0.85 similar to each other (they share
 * this run's marker), so without this a no-referrer arrival ties and refuses for
 * a fixture reason instead of the reason the case is about. Scoped to this run's
 * accession marker — nothing else on the database is touched.
 */
async function clearUnlinkedRivals(): Promise<void> {
  const linked = await db
    .select({ studyId: radiologyWorklistTable.studyId })
    .from(radiologyWorklistTable)
    .where(sql`${radiologyWorklistTable.studyId} is not null`);
  const keep = linked.map((r) => r.studyId!).filter((id) => Number.isFinite(id));
  await db
    .delete(radiologyStudiesTable)
    .where(
      and(
        like(radiologyStudiesTable.accessionNumber, `XPL-${RUN}%`),
        keep.length > 0 ? notInArray(radiologyStudiesTable.id, keep) : undefined,
      ),
    );
}

async function auditActions(
  worklistId: number,
): Promise<Array<{ action: string; details: string | null; accessionNumber: string | null }>> {
  return db
    .select({
      action: radiologyAuditLogTable.action,
      details: radiologyAuditLogTable.details,
      accessionNumber: radiologyAuditLogTable.accessionNumber,
    })
    .from(radiologyAuditLogTable)
    .where(eq(radiologyAuditLogTable.worklistId, worklistId));
}

async function readWorklist(worklistId: number) {
  const [row] = await db
    .select()
    .from(radiologyWorklistTable)
    .where(eq(radiologyWorklistTable.id, worklistId))
    .limit(1);
  return row;
}

describe.skipIf(!dbAvailable)("X-ray print-forward bill linking", () => {
  let app: Express;
  let staffToken = "";

  beforeAll(async () => {
    await db.insert(testsTable).values({
      code: XRAY_TEST_CODE,
      name: XRAY_TEST_NAME,
      category: "Radiology",
      price: "700",
      duration: "15",
      department: "X-Ray",
    });
    await db.insert(testsTable).values({
      code: MR_TEST_CODE,
      name: MR_TEST_NAME,
      category: "Radiology",
      price: "4000",
      duration: "40",
      department: "MRI",
    });
    await db.insert(testsTable).values({
      code: US_TEST_CODE,
      name: US_TEST_NAME,
      category: "Radiology",
      price: "1200",
      duration: "20",
      department: "USG",
    });
    const doctors = await db
      .insert(doctorsTable)
      .values([
        { name: DOC_MASTER_A, specialization: "Orthopaedics" },
        { name: DOC_MASTER_B, specialization: "General Surgery" },
        { name: DOC_TYPED_ON_B, specialization: "Medicine" },
        { name: DOC_LONE_GREEN, specialization: "Medicine" },
        { name: DOC_LONE_SWITCH, specialization: "Medicine" },
        { name: DOC_LONE_NOAREA, specialization: "Medicine" },
        { name: DOC_LONE_US, specialization: "Medicine" },
        { name: DOC_LONE_OT, specialization: "Medicine" },
        { name: DOC_LONE_OT_VS_MR, specialization: "Medicine" },
        { name: DOC_LONE_MR_INTAKE, specialization: "Medicine" },
        { name: DOC_LONE_INTAKE, specialization: "Medicine" },
        { name: DOC_LONE_CARRY, specialization: "Medicine" },
        { name: DOC_LONE_CARRY_INTAKE, specialization: "Medicine" },
        { name: DOC_LONE_CARRY_REAL, specialization: "Medicine" },
        { name: DOC_LONE_CARRY_DETACH, specialization: "Medicine" },
      ])
      .returning();
    doctorIds.push(...doctors.map((d) => d.id));

    app = await createTestApp();
    staffToken = await createStaffSession(RUN);
  }, 120_000);

  afterAll(async () => {
    await deleteByMarker(RUN);
  }, 120_000);

  // ── the referrer key ───────────────────────────────────────────────────────
  it("links the one same-name bill whose referring doctor matches, read from orders.doctor_id", async () => {
    const fixture = await makeHomonymBills("r1", "CR");
    const worklistId = await makeArrival(fixture, { referringDoctor: DOC_MASTER_A });

    const result = await autoLinkBilledStudyForWorklist(worklistId, "vitest:referrer");

    // The winning study's own referring_doctor column is NULL: the only place
    // DOC_MASTER_A exists is orders.doctor_id → doctors.name. Reverting
    // studySelect to the column alone leaves both candidates eligible and tied,
    // so this fails on the link, not on bookkeeping.
    expect(result.linked, JSON.stringify(result.reason)).toBe(true);
    // Name + body area + referring doctor all agree with one bill, so the X-ray
    // trial links it outright instead of parking it in the Match Center.
    expect(result.method).toBe(XRAY_AUTO_GREEN_METHOD);
    expect(result.matchScore).toBe("GREEN");
    expect(result.studyId).toBe(fixture.studyIdA);

    const row = await readWorklist(worklistId);
    expect(row.studyId).toBe(fixture.studyIdA);
    expect(row.patientId).toBe(fixture.patientIdA);
  });

  it("keeps a referring doctor the bill desk typed ahead of the doctor master", async () => {
    const fixture = await makeHomonymBills("r2", "CR", "typed");
    // Both bills were ordered under DOC_MASTER_A here; only patient B's study
    // row carries the typed DOC_TYPED_ON_B. Reading the master alone would
    // conflict on both candidates and refuse; reading the column alone would
    // leave A unopposed and win by too little to link. Only the typed value
    // winning over the master, with the master behind it, picks study B.
    const worklistId = await makeArrival(fixture, { referringDoctor: DOC_TYPED_ON_B });

    const result = await autoLinkBilledStudyForWorklist(worklistId, "vitest:referrer");

    expect(result.linked, JSON.stringify(result.reason)).toBe(true);
    expect(result.studyId).toBe(fixture.studyIdB);
  });

  it("refuses to choose between two same-name bills when nothing separates them", async () => {
    const fixture = await makeHomonymBills("r3", "CR");
    // What the CS-7 actually sends today: no accession, no referrer.
    const worklistId = await makeArrival(fixture, { referringDoctor: null });

    const result = await autoLinkBilledStudyForWorklist(worklistId, "vitest:referrer");

    expect(result.linked).toBe(false);
    expect(result.reason).toContain("ambiguous");
    const row = await readWorklist(worklistId);
    expect(row.studyId).toBeNull();
    const actions = await auditActions(worklistId);
    expect(actions.map((a) => a.action)).toContain("AUTO_LINK_REFUSED");
  });

  // ── the intake gate ────────────────────────────────────────────────────────
  it("intake attempts the bill link for an X-ray film that arrives with no accession", async () => {
    const fixture = await makeHomonymBills("g1", "CR");
    // Drop patient B's bill from the pool so the arrival has one candidate:
    // a real link at intake is the outcome the desk needs, not just an attempt.
    await db.delete(radiologyStudiesTable).where(eq(radiologyStudiesTable.id, fixture.studyIdB));

    const res = await request(app)
      .post("/api/internal/radiology/studies")
      .set("Content-Type", "application/json")
      .set("Authorization", `Bearer ${staffToken}`)
      .send({
        patientName: fixture.patientName,
        modality: "DX",
        studyDate: WINDOW_DICOM,
        studyDescription: EXAM_DESC,
        studyInstanceUID: `1.2.826.xpl.${RUN}.intake.g1`,
        patientId: `XPL-${RUN}-NOPATIENT`,
      });
    expect([200, 201]).toContain(res.status);
    const worklistId = Number(res.body?.worklistId);
    expect(Number.isInteger(worklistId) && worklistId > 0).toBe(true);
    cleanupWorklistIds.push(worklistId);

    const row = await readWorklist(worklistId);
    // The film arrived with no accession of its own, so the row now carries the
    // one the winning bill carries — labelled CARRIED_FROM_BILL, so a later
    // re-score never mistakes the copy for DICOM evidence the modality sent.
    expect(row.accessionNumber).toBe(fixture.accessionA);
    expect(row.accessionProvenance).toBe(ACCESSION_PROVENANCE.carriedFromBill);
    // The modality's own unusable PatientID stays on the row as recorded, and
    // the patient the row ends up pointing at is the one the WINNING BILL
    // names — intake invented no identity to get there.
    expect(row.dicomPatientId).toBe(`XPL-${RUN}-NOPATIENT`);
    expect(row.patientId).toBe(fixture.patientIdA);
    expect(row.studyId, JSON.stringify(await auditActions(worklistId))).toBe(fixture.studyIdA);

    const linked = (await auditActions(worklistId)).find((a) => a.action === "AUTO_LINK_BILLED");
    expect(linked, "intake left no auto-link audit").toBeDefined();
    expect(JSON.parse(linked!.details || "{}").method).toBe("name-referral");
  });

  it("attempts X-ray and MR alike at intake, and still attempts nothing for mammography", async () => {
    const xray = await makeHomonymBills("g2", "CR");
    const mr = await makeHomonymBills("g3", "MR");

    const post = async (body: Record<string, unknown>) => {
      const res = await request(app)
        .post("/api/internal/radiology/studies")
        .set("Content-Type", "application/json")
        .set("Authorization", `Bearer ${staffToken}`)
        .send(body);
      return Number(res.body?.worklistId);
    };

    const xrayWorklistId = await post({
      patientName: xray.patientName,
      modality: "DX",
      studyDate: WINDOW_DICOM,
      studyDescription: EXAM_DESC,
      studyInstanceUID: `1.2.826.xpl.${RUN}.intake.g2`,
      patientId: `XPL-${RUN}-NOPATIENT`,
    });
    cleanupWorklistIds.push(xrayWorklistId);

    const mrWorklistId = await post({
      patientName: mr.patientName,
      modality: "MR",
      studyDate: WINDOW_DICOM,
      studyDescription: MR_DESC,
      studyInstanceUID: `1.2.826.xpl.${RUN}.intake.g3`,
      patientId: `XPL-${RUN}-NOPATIENT`,
    });
    cleanupWorklistIds.push(mrWorklistId);

    // An out-of-lane modality, and deliberately no bill for it to find: what is
    // being asserted is the ABSENCE of an attempt, so a fixture that could have
    // matched would make the assertion weaker rather than stronger.
    const mammoWorklistId = await makeArrival(
      { tag: "mg1", patientName: `Fakirani Skol ${RUN}z9` },
      { modality: "MG", description: "Bilateral Mammography" },
    );

    // X-ray and MR are both equally hard — two same-name bills, no accession, no
    // referrer — so both refusals come from the lane's ambiguity rule, not from
    // one modality being looked at and the other ignored. MR is the change: the
    // gate used to skip it here, and the row stayed silent about why.
    const xrayActions = (await auditActions(xrayWorklistId)).map((a) => a.action);
    expect(xrayActions).toContain("AUTO_LINK_REFUSED");
    expect((await readWorklist(xrayWorklistId)).studyId).toBeNull();

    const mrActions = (await auditActions(mrWorklistId)).map((a) => a.action);
    expect(mrActions, "MR was not attempted, so the widened gate never fired").toContain("AUTO_LINK_REFUSED");
    expect((await readWorklist(mrWorklistId)).studyId).toBeNull();

    // Mammography keeps the old behaviour, which is the only remaining proof that
    // this is a modality policy and not a blanket "try for everything".
    const mammoActions = (await auditActions(mammoWorklistId)).map((a) => a.action);
    expect(mammoActions).not.toContain("AUTO_LINK_REFUSED");
    expect(mammoActions).not.toContain("AUTO_LINK_BILLED");
  });

  // ── the X-ray auto-GREEN trial (owner ruling, 7 Nov 2026) ──────────────────
  it("links one X-ray bill without a review step when name, area and referrer all agree", async () => {
    const bill = await makeLoneBill("a1", { kind: "xray", doctor: DOC_LONE_GREEN });
    const worklistId = await makeArrival(
      { tag: "a1", patientName: bill.patientName },
      { referringDoctor: DOC_LONE_GREEN },
    );

    const result = await autoLinkBilledStudyForWorklist(worklistId, "vitest:auto");

    expect(result.linked, JSON.stringify(result.reason)).toBe(true);
    expect(result.studyId).toBe(bill.studyId);
    expect(result.matchScore).toBe("GREEN");
    expect(result.method).toBe(XRAY_AUTO_GREEN_METHOD);
    const audit = (await auditActions(worklistId)).find((a) => a.action === "AUTO_LINK_BILLED");
    expect(JSON.parse(audit!.details || "{}")).toMatchObject({
      matchScore: "GREEN",
      method: XRAY_AUTO_GREEN_METHOD,
    });
  });

  it("goes back to YELLOW review when the settings switch is off", async () => {
    await setKillSwitch("false");
    const bill = await makeLoneBill("a2", { kind: "xray", doctor: DOC_LONE_SWITCH });
    const worklistId = await makeArrival(
      { tag: "a2", patientName: bill.patientName },
      { referringDoctor: DOC_LONE_SWITCH },
    );

    const result = await autoLinkBilledStudyForWorklist(worklistId, "vitest:auto");

    // Same evidence, switch off: the link still happens (that behaviour predates
    // the trial and must not change), but a person is asked to confirm it.
    expect(result.linked, JSON.stringify(result.reason)).toBe(true);
    expect(result.matchScore).toBe("YELLOW");
    expect(result.method).toBe("name-referral");
  });

  it("keeps reviewing an X-ray whose film names no body area", async () => {
    const bill = await makeLoneBill("a3", { kind: "xray", doctor: DOC_LONE_NOAREA });
    const worklistId = await makeArrival(
      { tag: "a3", patientName: bill.patientName },
      { referringDoctor: DOC_LONE_NOAREA, description: DESC_WITHOUT_AREA },
    );

    const result = await autoLinkBilledStudyForWorklist(worklistId, "vitest:auto");

    // The OCR description is the area leg. Without it this is a name+doctor guess.
    expect(result.linked, JSON.stringify(result.reason)).toBe(true);
    expect(result.matchScore).toBe("YELLOW");
    expect(result.method).toBe("name-referral");
  });

  it("leaves ultrasound exactly where it was: same evidence, still YELLOW", async () => {
    const bill = await makeLoneBill("a4", { kind: "us", doctor: DOC_LONE_US });
    const worklistId = await makeArrival(
      { tag: "a4", patientName: bill.patientName },
      { modality: "US", referringDoctor: DOC_LONE_US, description: US_DESC },
    );

    const result = await autoLinkBilledStudyForWorklist(worklistId, "vitest:auto");

    // Every leg agrees here too, so the only thing keeping this YELLOW is the
    // modality gate. Reopening it to ultrasound would be a second decision.
    expect(result.linked, JSON.stringify(result.reason)).toBe(true);
    expect(result.matchScore).toBe("YELLOW");
    expect(result.method).toBe("name-referral");
  });

  it("promotes the shape every real film arrives in, because that is the shipped default", async () => {
    await setKillSwitch(null);
    await clearUnlinkedRivals();
    const bill = await makeLoneBill("a6", { kind: "xray", doctor: DOC_LONE_GREEN });
    // No referringDoctor: what the CS-7 actually sends — measured 0 of 144 DX rows.
    const worklistId = await makeArrival({ tag: "a6", patientName: bill.patientName }, {});

    const result = await autoLinkBilledStudyForWorklist(worklistId, "vitest:auto");

    // Owner chose name-area on 7 Nov 2026 once shown those numbers, so the
    // unset state must be the one that works on his films, not the one that
    // waits for a field the console never sends.
    expect(result.linked, JSON.stringify(result.reason)).toBe(true);
    expect(result.matchScore).toBe("GREEN");
    expect(result.method).toBe(XRAY_AUTO_GREEN_METHOD);
  });

  it("holds the three-leg ruling exactly as given when the setting says true", async () => {
    await setKillSwitch("true");
    await clearUnlinkedRivals();
    const bill = await makeLoneBill("a7", { kind: "xray", doctor: DOC_LONE_SWITCH });
    const worklistId = await makeArrival({ tag: "a7", patientName: bill.patientName }, {});

    const result = await autoLinkBilledStudyForWorklist(worklistId, "vitest:auto");

    // Same evidence as the case above; the only difference is the setting, so
    // the strict rule is proven to still exist rather than being decoration.
    expect(result.linked, JSON.stringify(result.reason)).toBe(true);
    expect(result.matchScore).toBe("YELLOW");
    expect(result.method).toBe("name-referral");
    await setKillSwitch(null);
  });

  it("promotes that same film as soon as the doctor leg is met", async () => {
    await clearUnlinkedRivals();
    const bill = await makeLoneBill("a9", { kind: "xray", doctor: DOC_LONE_NOAREA });
    const worklistId = await makeArrival(
      { tag: "a9", patientName: bill.patientName },
      { referringDoctor: DOC_LONE_NOAREA },
    );

    const result = await autoLinkBilledStudyForWorklist(worklistId, "vitest:auto");

    expect(result.linked, JSON.stringify(result.reason)).toBe(true);
    expect(result.matchScore).toBe("GREEN");
    expect(result.method).toBe(XRAY_AUTO_GREEN_METHOD);
  });

  it("scores the referring doctor from the doctor master when it re-scores the row", async () => {
    await clearUnlinkedRivals();
    const bill = await makeLoneBill("a8", { kind: "xray", doctor: DOC_LONE_GREEN });
    const worklistId = await makeArrival(
      { tag: "a8", patientName: bill.patientName },
      { referringDoctor: DOC_LONE_GREEN },
    );

    await autoLinkBilledStudyForWorklist(worklistId, "vitest:evidence");
    await db
      .update(radiologyWorklistTable)
      .set({ studyId: bill.studyId })
      .where(eq(radiologyWorklistTable.id, worklistId));
    await runMatchingEngineForWorklist(worklistId);

    // The re-score writes the reasons the Match Center lists for the reviewer.
    // It used to read radiology_studies.referring_doctor alone — production
    // fills that on 2 of 544 X-ray bills — so a film the linker had just matched
    // on the doctor master was shown as evidence that mentioned no doctor at all.
    const row = await readWorklist(worklistId);
    const evidence = String(row.matchReasons || "[]");
    const reasons = JSON.parse(evidence) as string[];
    expect(reasons.some((r) => r.startsWith("Referring doctor matches")), evidence).toBe(true);
  });

  it("intake persists GREEN on the row the Match Center reads", async () => {
    const bill = await makeLoneBill("a5", { kind: "xray", doctor: DOC_LONE_INTAKE });

    const res = await request(app)
      .post("/api/internal/radiology/studies")
      .set("Content-Type", "application/json")
      .set("Authorization", `Bearer ${staffToken}`)
      .send({
        patientName: bill.patientName,
        modality: "DX",
        studyDate: WINDOW_DICOM,
        studyDescription: EXAM_DESC,
        referringDoctor: DOC_LONE_INTAKE,
        // What the console puts on the film, and what the rule reads: measured
        // 142 of 144 real DX rows carry a sex. Omitting it here would test the
        // wrong thing — the rule requires the leg, so the arrival must have it.
        sex: "F",
        age: "35Y",
        studyInstanceUID: `1.2.826.xpl.${RUN}.intake.a5`,
        patientId: `XPL-${RUN}-NOPATIENT`,
      });
    expect([200, 201]).toContain(res.status);
    const worklistId = Number(res.body?.worklistId);
    cleanupWorklistIds.push(worklistId);

    const row = await readWorklist(worklistId);
    expect(row.studyId, JSON.stringify(await auditActions(worklistId))).toBe(bill.studyId);
    // match_score is what needsMatchReview() reads on screen. The linker's return
    // value alone would leave the row asking a person about an accepted film.
    expect(row.matchScore).toBe("GREEN");
    expect(row.matchDecision).toBe("PENDING");

    const audit = (await auditActions(worklistId)).find((a) => a.action === "AUTO_LINK_BILLED");
    expect(JSON.parse(audit!.details || "{}").method).toBe(XRAY_AUTO_GREEN_METHOD);
  });

  // ── the widened lane: MR films and OT print forwards ──────────────────────
  it("links an MR film with no accession to the one MRI bill it can be", async () => {
    await setKillSwitch(null);
    await clearUnlinkedRivals();
    const bill = await makeLoneBill("b3", { kind: "mr", doctor: DOC_LONE_MR_INTAKE });

    const res = await request(app)
      .post("/api/internal/radiology/studies")
      .set("Content-Type", "application/json")
      .set("Authorization", `Bearer ${staffToken}`)
      .send({
        patientName: bill.patientName,
        modality: "MR",
        studyDate: WINDOW_DICOM,
        studyDescription: MR_DESC,
        sex: "F",
        age: "35Y",
        studyInstanceUID: `1.2.826.xpl.${RUN}.intake.b3`,
        patientId: `XPL-${RUN}-NOPATIENT`,
      });
    expect([200, 201]).toContain(res.status);
    const worklistId = Number(res.body?.worklistId);
    cleanupWorklistIds.push(worklistId);

    // This is the whole point of opening MR to the lane: the row reaches the
    // Studio carrying its bill, test and demographics instead of nothing.
    const row = await readWorklist(worklistId);
    expect(row.studyId, JSON.stringify(await auditActions(worklistId))).toBe(bill.studyId);
    expect(row.patientId).toBe(bill.patientId);
    // And the review cap holds: an MRI linked on a name is a person's call, so
    // the row must ask for one. The X-ray auto-GREEN qualifier reads DX/CR only.
    expect(row.matchScore).toBe("YELLOW");
    const audit = (await auditActions(worklistId)).find((a) => a.action === "AUTO_LINK_BILLED");
    expect(JSON.parse(audit!.details || "{}").method).toBe("name-referral");
  });

  it("links an OT print forward to the X-ray bill it is a film of", async () => {
    await clearUnlinkedRivals();
    const bill = await makeLoneBill("b1", { kind: "xray", doctor: DOC_LONE_OT });
    // No referring doctor: what the CS-7's print job actually sends. The engine
    // used to label this film "OT" against a "CR" bill and call that a critical
    // modality contradiction, so the lane refused every one of them.
    const worklistId = await makeArrival(
      { tag: "b1", patientName: bill.patientName },
      { modality: "OT" },
    );

    const result = await autoLinkBilledStudyForWorklist(worklistId, "vitest:ot");

    expect(result.linked, JSON.stringify(result.reason)).toBe(true);
    expect(result.studyId).toBe(bill.studyId);
    // Same evidence as the DX case above, which is GREEN: what keeps this YELLOW
    // is the modality gate on the owner's trial, which stays DX/CR-only.
    expect(result.matchScore).toBe("YELLOW");
    expect(result.method).toBe("name-referral");
  });

  it("still refuses an OT film against an MRI bill, because OT is only ever X-ray", async () => {
    await clearUnlinkedRivals();
    const bill = await makeLoneBill("b2", { kind: "mr", doctor: DOC_LONE_OT_VS_MR });
    // The body area deliberately agrees, so the single contradiction left on the
    // pair is the modality. Teaching the matcher that OT means X-ray must not
    // turn it into a wildcard that matches anything.
    const worklistId = await makeArrival(
      { tag: "b2", patientName: bill.patientName },
      { modality: "OT", description: MR_DESC },
    );

    const result = await autoLinkBilledStudyForWorklist(worklistId, "vitest:ot");

    expect(result.linked).toBe(false);
    expect(result.reason).toContain("no confident");
    expect((await readWorklist(worklistId)).studyId).toBeNull();
    // The candidate really was there, and really an MRI bill. Without this the
    // refusal would be indistinguishable from "nothing in the window", which is
    // a different failure and one this case is not about.
    const [rival] = await db
      .select({ id: radiologyStudiesTable.id, modality: radiologyStudiesTable.modality })
      .from(radiologyStudiesTable)
      .where(eq(radiologyStudiesTable.id, bill.studyId))
      .limit(1);
    expect(rival?.modality).toBe("MR");
  });

  // ── the accession carry (owner ask, 22 Nov 2026) ──────────────────────────
  //
  // The X-ray console's films reach CARE as print jobs, and a printed film
  // carries no accession: measured on production 22 Nov, 0 of the last 42 DX
  // worklist rows had one. So the linker copies the bill's accession onto the
  // row it just linked, which makes the film nameable on screen, on the
  // printed report and in an accession-keyed lookup.
  //
  // The copy is also the one value in this codebase that must NOT be read back
  // as evidence, because the matcher would be grading CARE's own handwriting:
  // accession 50 + name 20 + modality 10 is 80, and GREEN starts at 75. These
  // five cases pin the copy and the score apart.
  it("carries the bill's accession onto a film that arrived without one", async () => {
    await clearUnlinkedRivals();
    const bill = await makeLoneBill("c1", { kind: "xray", doctor: DOC_LONE_CARRY });
    const worklistId = await makeArrival(
      { tag: "c1", patientName: bill.patientName },
      { referringDoctor: DOC_LONE_CARRY },
    );

    const result = await autoLinkBilledStudyForWorklist(worklistId, "vitest:carry");

    expect(result.linked, JSON.stringify(result.reason)).toBe(true);
    const row = await readWorklist(worklistId);
    expect(row.accessionNumber).toBe(bill.accessionNumber);
    // …and it says where the number came from. That label is the only thing
    // standing between a copy and a self-approving link.
    expect(row.accessionProvenance).toBe(ACCESSION_PROVENANCE.carriedFromBill);
    // The audit trail has to carry the same number: a link that can only be
    // audited by the value it replaced cannot be audited at all.
    const audit = (await auditActions(worklistId)).find((a) => a.action === "AUTO_LINK_BILLED");
    expect(audit?.accessionNumber).toBe(bill.accessionNumber);
    expect(JSON.parse(audit!.details || "{}")).toMatchObject({ accessionCarriedFromBill: true });
  });

  it("does not score the carried accession, and the trial's promotion survives the copy", async () => {
    await setKillSwitch(null);
    await clearUnlinkedRivals();
    const bill = await makeLoneBill("c2", { kind: "xray", doctor: DOC_LONE_CARRY_INTAKE });

    const res = await request(app)
      .post("/api/internal/radiology/studies")
      .set("Content-Type", "application/json")
      .set("Authorization", `Bearer ${staffToken}`)
      .send({
        patientName: bill.patientName,
        modality: "DX",
        studyDate: WINDOW_DICOM,
        studyDescription: EXAM_DESC,
        referringDoctor: DOC_LONE_CARRY_INTAKE,
        sex: "F",
        age: "35Y",
        studyInstanceUID: `1.2.826.xpl.${RUN}.intake.c2`,
        patientId: `XPL-${RUN}-NOPATIENT`,
      });
    expect([200, 201]).toContain(res.status);
    const worklistId = Number(res.body?.worklistId);
    expect(Number.isInteger(worklistId) && worklistId > 0).toBe(true);
    cleanupWorklistIds.push(worklistId);

    const row = await readWorklist(worklistId);
    expect(row.studyId, JSON.stringify(await auditActions(worklistId))).toBe(bill.studyId);
    expect(row.accessionNumber).toBe(bill.accessionNumber);
    expect(row.accessionProvenance).toBe(ACCESSION_PROVENANCE.carriedFromBill);

    // The row now holds the bill's accession, and the bill IS the study it was
    // linked to. If the matcher were allowed to see that, rule 1 would award
    // 50 points for evidence CARE wrote itself — 50 more than this row scores,
    // and a GREEN accession match nobody asked for.
    const reasons = JSON.parse(String(row.matchReasons || "[]")) as string[];
    expect(
      reasons.some((r) => r.includes("Accession number matches exactly")),
      reasons.join(" | "),
    ).toBe(false);
    // Name 20 + referrer 5 + modality 10 + description 10 + body region 20
    // + date 10 + sex 5 + age 5 = 85. Every leg the evidence earned is here;
    // the accession leg is not.
    expect(row.matchPoints).toBe(85);
    // And the owner's trial still stands: the film leaves the Match Center
    // queue exactly as it did before the copy existed. The copy is for people.
    expect(row.matchScore).toBe("GREEN");
  });

  it("keeps the carried accession when the same film is pushed again with none", async () => {
    await setKillSwitch(null);
    await clearUnlinkedRivals();
    const bill = await makeLoneBill("c2b", { kind: "xray", doctor: DOC_LONE_CARRY_INTAKE });

    const push = async () => {
      const res = await request(app)
        .post("/api/internal/radiology/studies")
        .set("Content-Type", "application/json")
        .set("Authorization", `Bearer ${staffToken}`)
        .send({
          patientName: bill.patientName,
          modality: "DX",
          studyDate: WINDOW_DICOM,
          studyDescription: EXAM_DESC,
          referringDoctor: DOC_LONE_CARRY_INTAKE,
          sex: "F",
          age: "35Y",
          studyInstanceUID: `1.2.826.xpl.${RUN}.intake.c2b`,
          patientId: `XPL-${RUN}-NOPATIENT`,
        });
      expect([200, 201]).toContain(res.status);
      return Number(res.body?.worklistId);
    };

    const worklistId = await push();
    cleanupWorklistIds.push(worklistId);
    expect((await readWorklist(worklistId)).accessionNumber).toBe(bill.accessionNumber);

    // Orthanc re-ingests a study routinely, and every one of those pushes is as
    // blank as the first. A plain "accession = whatever arrived" write would
    // blank the copy every time the film came back, and the row would go
    // nameless again on the very films this was built for.
    const again = await push();
    expect(again).toBe(worklistId);

    const row = await readWorklist(worklistId);
    expect(row.accessionNumber).toBe(bill.accessionNumber);
    expect(row.accessionProvenance).toBe(ACCESSION_PROVENANCE.carriedFromBill);
  });

  it("labels an accession the modality really sent, and still scores it", async () => {
    await setKillSwitch(null);
    await clearUnlinkedRivals();
    const bill = await makeLoneBill("c3", { kind: "xray", doctor: DOC_LONE_CARRY_REAL });

    const res = await request(app)
      .post("/api/internal/radiology/studies")
      .set("Content-Type", "application/json")
      .set("Authorization", `Bearer ${staffToken}`)
      .send({
        patientName: bill.patientName,
        modality: "DX",
        studyDate: WINDOW_DICOM,
        studyDescription: EXAM_DESC,
        // This one really did come with the pixels, so it is evidence and it
        // scores — the label is what tells the two apart, not a blanket ban.
        accessionNumber: bill.accessionNumber,
        referringDoctor: DOC_LONE_CARRY_REAL,
        sex: "F",
        age: "35Y",
        studyInstanceUID: `1.2.826.xpl.${RUN}.intake.c3`,
        patientId: `XPL-${RUN}-NOPATIENT`,
      });
    expect([200, 201]).toContain(res.status);
    const worklistId = Number(res.body?.worklistId);
    expect(Number.isInteger(worklistId) && worklistId > 0).toBe(true);
    cleanupWorklistIds.push(worklistId);

    const row = await readWorklist(worklistId);
    expect(row.accessionNumber).toBe(bill.accessionNumber);
    expect(row.accessionProvenance).toBe(ACCESSION_PROVENANCE.pacsIntake);
    expect(row.studyId).toBe(bill.studyId);
    const reasons = JSON.parse(String(row.matchReasons || "[]")) as string[];
    expect(
      reasons.some((r) => r.includes("Accession number matches exactly")),
      reasons.join(" | "),
    ).toBe(true);
    expect(row.matchScore).toBe("GREEN");
  });

  it("cannot re-link a detached film on the copy of its own bill's accession", async () => {
    await setKillSwitch(null);
    await clearUnlinkedRivals();
    const bill = await makeLoneBill("c4", { kind: "xray", doctor: DOC_LONE_CARRY_DETACH });
    const worklistId = await makeArrival(
      { tag: "c4", patientName: bill.patientName },
      { referringDoctor: DOC_LONE_CARRY_DETACH },
    );
    const first = await autoLinkBilledStudyForWorklist(worklistId, "vitest:carry");
    expect(first.linked, JSON.stringify(first.reason)).toBe(true);

    // The desk detaches the film from that bill and corrects the name the
    // console printed. The copied accession stays on the row — that is the
    // whole point of it — and no evidence that could reach the bill on its own
    // is left.
    await db
      .update(radiologyWorklistTable)
      .set({
        studyId: null,
        patientId: null,
        patientName: `Nobody At All ${RUN}z9`,
      })
      .where(eq(radiologyWorklistTable.id, worklistId));

    const result = await autoLinkBilledStudyForWorklist(worklistId, "vitest:carry");

    // The bill is still there and the copy is still on the row, so the accession
    // lane would have found it — and that lane decides identity on a work key
    // and reports it GREEN. A key CARE wrote for itself is not evidence, so the
    // lane stays shut and the film goes back to a person.
    expect((await readWorklist(worklistId)).accessionNumber).toBe(bill.accessionNumber);
    const [stillThere] = await db
      .select({ id: radiologyStudiesTable.id })
      .from(radiologyStudiesTable)
      .where(eq(radiologyStudiesTable.id, bill.studyId))
      .limit(1);
    expect(stillThere?.id).toBe(bill.studyId);
    expect(result.linked).toBe(false);
    expect(result.reason).toContain("no confident");
    expect((await readWorklist(worklistId)).studyId).toBeNull();
  });
});

async function createStaffSession(marker: string): Promise<string> {
  const token = `xpl-${randomUUID()}`;
  const [user] = await db
    .insert(usersTable)
    .values({
      name: `Xray Link ${marker}`,
      email: `${marker}@vitest.invalid`,
      username: marker,
      role: "admin",
      permissions: JSON.stringify(["/radiology"]),
      pin: "0000",
      isActive: true,
    })
    .returning();
  await db.insert(portalSessionsTable).values({
    token,
    scope: "staff",
    subjectId: user.id,
    subjectName: user.name,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  staffSessionTokens.push(token);
  staffUserId = user.id;
  return token;
}

/** Marker-scoped teardown, in FK-safe order, best-effort on a shared database. */
async function deleteByMarker(marker: string) {
  const sweep: Array<() => Promise<unknown>> = [
    () => db.delete(pacsSettingsTable).where(eq(pacsSettingsTable.key, XRAY_AUTO_GREEN_SETTING_KEY)),
    () => db.delete(radiologyWorklistTable).where(like(radiologyWorklistTable.studyInstanceUID, `%${marker}%`)),
    () =>
      cleanupWorklistIds.length === 0
        ? Promise.resolve()
        : db.delete(radiologyAuditLogTable).where(inArray(radiologyAuditLogTable.worklistId, cleanupWorklistIds)),
    () => db.delete(radiologyStudiesTable).where(like(radiologyStudiesTable.accessionNumber, `XPL-${marker}%`)),
    () => db.delete(ordersTable).where(like(ordersTable.orderNumber, `XPL-${marker}%`)),
    () => db.delete(patientsTable).where(like(patientsTable.patientId, `XPL-${marker}%`)),
    () => db.delete(testsTable).where(like(testsTable.code, `XPL-${marker}%`)),
    () =>
      doctorIds.length === 0
        ? Promise.resolve()
        : db.delete(doctorsTable).where(inArray(doctorsTable.id, doctorIds)),
  ];
  for (const drop of sweep) {
    try {
      await drop();
    } catch {
      // A shared database may already have cascaded the row; the next test run
      // uses a fresh marker either way.
    }
  }
  for (const token of staffSessionTokens) {
    await db.delete(portalSessionsTable).where(eq(portalSessionsTable.token, token)).catch(() => {});
  }
  if (staffUserId) await db.delete(usersTable).where(eq(usersTable.id, staffUserId)).catch(() => {});
}
