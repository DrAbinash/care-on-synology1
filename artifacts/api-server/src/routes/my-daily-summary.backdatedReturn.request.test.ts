/**
 * Request-level: a return made on a LATER day must be named on the closed day whose
 * bill it refunds, and the difference it causes must say which line it belongs to.
 *
 * Owner ruling 2026-12-06: the amber difference stays. When Sanjeev hands back money
 * Ashok collected two days ago, it leaves Sanjeev's drawer and has nothing to do with
 * Ashok's — Ashok already handed over on drawer close. Deleting the figure would erase
 * the only signal that a back-date return happened, so this change adds labels, not
 * arithmetic. The tests below therefore pin the rupee figures on both days exactly as
 * the existing math produces them, and assert only what is new: the rows and totals
 * that explain the difference, and the settlement split that stops a UPI return from
 * reading as a shortage in the cash counter.
 *
 * Three bills, one staff pair:
 *   billCash  — raised+paid yesterday by One,  ₹1500 test cancelled today by Two in CASH
 *   billUpi   — raised+paid yesterday by One,  ₹1500 test cancelled today by Two over UPI
 *   billToday — raised+paid today by One,      ₹1500 test cancelled today by Two in CASH
 *
 * The third bill is the discriminator. A same-day return is already netted correctly
 * by the existing restore, so it must produce no later-return row and no difference.
 * Without it, a query that simply listed every refund in the database would pass.
 */
import { describe, expect, test, beforeAll, afterAll } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { createTestApp, hasDatabaseUrl } from "../testSupport/apiTestApp";
import { db } from "@workspace/db";
import {
  portalSessionsTable,
  usersTable,
  patientsTable,
  testsTable,
  billsTable,
  ordersTable,
  orderTestsTable,
  paymentsTable,
  billAuditsTable,
  vouchersTable,
} from "@workspace/db/schema";
import { eq, inArray, like } from "drizzle-orm";
import { randomUUID } from "node:crypto";

const dbAvailable = hasDatabaseUrl();

describe.skipIf(!dbAvailable)("back-dated return attribution — my-daily-summary", () => {
  let app: Express;
  const marker = `vitest-xday-${randomUUID().slice(0, 8)}`;
  const keepPrice = 8500;
  const cancelPrice = 1500;
  const totalPrice = keepPrice + cancelPrice;

  const oneName = `Receptionist One ${marker}`;
  const twoName = `Receptionist Two ${marker}`;
  let oneToken = "";
  let twoToken = "";
  let patientId = 0;
  let testKeepId = 0;
  let testCancelId = 0;

  const istDay = (offsetDays: number) =>
    new Date(Date.now() - offsetDays * 86_400_000).toLocaleDateString("en-CA", {
      timeZone: "Asia/Kolkata",
    });
  const yesterday = istDay(1);
  const today = istDay(0);
  /** Mid-afternoon IST of a clinic day — comfortably inside the day's window. */
  const atNoonIst = (day: string) => new Date(`${day}T12:00:00+05:30`);
  /**
   * Today's collection has to predate the refund, because the attribution only
   * unwinds money that was actually in the drawer when it was handed back — and
   * the refund is stamped with the wall clock by the endpoint. Noon IST can be in
   * the future (the suite runs at any hour), so it is clamped to just after the
   * day opens, which is always in the past while still being the same clinic day.
   */
  const todayAt = (() => {
    const opens = new Date(`${today}T00:00:30+05:30`).getTime();
    const noon = atNoonIst(today).getTime();
    return new Date(Math.max(opens, Math.min(noon, Date.now() - 60_000)));
  })();

  const bills: Array<{
    id: number;
    billNumber: string;
    orderId: number;
    cancelOtId: number;
  }> = [];

  async function summaryFor(token: string, day: string) {
    const res = await request(app)
      .get("/api/dashboard/my-daily-summary")
      .query({ from: day, to: day })
      .set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    return res.body;
  }

  beforeAll(async () => {
    app = await createTestApp();

    const [one] = await db.insert(usersTable).values({
      name: oneName,
      email: `one-${marker}@vitest.invalid`,
      username: `one-${marker}`,
      role: "receptionist",
      permissions: JSON.stringify(["/orders", "/billing", "/patients", "/dashboard", "/my-daily-summary"]),
      pin: "1111",
      isActive: true,
    }).returning();
    const [two] = await db.insert(usersTable).values({
      name: twoName,
      email: `two-${marker}@vitest.invalid`,
      username: `two-${marker}`,
      role: "receptionist",
      permissions: JSON.stringify(["/orders", "/billing", "/patients", "/dashboard", "/my-daily-summary"]),
      pin: "2222",
      isActive: true,
    }).returning();

    oneToken = `vitest-token-one-${randomUUID()}`;
    twoToken = `vitest-token-two-${randomUUID()}`;
    await db.insert(portalSessionsTable).values([
      { token: oneToken, scope: "staff", subjectId: one.id, subjectName: one.name, expiresAt: new Date(Date.now() + 3_600_000) },
      { token: twoToken, scope: "staff", subjectId: two.id, subjectName: two.name, expiresAt: new Date(Date.now() + 3_600_000) },
    ]);

    const [patient] = await db.insert(patientsTable).values({
      patientId: `VT-${marker}`,
      firstName: "Vitest",
      lastName: `BackdatedReturn ${marker}`,
      dateOfBirth: "1990-01-01",
      gender: "male",
      phone: "9000000002",
    }).returning();
    patientId = patient.id;

    const [tKeep] = await db.insert(testsTable).values({
      name: `Keep Test ${marker}`, code: `K${marker.slice(-6).toUpperCase()}`,
      price: String(keepPrice), category: "Pathology", duration: "1 day", isActive: true,
    }).returning();
    const [tCancel] = await db.insert(testsTable).values({
      name: `Cancel Test ${marker}`, code: `C${marker.slice(-6).toUpperCase()}`,
      price: String(cancelPrice), category: "Pathology", duration: "1 day", isActive: true,
    }).returning();
    testKeepId = tKeep.id;
    testCancelId = tCancel.id;

    // Two bills from yesterday (one paid in cash, one over UPI) and one from today.
    const spec = [
      { billNumber: `BILL-CASH-${marker}`, method: "cash", at: atNoonIst(yesterday) },
      { billNumber: `BILL-UPI-${marker}`, method: "upi", at: atNoonIst(yesterday) },
      { billNumber: `BILL-TODAY-${marker}`, method: "cash", at: todayAt },
    ];
    for (const s of spec) {
      const [order] = await db.insert(ordersTable).values({
        orderNumber: `ORD-${s.billNumber}`, patientId, status: "completed",
        totalAmount: String(totalPrice),
      }).returning();
      const [otKeep] = await db.insert(orderTestsTable).values({
        orderId: order.id, testId: testKeepId, price: String(keepPrice), status: "active",
      }).returning();
      const [otCancel] = await db.insert(orderTestsTable).values({
        orderId: order.id, testId: testCancelId, price: String(cancelPrice), status: "active",
      }).returning();
      void otKeep;
      const [bill] = await db.insert(billsTable).values({
        billNumber: s.billNumber,
        orderId: order.id,
        patientId,
        subtotal: String(totalPrice),
        discount: "0",
        taxAmount: "0",
        totalAmount: String(totalPrice),
        paidAmount: String(totalPrice),
        refundAmount: "0",
        balanceAmount: "0",
        status: "paid",
        createdByName: oneName,
        createdAt: s.at,
      }).returning();
      await db.insert(paymentsTable).values({
        billId: bill.id,
        amount: String(totalPrice),
        method: s.method,
        notes: `collection ${marker}`,
        recordedByName: oneName,
        createdAt: s.at,
      });
      bills.push({ id: bill.id, billNumber: s.billNumber, orderId: order.id, cancelOtId: otCancel.id });
    }
  }, 120_000);

  afterAll(async () => {
    const billIds = bills.map((b) => b.id);
    const orderIds = bills.map((b) => b.orderId);
    if (billIds.length) {
      await db.delete(vouchersTable).where(inArray(vouchersTable.billId, billIds)).catch(() => {});
      await db.delete(paymentsTable).where(inArray(paymentsTable.billId, billIds)).catch(() => {});
      await db.delete(billAuditsTable).where(inArray(billAuditsTable.billId, billIds)).catch(() => {});
      await db.delete(billsTable).where(inArray(billsTable.id, billIds)).catch(() => {});
    }
    if (orderIds.length) {
      await db.delete(orderTestsTable).where(inArray(orderTestsTable.orderId, orderIds)).catch(() => {});
      await db.delete(ordersTable).where(inArray(ordersTable.id, orderIds)).catch(() => {});
    }
    if (patientId) await db.delete(patientsTable).where(eq(patientsTable.id, patientId)).catch(() => {});
    if (testKeepId) await db.delete(testsTable).where(eq(testsTable.id, testKeepId)).catch(() => {});
    if (testCancelId) await db.delete(testsTable).where(eq(testsTable.id, testCancelId)).catch(() => {});
    await db.delete(portalSessionsTable).where(inArray(portalSessionsTable.token, [oneToken, twoToken])).catch(() => {});
    await db.delete(usersTable).where(like(usersTable.email, `%${marker}@vitest.invalid`)).catch(() => {});
  }, 120_000);

  test("yesterday balances before the returns are made", async () => {
    const body = await summaryFor(oneToken, yesterday);
    const s = body.summary;
    expect(s.grossBilledIncludingCancelled).toBeCloseTo(totalPrice * 2, 2);
    expect(s.collectible).toBeCloseTo(totalPrice * 2, 2);
    expect(s.cashIn).toBeCloseTo(totalPrice, 2);
    expect(s.digitalIn).toBeCloseTo(totalPrice, 2);
    expect(s.physicalCashInHand).toBeCloseTo(totalPrice, 2);
    // The two axes agree before anything is handed back.
    expect(s.collectible - (s.digitalIn - s.digitalRefunded) - s.cashExpenses)
      .toBeCloseTo(s.physicalCashInHand, 2);
  }, 90_000);

  test("Two cancels ₹1500 on each of One's bills today — cash, UPI, and one same-day", async () => {
    for (const [i, b] of bills.entries()) {
      const res = await request(app)
        .post(`/api/bills/${b.id}/cancel-refund-tests`)
        .set("Authorization", `Bearer ${twoToken}`)
        .send({
          orderTestIds: [b.cancelOtId],
          reason: `back-dated return attribution ${marker} ${i}`,
          performedBy: twoName,
          refundMethod: i === 1 ? "upi" : "cash",
        });
      expect(res.status).toBe(200);
      expect(Number(res.body.totalAmount)).toBeCloseTo(keepPrice, 2);
    }
  }, 90_000);

  test("One's closed day names both back-dated returns and keeps the rupees it already showed", async () => {
    const body = await summaryFor(oneToken, yesterday);
    const s = body.summary;

    // ── The money is exactly what the pre-change maths produced: the billing axis
    // shrank by ₹3000 while One's payment records still show ₹10000 collected, so
    // the day reports ₹3000 less than it balances. That amber figure is the signal
    // the owner keeps on purpose; a patch that "fixed" it would fail right here.
    expect(s.grossBilledIncludingCancelled).toBeCloseTo(keepPrice * 2, 2);
    expect(s.collectible).toBeCloseTo(keepPrice * 2, 2);
    expect(s.cashRefunded).toBeCloseTo(0, 2);
    expect(s.digitalRefunded).toBeCloseTo(0, 2);
    expect(s.physicalCashInHand).toBeCloseTo(totalPrice, 2);
    const expectedCash =
      Number(s.collectible) - (Number(s.digitalIn) - Number(s.digitalRefunded)) - Number(s.cashExpenses);
    const mismatch = expectedCash - Number(s.physicalCashInHand);
    expect(mismatch).toBeCloseTo(-2 * cancelPrice, 2);

    // ── New: the rows behind that figure.
    const rows = body.laterReturns as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => String(r.billNumber)).sort()).toEqual([
      `BILL-CASH-${marker}`,
      `BILL-UPI-${marker}`,
    ]);
    // Same-day returns are NOT back-dated: the third bill must not appear, which is
    // what proves the window rather than a blanket refund dump.
    expect(rows.some((r) => String(r.billNumber) === `BILL-TODAY-${marker}`)).toBe(false);

    const byBill = new Map(rows.map((r) => [String(r.billNumber), r]));
    const cashRow = byBill.get(`BILL-CASH-${marker}`)!;
    expect(Number(cashRow.amount)).toBeCloseTo(-cancelPrice, 2);
    expect(Number(cashRow.absAmount)).toBeCloseTo(cancelPrice, 2);
    expect(cashRow.settlement).toBe("cash");
    expect(cashRow.recordedBy).toBe(twoName);
    expect(cashRow.billCreator).toBe(oneName);
    expect(cashRow.refundKind).toBe("test-cancel");
    expect(String(cashRow.reason)).toContain(marker);
    expect(String(cashRow.billDay)).toBe(yesterday);
    expect(String(cashRow.returnDay)).toBe(today);

    const upiRow = byBill.get(`BILL-UPI-${marker}`)!;
    expect(upiRow.settlement).toBe("digital");
    expect(String(upiRow.method).toLowerCase()).toContain("upi");

    // ── New: the split that keeps a UPI return off the cash line.
    expect(s.laterReturnCount).toBe(2);
    expect(s.laterReturnTotal).toBeCloseTo(2 * cancelPrice, 2);
    expect(s.laterReturnCash).toBeCloseTo(cancelPrice, 2);
    expect(s.laterReturnDigital).toBeCloseTo(cancelPrice, 2);
    expect(s.laterReturnUnknown).toBeCloseTo(0, 2);
    // The difference is explained in full, and only half of it is till money.
    expect(Math.abs(s.laterReturnCash + s.laterReturnDigital + s.laterReturnUnknown - s.laterReturnTotal))
      .toBeLessThanOrEqual(0.01);
    // …and it explains the amber figure exactly, so the label is not a partial
    // story: the rupees the two axes disagree by are these rupees and no others.
    expect(Math.abs(mismatch)).toBeCloseTo(Number(s.laterReturnTotal), 2);
  }, 90_000);

  test("One's own day for the same-day bill stays balanced and lists no later return", async () => {
    const body = await summaryFor(oneToken, today);
    const s = body.summary;
    expect(body.laterReturns).toHaveLength(0);
    expect(s.laterReturnTotal).toBeCloseTo(0, 2);
    expect(s.grossBilledIncludingCancelled).toBeCloseTo(totalPrice, 2);
    expect(s.physicalCashInHand).toBeCloseTo(totalPrice, 2);
    const expectedCash =
      Number(s.collectible) - (Number(s.digitalIn) - Number(s.digitalRefunded)) - Number(s.cashExpenses);
    expect(Math.abs(expectedCash - Number(s.physicalCashInHand))).toBeLessThanOrEqual(0.01);
  }, 90_000);

  test("Two's drawer badges each return with the day and the person it came from", async () => {
    const body = await summaryFor(twoToken, today);
    const rows = (body.refunds as Array<Record<string, unknown>>).filter((r) =>
      bills.some((b) => Number(r.billId) === b.id),
    );
    expect(rows).toHaveLength(3);

    // The two cross-day returns name the collection they unwind — the owner's exact
    // question: "if today Sanjeev refunds money Ashok collected 2 days back, whose
    // money is it?" Not a guess: the day shown is that person's own collection day.
    for (const name of [`BILL-CASH-${marker}`, `BILL-UPI-${marker}`]) {
      const r = rows.find((x) => String(x.billNumber) === name);
      expect(r, `${name} is missing from the refund rows`).toBeDefined();
      expect(r!.collectedBy, "the row must say whose money is going back").toBe(oneName);
      expect(r!.collectedDay, "the row must say which clinic day it came from").toBe(yesterday);
      expect(r!.backdatedReturn, "a return on yesterday's money is back-dated").toBe(true);
      expect(Number(r!.collectedAmount)).toBeCloseTo(totalPrice, 2);
      expect(Number(r!.otherCollectors), "only One collected on these bills").toBe(0);
    }

    const upi = rows.find((r) => String(r.billNumber) === `BILL-UPI-${marker}`)!;
    expect(String(upi.method).toLowerCase()).toContain("upi");
    // Two's own drawer maths is untouched by the labels.
    expect(body.summary.cashRefunded).toBeCloseTo(2 * cancelPrice, 2);
    expect(body.summary.digitalRefunded).toBeCloseTo(cancelPrice, 2);
    expect(body.summary.physicalCashInHand)
      .toBeCloseTo(0 - 2 * cancelPrice, 2);
  }, 90_000);

  test("a refund on a bill collected on the same day is not badged as back-dated", async () => {
    const body = await summaryFor(twoToken, today);
    const row = (body.refunds as Array<Record<string, unknown>>).find(
      (r) => String(r.billNumber) === `BILL-TODAY-${marker}`,
    );
    expect(row, "BILL-TODAY's refund must be on Two's day").toBeDefined();
    // Same attribution machinery, opposite answer: the money came from today, so
    // nothing is back-dated. Without this row the badge would be "any refund at all".
    expect(row!.collectedBy).toBe(oneName);
    expect(row!.collectedDay).toBe(today);
    expect(row!.backdatedReturn).toBe(false);
    // And One's own screens carry no refund rows — the badge cannot leak onto the
    // collector's day, which is the day the amber figure is printed on.
    const oneYesterday = await summaryFor(oneToken, yesterday);
    expect(oneYesterday.refunds).toHaveLength(0);
  }, 90_000);
});
