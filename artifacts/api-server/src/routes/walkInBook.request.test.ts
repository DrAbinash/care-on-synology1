/**
 * walkInBook.request.test.ts — which BOOK does a desk case get stamped with?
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
 * ONE FILE, THREE ROUTES. Orders, billing/save and appointments are all under test
 * because the suite has to own the walk-in flag while it runs, and the flag is one
 * boolean on a shared row: two files clearing and restoring it would interfere with
 * each other the moment anything runs them in parallel (CI's own command is
 * sequential, but a plain `pnpm test` is not). Keeping the mutation inside one file
 * is what makes the assertions deterministic.
 *
 * THE FIVE OUTCOMES THAT WOULD EACH LOOK FINE ON SCREEN AND BE WRONG:
 *   1. A referral-less order stays in book 1 while a walk-in book is designated —
 *      the book exists, the portal shows it, and it never receives anything. This
 *      was the state of the code before this PR (orders.ts fell back to a literal 1).
 *   2. The walk-in flag overriding a referring doctor's own book, which would move
 *      referred practice out of the book that doctor's commissions and statements
 *      are read from.
 *   3. A bill that follows its order's book for the row but numbers from another
 *      book's sequence, since bill numbers are allocated per ledger.
 *   4. An appointment booked with the picker's "None" option (Appointments.tsx:425)
 *      landing in book 1 while the same case's order and bill land in the Walk-in
 *      book, so the new book's appointment count reads zero forever.
 *   5. Any of the above changing when NO book is designated. An installation that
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
  patientsTable,
  appointmentsTable,
} from "@workspace/db/schema";
import { eq, inArray } from "drizzle-orm";
import { createTestApp, hasDatabaseUrl } from "../testSupport/apiTestApp";
import { seedBillingFixture, type BillingFixture } from "../testSupport/billingFixtures";
import { getWalkInLedgerId } from "./ledgers";

const dbAvailable = hasDatabaseUrl();
const marker = `vitest-${randomUUID().slice(0, 8)}`;

describe.skipIf(!dbAvailable)("the designated walk-in book (request level)", () => {
  let app: Express;
  let fx: BillingFixture;
  let walkInBookId = 0;
  let doctorBookId = 0;
  let doctorId = 0;
  let booklessDoctorId = 0;
  let preFlagged: number[] = [];
  const extraPatients: number[] = [];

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

    // A doctor with no book of his own: his referred work is what book 1 is for.
    const [plainDoc] = await db
      .insert(doctorsTable)
      .values({ name: `Vitest Unbooked ${marker}`, specialization: "Radiology" })
      .returning();
    booklessDoctorId = plainDoc.id;
  }, 120_000);

  afterAll(async () => {
    // Appointments first: the fixture's cleanup knows patients, orders and bills but
    // not this table, and the patient row cannot go while it is referenced.
    const patients = fx?.patientId ? [fx.patientId, ...extraPatients] : extraPatients;
    for (const pid of patients) {
      await db.delete(appointmentsTable).where(eq(appointmentsTable.patientId, pid)).catch(() => {});
    }
    // Bills and orders next: they carry the ledger stamp this suite wrote, and the
    // fixture's own cleanup is the one that knows their ids.
    await fx?.cleanup?.().catch(() => {});
    for (const pid of extraPatients) {
      await db.delete(patientsTable).where(eq(patientsTable.id, pid)).catch(() => {});
    }
    if (doctorId) await db.delete(doctorsTable).where(eq(doctorsTable.id, doctorId)).catch(() => {});
    if (booklessDoctorId) {
      await db.delete(doctorsTable).where(eq(doctorsTable.id, booklessDoctorId)).catch(() => {});
    }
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

    // And the walk-in patient is adopted into the book that billed them
    // (bills.ts:1039). That is the forward-looking equivalent of the boot backfill
    // this PR deletes: the register fills as cases arrive, instead of rewriting the
    // ones already filed.
    const [pat] = await db
      .select({ ledgerId: patientsTable.ledgerId })
      .from(patientsTable)
      .where(eq(patientsTable.id, fx.patientId));
    expect(pat.ledgerId).toBe(walkInBookId);
    await designate(walkInBookId, false);
  });

  // A patient of the route's own. The fixture's patient cannot be reused here:
  // creating a bill adopts an unbooked patient into that bill's book (bills.ts:1039),
  // so the save-and-print arm above has already given it a ledger by the time these
  // run, and the doctor → patient → walk-in chain would answer on the patient.
  async function freshPatient(inBook?: number): Promise<number> {
    const [p] = await db
      .insert(patientsTable)
      .values({
        patientId: `VTW-${marker}-${extraPatients.length + 1}`,
        firstName: "Vitest",
        lastName: `Walkin ${marker}-${extraPatients.length + 1}`,
        dateOfBirth: "1990-01-01",
        gender: "male",
        phone: "9000000001",
      })
      .returning();
    extraPatients.push(p.id);
    if (inBook) {
      await db.update(patientsTable).set({ ledgerId: inBook }).where(eq(patientsTable.id, p.id));
    }
    return p.id;
  }

  async function bookAppointment(overrides: Record<string, unknown> = {}) {
    const res = await request(app)
      .post("/api/appointments")
      .set("Authorization", `Bearer ${fx.token}`)
      .send({
        appointmentDate: "2099-01-01",
        timeSlot: "11:11-11:26",
        ...overrides,
      });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const [row] = await db
      .select({
        id: appointmentsTable.id,
        ledgerId: appointmentsTable.ledgerId,
        doctorId: appointmentsTable.doctorId,
      })
      .from(appointmentsTable)
      .where(eq(appointmentsTable.id, Number(res.body.id)));
    expect(row, `appointment ${res.body?.id} was not persisted`).toBeDefined();
    return row;
  }

  test("an appointment booked with the picker's None follows the walk-in book", async () => {
    await designate(walkInBookId, true);
    const apt = await bookAppointment({ patientId: await freshPatient() });
    expect(apt.doctorId).toBeNull();
    expect(apt.ledgerId).toBe(walkInBookId);
    await designate(walkInBookId, false);
  });

  test("with nothing designated, the same booking stays in book 1", async () => {
    const apt = await bookAppointment({ patientId: await freshPatient(), timeSlot: "10:10-10:25" });
    expect(apt.ledgerId).toBe(1);
  });

  test("a book-less doctor's booking stays in book 1 even when the walk-in book is designated", async () => {
    await designate(walkInBookId, true);
    const apt = await bookAppointment({
      patientId: await freshPatient(),
      doctorId: booklessDoctorId,
      timeSlot: "12:12-12:27",
    });
    expect(apt.doctorId).toBe(booklessDoctorId);
    // Book 1 is 'Doctors (No Separate Book)': moving his referred case into the
    // walk-in register would take it out of the book his statements read from.
    expect(apt.ledgerId).toBe(1);
    await designate(walkInBookId, false);
  });

  test("a doctor who does have a book keeps his own", async () => {
    await designate(walkInBookId, true);
    const apt = await bookAppointment({
      patientId: await freshPatient(),
      doctorId,
      timeSlot: "13:13-13:28",
    });
    expect(apt.ledgerId).toBe(doctorBookId);
    await designate(walkInBookId, false);
  });

  // The route's older rule — a booking inherits the patient's book — must still beat
  // the walk-in designation. This is the arm that separates "check the walk-in book
  // last" from "check it whenever there is no doctor", and the difference is only
  // visible for a patient already registered under someone's book.
  test("a patient already in a book stays in that book even with no doctor on the booking", async () => {
    await designate(walkInBookId, true);
    const bookedPatient = await freshPatient(doctorBookId);
    const apt = await bookAppointment({ patientId: bookedPatient, timeSlot: "14:14-14:29" });
    expect(apt.doctorId).toBeNull();
    expect(apt.ledgerId).toBe(doctorBookId);
    await designate(walkInBookId, false);
  });
});
