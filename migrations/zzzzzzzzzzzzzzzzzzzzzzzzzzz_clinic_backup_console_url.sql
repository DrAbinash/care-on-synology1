-- Where the off-NAS backup console lives, so the ERP can link straight to it.
--
-- CARE's own backup page can prove that a dump exists on this box and of the
-- size the ledger claims. It cannot see Duplicati, which is the only thing that
-- moves those dumps off the NAS. The URL is deployment topology, not a secret:
-- the console itself still asks for its own password, and it is bound to the
-- LAN address only.
--
-- Empty string means "not configured", and the backup page then says so instead
-- of showing a link that goes nowhere.
ALTER TABLE clinic_settings
  ADD COLUMN IF NOT EXISTS backup_console_url text NOT NULL DEFAULT '';
