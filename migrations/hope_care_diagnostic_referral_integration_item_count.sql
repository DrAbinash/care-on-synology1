-- ============================================================================
-- HOPE → CARE diagnostic referral integration — completeness anchor.
--
-- CARE receives investigations as an array and stores one row per element. If
-- the sender merged two orders into one string — which is exactly what HOPE's
-- printer did to "X-RAY CERVICAL SPINE AP/LAT" and the four radiology lines on
-- the 27 Nov prescription — CARE stores fewer rows and cannot tell: from its
-- side an eight-line prescription that arrived as four items looks identical to
-- a four-line prescription. The sender has to say how many it counted.
--
-- Nullable and NOT enforced: a partner on an older contract sends no count, and
-- refusing a real prescription because a bookkeeping field is missing would turn
-- a diagnostic into a denial of service. A disagreement is recorded as an audit
-- event and surfaced in the inbox, never as a rejection.
--
-- Sorts alphabetically AFTER hope_care_diagnostic_referral_integration.sql
-- (which CREATEs diagnostic_referrals): "...integration." < "...integration_".
-- Idempotent; ADD COLUMN IF NOT EXISTS. No DROP/TRUNCATE, no backfill — the
-- historical rows genuinely do not know what their sender counted.
-- ============================================================================
ALTER TABLE diagnostic_referrals ADD COLUMN IF NOT EXISTS expected_item_count INTEGER;

-- The inbox reads this to answer "did anything arrive short?", which is a scan
-- over the few rows that disagree, not over the whole table.
CREATE INDEX IF NOT EXISTS diagnostic_referrals_item_count_mismatch_idx
  ON diagnostic_referrals (received_at DESC)
  WHERE expected_item_count IS NOT NULL;
