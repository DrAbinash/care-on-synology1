/**
 * Request-level: the Staff Reconciliation footer counts real audit rows.
 *
 * On 3 Dec 2026 closure #427 printed "BILLS EDITED/MODIFIED → 2" for a day that
 * held 3 referral renames, 1 cancellation and 2 refunds — the two it printed were
 * receipt re-prints, the only audit verb the old query let past
 * BILL_AUDIT_OPERATIONAL_CHANGE_TYPES, in a query also capped at 100 rows. The
 * replacement aggregates per bill in SQL, so this pins what only Postgres can
 * prove: `array_agg` arrives as a real array, a bill in two buckets counts once,
 * 105 audit rows on one bill are not truncated, and another clerk's edits stay
 * off this slip.
 *
 * `bill_audits.bill_id` carries no foreign key (lib/db/src/schema/users.ts:66), so
 * the bills themselves are not seeded — the footer reads audits only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { createTestApp, hasDatabaseUrl } from "../testSupport/apiTestApp";
import { db } from "@workspace/db";
import {
  billAuditsTable,
  portalSessionsTable,
  userDayClosuresTable,
  usersTable,
} from "@workspace/db/schema";
import { inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";

describe.skipIf(!hasDatabaseUrl())("staff reconciliation activity counts", () => {
  let app: Express;
  const marker = `vitest-act-${randomUUID().slice(0, 8)}`;
  const staffName = `Sanjeev Kumar ${marker}`;
  const otherName = `Suraj Jha ${marker}`;
  const staffToken = `vitest-staff-${randomUUID()}`;

  let userId = 0;
  let closureId = 0;
  const createdAuditIds: number[] = [];

  const now = new Date();
  const windowFrom = new Date(now.getTime() - 12 * 3_600_000);
  const windowTo = new Date(now.getTime() + 12 * 3_600_000);
  const eventAt = new Date(now.getTime() - 3 * 3_600_000);

  // Synthetic, high, and unique per run: nothing else can collide with them.
  const billBase = 900_000_000 + Math.floor(Math.random() * 50_000_000);
  const B_CANCEL_REFUND = billBase + 1;
  const B_REFUND_REFERRAL_REPRINT = billBase + 2;
  const B_REFERRAL_MANY_DISCOUNTS = billBase + 3;
  const B_OTHER_CLERK = billBase + 4;

  async function audit(billId: number, editedBy: string, changeType: string, createdAt: Date) {
    const [row] = await db
      .insert(billAuditsTable)
      .values({ billId, editedBy, changeType, reason: `vitest ${marker}`, createdAt })
      .returning();
    createdAuditIds.push(row.id);
  }

  beforeAll(async () => {
    app = await createTestApp();

    const [user] = await db
      .insert(usersTable)
      .values({
        name: staffName,
        username: `sanjeev-${marker}`,
        email: `sanjeev-${marker}@vitest.invalid`,
        role: "receptionist",
        permissions: JSON.stringify([]),
        pin: "1111",
        isActive: true,
      })
      .returning();
    userId = user.id;

    await db.insert(portalSessionsTable).values({
      token: staffToken,
      scope: "staff",
      subjectId: userId,
      subjectName: staffName,
      expiresAt: new Date(Date.now() + 3_600_000),
    });

    // Bill 1 — the 16623 shape: cancelled with its auto-refund and the cascade
    // row, all written in the same second by the same clerk.
    await audit(B_CANCEL_REFUND, staffName, "bill_created", eventAt);
    await audit(B_CANCEL_REFUND, staffName, "bill_cancelled", eventAt);
    await audit(B_CANCEL_REFUND, staffName, "refund_processed", eventAt);
    await audit(B_CANCEL_REFUND, staffName, "tests_cancelled_cascade", eventAt);

    // Bill 2 — the 16657 shape: refunded, renamed to another referring doctor,
    // then its receipt re-printed twice. Plus an advisory flag, which is not an edit.
    await audit(B_REFUND_REFERRAL_REPRINT, staffName, "refund_processed", eventAt);
    await audit(B_REFUND_REFERRAL_REPRINT, staffName, "referral", eventAt);
    await audit(B_REFUND_REFERRAL_REPRINT, staffName, "reprint", eventAt);
    await audit(B_REFUND_REFERRAL_REPRINT, staffName, "reprint", new Date(eventAt.getTime() + 60_000));
    await audit(B_REFUND_REFERRAL_REPRINT, staffName, "subtotal_mismatch_warning", eventAt);

    // Bill 3 — a referral rename and 105 discount edits: more audit rows than the
    // old query's ceiling, in one bucket.
    await audit(B_REFERRAL_MANY_DISCOUNTS, staffName, "referral", eventAt);
    for (let i = 0; i < 105; i += 1) {
      await audit(B_REFERRAL_MANY_DISCOUNTS, staffName, "discount", new Date(eventAt.getTime() + i * 100));
    }

    // Bill 4 — the same verbs, by the other clerk on his own bill.
    await audit(B_OTHER_CLERK, otherName, "referral", eventAt);
    await audit(B_OTHER_CLERK, otherName, "bill_cancelled", eventAt);

    const [closure] = await db
      .insert(userDayClosuresTable)
      .values({
        userName: staffName,
        closureDate: now.toISOString().slice(0, 10),
        closedAt: now,
        coveredFromTs: windowFrom,
        coveredToTs: windowTo,
        totalExpected: "1500.00",
        totalActual: "1500.00",
        variance: "0",
        drawerStatus: "balanced",
      })
      .returning();
    closureId = closure.id;
  }, 180_000);

  afterAll(async () => {
    if (createdAuditIds.length > 0) {
      await db.delete(billAuditsTable).where(inArray(billAuditsTable.id, createdAuditIds)).catch(() => {});
    }
    await db.delete(billAuditsTable).where(inArray(billAuditsTable.billId, [
      B_CANCEL_REFUND, B_REFUND_REFERRAL_REPRINT, B_REFERRAL_MANY_DISCOUNTS, B_OTHER_CLERK,
    ])).catch(() => {});
    if (closureId) {
      await db.delete(userDayClosuresTable).where(inArray(userDayClosuresTable.id, [closureId])).catch(() => {});
    }
    await db.delete(portalSessionsTable).where(inArray(portalSessionsTable.token, [staffToken])).catch(() => {});
    if (userId) await db.delete(usersTable).where(inArray(usersTable.id, [userId])).catch(() => {});
  }, 120_000);

  function printSummary(token: string) {
    return request(app)
      .get(`/api/day-close/my-closures/${closureId}/print-summary`)
      .set("Authorization", `Bearer ${token}`);
  }

  it("buckets every action the clerk took, from real audit rows", async () => {
    const res = await printSummary(staffToken).expect(200);
    const activity = res.body.printActivity;
    expect(activity).toBeTruthy();

    // billsEditedModified 3 = three distinct bills touched. Bill 1 sits in two
    // buckets and bill 3 in two more, yet each contributes one; the two re-prints
    // and the advisory warning contribute none.
    expect(activity.activityCounts).toEqual({
      billsEditedModified: 3,
      amountTestEdits: 1,
      referralEdits: 2,
      cancellations: 1,
      refunds: 2,
      bookReroutes: 0,
      deletions: 0,
      otherChanges: 0,
      reprints: 2,
    });
    expect(activity.voucherEditsCount).toBe(0);
  });

  it("counts a bill with more audit rows than the old 100-row ceiling", async () => {
    // 105 discount rows on one bill: truncated, the aggregate would lose it.
    const res = await printSummary(staffToken).expect(200);
    expect(res.body.printActivity.activityCounts.amountTestEdits).toBe(1);
    expect(res.body.printActivity.activityCounts.billsEditedModified).toBe(3);
  });

  it("leaves the other clerk's edits off this slip", async () => {
    const res = await printSummary(staffToken).expect(200);
    expect(res.body.printActivity.activityCounts.referralEdits).toBe(2);
    expect(res.body.printActivity.activityCounts.cancellations).toBe(1);
  });

  it("no longer ships a detail list behind the number", async () => {
    const res = await printSummary(staffToken).expect(200);
    expect(res.body.printActivity).not.toHaveProperty("billEdits");
    expect(res.body.printActivity).not.toHaveProperty("voucherEdits");
  });

  it("refuses an unauthenticated caller", async () => {
    const res = await printSummary("vitest-no-such-token");
    expect(res.status).toBe(401);
  });
});
