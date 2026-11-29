-- Learned dictation corrections — the voice engine's memory of this radiologist.
-- ==================================================================================
--
-- WHY THIS FILE EXISTS
-- Whisper is a frozen model: on this network nobody retrains it, and nothing about
-- `large-v3-turbo` changes between two dictations. So a term the engine mis-hears and
-- the radiologist corrects by hand — "the cal" → "thecal", "Fleckas" → "Fazekas" —
-- will come back mis-heard on the very next study, forever, unless CARE remembers it.
-- Whisper does bias its decoding toward the vocabulary in the `initial_prompt` it is
-- given (CARE already sends RADIOLOGY_WHISPER_PROMPT), and CARE already rewrites known
-- mis-hearings after transcription (radiologyDictationVocab/normalizeDictation). This
-- table is the missing third piece: the corrections THIS clinic makes, so both levers
-- grow instead of standing still.
--
-- WHAT THIS TABLE STORES
--   misheard/term  the pair — and the ONLY thing stored. The sentence it came from is
--                  discarded at harvest time by design, so this cannot become a place
--                  patient text accumulates: it is a vocabulary table, not a
--                  transcript table.
--   occurrences    how many dictations produced this exact pair. One is a slip; the
--                  learner trusts two (MIN_OCCURRENCES in dictationLearn.ts).
--   state          'pending' = stored, never applied. 'active' = in the bias prompt and
--                  in the substitution pass. 'rejected' = an operator said no, so it is
--                  never applied and never re-proposed silently.
--   reviewed_by /  who approved or rejected it, and when: the admin list can show its
--   reviewed_at    own provenance rather than looking like a box that rewrites
--                  dictation on its own.
--   last_seen_at   when the mistake was most recently made, which is what makes an old
--                  learned term reviewable instead of permanent.
--
-- WHAT THIS MIGRATION DELIBERATELY DOES NOT DO
--   * No seed rows. An empty table means exactly today's shipped behaviour: built-in
--     prompt, built-in normaliser, nothing learned, nothing rewritten.
--   * No patient or study reference. A learned term is clinic-wide vocabulary by
--     construction; if a row ever needs to be tied to one person, that is a different
--     table with a different safety argument.
--   * No DROP, ALTER on existing objects, or DML. Additive only, so no backup gate
--     applies to it.
--
-- Uniqueness is on lower(trim(misheard)), lower(trim(term)) because "the cal" and
-- "The cal" are one mistake: two rows of one sighting each would both sit under the
-- trust threshold and the lesson would never be learned.
--
-- Idempotent by the house rules: safe to run 10 times, CREATE TABLE IF NOT EXISTS +
-- CREATE UNIQUE/NORMAL INDEX IF NOT EXISTS, no DML, no seeds.

CREATE TABLE IF NOT EXISTS voice_learned_terms (
  id serial PRIMARY KEY,
  misheard text NOT NULL,
  term text NOT NULL,
  occurrences integer NOT NULL DEFAULT 1,
  state text NOT NULL DEFAULT 'pending',
  reviewed_by integer,
  reviewed_at timestamptz,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS voice_learned_terms_pair_uq
  ON voice_learned_terms (lower(trim(misheard)), lower(trim(term)));

CREATE INDEX IF NOT EXISTS voice_learned_terms_state_idx
  ON voice_learned_terms (state, occurrences);
