-- zzzzzzzzzzzzzzzzzzzzzzzzzzzzz_walk_in_history_backfill.sql
--
-- Move the desk (walk-in) history out of the default book into the Walk-in book.
-- Run ONCE, by hand-supplied decision, with an audit row on every bill it moves.
--
-- WHY THIS EXISTS. POST /api/orders now stamps a doctor-less case into whatever
-- book carries ledgers.is_walk_in (artifacts/api-server/src/routes/orders.ts,
-- resolver getWalkInLedgerId() in routes/ledgers.ts). That is the fix from PR
-- #1542, and it only affects new work. Everything filed before it is still in
-- book 1, which since that PR is named "Doctors No Books" and is meant to hold
-- referred cases only. So the WALK-IN register reads as though the clinic saw
-- its first walk-in patient in December 2026. This file moves the past so it
-- matches the present.
--
-- WHY A MIGRATION AND NOT A RESTART HOOK. The same rewrite used to live inside
-- runStartupMigrations(), which runs on EVERY care-api start, so an operator
-- unflagging a book and rebooting silently re-filed months of accounting under
-- a different register. A migration runs exactly once per database, is recorded
-- in schema_migrations_log against its sha256, and applies inside the single
-- transaction docker/db-patch-entrypoint.sh builds around each file. If any
-- statement here fails, nothing at all from this file is committed.
--
-- WHAT MOVES. Every row that carries a book label and belongs to a case with no
-- referring doctor: orders, bills, the per-test tokens and the bill tokens. The
-- money follows the bill, so payments, vouchers, reports and samples need no
-- change at all - none of them carries a book column.
--
--   Measured on production 2026-12-01T16:50Z, with this file's own predicate:
--   2,104 orders, 2,100 bills (INR 59,06,680.10 billed, INR 55,93,839.00
--   collected), 2,452 test_tokens, 358 tokens, and 1,966 patient labels. The 4
--   orders with no bill are listed under WHAT THE AUDIT TRAIL CANNOT SEE below.
--
-- WHAT DOES NOT MOVE.
--   * A case whose Form F names a real referrer. referred_by stores either the
--     literal "Self" or "Doctor: <name>"; "Self" IS a walk-in and moves, a named
--     referrer stays in the book that billed it. Measured on production: 9 orders,
--     INR 16,000.00 of bills.
--   * A case whose own test tokens are already filed in some third doctor's book,
--     which contradicts "no referrer". Measured: 3 orders, INR 21,500.00 of bills.
--   * A patient who also has a doctor-attributed order, or a book-1 bill that is
--     not part of this move. Their label stays where their remaining money is.
--   * appointments: orders.appointment_id does not exist on this database, so an
--     appointment cannot be attributed to a case at all.
--
-- WHAT THE AUDIT TRAIL CANNOT SEE. bill_audits is keyed to a bill, so a moved order
-- gets no audit row unless one of its own bills was filed in book 1. Production
-- carries exactly 4 such orders: ids 678, 1201, 1202 and 13228, all status 'pending',
-- created 2026-08-01 to 2026-10-22, none billed in four months. (A fifth shape exists
-- in principle - a desk order whose voucher another register issued, so its bill is
-- not in the moved set either - and measured 0 on production.) They move anyway - the
-- live path stamps a bill from the order's own book, so leaving a desk order in book 1
-- means it keeps billing into a doctor's register, which is the defect this file exists
-- to close. The undo reaches them by an arm of its own, keyed on time rather than on an
-- audit row.
--
--   Their three patients do NOT all follow, and that is deliberate: only patient
--   2242 is relabelled, because it also has a billed book-1 case. Patients 3055
--   and 18461 carry no book label at all (ledger_id IS NULL), and this file moves
--   labels only from 1, never from NULL, because the live rule adopts an unlabelled
--   patient at bill time (bills.ts:1033-1041). So they stay NULL until that case is
--   billed, and then land in the Walk-in book on the same path a new walk-in
--   patient takes. This is the 383-patient NULL cohort, left alone on purpose.
--
-- WHAT IT NEVER DOES. It is not destructive: no row is removed, no column and no
-- constraint is touched, and every moved row keeps its printed bill number.
-- Uniqueness is (ledger_id, bill_number), so a number that book 1 issued stays
-- valid inside the Walk-in book. Measured against production on 2026-12-01: the
-- destination book had issued one bill, and zero numbers clash with the moved
-- set. If a clash existed at apply time the bills statement would raise a
-- duplicate-key error and the whole file would roll back - which is the intended
-- behaviour, because a half-moved register is worse than none.
--
-- HOW IT IS UNDONE. migrations/manual-only/undo_walk_in_history_backfill.sql,
-- which is never auto-applied. It is anchored on the audit rows this file writes,
-- so the reversal is a join against a record rather than a guess about which rows
-- look old: measured on production, all 2,100 moved bills carry one and all 1,966
-- relabelled patients are reachable through at least one of them. The 4 orders
-- without a bill have no audit row to join on and are returned by their own arm,
-- keyed to this file's applied_at in schema_migrations_log.
--
-- The bill-number sequence of the destination book is untouched:
-- next_bill_number_seq() seeds a book's sequence only while it is fresh
-- (is_called = false), and the Walk-in book's is already called, so no number that
-- book 8 would otherwise have issued is consumed by this move.

-- The population is computed once, in "moved", and every statement below reads
-- that same snapshot, so the six writes cannot drift apart. With no book flagged
-- (a fresh install, the CI database, or an operator who never designated one)
-- "tgt" is empty, "moved" is empty, and the whole statement writes nothing.
WITH tgt AS (
  SELECT l.id, l.name
    FROM ledgers l
   WHERE l.is_walk_in = true
     AND l.id <> 1
   ORDER BY l.id
   LIMIT 1
),
moved AS (
  SELECT o.id, o.patient_id
    FROM orders o
   WHERE o.doctor_id IS NULL
     AND o.ledger_id = 1
     AND EXISTS (SELECT 1 FROM tgt)
     -- a Form F that names a referrer means the case was referred, not walked in
     AND NOT EXISTS (
           SELECT 1
             FROM form_f_records f
            WHERE f.patient_id = o.patient_id
              AND coalesce(trim(f.referred_by), '') <> ''
              AND lower(trim(f.referred_by)) <> 'self'
         )
     -- tokens filed in a third book contradict "no referrer"
     AND NOT EXISTS (
           SELECT 1
             FROM test_tokens tt
            WHERE tt.order_id = o.id
              AND tt.ledger_id IS NOT NULL
              AND tt.ledger_id <> 1
              AND tt.ledger_id <> (SELECT id FROM tgt)
         )
),
moved_bills AS (
  SELECT b.id
    FROM bills b
    JOIN moved m ON m.id = b.order_id
   WHERE b.ledger_id = 1
)
-- 1. The audit trail, written BEFORE anything moves, so the record exists for
--    every bill this file claims. Re-running adds no second row.
, audited AS (
  INSERT INTO bill_audits (bill_id, edited_by, reason, change_type, old_value, new_value)
  SELECT mb.id,
         'system-backfill',
         'Backfill: desk history moved to the Walk-in book (2026-12)',
         'ledger_moved',
         (SELECT name FROM ledgers WHERE id = 1),
         (SELECT name FROM tgt)
    FROM moved_bills mb
   WHERE NOT EXISTS (
           SELECT 1
             FROM bill_audits x
            WHERE x.bill_id = mb.id
              AND x.change_type = 'ledger_moved'
              AND x.reason = 'Backfill: desk history moved to the Walk-in book (2026-12)'
         )
  RETURNING bill_id
)
-- 2. Per-test tokens: these are the queue rows the book's own display reads.
, tests_moved AS (
  UPDATE test_tokens tt
     SET ledger_id = (SELECT id FROM tgt)
    FROM moved m
   WHERE tt.order_id = m.id
     AND tt.ledger_id = 1
  RETURNING tt.id
)
-- 3. Bill tokens, which are keyed to the bill rather than the order.
, bill_tokens_moved AS (
  UPDATE tokens t
     SET ledger_id = (SELECT id FROM tgt)
    FROM moved_bills mb
   WHERE t.bill_id = mb.id
     AND t.ledger_id = 1
  RETURNING t.id
)
-- 4. The patient's own book label, for the patients this move fully accounts
--    for: no doctor-attributed order anywhere, and no book-1 bill left behind.
, patients_moved AS (
  UPDATE patients p
     SET ledger_id = (SELECT id FROM tgt)
    FROM moved m
   WHERE p.id = m.patient_id
     AND p.ledger_id = 1
     AND NOT EXISTS (
           SELECT 1
             FROM orders o2
            WHERE o2.patient_id = p.id
              AND o2.doctor_id IS NOT NULL
         )
     AND NOT EXISTS (
           SELECT 1
             FROM bills b2
            WHERE b2.patient_id = p.id
              AND b2.ledger_id = 1
              AND b2.id NOT IN (SELECT id FROM moved_bills)
         )
  RETURNING p.id
)
-- 5. The bills themselves.
, bills_moved AS (
  UPDATE bills b
     SET ledger_id = (SELECT id FROM tgt)
    FROM moved_bills mb
   WHERE b.id = mb.id
  RETURNING b.id
)
-- 6. And last, the orders. The population above is already fixed, so moving the
--    anchor rows cannot change what any earlier statement saw.
, orders_moved AS (
  UPDATE orders o
     SET ledger_id = (SELECT id FROM tgt)
    FROM moved m
   WHERE o.id = m.id
  RETURNING o.id
)
SELECT 'walk_in_history_backfill orders=' || (SELECT count(*) FROM orders_moved)
    || ' bills=' || (SELECT count(*) FROM bills_moved)
    || ' test_tokens=' || (SELECT count(*) FROM tests_moved)
    || ' tokens=' || (SELECT count(*) FROM bill_tokens_moved)
    || ' patients=' || (SELECT count(*) FROM patients_moved)
    || ' audited=' || (SELECT count(*) FROM audited);
