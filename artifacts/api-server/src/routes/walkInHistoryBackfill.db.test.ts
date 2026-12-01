/**
 * Behavioural proof for migrations/zzzzzzzzzzzzzzzzzzzzzzzzzzzzz_walk_in_history_backfill.sql
 * and its manual-only undo.
 *
 * Why this executes the SQL instead of reading it: the file's whole job is to
 * decide, per row, whether a desk case belongs to the Walk-in book, and that
 * decision lives in four predicates that interact (no referring doctor, book 1,
 * no named Form F referrer, no token already filed in a third book) plus a fifth
 * rule about the patient's own label. A source-text grep passes on all five while
 * the joins answer in the wrong order. So every case below inserts real rows,
 * runs the real file, and reads back the ledger_id Postgres stored.
 *
 * The undo is proven the same way, by executing
 * migrations/manual-only/undo_walk_in_history_backfill.sql rather than restating
 * it: the reversal has three arms with different evidence (the bill_audits row the
 * forward file wrote, and a timestamp test for the orders that have no bill to
 * audit), and the thing worth pinning is that the round trip lands every moved row
 * back where it started while leaving a native walk-in case alone.
 *
 * Every case runs inside one transaction that is rolled back, so the shared suite
 * database keeps its seeded ledgers, its bill numbers and its row counts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../../..");
const MIGRATION_NAME = "zzzzzzzzzzzzzzzzzzzzzzzzzzzzz_walk_in_history_backfill.sql";
// This checkout runs with core.autocrlf=true and .gitattributes pins eol=lf only for
// .mjs/.cjs/.sh, so a Windows clone reads these two files with CRLF. Postgres would
// not care, but the undo is split on a line-anchored marker and the mutation harness
// anchors on multi-line SQL, so normalise once at the read.
const readSql = (path: string) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");
const migrationSql = () => readSql(join(ROOT, "migrations", MIGRATION_NAME));
const undoSql = () => {
  const raw = readSql(join(ROOT, "migrations/manual-only", "undo_walk_in_history_backfill.sql"));
  const body = raw.split(/\nBEGIN;\n/)[1];
  if (!body) throw new Error("the undo file lost its BEGIN; marker");
  // STEP 2 ends in a SELECT, and the trailing COMMIT/ROLLBACK are comments the
  // operator reads. The test keeps the transaction itself.
  return body.replace(/^\s*--\s*(COMMIT|ROLLBACK);.*$/gim, "");
};

const REASON = "Backfill: desk history moved to the Walk-in book (2026-12)";
const MARKER = `vt${Math.random().toString(36).slice(2, 8)}`;

type Ids = {
  walkIn: number;
  doctor: number;
  a: number; aOrder: number; aBill: number;
  b: number; bOrder: number; bBill: number;
  c: number; cOrder: number; cBill: number;
  d: number; dOrder: number; dBill: number;
  e: number; eOrder: number;
  f: number; fOrder: number; fBill: number; fDocBill: number;
  g: number; gOrder: number; gBill: number; g2Order: number; g2Bill: number;
  h: number; hOrder: number; hBill: number;
  i: number; iOrder: number; iBill: number;
  k: number; kOrder: number; kBill: number;
  l: number; lOrder: number; lBill: number; lDocOrder: number;
};

/**
 * The nine cases the migration has to tell apart, plus a native walk-in row.
 * Bill numbers are marker-scoped so they cannot collide with anything a sibling
 * suite file has committed.
 */
async function seed(c: Client): Promise<Ids> {
  await c.query(
    "INSERT INTO ledgers (id, name, is_default, is_walk_in) VALUES (1, $1, true, false) ON CONFLICT (id) DO NOTHING",
    [`VITEST ${MARKER} Default Register`],
  );
  // Determinism: the destination is whatever the flag says, so this file must be
  // the only flagged book while it runs. Uncommitted, so no other session sees it.
  await c.query("UPDATE ledgers SET is_walk_in = false WHERE is_walk_in AND id <> 1");
  const book = await c.query(
    "INSERT INTO ledgers (name, is_default, is_walk_in) VALUES ($1, false, true) RETURNING id",
    [`VITEST ${MARKER} Walk-In`],
  );
  const walkIn = Number(book.rows[0].id);
  const dr = await c.query("INSERT INTO doctors (name, specialization) VALUES ($1, 'Radiology') RETURNING id", [`DR SYNTH ${MARKER}`]);
  const doctor = Number(dr.rows[0].id);

  let n = 0;
  const patient = async (tag: string, ledger: number | null) => {
    n += 1;
    const r = await c.query(
      "INSERT INTO patients (patient_id, first_name, last_name, date_of_birth, gender, phone, ledger_id) VALUES ($1,$2,$3,'1990-01-01','female','9000000000',$4) RETURNING id",
      [`${MARKER}-${tag}`, "Vitest", tag, ledger],
    );
    return Number(r.rows[0].id);
  };
  const order = async (patientId: number, ledger: number, doctorId: number | null, tag: string, ageDays = 0) => {
    const r = await c.query(
      "INSERT INTO orders (order_number, patient_id, ledger_id, doctor_id, status, total_amount, created_at) VALUES ($1,$2,$3,$4,'completed',1000, now() - ($5 || ' days')::interval) RETURNING id",
      [`${MARKER}-O-${tag}`, patientId, ledger, doctorId, String(ageDays)],
    );
    return Number(r.rows[0].id);
  };
  const bill = async (orderId: number, patientId: number, ledger: number, tag: string) => {
    const r = await c.query(
      "INSERT INTO bills (bill_number, order_id, patient_id, ledger_id, total_amount, paid_amount, balance_amount, original_total, status) VALUES ($1,$2,$3,$4,1000,1000,0,1000,'paid') RETURNING id",
      [`${MARKER}-B-${tag}`, orderId, patientId, ledger],
    );
    return Number(r.rows[0].id);
  };
  const testToken = async (orderId: number, billId: number | null, patientId: number, ledger: number, seq: number) => {
    await c.query(
      "INSERT INTO test_tokens (order_id, bill_id, patient_id, ledger_id, token_no, token_date) VALUES ($1,$2,$3,$4,$5,'2026-10-01')",
      [orderId, billId, patientId, ledger, seq + (Number(MARKER.replace(/\D/g, "")) % 1000) * 1000],
    );
  };

  // A plain desk case: no Form F at all. Everything moves.
  const a = await patient("A", 1); const aOrder = await order(a, 1, null, "A"); const aBill = await bill(aOrder, a, 1, "A");
  await testToken(aOrder, aBill, a, 1, 101);
  await c.query("INSERT INTO tokens (bill_id, patient_id, ledger_id, token_no, token_date) VALUES ($1,$2,1,4242,'2026-10-01')", [aBill, a]);

  // B Form F says exactly 'Self'. 'Self' IS a walk-in, so it moves.
  const b = await patient("B", 1); const bOrder = await order(b, 1, null, "B"); const bBill = await bill(bOrder, b, 1, "B");
  await c.query("INSERT INTO form_f_records (patient_id, bill_id, referred_by) VALUES ($1,$2,'Self')", [b, bBill]);
  await testToken(bOrder, bBill, b, 1, 102);

  // C Form F names a real referrer. Referred, not walked in: stays.
  const cc = await patient("C", 1); const cOrder = await order(cc, 1, null, "C"); const cBill = await bill(cOrder, cc, 1, "C");
  await c.query("INSERT INTO form_f_records (patient_id, bill_id, referred_by) VALUES ($1,$2,'Doctor: DR SYNTH NAME MBBS')", [cc, cBill]);

  // D its own test token already sits in a third book, contradicting 'no referrer'.
  const d = await patient("D", 1); const dOrder = await order(d, 1, null, "D"); const dBill = await bill(dOrder, d, 1, "D");
  await testToken(dOrder, dBill, d, 3, 104);

  // E an unbilled desk order, old and abandoned like the four on production. It
  //   moves, and it can leave no audit row, because there is no bill to audit.
  const e = await patient("E", 1); const eOrder = await order(e, 1, null, "E", 30);
  await testToken(eOrder, null, e, 1, 105);

  // F a desk case belonging to a patient who ALSO has a doctor-attributed bill.
  //   The case moves; the label stays where the doctor's money is.
  const f = await patient("F", 1); const fOrder = await order(f, 1, null, "F"); const fBill = await bill(fOrder, f, 1, "F");
  const fDocOrder = await order(f, 1, doctor, "FDOC"); const fDocBill = await bill(fDocOrder, f, 1, "FDOC");

  // G every bill of this patient is in the moved set, so the label follows.
  const g = await patient("G", 1); const gOrder = await order(g, 1, null, "G"); const gBill = await bill(gOrder, g, 1, "G");
  const g2Order = await order(g, 1, null, "G2"); const g2Bill = await bill(g2Order, g, 1, "G2");

  // H an order WITH a referring doctor. Never touched.
  const h = await patient("H", 1); const hOrder = await order(h, 1, doctor, "H"); const hBill = await bill(hOrder, h, 1, "H");

  // I a case already inside the walk-in book, billed there after the flag. Untouched.
  const i = await patient("I", null); const iOrder = await order(i, walkIn, null, "I"); const iBill = await bill(iOrder, i, walkIn, "I");
  await testToken(iOrder, iBill, i, walkIn, 109);

  // K a book-1 desk order whose bill was ALREADY filed in a third book. The order
  //   is desk work and moves; the bill belongs to that other register and must not
  //   be re-filed just because its order did.
  const k = await patient("K", 1); const kOrder = await order(k, 1, null, "K"); const kBill = await bill(kOrder, k, 3, "K");

  // L a desk case whose patient ALSO has an unbilled doctor-attributed order. Only
  //   the "no doctor-attributed order" rule keeps this label in book 1: there is no
  //   left-behind book-1 bill to stop it.
  const l = await patient("L", 1); const lOrder = await order(l, 1, null, "L"); const lBill = await bill(lOrder, l, 1, "L");
  const lDocOrder = await order(l, 1, doctor, "LDOC");

  return { walkIn, doctor, a, aOrder, aBill, b, bOrder, bBill, c: cc, cOrder, cBill, d, dOrder, dBill, e, eOrder, f, fOrder, fBill, fDocBill, g, gOrder, gBill, g2Order, g2Bill, h, hOrder, hBill, i, iOrder, iBill, k, kOrder, kBill, l, lOrder, lBill, lDocOrder };
}

async function ledgerOf(c: Client, table: "orders" | "bills" | "patients" | "test_tokens" | "tokens", id: number) {
  const r = await c.query(`SELECT ledger_id FROM ${table} WHERE id = $1`, [id]);
  if (!r.rows.length) throw new Error(`${table} row ${id} is gone - the fixture did not insert it`);
  return r.rows[0].ledger_id as number | null;
}

const summaryOf = (text: string) =>
  Object.fromEntries([...text.matchAll(/(\w+)=(-?\d+)/g)].map((m) => [m[1], Number(m[2])]));

/**
 * ARM 3 of the undo keys on the forward file's applied_at, so a case that exercises
 * it has to own that row. CI builds its database by applying migrations/*.sql, which
 * means a committed row for this very file can already be there, stamped with the
 * build instant rather than one this fixture can reason about. Take it over inside the
 * case's own transaction, and pass null to remove it entirely (the case that proves
 * what the undo does when the evidence is missing). The rollback restores the original.
 */
async function stampAppliedAt(c: Client, appliedAt: string | null) {
  await c.query(
    "CREATE TABLE IF NOT EXISTS public.schema_migrations_log (id SERIAL PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'drizzle', applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), sha256 TEXT NOT NULL, UNIQUE (name, kind))",
  );
  await c.query("DELETE FROM schema_migrations_log WHERE name = $1", [MIGRATION_NAME]);
  if (appliedAt === null) return;
  await c.query(
    `INSERT INTO schema_migrations_log (name, kind, sha256, applied_at) VALUES ($1, 'feature', 'test', ${appliedAt})`,
    [MIGRATION_NAME],
  );
}

describe.skipIf(!DATABASE_URL)("the walk-in history backfill files the desk ledger it claims", () => {
  let c: Client;
  beforeAll(async () => {
    c = new Client({ connectionString: DATABASE_URL });
    await c.connect();
  });
  afterAll(async () => {
    await c.end();
  });

  /** One case, one transaction, always rolled back. */
  async function inTx(run: () => Promise<void>) {
    await c.query("BEGIN");
    try {
      await run();
    } finally {
      await c.query("ROLLBACK");
    }
  }

  it("moves an order, its bill, its tokens and its test tokens together", async () => {
    await inTx(async () => {
      const ids = await seed(c);
      await c.query(migrationSql());
      expect(await ledgerOf(c, "orders", ids.aOrder)).toBe(ids.walkIn);
      expect(await ledgerOf(c, "bills", ids.aBill)).toBe(ids.walkIn);
      expect(await ledgerOf(c, "tokens", (await c.query("SELECT id FROM tokens WHERE bill_id = $1", [ids.aBill])).rows[0].id)).toBe(ids.walkIn);
      expect(await ledgerOf(c, "test_tokens", (await c.query("SELECT id FROM test_tokens WHERE order_id = $1", [ids.aOrder])).rows[0].id)).toBe(ids.walkIn);
      expect(await ledgerOf(c, "orders", ids.gOrder)).toBe(ids.walkIn);
      // the patient whose every case moved
      expect(await ledgerOf(c, "patients", ids.g)).toBe(ids.walkIn);
    });
  });

  it("keeps a Form F that names a referrer, and moves one that says Self", async () => {
    await inTx(async () => {
      const ids = await seed(c);
      await c.query(migrationSql());
      expect(await ledgerOf(c, "bills", ids.bBill), "'Self' is a walk-in").toBe(ids.walkIn);
      expect(await ledgerOf(c, "orders", ids.cOrder), "a named referrer is not").toBe(1);
      expect(await ledgerOf(c, "bills", ids.cBill)).toBe(1);
    });
  });

  it("leaves a case whose own test token is already filed in a third book", async () => {
    await inTx(async () => {
      const ids = await seed(c);
      await c.query(migrationSql());
      expect(await ledgerOf(c, "bills", ids.dBill)).toBe(1);
      expect(await ledgerOf(c, "orders", ids.dOrder)).toBe(1);
    });
  });

  it("moves an unbilled desk order without inventing a bill or an audit row", async () => {
    await inTx(async () => {
      const ids = await seed(c);
      await c.query(migrationSql());
      expect(await ledgerOf(c, "orders", ids.eOrder)).toBe(ids.walkIn);
      const created = await c.query("SELECT count(*) n FROM bills WHERE order_id = $1", [ids.eOrder]);
      expect(Number(created.rows[0].n), "the backfill must not bill a case").toBe(0);
      const audited = await c.query(
        "SELECT count(*) n FROM bill_audits WHERE change_type = 'ledger_moved' AND bill_id IN (SELECT id FROM bills WHERE order_id = $1)",
        [ids.eOrder],
      );
      expect(Number(audited.rows[0].n)).toBe(0);
    });
  });

  it("leaves a patient label with the doctor's money, and moves a doctor-attributed case", async () => {
    await inTx(async () => {
      const ids = await seed(c);
      await c.query(migrationSql());
      expect(await ledgerOf(c, "bills", ids.fBill), "the desk case still moves").toBe(ids.walkIn);
      expect(await ledgerOf(c, "patients", ids.f), "the label stays with the bill that did not move").toBe(1);
      expect(await ledgerOf(c, "bills", ids.fDocBill)).toBe(1);
      expect(await ledgerOf(c, "orders", ids.hOrder), "a referred case is untouched").toBe(1);
      expect(await ledgerOf(c, "bills", ids.hBill)).toBe(1);
    });
  });

  it("does not relabel a patient who arrived after the flag, and does not touch their case", async () => {
    await inTx(async () => {
      const ids = await seed(c);
      await c.query(migrationSql());
      expect(await ledgerOf(c, "bills", ids.iBill)).toBe(ids.walkIn);
      expect(await ledgerOf(c, "patients", ids.i)).toBeNull();
    });
  });

  it("writes exactly one audit row per moved bill, naming the mover and both books", async () => {
    await inTx(async () => {
      const ids = await seed(c);
      const res = await c.query(migrationSql());
      const rep = summaryOf(String(Object.values(res.rows[0])[0]));
      expect(rep.bills).toBeGreaterThan(0);
      const aud = await c.query(
        "SELECT edited_by, old_value, new_value FROM bill_audits WHERE change_type = 'ledger_moved' AND reason = $1",
        [REASON],
      );
      expect(aud.rows.length, "one row per moved bill").toBe(rep.bills);
      expect(aud.rows.every((r) => r.edited_by === "system-backfill"), "the mover is named").toBe(true);
      // The book names come from ledgers, so a reviewer can read the trail without
      // resolving ids.
      expect(new Set(aud.rows.map((r) => r.new_value)).size, "every row names the same destination").toBe(1);
      expect(aud.rows[0].new_value).toBe(`VITEST ${MARKER} Walk-In`);
      const excluded = await c.query("SELECT 1 FROM bill_audits WHERE bill_id = $1", [ids.cBill]);
      expect(excluded.rows.length, "a bill that stayed gets no row").toBe(0);
    });
  });

  it("is inert on a re-run, with no book flagged, and when book 1 itself is flagged", async () => {
    await inTx(async () => {
      const ids = await seed(c);
      const firstRun = await c.query(migrationSql());
      const movedBills = summaryOf(String(Object.values(firstRun.rows[0])[0])).bills;
      expect(movedBills).toBeGreaterThan(0);
      // Read the settled state, which is what a replay must not change.
      const first = await ledgerOf(c, "bills", ids.aBill);
      expect(first).toBe(ids.walkIn);

      const again = await c.query(migrationSql());
      expect(summaryOf(String(Object.values(again.rows[0])[0])).bills, "a replayed deploy moves nothing").toBe(0);
      const audits = await c.query("SELECT count(*) n FROM bill_audits WHERE change_type = 'ledger_moved' AND reason = $1", [REASON]);
      expect(Number(audits.rows[0].n), "and adds no second audit row").toBe(movedBills);
      expect(await ledgerOf(c, "bills", ids.aBill)).toBe(first);

      await c.query("UPDATE ledgers SET is_walk_in = false WHERE id = $1", [ids.walkIn]);
      const unflagged = await c.query(migrationSql());
      expect(summaryOf(String(Object.values(unflagged.rows[0])[0])).orders).toBe(0);

      await c.query("UPDATE ledgers SET is_walk_in = true WHERE id = 1");
      const selfFlagged = await c.query(migrationSql());
      expect(summaryOf(String(Object.values(selfFlagged.rows[0])[0])).orders, "flagging the default book is not a move").toBe(0);
    });
  });

  it("refuses a bill-number clash and leaves nothing half-moved", async () => {
    // This case drives an aborted transaction, so it owns its BEGIN/ROLLBACK
    // instead of using inTx.
    await c.query("BEGIN");
    try {
      const ids = await seed(c);
      const aNumber = (await c.query("SELECT bill_number FROM bills WHERE id = $1", [ids.aBill])).rows[0].bill_number as string;
      // A walk-in case billed in the destination book AFTER the flag, whose printed
      // number happens to be the one book 1 issued for A. Inserting it is legal -
      // it is the backfill's UPDATE that collides.
      const pat = await c.query(
        "INSERT INTO patients (patient_id, first_name, last_name, date_of_birth, gender, phone, ledger_id) VALUES ($1,'Vitest','Clash','1990-01-01','female','9000000007',$2) RETURNING id",
        [`${MARKER}-CLASH`, ids.walkIn],
      );
      const ord = await c.query(
        "INSERT INTO orders (order_number, patient_id, ledger_id, status, total_amount) VALUES ($1,$2,$3,'completed',500) RETURNING id",
        [`${MARKER}-O-CLASH`, pat.rows[0].id, ids.walkIn],
      );
      await c.query(
        "INSERT INTO bills (bill_number, order_id, patient_id, ledger_id, total_amount, paid_amount, balance_amount, original_total, status) VALUES ($1,$2,$3,$4,500,500,0,500,'paid')",
        [aNumber, ord.rows[0].id, pat.rows[0].id, ids.walkIn],
      );

      let raised: unknown = null;
      try {
        await c.query(migrationSql());
      } catch (e) {
        raised = e;
      }
      const err = raised as { code?: string } | null;
      expect(err, "a clash has to be a loud failure, not a silent skip").toBeTruthy();
      expect(err?.code, "and the failure is the uniqueness violation itself").toBe("23505");
    } finally {
      await c.query("ROLLBACK");
    }
    // Nothing the transaction held was committed: the file's own rows and the
    // fixture's are both absent, so no bill can have moved without its audit row.
    const survivors = await c.query("SELECT count(*) n FROM orders WHERE order_number LIKE $1", [`${MARKER}-%`]);
    expect(Number(survivors.rows[0].n), "the whole file is one transaction").toBe(0);
    const audits = await c.query("SELECT count(*) n FROM bill_audits WHERE reason = $1", [REASON]);
    expect(Number(audits.rows[0].n)).toBe(0);
  });

  it("does not re-file a bill that already lives in another book, and keeps a label an unbilled doctor's order still owns", async () => {
    await inTx(async () => {
      const ids = await seed(c);
      await c.query(migrationSql());
      // K: the desk order is walk-in work, but the voucher was issued by book 3.
      expect(await ledgerOf(c, "orders", ids.kOrder)).toBe(ids.walkIn);
      expect(await ledgerOf(c, "bills", ids.kBill), "a bill is moved from book 1 only").toBe(3);
      const kAudit = await c.query("SELECT 1 FROM bill_audits WHERE bill_id = $1", [ids.kBill]);
      expect(kAudit.rows.length, "so it carries no backfill audit row").toBe(0);
      // L: the patient's only other case is a doctor's order nobody billed yet, so
      //    the left-behind-bill rule cannot be what protects this label.
      expect(await ledgerOf(c, "bills", ids.lBill)).toBe(ids.walkIn);
      expect(await ledgerOf(c, "orders", ids.lDocOrder), "the doctor's own order is untouched").toBe(1);
      expect(await ledgerOf(c, "patients", ids.l), "the label stays with the doctor's case").toBe(1);
    });
  });

  it("returns every moved row to book 1, and leaves a native walk-in case alone", async () => {
    await inTx(async () => {
      const ids = await seed(c);
      const move = await c.query(migrationSql());
      const rep = summaryOf(String(Object.values(move.rows[0])[0]));
      expect(rep.orders).toBeGreaterThan(0);
      expect(rep.patients).toBeGreaterThan(0);

      // The stamp has to sit AFTER the history being undone: now() is transaction
      // stable, so a row written in this same transaction would tie every freshly
      // seeded created_at, and on production the migration transaction always runs
      // strictly later than the rows it moves. Case J below is dated a day further
      // out still, which is what ARM 3 must refuse.
      await stampAppliedAt(c, "now() + interval '1 hour'");

      // A native walk-in case created AFTER the migration: unbilled, doctor-less, in
      // the walk-in book. No arm may sweep it back.
      const jPat = await c.query(
        "INSERT INTO patients (patient_id, first_name, last_name, date_of_birth, gender, phone, ledger_id) VALUES ($1,'Vitest','Native','1990-01-01','female','9000000008',$2) RETURNING id",
        [`${MARKER}-J`, ids.walkIn],
      );
      const jOrder = await c.query(
        "INSERT INTO orders (order_number, patient_id, ledger_id, status, total_amount, created_at) VALUES ($1,$2,$3,'pending',700, now() + interval '1 day') RETURNING id",
        [`${MARKER}-O-J`, jPat.rows[0].id, ids.walkIn],
      );

      const undo = await c.query(undoSql());
      const out = String(Object.values(undo.rows[0])[0]);
      const u = summaryOf(out);

      expect(u.bills, out).toBe(rep.bills);
      expect(u.orders, "the undo reaches every moved order, including the unbilled one").toBe(rep.orders);
      expect(u.patients).toBe(rep.patients);
      expect(await ledgerOf(c, "bills", ids.aBill)).toBe(1);
      expect(await ledgerOf(c, "orders", ids.eOrder), "the unbilled order came home").toBe(1);
      expect(await ledgerOf(c, "orders", ids.kOrder), "the order whose voucher belongs to book 3 came home by ARM 3").toBe(1);
      expect(await ledgerOf(c, "bills", ids.kBill), "but its book-3 voucher is not ours to move").toBe(3);
      expect(await ledgerOf(c, "patients", ids.e), "and so did its patient").toBe(1);
      expect(await ledgerOf(c, "patients", ids.g)).toBe(1);
      expect(await ledgerOf(c, "patients", ids.f), "which was never moved, stays put").toBe(1);
      const stranded = await c.query(
        "SELECT count(*) n FROM test_tokens tt JOIN orders o ON o.id = tt.order_id WHERE o.ledger_id = 1 AND tt.ledger_id = $1",
        [ids.walkIn],
      );
      expect(Number(stranded.rows[0].n), "no per-test token left behind").toBe(0);
      const strandedTokens = await c.query("SELECT count(*) n FROM tokens WHERE ledger_id = $1", [ids.walkIn]);
      expect(Number(strandedTokens.rows[0].n), "no bill token left behind").toBe(0);

      expect(await ledgerOf(c, "orders", jOrder.rows[0].id), "a post-migration walk-in case stays filed").toBe(ids.walkIn);
      expect(await ledgerOf(c, "patients", jPat.rows[0].id), "and its patient keeps the label").toBe(ids.walkIn);
      expect(await ledgerOf(c, "bills", ids.iBill)).toBe(ids.walkIn);

      // The forward record survives its own reversal, and the reversal is recorded.
      const trail = await c.query(
        "SELECT count(*) n FROM bill_audits WHERE change_type = 'ledger_moved' AND reason = $1 AND edited_by = 'system-backfill'",
        [REASON],
      );
      expect(Number(trail.rows[0].n), "the forward audit rows are history, not a scratch pad").toBe(rep.audited);
      const rev = await c.query("SELECT count(*) n FROM bill_audits WHERE edited_by = 'system-backfill-undo'");
      expect(Number(rev.rows[0].n), "every reversed bill says so too").toBe(rep.bills);

      const again = await c.query(undoSql());
      const u2 = summaryOf(String(Object.values(again.rows[0])[0]));
      expect(u2, "a second undo run writes nothing").toMatchObject({ orders: 0, bills: 0, patients: 0, reaudited: 0 });
    });
  });

  it("reverses only what an audit row names when the migration's own log row is gone", async () => {
    await inTx(async () => {
      const ids = await seed(c);
      const move = await c.query(migrationSql());
      const rep = summaryOf(String(Object.values(move.rows[0])[0]));
      // No applied_at to anchor ARM 3 on: a hand-applied forward file, or a pruned
      // log. The undo must fall back to its documented evidence and stop, rather than
      // guess a cut-off date and sweep native walk-in work back into book 1.
      await stampAppliedAt(c, null);

      const undo = await c.query(undoSql());
      const u = summaryOf(String(Object.values(undo.rows[0])[0]));

      expect(u.bills, "the billed half still reverses, because the audit row names it").toBe(rep.bills);
      expect(await ledgerOf(c, "bills", ids.aBill)).toBe(1);
      expect(await ledgerOf(c, "patients", ids.g), "and a label whose every bill came home follows").toBe(1);
      expect(u.orders, "but the audit-trail-blind orders are refused").toBeLessThan(rep.orders);
      expect(await ledgerOf(c, "orders", ids.eOrder), "so the unbilled desk order stays put").toBe(ids.walkIn);
      expect(await ledgerOf(c, "orders", ids.kOrder), "and so does the one billed by another register").toBe(ids.walkIn);
      expect(await ledgerOf(c, "patients", ids.e), "stays filed with the order the undo could not name").toBe(ids.walkIn);
    });
  });
});
