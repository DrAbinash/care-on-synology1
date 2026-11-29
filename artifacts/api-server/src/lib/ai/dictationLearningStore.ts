/**
 * dictationLearningStore.ts — the database half of the dictation learner.
 *
 * The rules of what may be learned live in `dictationLearn.ts` (pure, tested
 * without a database). This module only decides what reaches the table and what
 * comes back out, and it keeps the two properties the feature depends on:
 *
 *   ONE-WAY DOOR FOR PATIENT TEXT. `recordDictationCorrection` is handed the
 *   sentence the preview showed and the sentence the radiologist kept, and it
 *   stores ONLY the term pairs. Nothing here writes the sentences anywhere: not
 *   this table, not an audit row, not a log line. The learner is a vocabulary
 *   store, and that is what makes it safe to read on every dictation.
 *
 *   DEGRADATION. Every entry point here fails towards "today's behaviour": a
 *   missing table, an unreadable setting or a dead database yields no learned
 *   terms and a silently skipped harvest, never a failed transcription. Voice
 *   dictation must keep working when learning cannot.
 */
import { db } from "@workspace/db";
import { pacsSettingsTable, voiceLearnedTermsTable } from "@workspace/db";
import { and, desc, eq, sql } from "drizzle-orm";
import { decideState, extractCorrections, type LearnedPair } from "./dictationLearn";

/** Kill switch, in the same category='voice' row set as the STT address. */
export const LEARN_SWITCH_KEY = "voice_learn_enabled";

/** Rows are pairs, not text, so a clinic's lifetime of them is small — but the
 *  harvest endpoint is callable by any signed-in staff member, and an unbounded
 *  table is not acceptable. Past this many pairs, new ones are not stored;
 *  existing ones keep counting. */
const MAX_ROWS = 1000;

/** How many active pairs a transcription consults. `buildDictationPrompt` then
 *  spends only its own budget of them, and `applyLearnedFixes` is capped too —
 *  this only bounds the query. */
const LOAD_LIMIT = 60;

export type LearnedState = "pending" | "active" | "rejected";

export interface HarvestOutcome {
  /** Pairs stored (or counted again) as trustworthy. */
  learnable: number;
  /** Pairs stored for a human to decide on. */
  pending: number;
  /** Differences deliberately not stored, with the reason for each. */
  refused: Array<{ reason: string }>;
  /** Pairs that crossed MIN_OCCURRENCES on THIS dictation. */
  activated: LearnedPair[];
}

/** Absent means ON: the point of the feature is that dictation stops repeating
 *  the same mis-hearing, and a switch nobody has touched yet should not make it
 *  do nothing. An explicit "false" switches it off — that is the operator's
 *  call, and it is the one line in this feature that is his, not the code's. */
export async function isLearningEnabled(): Promise<boolean> {
  try {
    const rows = await db
      .select({ value: pacsSettingsTable.value })
      .from(pacsSettingsTable)
      .where(and(eq(pacsSettingsTable.category, "voice"), eq(pacsSettingsTable.key, LEARN_SWITCH_KEY)));
    return (rows[0]?.value ?? "").trim().toLowerCase() !== "false";
  } catch {
    return false;
  }
}

const pairWhere = (misheard: string, term: string) => and(
  sql`lower(trim(${voiceLearnedTermsTable.misheard})) = lower(trim(${misheard}))`,
  sql`lower(trim(${voiceLearnedTermsTable.term})) = lower(trim(${term}))`,
);

/**
 * Fold one sighting of a pair into the table.
 *
 * A row an operator rejected is never re-opened by a harvest: it keeps its
 * state and only its counts move, so "no" stays no until a human changes it.
 */
async function upsertPair(misheard: string, term: string, trustable: boolean): Promise<"created" | "counted" | "activated" | "skipped"> {
  const [existing] = await db.select().from(voiceLearnedTermsTable).where(pairWhere(misheard, term)).limit(1);
  if (existing) {
    const occurrences = existing.occurrences + 1;
    const state: LearnedState = existing.state === "rejected"
      ? "rejected"
      : trustable ? decideState(occurrences) : "pending";
    const justActivated = state === "active" && existing.state !== "active";
    await db.update(voiceLearnedTermsTable)
      .set({ occurrences, state, lastSeenAt: new Date(), updatedAt: new Date() })
      .where(eq(voiceLearnedTermsTable.id, existing.id));
    return justActivated ? "activated" : "counted";
  }
  const [{ count }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(voiceLearnedTermsTable);
  if (count >= MAX_ROWS) return "skipped";
  const state: LearnedState = trustable ? decideState(1) : "pending";
  try {
    await db.insert(voiceLearnedTermsTable)
      .values({ misheard, term, occurrences: 1, state, lastSeenAt: new Date() });
  } catch {
    // Lost a race against the same pair from another dictation: the row exists
    // now, and counting it again on the next sighting is enough.
    return "skipped";
  }
  // decideState(1) is always "pending", so a brand-new pair cannot activate here.
  return "created";
}

/**
 * Harvest one accepted dictation. Returns what it did so the caller can report
 * it honestly; the sentences themselves are dropped on return.
 */
export async function recordDictationCorrection(shownText: string, keptText: string): Promise<HarvestOutcome> {
  const outcome: HarvestOutcome = { learnable: 0, pending: 0, refused: [], activated: [] };
  if (!(await isLearningEnabled())) return outcome;
  const harvest = extractCorrections(shownText, keptText);
  outcome.refused = harvest.refused.map((r) => ({ reason: r.reason }));

  for (const pair of harvest.learnable) {
    const result = await upsertPair(pair.misheard, pair.term, true);
    if (result !== "skipped") outcome.learnable += 1;
    if (result === "activated") outcome.activated.push(pair);
  }
  // A pair the vocabulary lists do not recognise is stored for review and never
  // trusted by a count: an explicit approval is the only thing that activates it.
  for (const pair of harvest.pending) {
    const result = await upsertPair(pair.misheard, pair.term, false);
    if (result !== "skipped") outcome.pending += 1;
  }
  return outcome;
}

/**
 * What the next transcription should use: active pairs only, most-frequent
 * first, and an empty result on any failure. The caller passes `terms` to
 * `buildDictationPrompt` (which applies its own token budget) and `pairs` to
 * `applyLearnedFixes`.
 */
export async function loadActiveLearning(): Promise<{ terms: string[]; pairs: LearnedPair[] }> {
  if (!(await isLearningEnabled())) return { terms: [], pairs: [] };
  try {
    const rows = await db
      .select({ misheard: voiceLearnedTermsTable.misheard, term: voiceLearnedTermsTable.term })
      .from(voiceLearnedTermsTable)
      .where(eq(voiceLearnedTermsTable.state, "active"))
      .orderBy(desc(voiceLearnedTermsTable.occurrences), desc(voiceLearnedTermsTable.lastSeenAt))
      .limit(LOAD_LIMIT);
    return { terms: rows.map((r) => r.term), pairs: rows.map((r) => ({ misheard: r.misheard, term: r.term })) };
  } catch {
    return { terms: [], pairs: [] };
  }
}
