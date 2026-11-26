-- Declared-but-unseeded radiology feature flags, healed forward.
--
-- radiologyFeatureFlagRegistry.ts is the code-backed list of every ff_radiology_*
-- flag the product knows about. Measured 2026-11-26, twelve of those keys have no
-- row in the running database:
--
--   * eleven ff_radiology_usg_* keys were added to the registry with no INSERT in
--     any migration, so no database has ever had them;
--   * ff_radiology_catalog does have an INSERT (add_radiology_feature_flags.sql:23),
--     but a deployed database cannot re-run it: the migration pipeline keys its
--     ledger on name+kind+sha and calls anything it has recorded 'current'
--     forever (docker/db-patch-entrypoint.sh:619 ledger_verdict). A row that batch
--     missed is missing for good — the failure class docs/MIGRATION_LEDGER_AUDIT.md
--     already describes for schema.
--
-- A missing row is not a harmless one. isFeatureEnabledServer() reads absent as
-- false (lib/featureFlags.ts: `flags[key] ?? false`), so the feature reads OFF with
-- no switch behind it: routes/featureFlags.ts 404s on PATCH for a key with no row,
-- and GET lists rows only, so the flag never appears in the admin list at all.
-- Turning one of these on was not a hard step, it was an unsupported one, and
-- nothing in the product said the row was missing.
--
-- Every row here stays at the table default enabled = false, which is what the
-- registry declares as defaultValue for all twelve, so this migration changes no
-- behaviour: absent and false already read identically everywhere. What it fixes is
-- presence — the row is what the Flight Deck switch, the dependency check and the
-- ops-health drift report all need in order to say anything about the flag.
--
-- ON CONFLICT DO NOTHING, never DO UPDATE: an operator who turns one of these off
-- has to stay off across redeploys, the same rule add_radiology_ai_rag_flag.sql
-- documents for the one flag that ships enabled.

INSERT INTO feature_flags (key, description) VALUES
  ('ff_radiology_catalog',             'Canonical radiology catalog API — findings, parameters, aliases (Roadmap B1/B2). Re-seeded: the original batch could not re-run once the ledger recorded it current'),
  ('ff_radiology_usg_dicom_extraction','USG P3 — DICOM-native SR content-tree extraction (parser + extraction hierarchy)'),
  ('ff_radiology_usg_exact_provenance','USG P3 — exact frame/SCOORD-caliper provenance into viewer_measurements'),
  ('ff_radiology_usg_prior_intelligence','USG P4 — prior-study matching + structured current-vs-prior comparison (suggestion-only, same-patient guarded)'),
  ('ff_radiology_usg_pregnancy_timeline','USG P4 — pregnancy-episode grouping + GA/EFW trend timeline'),
  ('ff_radiology_usg_ob_canonical',    'USG P5 — canonical obstetric section builder (GA/EDD/EFW/AFI, PCPNDT-safe, no fetal sex)'),
  ('ff_radiology_usg_doppler_canonical','USG P5 — canonical Doppler section builder (RI/PI/S-D/CPR, descriptive flags only)'),
  ('ff_radiology_usg_report_to_pacs',  'USG P6 — signed USG report return to PACS through the canonical archiver, behind a fail-closed eligibility policy'),
  ('ff_radiology_usg_cine',            'USG P7 — cine-loop (multi-frame US) key-frame selection + playback'),
  ('ff_radiology_usg_ai_assistant',    'USG P8 — advisory AI assistant (suggestion-only; never signs, never writes patient_reports, never emits fetal sex)'),
  ('ff_radiology_usg_ai_growth',       'USG P8 — AI growth-note suggestions over the P4 pregnancy timeline (advisory)'),
  ('ff_radiology_usg_sugandha_mode',   'USG P9 — curated single-radiologist rollout profile; enables nothing on its own')
ON CONFLICT (key) DO NOTHING;
