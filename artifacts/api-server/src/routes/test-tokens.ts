import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import {
  testTokensTable, testsTable, patientsTable, ordersTable,
  orderTestsTable, billsTable, modalitiesTable, ledgersTable,
} from "@workspace/db/schema";
import { and, asc, desc, eq, isNull, ilike, or, sql } from "drizzle-orm";
import { queueBroadcaster } from "../lib/queueBroadcast";
import { queueDepartmentForOrderTest } from "../lib/radiologyDepartments";
import { todayIST as todayISO } from "../lib/istDate";

export const testTokensRouter: IRouter = Router();

export { deriveBillTokenFromTestTokens } from "../lib/deriveBillToken";

/**
 * A book is a money label stamped when the order is created (`orders.ts`), while
 * this queue is a work board: the same operator calls patients regardless of
 * which book paid for them. `ledgerId=all` therefore sees every book, and each
 * row has to name its own, because two books can both issue `USG-1` on a day.
 */
export type LedgerScope = number | "all";

export function parseLedgerScope(raw: unknown): LedgerScope | null {
  if (typeof raw === "string" && raw.trim().toLowerCase() === "all") return "all";
  const n = Number(raw);
  if (raw === undefined || raw === "" || !Number.isInteger(n) || n <= 0) return null;
  return n;
}

export function ledgerScopeForTestTokens(scope: LedgerScope) {
  if (scope === "all") return undefined;
  return scope === 1
    ? or(eq(testTokensTable.ledgerId, 1), isNull(testTokensTable.ledgerId))
    : eq(testTokensTable.ledgerId, scope);
}

// Legacy rows carry ledger_id NULL, which is book 1's number space.
const tokenLedgerIdExpr = sql<number>`COALESCE(${testTokensTable.ledgerId}, 1)`;

// Atomic per-(ledger, date, department) token allocator.
//
// The unique index `test_tokens_dept_date_no_uq` makes concurrent inserts safe
// at the DB level: if two transactions race and pick the same `MAX+1`, exactly
// one wins. We retry the loser a bounded number of times.
//
// We DO NOT swallow the dept-daily collision — it must retry, otherwise a
// concurrent fan-out could silently lose a token.
export async function generateTestToken(opts: {
  ledgerId: number;
  billId: number;
  orderId: number;
  orderTestId: number;
  testId: number;
  patientId: number;
  department: string;
  roomNumber: string;
  priority?: number;
  source?: string;
}): Promise<{ tokenNo: number; tokenDate: string; department: string; roomNumber: string }> {
  const tokenDate = todayISO();
  const ledgerMatch = opts.ledgerId === 1
    ? sql`(${testTokensTable.ledgerId} = 1 OR ${testTokensTable.ledgerId} IS NULL)`
    : sql`${testTokensTable.ledgerId} = ${opts.ledgerId}`;
  const nextNoExpr = sql<number>`(
    SELECT COALESCE(MAX(${testTokensTable.tokenNo}), 0) + 1
      FROM ${testTokensTable}
     WHERE ${testTokensTable.tokenDate} = ${tokenDate}
       AND ${testTokensTable.department} = ${opts.department}
       AND ${ledgerMatch}
  )`;

  const MAX_ATTEMPTS = 6;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      const [row] = await db
        .insert(testTokensTable)
        .values({
          ledgerId: opts.ledgerId,
          billId: opts.billId,
          orderId: opts.orderId,
          orderTestId: opts.orderTestId,
          testId: opts.testId,
          patientId: opts.patientId,
          department: opts.department,
          roomNumber: opts.roomNumber,
          tokenNo: nextNoExpr,
          tokenDate,
          status: "waiting",
          priority: opts.priority ?? 0,
          source: opts.source ?? "walkin",
        })
        .returning({ tokenNo: testTokensTable.tokenNo });
      return { tokenNo: row.tokenNo, tokenDate, department: opts.department, roomNumber: opts.roomNumber };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Retry only on dept-daily token-no collision; bubble everything else
      // (including orderTestUq — caller decides whether to swallow).
      if (/test_tokens_dept_date_no_uq/i.test(msg)) {
        if (attempt === MAX_ATTEMPTS - 1) throw err;
        await new Promise((r) => setTimeout(r, 10 + Math.random() * 30));
        continue;
      }
      throw err;
    }
  }
  // Unreachable — loop either returns or throws.
  throw new Error("generateTestToken: exhausted retries");
}

// GET /api/test-tokens/today?ledgerId=N|all&date=YYYY-MM-DD&department=USG&search=...
testTokensRouter.get("/today", async (req, res): Promise<void> => {
  const ledgerId = parseLedgerScope(req.query.ledgerId);
  if (ledgerId === null) {
    res.status(400).json({
      error: "Invalid request",
      details: [{ path: ["ledgerId"], message: "ledgerId is required and must be a positive integer or 'all'" }],
    });
    return;
  }
  const date = (req.query.date as string) || todayISO();
  const department = (req.query.department as string) || "";
  const search = (req.query.search as string)?.trim() || "";

  const scope = ledgerScopeForTestTokens(ledgerId);
  const conds = [eq(testTokensTable.tokenDate, date), ...(scope ? [scope] : [])];
  if (department && department !== "all") conds.push(eq(testTokensTable.department, department));

  const rows = await db
    .select({
      id: testTokensTable.id,
      tokenNo: testTokensTable.tokenNo,
      tokenDate: testTokensTable.tokenDate,
      status: testTokensTable.status,
      priority: testTokensTable.priority,
      department: testTokensTable.department,
      roomNumber: testTokensTable.roomNumber,
      billId: testTokensTable.billId,
      orderId: testTokensTable.orderId,
      orderTestId: testTokensTable.orderTestId,
      testId: testTokensTable.testId,
      patientId: testTokensTable.patientId,
      patientName: sql<string>`COALESCE(${patientsTable.firstName} || ' ' || ${patientsTable.lastName}, '')`,
      patientCode: patientsTable.patientId,
      patientPhone: patientsTable.phone,
      testCode: testsTable.code,
      testName: testsTable.name,
      testDuration: testsTable.duration,
      billNumber: billsTable.billNumber,
      calledAt: testTokensTable.calledAt,
      createdAt: testTokensTable.createdAt,
      source: testTokensTable.source,
      ledgerId: tokenLedgerIdExpr,
      ledgerName: sql<string>`COALESCE(${ledgersTable.name}, '')`,
    })
    .from(testTokensTable)
    .leftJoin(patientsTable, eq(patientsTable.id, testTokensTable.patientId))
    .leftJoin(testsTable, eq(testsTable.id, testTokensTable.testId))
    .leftJoin(billsTable, eq(billsTable.id, testTokensTable.billId))
    .leftJoin(ledgersTable, eq(ledgersTable.id, tokenLedgerIdExpr))
    .where(and(...conds))
    // id breaks ties because token numbers repeat across books, and the combined
    // board would otherwise reorder between two polls of the same rows.
    .orderBy(desc(testTokensTable.priority), asc(testTokensTable.tokenNo), asc(testTokensTable.id));

  let filtered = rows;
  if (search) {
    const s = search.toLowerCase();
    filtered = rows.filter((r) =>
      String(r.tokenNo).includes(s) ||
      (r.patientName ?? "").toLowerCase().includes(s) ||
      (r.patientCode ?? "").toLowerCase().includes(s) ||
      (r.patientPhone ?? "").toLowerCase().includes(s) ||
      (r.testName ?? "").toLowerCase().includes(s) ||
      (r.testCode ?? "").toLowerCase().includes(s) ||
      (r.billNumber ?? "").toLowerCase().includes(s)
    );
  }
  res.json(filtered);
});

// GET /api/test-tokens/departments — unique department list with active room
testTokensRouter.get("/departments", async (_req, res) => {
  const fromTests = await db
    .selectDistinct({ department: testsTable.department, roomNumber: testsTable.roomNumber })
    .from(testsTable)
    .where(eq(testsTable.isActive, true));
  // De-dupe by department, take the first room seen for each.
  const map = new Map<string, string>();
  for (const r of fromTests) {
    if (!map.has(r.department)) map.set(r.department, r.roomNumber || "");
  }
  res.json(Array.from(map, ([department, roomNumber]) => ({ department, roomNumber })));
});

// GET /api/test-tokens/books — the books the Queue picker offers.
//
// /api/ledgers also lists books, but it is mounted behind the `/accounting`
// permission and returns bill/patient/revenue counts, so a staff user who can
// open the Queue cannot call it. This is the same router, the same `/queue`
// permission, and identity fields only — no money, no patient.
testTokensRouter.get("/books", async (_req, res) => {
  const rows = await db
    .select({
      id: ledgersTable.id,
      name: ledgersTable.name,
      isWalkIn: ledgersTable.isWalkIn,
    })
    .from(ledgersTable)
    .orderBy(asc(ledgersTable.id));
  res.json(rows);
});

// PATCH /api/test-tokens/:id  { status?, priority? }
testTokensRouter.patch("/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const body = req.body as { status?: string; priority?: number };

  const updates: Partial<typeof testTokensTable.$inferInsert> = {};
  if (body.status !== undefined) {
    if (!["waiting", "serving", "done", "skipped"].includes(body.status)) {
      res.status(400).json({ error: "Invalid status" }); return;
    }
    updates.status = body.status;
    if (body.status === "serving") updates.calledAt = new Date();
    if (body.status === "done") updates.completedAt = new Date();
  }
  if (body.priority !== undefined) {
    const p = Number(body.priority);
    if (!Number.isFinite(p) || p < 0 || p > 9) {
      res.status(400).json({ error: "priority must be 0-9" }); return;
    }
    updates.priority = p;
  }
  if (Object.keys(updates).length === 0) {
    res.status(400).json({ error: "Nothing to update" }); return;
  }

  const [row] = await db.update(testTokensTable).set(updates).where(eq(testTokensTable.id, id)).returning();
  if (!row) { res.status(404).json({ error: "Token not found" }); return; }
  // Notify SSE subscribers so the Display TV updates within milliseconds
  queueBroadcaster.broadcast(row.ledgerId ?? 1);
  res.json(row);
});

// POST /api/test-tokens/:id/call — mark serving + advance previous serving in same dept to done.
// Wrapped in a transaction so two concurrent /call requests cannot both leave
// their target as "serving" in the same department.
testTokensRouter.post("/:id/call", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) { res.status(400).json({ error: "Invalid id" }); return; }

  try {
    const updated = await db.transaction(async (tx) => {
      const [t] = await tx.select().from(testTokensTable).where(eq(testTokensTable.id, id));
      if (!t) return null;

      // Auto-complete any previous "serving" token in the same
      // department/date/ledger. Use the token's actual ledgerId; if it is
      // null, scope strictly to other null-ledger rows instead of silently
      // collapsing all unaffiliated tokens into ledger #1.
      const ledgerCondition = t.ledgerId == null
        ? isNull(testTokensTable.ledgerId)
        : eq(testTokensTable.ledgerId, t.ledgerId);
      await tx.update(testTokensTable)
        .set({ status: "done", completedAt: new Date() })
        .where(and(
          eq(testTokensTable.department, t.department),
          eq(testTokensTable.tokenDate, t.tokenDate),
          eq(testTokensTable.status, "serving"),
          ledgerCondition,
        ));

      const [u] = await tx.update(testTokensTable)
        .set({ status: "serving", calledAt: new Date() })
        .where(eq(testTokensTable.id, id)).returning();
      return u;
    });

    if (!updated) { res.status(404).json({ error: "Token not found" }); return; }
    // Notify SSE subscribers — calling a patient is the most time-critical
    // update: the TV display should flip "Now Serving" within milliseconds
    queueBroadcaster.broadcast(updated.ledgerId ?? 1);
    res.json(updated);
  } catch (err) {
    req.log.error({ err }, "test-token call failed");
    res.status(500).json({ error: "Failed to call token" });
  }
});

export default testTokensRouter;

// Used by other routers (notably bills.ts) to fan out tokens for a fresh order.
export async function generateTestTokensForOrder(opts: {
  ledgerId: number;
  billId: number;
  orderId: number;
  patientId: number;
  priority?: number;
  source?: string;
}): Promise<Array<{ orderTestId: number; testName: string; department: string; roomNumber: string; floorLabel: string; tokenNo: number }>> {
  const orderTests = await db
    .select({
      orderTestId: orderTestsTable.id,
      testId: orderTestsTable.testId,
      testName: testsTable.name,
      department: testsTable.department,
      roomNumber: testsTable.roomNumber,
      floorLabel: testsTable.floorLabel,
      deviceName: modalitiesTable.name,
    })
    .from(orderTestsTable)
    .innerJoin(testsTable, eq(testsTable.id, orderTestsTable.testId))
    .leftJoin(modalitiesTable, eq(modalitiesTable.id, testsTable.modalityId))
    .where(eq(orderTestsTable.orderId, opts.orderId));

  // One queue token per (department, room) — a patient with three pathology
  // tests going to Room 7 gets ONE token for Room 7, not three. We track which
  // orderTests map to each issued token so the first test's row carries it;
  // subsequent tests to the same room reuse the same token number.
  const roomTokenMap = new Map<string, { tokenNo: number; department: string; roomNumber: string }>();

  const out: Array<{ orderTestId: number; testName: string; department: string; roomNumber: string; floorLabel: string; tokenNo: number }> = [];
  for (const ot of orderTests) {
    // The queue follows the machine, not the counter: an ECHO billed under
    // Cardiology on the USG Voluson is called from the USG series. The bill's
    // own department is never rewritten here, so revenue reporting is unchanged.
    const dept = queueDepartmentForOrderTest({
      department: ot.department,
      deviceName: ot.deviceName,
    }) ?? "Pathology";
    const room = ot.roomNumber || "";
    // One room spelled two ways is still one room: the catalogue holds both
    // "USG ROOM NO. 1" (echo rows) and "USG Room No. 1" (USG rows), so a raw
    // comparison gave a USG + ECHO patient two tokens for the same chair.
    const key = `${dept}::${room.trim().replace(/\s+/g, " ").toUpperCase()}`;

    const existing = roomTokenMap.get(key);
    if (existing) {
      // Reuse the same token — same room, same visit
      out.push({
        orderTestId: ot.orderTestId,
        testName: ot.testName,
        department: existing.department,
        roomNumber: existing.roomNumber,
        floorLabel: ot.floorLabel || "",
        tokenNo: existing.tokenNo,
      });
      continue;
    }

    try {
      const t = await generateTestToken({
        ledgerId: opts.ledgerId,
        billId: opts.billId,
        orderId: opts.orderId,
        orderTestId: ot.orderTestId,
        testId: ot.testId,
        patientId: opts.patientId,
        department: dept,
        roomNumber: room,
        priority: opts.priority,
        source: opts.source,
      });
      roomTokenMap.set(key, { tokenNo: t.tokenNo, department: t.department, roomNumber: t.roomNumber });
      out.push({
        orderTestId: ot.orderTestId,
        testName: ot.testName,
        department: t.department,
        roomNumber: t.roomNumber,
        floorLabel: ot.floorLabel || "",
        tokenNo: t.tokenNo,
      });
    } catch (err) {
      // orderTestUq UNIQUE prevents double-issue if this gets called twice for
      // the same bill (e.g. retry on a non-idempotent POST). That is the ONLY
      // class of "unique" error we silently skip — anything else (including
      // dept-daily collisions, which generateTestToken already retries) must
      // surface so the caller can decide.
      const msg = err instanceof Error ? err.message : String(err);
      if (!/test_tokens_order_test_uq/i.test(msg)) throw err;
    }
  }
  return out;
}

// Avoid ilike unused-import warning while keeping it available for future search work.
void ilike;
