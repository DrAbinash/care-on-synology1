/**
 * Request-level proof for the Queue's combined-book scope.
 *
 * The Radiology/Queue screen used to accept only `ledgerId=<book>` and default to
 * book 1, so the day's desk tokens became invisible the moment the Walk-in book
 * started holding them. `ledgerId=all` makes it one work board again, and every
 * row now has to name the book it was billed to — the unique index
 * `test_tokens_dept_date_no_uq` is keyed on `COALESCE(ledger_id, 1)`, so two books
 * legitimately issue the same `USG-1` on the same day (`a5`/`b5` below are that
 * case: those two inserts only succeed because the ledger is inside the key).
 *
 * These cases run over real HTTP through the production router (`createTestApp`),
 * because everything at stake is route behaviour a grep cannot see: whether the
 * scope condition is applied, whether the ledger join actually names the book,
 * whether the new `/books` picker route sits behind the same `/queue` permission
 * as the queue it feeds, and whether the combined ordering is stable between two
 * polls of the same rows.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { createTestApp, hasDatabaseUrl } from "../testSupport/apiTestApp";
import { db } from "@workspace/db";
import {
  usersTable, portalSessionsTable, ledgersTable, testTokensTable,
} from "@workspace/db/schema";
import { inArray, sql } from "drizzle-orm";

const SUITE = hasDatabaseUrl() ? describe : describe.skip;

const marker = `vitest-qb-${randomUUID().slice(0, 8)}`;
const HERE = dirname(fileURLToPath(import.meta.url));
// A date no clinic day will ever reach, so every count below is about exactly the
// rows this file inserted and nothing a sibling suite left committed.
const QDATE = "2097-03-14";
const DEPT = "VQBOOK";
const TODAY_PATH = "/api/test-tokens/today";
const BOOKS_PATH = "/api/test-tokens/books";

const NAME_A = `Vitest QBook A ${marker}`;
const NAME_B = `Vitest QBook B ${marker}`;

let app: Express;
let queueToken = "";
let blindToken = "";
let bookA = 0;
let bookB = 0;
let bookOneName = "";
const userIds: number[] = [];
const sessionTokens: string[] = [];
const ownedLedgers: number[] = [];
const tokenIds: number[] = [];

// fixture ids
let idLegacy = 0; // ledger_id NULL  → book 1's number space
let idOne = 0; //    ledger_id = 1   → book 1 explicitly
let idA5 = 0; //     book A, token 5
let idB5 = 0; //     book B, token 5 — the same number, the other book
let idA3 = 0; //     book A, token 3, priority 1

async function makeStaff(tag: string, role: string, permissions: string[]): Promise<string> {
  const [user] = await db
    .insert(usersTable)
    .values({
      name: `Vitest QBook ${tag} ${marker}`,
      email: `${marker}.${tag}@vitest.invalid`,
      username: `${marker}.${tag}`,
      role,
      permissions: JSON.stringify(permissions),
      pin: "0000",
      isActive: true,
    })
    .returning();
  userIds.push(user.id);
  const t = `vitest-qb-${tag}-${randomUUID()}`;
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

async function seedLedger(name: string): Promise<number> {
  const [row] = await db
    .insert(ledgersTable)
    .values({ name, isDefault: false, isWalkIn: false })
    .returning({ id: ledgersTable.id });
  ownedLedgers.push(row.id);
  return row.id;
}

/** Book 1 is the register legacy NULL rows belong to; adopt it, never assume it. */
async function ensureBookOne(): Promise<string> {
  const mine = `Vitest QBook One ${marker}`;
  await db.execute(
    sql`INSERT INTO ledgers (id, name, is_default, is_walk_in)
        VALUES (1, ${mine}, true, false)
        ON CONFLICT (id) DO NOTHING`,
  );
  const [one] = await db
    .select({ name: ledgersTable.name })
    .from(ledgersTable)
    .where(inArray(ledgersTable.id, [1]))
    .limit(1);
  // Only a book this file created is taken back at teardown — a real one stays.
  if (one?.name === mine) ownedLedgers.push(1);
  return one?.name ?? "";
}

async function seedToken(v: { ledgerId: number | null; tokenNo: number; priority?: number }): Promise<number> {
  const [row] = await db
    .insert(testTokensTable)
    .values({
      ledgerId: v.ledgerId,
      // No patient, bill or order is attached: the queue's identity joins are not
      // what this file is about, and a fixture must never carry a real name.
      department: DEPT,
      roomNumber: "R1",
      tokenNo: v.tokenNo,
      tokenDate: QDATE,
      status: "waiting",
      priority: v.priority ?? 0,
      source: "walkin",
    })
    .returning({ id: testTokensTable.id });
  tokenIds.push(row.id);
  return row.id;
}

async function today(query: Record<string, string>, bearer = queueToken) {
  return request(app).get(TODAY_PATH).set("Authorization", `Bearer ${bearer}`).query(query);
}

type Row = { id: number; tokenNo: number; ledgerId: number; ledgerName: string };
const ids = (body: unknown) => (body as Row[]).map((r) => r.id);
const row = (body: unknown, id: number) => (body as Row[]).find((r) => r.id === id)!;

beforeAll(async () => {
  app = await createTestApp();
  // A non-admin role plus an explicit grant, so a pass proves the /queue
  // permission did the work rather than FULL_ACCESS_ROLES waving it through.
  queueToken = await makeStaff("queue", "reception", ["/queue"]);
  blindToken = await makeStaff("blind", "reception", ["/billing"]);

  bookA = await seedLedger(NAME_A);
  bookB = await seedLedger(NAME_B);
  bookOneName = await ensureBookOne();

  idLegacy = await seedToken({ ledgerId: null, tokenNo: 1 });
  idOne = await seedToken({ ledgerId: 1, tokenNo: 2 });
  idA5 = await seedToken({ ledgerId: bookA, tokenNo: 5 });
  idB5 = await seedToken({ ledgerId: bookB, tokenNo: 5 });
  idA3 = await seedToken({ ledgerId: bookA, tokenNo: 3, priority: 1 });
});

afterAll(async () => {
  if (tokenIds.length) await db.delete(testTokensTable).where(inArray(testTokensTable.id, tokenIds));
  if (ownedLedgers.length) await db.delete(ledgersTable).where(inArray(ledgersTable.id, ownedLedgers));
  if (sessionTokens.length) await db.delete(portalSessionsTable).where(inArray(portalSessionsTable.token, sessionTokens));
  if (userIds.length) await db.delete(usersTable).where(inArray(usersTable.id, userIds));
});

SUITE("GET /api/test-tokens/today — book scope", () => {
  it("ledgerId=all returns every book and names each row's own book", async () => {
    const res = await today({ ledgerId: "all", date: QDATE });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect([...ids(res.body)].sort((a, b) => a - b)).toEqual(
      [idLegacy, idOne, idA5, idB5, idA3].sort((a, b) => a - b),
    );

    // The legacy row carries ledger_id NULL, which IS book 1's number space — it
    // must come back claimed by book 1, not blank and not null.
    expect(Number(row(res.body, idLegacy).ledgerId)).toBe(1);
    expect(row(res.body, idLegacy).ledgerName).toBe(bookOneName);
    expect(Number(row(res.body, idOne).ledgerId)).toBe(1);
    expect(row(res.body, idOne).ledgerName).toBe(bookOneName);

    expect(Number(row(res.body, idA5).ledgerId)).toBe(bookA);
    expect(row(res.body, idA5).ledgerName).toBe(NAME_A);
    expect(Number(row(res.body, idB5).ledgerId)).toBe(bookB);
    expect(row(res.body, idB5).ledgerName).toBe(NAME_B);

    // Both books issued token 5 for the same department on the same date. The
    // board can only tell them apart by the book, which is what the pill is for.
    expect(row(res.body, idA5).tokenNo).toBe(row(res.body, idB5).tokenNo);
    expect(row(res.body, idA5).ledgerName).not.toBe(row(res.body, idB5).ledgerName);
  });

  it("ledgerId=1 still means '1 or NULL' and excludes the other books", async () => {
    const res = await today({ ledgerId: "1", date: QDATE });
    expect(res.status).toBe(200);
    expect([...ids(res.body)].sort((x, y) => x - y)).toEqual([idLegacy, idOne].sort((x, y) => x - y));
  });

  it("a specific book returns only its own rows, highest priority first", async () => {
    const res = await today({ ledgerId: String(bookA), date: QDATE });
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual([idA3, idA5]);
    const resB = await today({ ledgerId: String(bookB), date: QDATE });
    expect(ids(resB.body)).toEqual([idB5]);
  });

  it("orders the combined board deterministically across polls", async () => {
    const first = await today({ ledgerId: "all", date: QDATE });
    const second = await today({ ledgerId: "all", date: QDATE });
    expect(ids(second.body)).toEqual(ids(first.body));
    // priority desc, then token number asc, then id asc to break the cross-book tie
    expect(ids(first.body)).toEqual([idA3, idLegacy, idOne, idA5, idB5]);
  });

  it("accepts the scope case-insensitively, as a picker can send it", async () => {
    const res = await today({ ledgerId: "ALL", date: QDATE });
    expect(res.status).toBe(200);
    expect(ids(res.body)).toHaveLength(5);
  });

  // Two books issuing the same token number make the ORDER BY clause the only
  // thing keeping the board still between polls. At fixture size the executor
  // cannot be made to betray its absence — deleting `asc(testTokensTable.id)`
  // left every behavioural arm above green — so the clause is pinned directly.
  it("pins the id tie-break the request arms cannot expose", () => {
    const src = readFileSync(join(HERE, "test-tokens.ts"), "utf8");
    const clause =
      ".orderBy(desc(testTokensTable.priority), asc(testTokensTable.tokenNo), asc(testTokensTable.id));";
    expect(src.split(clause).length - 1).toBe(1);
  });

  it("refuses a missing or malformed ledgerId and names 'all' as the way out", async () => {
    const bad: Record<string, string>[] = [{}, { ledgerId: "" }, { ledgerId: "0" }, { ledgerId: "-1" }, { ledgerId: "banana" }];
    for (const q of bad) {
      const res = await today({ date: QDATE, ...q });
      expect(res.status, JSON.stringify(q)).toBe(400);
      expect(res.body.details[0].path).toEqual(["ledgerId"]);
      expect(res.body.details[0].message).toContain("'all'");
    }
  });

  it("keeps the department filter working inside the all scope", async () => {
    const res = await today({ ledgerId: "all", date: QDATE, department: "Pathology" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  it("refuses an unauthenticated and an unpermitted caller on both doors", async () => {
    const anonToday = await request(app).get(TODAY_PATH).query({ ledgerId: "all", date: QDATE });
    const anonBooks = await request(app).get(BOOKS_PATH);
    expect(anonToday.status).toBe(401);
    expect(anonBooks.status).toBe(401);

    const blindToday = await today({ ledgerId: "all", date: QDATE }, blindToken);
    const blindBooks = await request(app).get(BOOKS_PATH).set("Authorization", `Bearer ${blindToken}`);
    expect(blindToday.status).toBe(403);
    expect(blindBooks.status).toBe(403);
  });
});

SUITE("GET /api/test-tokens/books — the Queue picker", () => {
  it("lists identity only — no money, no patient — for every book", async () => {
    const res = await request(app).get(BOOKS_PATH).set("Authorization", `Bearer ${queueToken}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);

    const a = res.body.find((b: { name: string }) => b.name === NAME_A);
    const b = res.body.find((x: { name: string }) => x.name === NAME_B);
    expect(a).toBeTruthy();
    expect(b).toBeTruthy();
    expect(a.isWalkIn).toBe(false);
    expect(Number(a.id)).toBe(bookA);

    // /api/ledgers answers with per-book revenue and counts, and sits behind the
    // `/accounting` permission; this route is the one a queue operator can call,
    // so it must stay identity-only.
    const json = JSON.stringify(res.body);
    for (const r of res.body) expect(Object.keys(r).sort()).toEqual(["id", "isWalkIn", "name"]);
    expect(json).not.toMatch(/patient/i);
    expect(json).not.toMatch(/amount|revenue|paid|billNumber/i);
  });
});
