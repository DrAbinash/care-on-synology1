-- Emergency import exceptions (CARE side).
--
-- One row per emergency bill that the desk handed CARE and CARE did NOT turn
-- into a bill. Written by the importer in the same pass that counts the batch,
-- so an OPEN row is CARE's own statement that it holds no bill for that
-- emergency transaction — the desk's sync_status is a claim about a request it
-- made, not about a row CARE wrote.
--
-- Read by My Daily Summary. No history is rewritten here: a bill that fails
-- four times and then imports leaves three resolved rows and no open one.

CREATE TABLE IF NOT EXISTS emergency_import_exceptions (
  id serial PRIMARY KEY,
  emergency_transaction_uuid text NOT NULL,
  emergency_bill_number text NOT NULL,
  clinic_day text NOT NULL,
  status text NOT NULL DEFAULT 'open',
  reason text NOT NULL,
  net_amount numeric(12,2) NOT NULL,
  patient_label text,
  entry_staff_name text NOT NULL,
  source_device text,
  batch_id integer REFERENCES emergency_reconciliation_batches(id),
  care_bill_id integer REFERENCES bills(id),
  resolution text,
  attempts integer NOT NULL DEFAULT 1,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);

-- One open row per emergency transaction; resolved rows keep the audit trail.
CREATE UNIQUE INDEX IF NOT EXISTS emergency_import_exceptions_open_uq
  ON emergency_import_exceptions (emergency_transaction_uuid)
  WHERE status = 'open';

CREATE INDEX IF NOT EXISTS emergency_import_exceptions_day_status_idx
  ON emergency_import_exceptions (clinic_day, status);
