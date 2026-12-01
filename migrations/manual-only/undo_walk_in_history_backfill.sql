-- =============================================================================
-- undo_walk_in_history_backfill.sql   (migrations/manual-only/)
-- =============================================================================
--
-- DO NOT EXECUTE AUTOMATICALLY. Files in migrations/manual-only/ are invisible to
-- care-db-patch-v2 by design - see README.md in this folder: a "do not run
-- automatically" header inside migrations/ is a comment, not a guard, which is why
-- this file is not there. Run it only when the owner asks for the walk-in history
-- refile to be reversed, and after a backup.
--
-- WHAT IT REVERSES
--   migrations/zzzzzzzzzzzzzzzzzzzzzzzzzzzzz_walk_in_history_backfill.sql, which
--   moved the desk (walk-in) history from book 1 into the book carrying
--   ledgers.is_walk_in. Measured on production 2026-12-01T16:50Z, with its own
--   predicate: 2,104 orders, 2,100 bills (INR 59,06,680.10 billed, INR 55,93,839.00
--   collected), 2,452 test_tokens, 358 tokens and 1,966 patient labels.
--
-- THE EVIDENCE IT READS
--   The forward file left an audit row on every bill it moved: change_type
--   'ledger_moved', edited_by 'system-backfill', and its reason literal. ARM 1
--   joins on all three, so the reversal is driven by a record rather than by a
--   guess about which rows look old. Measured on production: every moved bill
--   carries that row, and every relabelled patient is reachable through at least
--   one moved bill (unanchored_patients = 0), so no patient is orphaned.
--
-- THE ORDERS THE AUDIT TRAIL CANNOT SEE
--   An order with no bill has no bill_audits row, because bill_audits is keyed to
--   a bill. Production carried exactly 4 at the time of writing (orders 678, 1201,
--   1202, 13228 - all 'pending', created 2026-08-01 to 2026-10-22, none billed in
--   four months). ARM 3 returns those on a timestamp test instead: doctor-less,
--   sitting in the walk-in book, carrying no bill IN THAT BOOK, and created before
--   the forward file's own applied_at in schema_migrations_log.
--
--   "No bill in that book" and not "no bill at all", because the forward file moves
--   a desk order whose voucher some other register issued: 2,100 of the 2,104 moved
--   orders have a book-1 bill and are ARM 1's, and measured on production before the
--   move none of the remaining 4 has a bill anywhere. But an order billed in a third
--   book does move while its bill stays put, so it too has no audit row pointing at
--   it. A clause reading "no bill at all" would strand that case in the walk-in book
--   for ever. ARM 3 is the wider test and owns both shapes.
--
--   If schema_migrations_log has no row for the forward file - it was applied by
--   hand, or the log was pruned - the applied_at subquery returns no rows, ARM 3
--   matches nothing and this file reverses only the billed half. That is the
--   conservative direction: a case left mis-filed, never a case moved wrongly.
--
--   Two of their three patients (3055, 18461) were never relabelled by the forward
--   file - they carry ledger_id IS NULL, which it does not touch - so ARM 2 leaves
--   them NULL here too, which is their real prior state.
--
--
--   THE ONE BOUNDARY ARM 3 CANNOT DRAW. A walk-in case booked natively after the
--   book was flagged, left unbilled, and created before this migration ran also
--   satisfies those three conditions, and ARM 3 would file it into book 1. That is
--   why STEP 1 below counts ARM 3 on its own: read it, and if it exceeds the
--   pending desk orders you expect, narrow ARM 3 to the listed ids before running
--   STEP 2. The exposure is a filing label on unbilled pending work - no amount, no
--   printed document and no voucher moves. Measured 2026-12-01, the walk-in book
--   held 1 order and it was billed, so the ambiguous set was empty.
--
-- WHAT THIS NEVER DOES
--   * Deletes nothing; touches no column, constraint or index.
--   * Does not renumber. A bill the walk-in book issued on its own is not in the
--     audit trail, so it stays put with its number. Uniqueness is
--     (ledger_id, bill_number), and every row ARM 1 moves was issued by book 1
--     originally, so it cannot clash on the way back.
--   * Does not move money between periods. ledger_id is a filing label; the
--     vouchers and printed bills already filed keep pointing at the same rows.
--   * Does not depend on which book is the walk-in one: the destination is resolved
--     from ledgers.is_walk_in, so if the owner has unflagged the book, every
--     statement matches nothing and this file writes nothing.
--
-- HOW TO RUN IT
--   STEP 1 is read-only - run it first and read the three numbers.
--   STEP 2 runs inside one transaction: review the row it returns, then issue
--   COMMIT or ROLLBACK yourself.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- STEP 1: READ-ONLY IMPACT ASSESSMENT - RUN THIS FIRST
-- Three separate counts, because the three arms have different evidence and only
-- ARM 3's needs a human. Expected on the clinic's database right now:
--   arm1_billed_orders = 2100, arm3_unbilled_orders = 4, arm2_patients = 1966.
-- -----------------------------------------------------------------------------
-- SELECT
--   (SELECT count(*) FROM orders o
--      JOIN bills b ON b.order_id = o.id
--      JOIN bill_audits a ON a.bill_id = b.id
--     WHERE a.change_type = 'ledger_moved'
--       AND a.edited_by = 'system-backfill'
--       AND a.reason = 'Backfill: desk history moved to the Walk-in book (2026-12)'
--       AND o.ledger_id = (SELECT l.id FROM ledgers l WHERE l.is_walk_in AND l.id <> 1 ORDER BY l.id LIMIT 1)
--   ) AS arm1_billed_orders,
--   (SELECT count(*) FROM orders o
--     WHERE o.doctor_id IS NULL
--       AND o.ledger_id = (SELECT l.id FROM ledgers l WHERE l.is_walk_in AND l.id <> 1 ORDER BY l.id LIMIT 1)
--       AND NOT EXISTS (SELECT 1 FROM bills b WHERE b.order_id = o.id
--                       AND b.ledger_id = (SELECT l.id FROM ledgers l WHERE l.is_walk_in AND l.id <> 1 ORDER BY l.id LIMIT 1))
--       AND o.created_at < (SELECT ml.applied_at FROM public.schema_migrations_log ml
--                           WHERE ml.name = 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzz_walk_in_history_backfill.sql'
--                             AND ml.kind = 'feature')
--   ) AS arm3_unbilled_orders,
--   (SELECT count(*) FROM patients p
--     WHERE p.ledger_id = (SELECT l.id FROM ledgers l WHERE l.is_walk_in AND l.id <> 1 ORDER BY l.id LIMIT 1)
--       AND EXISTS (SELECT 1 FROM bill_audits a JOIN bills b ON b.id = a.bill_id
--                    WHERE a.bill_id = b.id AND a.change_type = 'ledger_moved'
--                      AND a.edited_by = 'system-backfill'
--                      AND a.reason = 'Backfill: desk history moved to the Walk-in book (2026-12)'
--                      AND b.patient_id = p.id)
--   ) AS arm2_patients;

-- -----------------------------------------------------------------------------
-- STEP 2: THE REVERSAL
-- -----------------------------------------------------------------------------
BEGIN;

WITH tgt AS (
  SELECT l.id, l.name
    FROM ledgers l
   WHERE l.is_walk_in = true
     AND l.id <> 1
   ORDER BY l.id
   LIMIT 1
),
-- ARM 1: the billed desk cases, named by the audit row the forward file wrote.
back_bills AS (
  SELECT b.id, b.order_id
    FROM bills b
    JOIN bill_audits a ON a.bill_id = b.id
   WHERE a.change_type = 'ledger_moved'
     AND a.edited_by = 'system-backfill'
     AND a.reason = 'Backfill: desk history moved to the Walk-in book (2026-12)'
     AND b.ledger_id = (SELECT id FROM tgt)
     AND EXISTS (SELECT 1 FROM tgt)
),
-- ARM 3: the desk orders no audit row can name - the never-billed ones, and the
-- ones whose bill was already filed in some third book and so never moved here.
-- Keyed on the case being doctor-less, having no bill IN THE WALK-IN BOOK (ARM 1
-- owns those), and being older than the forward file's own applied_at.
back_orders AS (
  SELECT o.id
    FROM orders o
   WHERE o.ledger_id = (SELECT id FROM tgt)
     AND o.doctor_id IS NULL
     AND EXISTS (SELECT 1 FROM tgt)
     AND NOT EXISTS (
           SELECT 1 FROM bills b
            WHERE b.order_id = o.id
              AND b.ledger_id = (SELECT id FROM tgt)
         )
     AND o.created_at < (
           SELECT ml.applied_at FROM public.schema_migrations_log ml
            WHERE ml.name = 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzz_walk_in_history_backfill.sql'
              AND ml.kind = 'feature'
         )
),
all_orders AS (
  SELECT order_id AS id FROM back_bills WHERE order_id IS NOT NULL
  UNION
  SELECT id FROM back_orders
),
-- ARM 2: the patients, and only those the move accounts for completely - once the
-- rows above go back, nothing of theirs is left in the walk-in book. A patient
-- who walked in natively after the flag keeps their label, because their own
-- untouched case is still there: the live path adopts an unlabelled patient at
-- bill time (bills.ts:1033-1041), so such a patient always has a book-8 bill that
-- is NOT in the audit trail, and the first NOT EXISTS below refuses them. Drawn
-- from all_orders, so a patient whose only tie to the move was an unbilled order
-- (ARM 3) is still returned.
back_patients AS (
  SELECT p.id
    FROM patients p
   WHERE p.ledger_id = (SELECT id FROM tgt)
     AND EXISTS (SELECT 1 FROM tgt)
     AND NOT EXISTS (
           SELECT 1 FROM bills b
            WHERE b.patient_id = p.id
              AND b.ledger_id = (SELECT id FROM tgt)
              AND b.id NOT IN (SELECT id FROM back_bills)
         )
     AND NOT EXISTS (
           SELECT 1 FROM orders o
            WHERE o.patient_id = p.id
              AND o.ledger_id = (SELECT id FROM tgt)
              AND o.id NOT IN (SELECT id FROM all_orders)
         )
     AND EXISTS (
           SELECT 1 FROM all_orders ao
             JOIN orders o ON o.id = ao.id
            WHERE o.patient_id = p.id
         )
)
-- 1. Per-test tokens follow the order.
, tokens_back AS (
  UPDATE test_tokens tt
     SET ledger_id = 1
    FROM all_orders ao
   WHERE tt.order_id = ao.id
     AND tt.ledger_id = (SELECT id FROM tgt)
  RETURNING tt.id
)
-- 2. Bill tokens follow the bill.
, bill_tokens_back AS (
  UPDATE tokens t
     SET ledger_id = 1
    FROM back_bills bb
   WHERE t.bill_id = bb.id
     AND t.ledger_id = (SELECT id FROM tgt)
  RETURNING t.id
)
-- 3. The bills, back to the book that issued their numbers.
, bills_back AS (
  UPDATE bills b
     SET ledger_id = 1
    FROM back_bills bb
   WHERE b.id = bb.id
  RETURNING b.id
)
-- 4. The orders.
, orders_back AS (
  UPDATE orders o
     SET ledger_id = 1
    FROM all_orders ao
   WHERE o.id = ao.id
  RETURNING o.id
)
-- 5. The patients, after no moved case of theirs is left in the book.
, patients_back AS (
  UPDATE patients p
     SET ledger_id = 1
    FROM back_patients bp
   WHERE p.id = bp.id
  RETURNING p.id
)
-- 6. Leave a record of the reversal too, so the round trip is visible in the
--    bill's own history instead of looking like a silent rewrite.
, reaudited AS (
  INSERT INTO bill_audits (bill_id, edited_by, reason, change_type, old_value, new_value)
  SELECT bb.id,
         'system-backfill-undo',
         'Undo: desk history returned to book 1 from the Walk-in book (manual)',
         'ledger_moved',
         (SELECT name FROM tgt),
         (SELECT name FROM ledgers WHERE id = 1)
    FROM back_bills bb
   WHERE NOT EXISTS (
           SELECT 1 FROM bill_audits x
            WHERE x.bill_id = bb.id
              AND x.edited_by = 'system-backfill-undo'
              AND x.reason = 'Undo: desk history returned to book 1 from the Walk-in book (manual)'
         )
  RETURNING bill_id
)
SELECT 'walk_in_history_backfill_undo orders=' || (SELECT count(*) FROM orders_back)
    || ' bills=' || (SELECT count(*) FROM bills_back)
    || ' test_tokens=' || (SELECT count(*) FROM tokens_back)
    || ' tokens=' || (SELECT count(*) FROM bill_tokens_back)
    || ' patients=' || (SELECT count(*) FROM patients_back)
    || ' reaudited=' || (SELECT count(*) FROM reaudited);

-- COMMIT;   -- after reading the line above
-- ROLLBACK; -- to leave everything exactly as it was
