import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// The walk-in BOOK only exists if two things hold at once: a referral-less desk
// case is stamped with it, and a restart does not retroactively move older cases
// into it. Both halves live in files a unit test cannot execute — the stamping
// decision is one line deep inside POST /api/orders, and the moving is four UPDATEs
// inside the SQL string that runStartupMigrations() sends on every care-api boot.
//
// WHY A SOURCE PIN AND NOT ONLY A REQUEST TEST. The boot SQL runs in src/index.ts,
// which calls app.listen() at module scope, so the request harness
// (testSupport/apiTestApp.ts) mounts routes/index.ts and never imports it: no test
// in this repo boots that function, and a migrated scratch database is silent about
// a statement that stopped existing. The runtime half — which book an order lands in
// — IS executable, so it is proven in routes/walkInBook.request.test.ts and is
// deliberately not re-asserted here.
//
// WHAT WENT WRONG BEFORE 2026-12-01. The boot block rewrote history: every bill,
// order, patient and appointment sitting in book 1 whose order had no referring
// doctor was moved into whatever book carried is_walk_in. Because
// runStartupMigrations holds an advisory lock and runs on EVERY start, that rewrite
// re-ran on every restart and every deploy. So the new Walk-in book could never be
// empty (its opening balance was other people's history, moved without an audit row),
// and a book flagged by mistake relocated accounting rows the moment the API came
// back up. The owner's ruling was that the split starts now: rows already booked stay
// where they are, and only newly created work separates.
//
// THE FOUR WAYS THIS RULE CAN quietly BREAK THAT ARE WORTH PINNING.
//   1. Someone re-adds the backfill "to make walk-in reports complete back in time".
//      It reads as a harmless idempotent UPDATE — moved rows drop out of the WHERE —
//      which is exactly how it survived as boot SQL for months.
//   2. Someone removes the backfill but takes the auto-detect with it. Then a book
//      named "Walk-in" is never flagged, getWalkInLedgerId() falls back to 1, and
//      every referral-less case is silently booked to the doctors' book again while
//      the portal still shows a Walk-in book with nothing in it.
//   3. Someone re-adds the walk-in word to book 1's seed name. The old literal was
//      'Default / Walk-in': auto-detect excludes is_default = true, so the name never
//      actually flagged book 1, but it promised a role the row could not hold, and a
//      future edit that drops the is_default guard would flag the catch-all book and
//      route every walk-in bill into the doctors' book.
//   4. Someone restores `?? 1` in orders.ts. That was the original bug: the flag
//      existed, the portal let you set it, and nothing consumed it for new work, so
//      the book stayed empty forever.

const here = dirname(fileURLToPath(import.meta.url));
const indexSrc = readFileSync(join(here, "../index.ts"), "utf8");
const ledgersSrc = readFileSync(join(here, "../routes/ledgers.ts"), "utf8");
const ordersSrc = readFileSync(join(here, "../routes/orders.ts"), "utf8");
const appointmentsSrc = readFileSync(join(here, "../routes/appointments.ts"), "utf8");

/** The walk-in section of the boot SQL, between its two named neighbours. */
function bootWalkInSql(): string {
  const start = indexSrc.indexOf("── Walk-in ledger designation");
  const end = indexSrc.indexOf("── Enterprise Radiology Phase 1");
  expect(start, "boot SQL still has the walk-in designation section").toBeGreaterThan(-1);
  expect(end, "boot SQL still ends the walk-in section at the radiology heading").toBeGreaterThan(start);
  return indexSrc.slice(start, end);
}

describe("boot SQL: the walk-in book is designated, never backfilled", () => {
  test("no statement moves historical rows into the walk-in book", () => {
    const sql = bootWalkInSql();
    // Not one ledger_id write survives in the whole section. This is the tightest
    // form of the rule: any backfill of any table has to set a ledger_id.
    expect(sql).not.toMatch(/ledger_id/i);
    expect(sql).not.toMatch(/SET\s+ledger_id/i);
    for (const table of ["bills", "orders", "patients", "appointments"]) {
      expect(sql, `boot SQL must not UPDATE ${table} at all`).not.toMatch(
        new RegExp(`UPDATE\\s+${table}\\b`, "i"),
      );
    }
    // The DO block that guarded orders.appointment_id existed only for the
    // appointment backfill; a surviving $$ would mean that backfill came back.
    expect(sql).not.toContain("$$");
  });

  test("the column and the name auto-detect stay, or the flag can never be set", () => {
    const sql = bootWalkInSql();
    expect(sql).toContain("ALTER TABLE ledgers ADD COLUMN IF NOT EXISTS is_walk_in");
    expect(sql).toMatch(/LOWER\(name\) LIKE '%walk%'/);
    expect(sql).toMatch(/is_default = false/);
    expect(sql).toMatch(/NOT EXISTS \(SELECT 1 FROM ledgers WHERE is_walk_in = true\)/);
  });

  test("a restart cannot claim it backfilled: the ruling is stated where it can be read", () => {
    expect(bootWalkInSql()).toMatch(/No historical rewrite follows/);
  });
});

describe("book 1 is the doctors-without-a-book catch-all, not a walk-in", () => {
  test("the boot seed names it for what it actually holds", () => {
    expect(ledgersSrc).toContain("VALUES (1, 'Doctors (No Separate Book)', true, NOW())");
    // 'Default / Walk-in' promised the walk-in role to a row the auto-detect
    // excludes, so the word must not return to the seed.
    expect(ledgersSrc).not.toMatch(/VALUES \(1,[^\n]*walk/i);
    expect(ledgersSrc).not.toContain("'Default / Walk-in'");
    // It stays the default book, which is what keeps legacy NULL rows inside it.
    expect(ledgersSrc).toMatch(/VALUES \(1,[^\n]*, true, NOW\(\)\)/);
  });

  test("the seed name cannot be picked up by the auto-detect pattern", () => {
    const seedName = /VALUES \(1, '([^']+)'/.exec(ledgersSrc)?.[1] ?? "";
    expect(seedName).not.toBe("");
    expect(seedName.toLowerCase()).not.toContain("walk");
    expect(seedName.toLowerCase()).not.toContain("self referral");
  });

  test("with nothing designated, the resolver still answers 1, so an untouched install is unchanged", () => {
    expect(ledgersSrc).toMatch(/return wl\?\.id \?\? 1/);
  });
});

describe("POST /api/orders consults the designated book", () => {
  test("the referral-less fallback is the walk-in book, not a hardcoded 1", () => {
    expect(ordersSrc).toMatch(
      /resolvedDoctor\?\.ledgerId \?\?\s*\(await getWalkInLedgerId\(\)\)/,
    );
    expect(ordersSrc).not.toMatch(/resolvedDoctor\?\.ledgerId \?\? 1/);
    expect(ordersSrc).toContain('import { getWalkInLedgerId } from "./ledgers"');
  });
});

// The appointment picker's "None" option (Appointments.tsx:425) makes a doctor-less
// booking a supported path, and orders/bills for that same case now land in the
// Walk-in book — so the route must agree, or the book shows walk-in bills with a
// zero appointment count. Asserted as one line because the chain above it (doctor →
// patient → default) is older behaviour the gate must not disturb: a book-less
// doctor's referred booking belongs to book 1, which is what book 1 is named for.
describe("POST /api/appointments consults the designated book", () => {
  test("only a booking with no doctor at all is diverted", () => {
    expect(appointmentsSrc).toMatch(
      /if \(!doctorId && ledgerId === 1\) ledgerId = await getWalkInLedgerId\(\);/,
    );
    expect(appointmentsSrc).toContain('import { getWalkInLedgerId } from "./ledgers"');
  });
});
