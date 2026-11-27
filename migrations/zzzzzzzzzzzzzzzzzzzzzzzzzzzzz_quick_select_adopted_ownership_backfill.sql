-- =============================================================================
-- zzzzzzzzzzzzzzzzzzzzzzzzzzzzz_quick_select_adopted_ownership_backfill.sql
-- =============================================================================
--
-- THE DEFECT
--   A Quick Select box that contradicts a normal is supposed to REPLACE that
--   normal, not print beside it. "Midline shift is noted." should retire
--   "No midline shift is seen." On the clinic's own database it does neither:
--   both sentences end up in the report, and the radiologist is left to notice.
--
-- WHY IT HAPPENS
--   The shipped factory revisions (..._quick_select_factory_boxes_rNNN_*.sql) put
--   the catalogue into this table under four rules. Rule 1 ADOPT finds a row the
--   clinic already has for the same (study_type, label) and stamps it with the
--   factory identity instead of duplicating it - and, because the clinic's
--   wording is sacred, it sets customized_at whenever that wording differs from
--   the shipped wording. Rule 3 REFRESH is the ONLY statement in the whole
--   catalogue that writes concept, conflict_group, anatomical_section and
--   baseline_replaces, and it is gated on customized_at IS NULL.
--
--   Those two rules combine into a lockout. A row seeded by an older migration
--   with five columns and no metadata (add_radiology_smart_reporting.sql:56 is
--   the case that produced the report above) is adopted with customized_at set,
--   so rule 3 skips it forever, on every redeploy. The clinic keeps its sentence
--   - which is the promise rule 1 exists to keep - and loses the box's clinical
--   identity with it. A concept-less box cannot own a sentence
--   (hasStructuredOwnership is false, pathologyPatch.ts), so the click door falls
--   to its legacy path, whose anatomy and pathology vocabularies contain no
--   "midline" entry at all, and appends.
--
-- WHAT IS ACTUALLY MISSING, MEASURED
--   Built the way the clinic builds it (db:bootstrap -> care-db-patch-v2 ->
--   migrations/*.sql) and counted column by column, 175 stamped rows parse to a
--   snapshot and 4 of them are locked out of something their own snapshot
--   declares: concept 4, conflict_group 4, baseline_replaces 2,
--   anatomical_section 0. The four are Brain | Midline shift, Brain | Cerebral
--   Atrophy, Brain | Hydrocephalus and LS Spine | Loss of lumbar lordosis -
--   every one of them a contradiction-class box, which is why the symptom reads
--   as a report arguing with itself.
--
--   All four carry a curated anatomical_section ("Ventricles & CSF Spaces",
--   "Alignment & Curvature") written by
--   zzzzzzzzzzzzzzzzzzzzzzz_mri_quickselect_section_vocabulary.sql. That is why
--   the fill has to be PER COLUMN and not per row: an earlier draft of this file
--   only planned a row whose four columns were all empty, and against the real
--   migration chain it repaired nothing at all. Section curation is not consent
--   to forfeit the box's concept.
--
-- THE FIX
--   The metadata is already in the row. Every stamped row carries
--   factory_definition, the JSON snapshot the shipped revision generated, and
--   rule 2 RESYNC keeps that snapshot converged to the current catalogue. For
--   each of the four ownership columns separately: if the live column is empty
--   and the snapshot declares a value, write the declaration. Nothing is
--   invented and nothing is overwritten - the value is the catalogue's own
--   statement about that exact box, which is what the same release delivers to a
--   fresh install through rule 4 INSERT.
--
-- WHAT THIS DELIBERATELY DOES NOT TOUCH
--   - The four prose columns. The clinic's wording is the reason the row was
--     marked customized in the first place, and it stays.
--   - properties. That column is an interaction contract tied to the wording:
--     the shipped Midline shift box declares "side" because its sentence carries
--     a {side} token. Stamping "side" onto the clinic's "Midline shift is noted."
--     would make the desk demand a side for a sentence that has nowhere to put
--     the answer.
--   - Any column that already holds a value. Concept, conflict group, section and
--     baseline are each read independently, so a curated section or a curated
--     concept stays curated and only the holes are filled.
--   - sort_order, is_active, field, mnemonic, category, scope_modality,
--     customized_at, factory_key, factory_definition. Ownership is the only
--     thing being repaired.
--
-- IDEMPOTENCE
--   A column is planned only while it is still empty, and the write fills it, so
--   the second run plans nothing and touches no updated_at. A re-deploy is a
--   no-op rather than a hard stop.
-- ===========================================================================

CREATE OR REPLACE FUNCTION pg_temp.qsf_snapshot(def text)
RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE AS $fn$
BEGIN
  IF def IS NULL OR btrim(def) = '' OR left(btrim(def), 1) <> '{' THEN
    RETURN NULL;
  END IF;
  RETURN btrim(def)::jsonb;
EXCEPTION WHEN others THEN
  RETURN NULL;
END
$fn$;

WITH declared AS (
  SELECT
    q.id,
    q.concept,
    q.conflict_group,
    q.anatomical_section,
    q.baseline_replaces,
    pg_temp.qsf_snapshot(q.factory_definition) AS d
  FROM radiology_quick_findings q
  -- Only a row the factory owns has a factory declaration to honour. A box the
  -- clinic authored themselves carries no snapshot and is left exactly as it is.
  WHERE coalesce(q.factory_key, '') <> ''
),
planned AS (
  SELECT
    id,
    -- One column at a time: empty live value, non-empty declaration. A curated
    -- section, concept or baseline is never a reason to withhold the others.
    CASE WHEN coalesce(btrim(concept), '')            = '' THEN nullif(btrim(coalesce(d ->> 'concept', '')),            '') END AS concept,
    CASE WHEN coalesce(btrim(conflict_group), '')     = '' THEN nullif(btrim(coalesce(d ->> 'conflictGroup', '')),        '') END AS conflict_group,
    CASE WHEN coalesce(btrim(anatomical_section), '') = '' THEN nullif(btrim(coalesce(d ->> 'anatomicalSection', '')),    '') END AS anatomical_section,
    CASE WHEN coalesce(btrim(baseline_replaces), '')  = '' THEN nullif(btrim(coalesce(d ->> 'baselineReplaces', '')),     '') END AS baseline_replaces
  FROM declared
  WHERE d IS NOT NULL
)
UPDATE radiology_quick_findings q
   SET concept            = coalesce(p.concept, q.concept),
       conflict_group     = coalesce(p.conflict_group, q.conflict_group),
       anatomical_section = coalesce(p.anatomical_section, q.anatomical_section),
       baseline_replaces  = coalesce(p.baseline_replaces, q.baseline_replaces),
       updated_at         = NOW()
  FROM planned p
 WHERE q.id = p.id
   AND (p.concept IS NOT NULL OR p.conflict_group IS NOT NULL
        OR p.anatomical_section IS NOT NULL OR p.baseline_replaces IS NOT NULL);
