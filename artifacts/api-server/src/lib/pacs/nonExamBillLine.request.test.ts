/**
 * The booked-add-on rule against real rows.
 *
 * WHY A REQUEST-LEVEL TEST: the rule reads `diagnostic_tests.code`, and that
 * column only reaches the matcher because the candidate queries select it. A
 * pure test can prove the selector demotes an add-on; it cannot prove the
 * production path *has* a code to demote. Threading `testCode` through
 * `studySelect` but not through the row built for the scorer is exactly the
 * shape of bug that keeps every unit test green — the guard reads a field
 * nothing writes. So each case here inserts patients, tests, bills and two
 * `radiology_studies` rows and calls `autoLinkBilledStudyForWorklist`, the same
 * entry point the intake hook and the 19:00 IST reconciler call.
 *
 * The shapes are the ones measured on production 26 Nov 2026 in the six films
 * the reconciler refused: one examination line and one `MRI CONTRAST` line on
 * the same patient, same modality, same day, each scoring 90/GREEN. Two equal
 * GREEN candidates is a tie, and a unique-winner rule must refuse a tie — which
 * is why the films stayed `scheduled` for weeks while a report was owed on the
 * primary entry.
 *
 * DATABASE_ONLY: skipped without DATABASE_URL, like every *.request.test.ts.
 * Orthanc is not involved: every lane here reads Postgres only.
 */
import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "@workspace/db";
import {
  billsTable,
  ordersTable,
  patientsTable,
  radiologyAuditLogTable,
  radiologyStudiesTable,
  radiologyWorklistTable,
  testsTable,
} from "@workspace/db/schema";
import { eq, inArray } from "drizzle-orm";
import { hasDatabaseUrl } from "../../testSupport/apiTestApp";
import { autoLinkBilledStudyForWorklist } from "./worklistBillingLink";

const dbAvailable = hasDatabaseUrl();
const RUN = randomUUID().slice(0, 8);

/** The film as the MRI console sends it: no accession, UHID in PatientID. */
const FILM_DESCRIPTION = "MRI BRAIN + MRI CONTRAST";
const STUDY_DATE = "2026-11-25";
const WORKLIST_DATE = "20261125";

type Fixture = {
  patientId: number;
  examTestId: number;
  addOnTestId: number;
  orderId: number;
  billId: number;
  examStudyId: number;
  addOnStudyId: number;
  worklistId: number;
  /** Only catalogue rows this run inserted are deleted again, never a shared one. */
  createdTestIds: number[];
};

async function ensureTest(code: string, name: string, created: number[]) {
  const inserted = await db
    .insert(testsTable)
    .values({
      code,
      name,
      category: "Radiology",
      price: "1500",
      duration: "30",
      department: "MRI",
    })
    .onConflictDoNothing()
    .returning({ id: testsTable.id });
  if (inserted[0]) {
    created.push(inserted[0].id);
    return inserted[0].id;
  }
  const [existing] = await db
    .select({ id: testsTable.id })
    .from(testsTable)
    .where(eq(testsTable.code, code))
    .limit(1);
  return existing!.id;
}

/**
 * One billed visit: a patient, an order, a bill, an examination line and a
 * second line whose catalogue code is `addOnCode`.
 *
 * `addOnCode` is the only thing the two cases below differ by. Everything else
 * — the names, the modality, the date, the bill — is identical, so a different
 * outcome can only come from the rule, not from the fixture.
 */
async function fixture(opts: {
  tag: string;
  addOnCode: string;
  addOnName: string;
  /** Lane 2 needs the ERP patient on the row; lane 3 is the unclaimed case. */
  patientOnWorklist: boolean;
}): Promise<Fixture> {
  const suffix = `${RUN}-${opts.tag}`;
  const createdTestIds: number[] = [];
  const examTestId = await ensureTest(`NONEXAMEXAM-${suffix}`, "MRI BRAIN", createdTestIds);
  const addOnTestId = await ensureTest(opts.addOnCode, opts.addOnName, createdTestIds);

  const [patient] = await db
    .insert(patientsTable)
    .values({
      patientId: `PV-UHID-${suffix}`,
      firstName: "Nonexam",
      lastName: `Alpha ${suffix}`,
      dateOfBirth: "1986-02-11",
      gender: "female",
      phone: "9000000000",
      ageValue: 40,
      ageUnit: "Y",
    })
    .returning();

  const [order] = await db
    .insert(ordersTable)
    .values({
      patientId: patient.id,
      orderNumber: `ORD-${suffix}`,
      status: "completed",
      totalAmount: "3000",
    })
    .returning();

  const [bill] = await db
    .insert(billsTable)
    .values({
      billNumber: `PV-${suffix}`,
      orderId: order.id,
      patientId: patient.id,
      subtotal: "3000",
      totalAmount: "3000",
      paidAmount: "3000",
      balanceAmount: "0",
      status: "paid",
    })
    .returning();

  const [examStudy] = await db
    .insert(radiologyStudiesTable)
    .values({
      accessionNumber: `ACC-exam-${suffix}`,
      billId: bill.id,
      orderId: order.id,
      patientId: patient.id,
      testId: examTestId,
      modality: "MR",
      department: "MRI",
      studyDate: STUDY_DATE,
      studyDescription: "MRI BRAIN",
      status: "scheduled",
    })
    .returning();

  const [addOnStudy] = await db
    .insert(radiologyStudiesTable)
    .values({
      accessionNumber: `ACC-addon-${suffix}`,
      billId: bill.id,
      orderId: order.id,
      patientId: patient.id,
      testId: addOnTestId,
      modality: "MR",
      department: "MRI",
      studyDate: STUDY_DATE,
      studyDescription: "MRI CONTRAST",
      status: "scheduled",
    })
    .returning();

  const [worklist] = await db
    .insert(radiologyWorklistTable)
    .values({
      // No accession: lane 1 must not fire, so the decision is made by the
      // scoring lanes the rule is meant to govern.
      accessionNumber: "",
      patientName: `Nonexam Alpha ${suffix}`,
      dicomPatientId: `PV-UHID-${suffix}`,
      age: "40Y",
      sex: "F",
      modality: "MR",
      studyDescription: FILM_DESCRIPTION,
      studyDate: WORKLIST_DATE,
      studyInstanceUID: `1.2.826.${suffix}`,
      status: "STUDY_RECEIVED",
    })
    .returning();

  if (opts.patientOnWorklist) {
    await db
      .update(radiologyWorklistTable)
      .set({ patientId: patient.id, patientMatchStatus: "MATCHED" })
      .where(eq(radiologyWorklistTable.id, worklist.id));
  }

  return {
    patientId: patient.id,
    examTestId,
    addOnTestId,
    orderId: order.id,
    billId: bill.id,
    examStudyId: examStudy.id,
    addOnStudyId: addOnStudy.id,
    worklistId: worklist.id,
    createdTestIds,
  };
}

async function teardown(f: Fixture) {
  await db
    .delete(radiologyAuditLogTable)
    .where(eq(radiologyAuditLogTable.worklistId, f.worklistId))
    .catch(() => {});
  await db
    .delete(radiologyWorklistTable)
    .where(eq(radiologyWorklistTable.id, f.worklistId))
    .catch(() => {});
  await db
    .delete(radiologyStudiesTable)
    .where(inArray(radiologyStudiesTable.id, [f.examStudyId, f.addOnStudyId]))
    .catch(() => {});
  await db
    .delete(billsTable)
    .where(eq(billsTable.id, f.billId))
    .catch(() => {});
  await db
    .delete(ordersTable)
    .where(eq(ordersTable.id, f.orderId))
    .catch(() => {});
  await db
    .delete(patientsTable)
    .where(eq(patientsTable.id, f.patientId))
    .catch(() => {});
  if (f.createdTestIds.length > 0) {
    await db
      .delete(testsTable)
      .where(inArray(testsTable.id, f.createdTestIds))
      .catch(() => {});
  }
}

async function readBack(f: Fixture) {
  const [w] = await db
    .select()
    .from(radiologyWorklistTable)
    .where(eq(radiologyWorklistTable.id, f.worklistId))
    .limit(1);
  const [exam] = await db
    .select()
    .from(radiologyStudiesTable)
    .where(eq(radiologyStudiesTable.id, f.examStudyId))
    .limit(1);
  const [addOn] = await db
    .select()
    .from(radiologyStudiesTable)
    .where(eq(radiologyStudiesTable.id, f.addOnStudyId))
    .limit(1);
  const audits = await db
    .select({ action: radiologyAuditLogTable.action })
    .from(radiologyAuditLogTable)
    .where(eq(radiologyAuditLogTable.worklistId, f.worklistId));
  return { w, exam, addOn, audits };
}

describe.skipIf(!dbAvailable)("non-exam bill line reaches the matcher from the database", () => {
  const made: Fixture[] = [];

  afterAll(async () => {
    for (const f of made) await teardown(f);
  });

  it("lane 2 links the examination and leaves the contrast charge alone", async () => {
    const f = await fixture({
      tag: "l2",
      // The real production code, not a stand-in: the list is keyed on exactly
      // this string, so a fixture with a synthetic code would test nothing.
      addOnCode: "MRICONT",
      addOnName: "MRI CONTRAST",
      patientOnWorklist: true,
    });
    made.push(f);

    const result = await autoLinkBilledStudyForWorklist(f.worklistId, "vitest:nonexam");
    expect(result.linked).toBe(true);
    expect(result.studyId).toBe(f.examStudyId);
    expect(result.method).toBe("patient-scoped-score");

    const after = await readBack(f);
    expect(after.w.studyId).toBe(f.examStudyId);
    expect(after.audits.map((a) => a.action)).toEqual(["AUTO_LINK_BILLED"]);
    // No correction to the old bill line: the contrast row keeps its test, its
    // bill and its status. The rule only decides who may claim the film.
    expect(after.addOn.status).toBe("scheduled");
    expect(after.addOn.testId).toBe(f.addOnTestId);
    expect(after.addOn.billId).toBe(f.billId);
    expect(after.exam.status).toBe("acquired");
  });

  it("the same data with an unlisted code is still refused as ambiguous", async () => {
    // Control for the case above. Identical rows, identical names, identical
    // dates — only the add-on's catalogue code differs, and it is not on the
    // list. So the outcome can only be the rule reading that code, never the
    // words "MRI CONTRAST": the phrase also names real examinations
    // (`CE / CONTRAST CT BRAIN`, `MRI NECK (PLAIN WITH CONTRAST)`) that were
    // shot 11 and 1 times in the same 45 days.
    const f = await fixture({
      tag: "ctl",
      addOnCode: `NONEXAMCTL-${RUN}-ctl`,
      addOnName: "MRI CONTRAST",
      patientOnWorklist: true,
    });
    made.push(f);

    const result = await autoLinkBilledStudyForWorklist(f.worklistId, "vitest:nonexam-ctl");
    const after = await readBack(f);
    expect(result.linked).toBe(false);
    expect(result.reason).toContain("ambiguous");
    expect(after.w.studyId).toBeNull();
    expect(after.audits.map((a) => a.action)).toEqual(["AUTO_LINK_REFUSED"]);
  });

  it("lane 3 links the examination too, and caps the score for review", async () => {
    // The unclaimed-film case: no ERP patient on the row, so only the name ±
    // referral lane can reach the bill. It reads the same code through
    // `rankBillCandidate`, and a name match is never proof, so the link lands
    // YELLOW and stays reviewable in the Match Center.
    const f = await fixture({
      tag: "l3",
      addOnCode: "MRICONT",
      addOnName: "MRI CONTRAST",
      patientOnWorklist: false,
    });
    made.push(f);

    const result = await autoLinkBilledStudyForWorklist(f.worklistId, "vitest:nonexam-l3");
    expect(result.linked).toBe(true);
    expect(result.studyId).toBe(f.examStudyId);
    expect(result.method).toBe("name-referral");
    expect(result.matchScore).toBe("YELLOW");

    const after = await readBack(f);
    expect(after.w.studyId).toBe(f.examStudyId);
    expect(after.addOn.status).toBe("scheduled");
  });
});
