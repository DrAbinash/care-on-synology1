/**
 * ordersWalkInBook.request.test.ts — which BOOK does a desk case get stamped with?
 *
 * WHY THIS EXISTS AT REQUEST LEVEL. The repo already covers the ledger with
 * readFileSync assertions, and AGENTS.md records what that bought: the grep test for
 * POST /api/billing/save stayed green while the endpoint returned 500 on every call.
 * Which book an order lands in is a one-line expression three hundred lines into a
 * handler that touches five tables, so it is exactly the kind of thing a source grep
 * can spell correctly and get wrong. These tests run the real router over a real
 * Postgres.
 *
 * THE CONTRACT, IN THE OPERATOR'S WORDS. He wants a Walk-in book for cases nobody
 * referred — and he wants it to start empty, because a book whose opening balance is
 * last year's history cannot be reconciled against the receipts already printed. The
 * first half is tested here; the second half (no boot-time rewrite) lives in
 * src/lib/walkInBookBootSql.test.ts, because the request harness never imports
 * src/index.ts, which calls app.listen() at module scope.
 *
 * THE FOUR OUTCOMES THAT WOULD EACH LOOK FINE ON SCREEN AND BE WRONG:
 *   1. A referral-less order stays in book 1 while a walk-in book is designated —
 *      the book exists, the portal shows it, and it never receives anything. This
 *      was the state of the code before this PR (orders.ts fell back to a literal 1).
 *   2. The walk-in flag overriding a referring doctor's own book, which would move
 *      referred practice out of the book that doctor's commissions and statements
 *      are read from.
 *   3. A bill that follows its order's book for the row but numbers from another
 *      book's sequence, since bill numbers are allocated per ledger.
 *   4. Any of the above changing when NO book is designated. An installation that
 *      never touches the portal must behave byte-for-byte as it did before, which is
 *      why arm 1 runs with every flag cleared rather than assuming one.
 *
 * The suite owns the walk-in flag for its own duration: it records which books were
 * designated, clears them, and restores them in afterAll. That is a mutation of
 * shared rows in CI's one database, so it is bounded to those boolean columns, keyed
 * by ids read back from the database, and undone whether the tests pass or throw.
 */
import { describe, expect, test, beforeAll, afterAll } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { randomUUID } from "node:crypto";
import { db } from "@workspace/db";
import {
  ledgersTable,
  doctorsTable,
  ordersTable,
  billsTable,
} from "@workspace/db/schema";
import { eq, inArray } from "drizzle-orm";
import { createTestApp, hasDatabaseUrl } from "../testSupport/apiTestApp";
import { seedBillingFixture, type BillingFixture } from "../testSupport/billingFixtures";
import { getWalkInLedgerId } from "./ledgers";

const dbAvailable = hasDatabaseUrl();
const marker = `vitest-${randomUUID().slice(0, 8)}`;

describe.skipIf(!dbAvailable)("POST /api/orders — walk-in book stamping (request level)", () => {
  let app: Express;
  let fx: BillingFixture;
  let walkInBookId = 0;
  let doctorBookId = 0;
  let doctorId = 0;
  let preFlagged: number[] = [];

  async function designate(bookId: number, on: boolean): Promise<void> {
    await db.update(ledgersTable).set({ isWalkIn: on }).where(eq(ledgersTable.id, bookId));
  }

  beforeAll(async () => {
    app = await createTestApp();
    fx = await seedBillingFixture();

    // Take the role for the duration of this file, so getWalkInLedgerId() — which
    // selects a flagged book with LIMIT 1 and no ORDER BY — has exactly one answer.
    preFlagged = (
      await db.select({ id: ledgersTable.id }).from(ledgersTable).where(eq(ledgersTable.isWalkIn, true))
    ).map((r) => r.id);
    if (preFlagged.length > 0) {
      await db.update(ledgersTable).set({ isWalkIn: false }).where(inArray(ledgersTable.id, preFlagged));
    }

    const [walkInBook] = await db
      .insert(ledgersTable)
      // Named to match the boot auto-detect pattern ('%walk%'), which is the point:
      // a book created in the portal under this name can be designated by name alone.
      .values({ name: `Walk-in ${marker}`, isWalkIn: false })
      .returning();
    walkInBookId = walkInBook.id;

    const [doctorBook] = await db
      .insert(ledgersTable)
      .values({ name: `Referral ${marker}` })
      .returning();
    doctorBookId = doctorBook.id;

    const [doc] = await db
      .insert(doctorsTable)
      .values({ name: `Vitest Ref ${marker}`, specialization: "Neurology", ledgerId: doctorBookId })
      .returning();
    doctorId = doc.id;
  }, 120_000);

  afterAll(async () => {
    // Bills and orders first: they carry the ledger stamp this suite wrote, and the
    // fixture's own cleanup is the one that knows their ids.
    await fx?.cleanup?.().catch(() => {});
    if (doctorId) await db.delete(doctorsTable).where(eq(doctorsTable.id, doctorId)).catch(() => {});
    if (walkInBookId) await db.delete(ledgersTable).where(eq(ledgersTable.id, walkInBookId)).catch(() => {});
    if (doctorBookId) await db.delete(ledgersTable).where(eq(ledgersTable.id, doctorBookId)).catch(() => {});
    if (preFlagged.length > 0) {
      await db.update(ledgersTable).set({ isWalkIn: true }).where(inArray(ledgersTable.id, preFlagged)).catch(() => {});
    }
  }, 120_000);

  async function createOrder(overrides: Record<string, unknown> = {}): Promise<number> {
    const clientRef = randomUUID();
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${fx.token}`)
      .send({
        patientId: fx.patientId,
        tests: [{ testId: fx.testId, price: fx.testPrice }],
        clientRef,
        ...overrides,
      });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const [row] = await db
      .select({ id: ordersTable.id, ledgerId: ordersTable.ledgerId, doctorId: ordersTable.doctorId })
      .from(ordersTable)
      .where(eq(ordersTable.clientRef, clientRef));
    // Proves the lookup returned a row, so the ledger assertion below is not vacuous.
    expect(row, `order for clientRef ${clientRef} was not persisted`).toBeDefined();
    return row.id;
  }

  async function ledgerOf(orderId: number): Promise<number | null> {
    const [row] = await db
      .select({ ledgerId: ordersTable.ledgerId })
      .from(ordersTable)
      .where(eq(ordersTable.id, orderId));
    return row?.ledgerId ?? null;
  }

  test("with no book designated, a referral-less order is still booked to 1", async () => {
    expect(await getWalkInLedgerId()).toBe(1);
    const orderId = await createOrder();
    expect(await ledgerOf(orderId)).toBe(1);
  });

  test("a designated walk-in book receives the referral-less order", async () => {
    await designate(walkInBookId, true);
    expect(await getWalkInLedgerId()).toBe(walkInBookId);

    const orderId = await createOrder();
    expect(await ledgerOf(orderId)).toBe(walkInBookId);
    await designate(walkInBookId, false);
  });

  test("a referring doctor's own book wins over the walk-in flag", async () => {
    await designate(walkInBookId, true);
    const orderId = await createOrder({ doctorId });
    expect(await ledgerOf(orderId)).toBe(doctorBookId);
    const [stored] = await db
      .select({ doctorId: ordersTable.doctorId })
      .from(ordersTable)
      .where(eq(ordersTable.id, orderId));
    expect(stored.doctorId).toBe(doctorId);
    await designate(walkInBookId, false);
  });

  test("the walk-in book also receives the bill, and the bill is the order's own", async () => {
    await designate(walkInBookId, true);
    const saveRef = randomUUID();
    const res = await request(app)
      .post("/api/billing/save")
      .set("Authorization", `Bearer ${fx.token}`)
      .send({
        patientId: fx.patientId,
        tests: [{ testId: fx.testId, price: fx.testPrice }],
        clientRef: saveRef,
        payments: [{ amount: fx.testPrice, method: "cash" }],
      });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(Number(res.body.orderId)).toBeGreaterThan(0);

    // The bill is stamped from the order the same call created (resolveLedgerForOrder
    // returns order.ledgerId when present), so a walk-in register is complete without
    // a second write anywhere in the billing path.
    const [bill] = await db
      .select({ id: billsTable.id, ledgerId: billsTable.ledgerId, orderId: billsTable.orderId })
      .from(billsTable)
      .where(eq(billsTable.orderId, Number(res.body.orderId)));
    expect(bill, "save-and-print created no bill row").toBeDefined();
    expect(bill.ledgerId).toBe(walkInBookId);
    expect(await ledgerOf(Number(res.body.orderId))).toBe(walkInBookId);
    await designate(walkInBookId, false);
  });
});
