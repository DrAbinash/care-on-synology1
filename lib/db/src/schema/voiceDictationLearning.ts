import { pgTable, text, serial, integer, timestamp, uniqueIndex, index } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

// ── Learned dictation corrections ────────────────────────────────────────────
// The voice engine is a frozen model: nothing about it changes between two
// dictations, so a mis-hearing the radiologist fixes by hand today will be back
// tomorrow, forever, unless CARE remembers it. This table is that memory — the
// vocabulary THIS radiologist keeps having to correct, harvested from the
// difference between what the preview showed and what he kept.
//
// Created by migrations/add_voice_learned_terms.sql (idempotent,
// CREATE TABLE IF NOT EXISTS). Non-destructive: it adds a table, changes nothing
// else, and an empty table means "today's behaviour" — the built-in seed prompt
// and the built-in normaliser, unmodified.
//
// WHAT THIS TABLE STORES
//   misheard/term  the pair, and the ONLY thing stored. The sentences around it
//                  are discarded at harvest time by design: this is a
//                  vocabulary table, not a transcript table, so it can never
//                  become a place patient text accumulates.
//   occurrences    how many dictations produced this exact pair. One is a slip;
//                  MIN_OCCURRENCES (2) is a pattern worth trusting.
//   state          'pending' (stored, never applied) | 'active' (in the bias
//                  prompt and the substitution pass) | 'rejected' (an operator
//                  said no; never re-proposed silently, and never applied).
//   reviewed_by /  who decided and when, so the admin list in Radiology Settings
//   reviewed_at    → Voice can show its own provenance instead of being a box
//                  that mysteriously rewrites dictation.
//
// SAFETY CONTRACT (enforced in api-server, not here — see
// artifacts/api-server/src/lib/ai/dictationLearn.ts):
//   * A pair touching a laterality, a negation or a number can never be active;
//     that is a change of clinical meaning, not of spelling.
//   * Pairs that are not recognisable radiology vocabulary arrive as 'pending'
//     and need one explicit approval, which is also what keeps a mangled patient
//     name out of the prompt every future dictation sends.
//   * Every row is visible and deletable from the settings UI, and the whole
//     feature is behind a `voice_learn_enabled` switch.

export const voiceLearnedTermsTable = pgTable(
  "voice_learned_terms",
  {
    id: serial("id").primaryKey(),
    misheard: text("misheard").notNull(),
    term: text("term").notNull(),
    occurrences: integer("occurrences").notNull().default(1),
    state: text("state").notNull().default("pending"), // pending | active | rejected
    reviewedBy: integer("reviewed_by"),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => ({
    // Case-insensitive: "the cal" and "The cal" are the same mistake, and two
    // rows of one sighting each would both stay below the trust threshold.
    pairKey: uniqueIndex("voice_learned_terms_pair_uq").on(sql`lower(trim(${t.misheard})), lower(trim(${t.term}))`),
    activeIdx: index("voice_learned_terms_state_idx").on(t.state, t.occurrences),
  }),
);
export type VoiceLearnedTerm = typeof voiceLearnedTermsTable.$inferSelect;
