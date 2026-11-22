import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { EmergencyTransaction } from "@workspace/emergency-billing";

const RUN = process.env.CARE_EMERGENCY_IMPORT_TEST === "1";

/**
 * A migrated-but-unseeded database has no clinic catalogue and no patients, and
 * the importer refuses a line whose service id it cannot find. The suite
 * therefore provides its own ledger, service and existing patient rather than
 * assuming a doctor's price list exists.
 */
const DRILL_SERVICE_CODE = "EMG-DRILL-MRI-BR";
const DRILL_LEDGER_NAME = "Emergency drill walk-in";
const DRILL_PATIENT_UHID = "P-990001";
let drillServiceId = 1;
let drillPatientId = 7;

function txn(over: Partial<EmergencyTransaction> = {}): EmergencyTransaction {
  const uuid = over.emergencyTransactionUuid ?? randomUUID();
  return {
    emergencyTransactionUuid: uuid,
    emergencyBillNumber: over.emergencyBillNumber ?? `EMG-20260814-${String(Math.floor(Math.random() * 90000) + 10000)}`,
    emergencySessionUuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    status: "PENDING",
    createdAt: "2026-08-14T04:51:00.000Z",
    createdByStaffId: 3,
    createdByStaffName: "Reception",
    patient: {
      carePatientId: drillPatientId,
      uhid: DRILL_PATIENT_UHID,
      firstName: "Test Patient",
      lastName: "Hello",
      sex: "M",
      ageValue: 30,
      ageUnit: "years",
      dateOfBirth: null,
      mobile: "9876543210",
    },
    referringDoctorId: null,
    referringDoctorName: null,
    lines: [{
      careServiceId: drillServiceId,
      serviceCode: "EMG-MRI-BR",
      serviceName: "MRI Brain (emergency drill)",
      category: "MRI",
      quantity: 1,
      unitPrice: 4000,
      lineGross: 4000,
    }],
    grossAmount: 4000,
    discountAmount: 0,
    discountReason: null,
    netAmount: 4000,
    amountReceived: 3000,
    dueAmount: 1000,
    payments: [{ method: "cash", amount: 3000 }],
    notes: null,
    tariffSyncedAt: "2026-08-14T03:30:00.000Z",
    ...over,
  };
}

describe.skipIf(!RUN)("CARE emergency import (canonical bills)", () => {
  let importEmergencyTransactions: typeof import("./emergencyReconcile").importEmergencyTransactions;
  let db: typeof import("@workspace/db").db;
  let billsTable: typeof import("@workspace/db").billsTable;
  let paymentsTable: typeof import("@workspace/db").paymentsTable;
  let emergencyImportedTransactionsTable: typeof import("@workspace/db").emergencyImportedTransactionsTable;
  let testsTable: typeof import("@workspace/db").testsTable;
  let ledgersTable: typeof import("@workspace/db").ledgersTable;
  let patientsTable: typeof import("@workspace/db").patientsTable;
  let eq: typeof import("drizzle-orm").eq;
  const uuids: string[] = [];

  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL required");
    ({ db, billsTable, paymentsTable, emergencyImportedTransactionsTable, testsTable, ledgersTable, patientsTable } = await import("@workspace/db"));
    ({ eq } = await import("drizzle-orm"));
    ({ importEmergencyTransactions } = await import("./emergencyReconcile"));

    await db.insert(ledgersTable).values({ name: DRILL_LEDGER_NAME, isWalkIn: true }).onConflictDoNothing();
    await db
      .insert(testsTable)
      .values({
        code: DRILL_SERVICE_CODE,
        name: "MRI Brain (emergency drill)",
        category: "MRI",
        price: "4000.00",
        duration: "30 min",
        department: "MRI",
      })
      .onConflictDoNothing({ target: testsTable.code });
    await db
      .insert(patientsTable)
      .values({
        patientId: DRILL_PATIENT_UHID,
        firstName: "Test Patient",
        lastName: "Hello",
        dateOfBirth: "1996-08-14",
        gender: "male",
        phone: "9876543210",
        ageValue: 30,
        ageUnit: "years",
      })
      .onConflictDoNothing({ target: patientsTable.patientId });
    const [svc] = await db.select({ id: testsTable.id }).from(testsTable).where(eq(testsTable.code, DRILL_SERVICE_CODE)).limit(1);
    const [pat] = await db.select({ id: patientsTable.id }).from(patientsTable).where(eq(patientsTable.patientId, DRILL_PATIENT_UHID)).limit(1);
    if (!svc || !pat) throw new Error("drill fixtures unavailable");
    drillServiceId = svc.id;
    drillPatientId = pat.id;
  }, 30_000);

  afterAll(async () => {
    // leave imported rows for inspection; nothing to close
  });

  it("imports partial payment once and is idempotent on repeat CSV/JSON/NAS", async () => {
    const a = txn({ emergencyBillNumber: "EMG-20260814-90001", emergencyTransactionUuid: randomUUID() });
    const b = txn({
      emergencyBillNumber: "EMG-20260814-90002",
      emergencyTransactionUuid: randomUUID(),
      patient: {
        carePatientId: null,
        uhid: null,
        firstName: "New",
        lastName: "Emg",
        sex: "F",
        ageValue: 21,
        ageUnit: "years",
        dateOfBirth: null,
        mobile: "9555555002",
      },
      amountReceived: 0,
      dueAmount: 4000,
      payments: [],
    });
    const voided = txn({
      emergencyBillNumber: "EMG-20260814-90003",
      emergencyTransactionUuid: randomUUID(),
      status: "VOID",
      voidReason: "drill",
    });
    uuids.push(a.emergencyTransactionUuid, b.emergencyTransactionUuid, voided.emergencyTransactionUuid);

    const first = await importEmergencyTransactions({
      transactions: [a, b, voided],
      importMethod: "CSV",
      importedBy: "drill",
      importedByUserId: 1,
      onlySafe: true,
    });
    expect(first.result.created).toBe(2);
    expect(first.result.failures).toBe(0);
    expect(first.result.skippedReview).toBe(1);

    const [billA] = await db.select().from(billsTable).where(eq(billsTable.clientRef, `emg:${a.emergencyTransactionUuid}`));
    expect(billA).toBeTruthy();
    expect(Number(billA.paidAmount)).toBe(3000);
    expect(Number(billA.balanceAmount)).toBe(1000);
    expect(Number(billA.totalAmount)).toBe(4000);
    expect(billA.status).toBe("partial");
    const pays = await db.select().from(paymentsTable).where(eq(paymentsTable.billId, billA.id));
    expect(pays).toHaveLength(1);
    expect(Number(pays[0]!.amount)).toBe(3000);

    await db.update(testsTable).set({ price: "9999.00" }).where(eq(testsTable.id, drillServiceId));
    const second = await importEmergencyTransactions({
      transactions: [a, b, voided],
      importMethod: "JSON",
      importedBy: "drill",
      importedByUserId: 1,
      onlySafe: true,
    });
    expect(second.result.created).toBe(0);
    expect(second.result.alreadyReconciled).toBe(2);
    expect(second.result.duplicates).toBe(2);
    expect(second.result.failures).toBe(0);

    const [billA2] = await db.select().from(billsTable).where(eq(billsTable.clientRef, `emg:${a.emergencyTransactionUuid}`));
    expect(billA2.id).toBe(billA.id);
    expect(Number(billA2.totalAmount)).toBe(4000);

    const nasThenCsv = await importEmergencyTransactions({
      transactions: [a],
      importMethod: "NAS_API",
      importedBy: "drill",
      importedByUserId: 1,
    });
    expect(nasThenCsv.result.created).toBe(0);
    expect(nasThenCsv.result.alreadyReconciled).toBe(1);

    const concurrentUuid = randomUUID();
    const concurrent = await Promise.all([
      importEmergencyTransactions({
        transactions: [txn({ emergencyBillNumber: "EMG-20260814-90010", emergencyTransactionUuid: concurrentUuid })],
        importMethod: "CSV",
        importedBy: "drill-a",
        importedByUserId: 1,
      }),
      importEmergencyTransactions({
        transactions: [txn({ emergencyBillNumber: "EMG-20260814-90010", emergencyTransactionUuid: concurrentUuid })],
        importMethod: "CSV",
        importedBy: "drill-b",
        importedByUserId: 1,
      }),
    ]);
    const created = concurrent.reduce((n, r) => n + r.result.created, 0);
    const already = concurrent.reduce((n, r) => n + r.result.alreadyReconciled, 0);
    expect(created).toBe(1);
    expect(already).toBe(1);

    await db.update(testsTable).set({ price: "4000.00" }).where(eq(testsTable.id, drillServiceId));
    const mapped = await db.select().from(emergencyImportedTransactionsTable).where(eq(emergencyImportedTransactionsTable.emergencyTransactionUuid, a.emergencyTransactionUuid));
    expect(mapped).toHaveLength(1);
    expect(mapped[0]!.originalEmgBillNumber).toBe("EMG-20260814-90001");
  });

  it("imports split payments and remembers the bills it could not", async () => {
    const {
      findImportedCareBillId,
      listOpenEmergencyImportExceptions,
    } = await import("./emergencyImportExceptions");
    const { emergencyImportExceptionsTable } = await import("@workspace/db");

    const split = txn({
      emergencyBillNumber: "EMG-20261122-00006",
      emergencyTransactionUuid: randomUUID(),
      amountReceived: 4000,
      dueAmount: 0,
      payments: [
        { method: "cash", amount: 2000 },
        { method: "upi", amount: 2000, referenceNumber: "UPI-9F31" },
      ],
    });
    const broken = txn({
      emergencyBillNumber: "EMG-20261122-00007",
      emergencyTransactionUuid: randomUUID(),
      lines: [{
        careServiceId: 999_999,
        serviceCode: "EMG-GONE",
        serviceName: "Service the desk no longer has",
        category: "MRI",
        quantity: 1,
        unitPrice: 4000,
        lineGross: 4000,
      }],
    });
    const batchOpts = {
      importMethod: "JSON" as const,
      importedBy: "drill",
      importedByUserId: 1,
      sourceNas: "windows-emergency-pc-1",
    };

    const first = await importEmergencyTransactions({ ...batchOpts, transactions: [split, broken] });
    expect(first.result.created).toBe(1);
    expect(first.result.failures).toBe(1);
    const failed = first.result.outcomes.find((o) => o.emergencyTransactionUuid === broken.emergencyTransactionUuid);
    expect(failed?.outcome).toBe("failed");
    expect(failed?.careBillId).toBeNull();
    expect(failed?.emergencyBillNumber).toBe("EMG-20261122-00007");

    // The bill that did import gets one distinct reference per split.
    const [splitBill] = await db.select().from(billsTable).where(eq(billsTable.clientRef, `emg:${split.emergencyTransactionUuid}`));
    const pays = await db.select().from(paymentsTable).where(eq(paymentsTable.billId, splitBill.id));
    expect(pays.map((p) => p.referenceNumber).sort()).toEqual(["EMG-20261122-00006-1", "UPI-9F31-2"]);
    expect(pays.some((p) => p.referenceNumber?.includes("EMG-EMG-"))).toBe(false);

    // Nothing was lost: CARE holds no bill for the broken one, and says so.
    expect(await findImportedCareBillId(broken.emergencyTransactionUuid)).toBeNull();
    const open = await db.select().from(emergencyImportExceptionsTable)
      .where(eq(emergencyImportExceptionsTable.emergencyTransactionUuid, broken.emergencyTransactionUuid));
    expect(open).toHaveLength(1);
    expect(open[0]!.status).toBe("open");
    expect(open[0]!.emergencyBillNumber).toBe("EMG-20261122-00007");
    expect(open[0]!.clinicDay).toBe("2026-08-14");
    expect(Number(open[0]!.netAmount)).toBe(4000);
    expect(open[0]!.entryStaffName).toBe("Reception");
    expect(open[0]!.sourceDevice).toBe("windows-emergency-pc-1");
    expect(open[0]!.reason).toContain("999999");
    expect(open[0]!.attempts).toBe(1);
    expect(await db.select().from(emergencyImportExceptionsTable)
      .where(eq(emergencyImportExceptionsTable.emergencyTransactionUuid, split.emergencyTransactionUuid))).toHaveLength(0);

    // Retrying the same batch refreshes the row instead of stacking duplicates.
    const second = await importEmergencyTransactions({ ...batchOpts, transactions: [split, broken] });
    expect(second.result.created).toBe(0);
    expect(second.result.alreadyReconciled).toBe(1);
    expect(second.result.failures).toBe(1);
    const retried = await db.select().from(emergencyImportExceptionsTable)
      .where(eq(emergencyImportExceptionsTable.emergencyTransactionUuid, broken.emergencyTransactionUuid));
    expect(retried).toHaveLength(1);
    expect(retried[0]!.attempts).toBe(2);

    const day = await listOpenEmergencyImportExceptions({ from: "2026-08-14", to: "2026-08-14", staffName: null });
    expect(day.items.some((i) => i.emergencyTransactionUuid === broken.emergencyTransactionUuid)).toBe(true);
    expect(day.items.some((i) => i.emergencyTransactionUuid === split.emergencyTransactionUuid)).toBe(false);
    expect(day.openAmount).toBeGreaterThanOrEqual(4000);
    const byStaff = await listOpenEmergencyImportExceptions({ from: "2026-08-14", to: "2026-08-14", staffName: "reception" });
    expect(byStaff.items.some((i) => i.emergencyTransactionUuid === broken.emergencyTransactionUuid)).toBe(true);
    // A staff member never sees another staff member's failed bill.
    expect((await listOpenEmergencyImportExceptions({ from: "2026-08-14", to: "2026-08-14", staffName: "Someone Else" })).items)
      .toHaveLength(0);

    // Fix the catalogue id on the desk's side: the alert must leave the summary.
    const repaired = txn({ ...broken, lines: [{
      careServiceId: drillServiceId,
      serviceCode: "EMG-MRI-BR",
      serviceName: "MRI Brain (emergency drill)",
      category: "MRI",
      quantity: 1,
      unitPrice: 4000,
      lineGross: 4000,
    }] });
    const third = await importEmergencyTransactions({ ...batchOpts, transactions: [repaired] });
    expect(third.result.created).toBe(1);
    const resolved = await db.select().from(emergencyImportExceptionsTable)
      .where(eq(emergencyImportExceptionsTable.emergencyTransactionUuid, broken.emergencyTransactionUuid));
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.status).toBe("resolved");
    expect(resolved[0]!.careBillId).not.toBeNull();
    expect((await listOpenEmergencyImportExceptions({ from: "2026-08-14", to: "2026-08-14", staffName: null })).items
      .some((i) => i.emergencyTransactionUuid === broken.emergencyTransactionUuid)).toBe(false);

    uuids.push(split.emergencyTransactionUuid, broken.emergencyTransactionUuid);
  });
});
