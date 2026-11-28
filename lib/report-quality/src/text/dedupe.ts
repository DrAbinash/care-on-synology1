/**
 * dedupe.ts — the no-duplicate contract for report field text, shared by the
 * workspace that composes the text and the server that stores it.
 *
 * One equivalence rule, and it is a textual one: two sentences are the same
 * statement when their normalized forms are IDENTICAL (case, punctuation and
 * whitespace stripped). Then, and only then, may one copy be dropped. Nothing
 * here decides that a sentence implies another, that a restatement may be
 * dropped, or which of two conflicting statements is better — a composition
 * rule is allowed to do only what it can see.
 *
 * The workspace's `reportFieldMerge.ts` re-exports these primitives, and the
 * save-draft route applies `collapseDuplicateSentences` to the Findings it
 * stores, so a draft saved by any client carries no provably-duplicate
 * sentence. The collapse is safe for the stored observation ledger by
 * construction: `clinicalContentSignature` is a SET of clinical tokens, and a
 * duplicate sentence contributes only tokens its kept copy already contributes,
 * so the stored impression basis still matches the deduped text on reopen.
 */

/** Normalize for duplicate detection: lowercase, strip punctuation, collapse whitespace. */
export function normalizeForDedupe(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Split a block into sentence-ish lines for line-level dedupe. */
export function splitToSentences(block: string): string[] {
  return block
    .split(/\n+/)
    .flatMap((line) => line.split(/(?<=[.!?])\s+/))
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Drop every sentence whose normalized form already appeared earlier in the
 * block, keeping the first occurrence verbatim and in order.
 *
 * A block with no duplicate returns the INPUT STRING UNCHANGED — byte for byte,
 * layout included — so a clean draft is never reformatted by the safety net.
 * Only a block that actually carries a provably-duplicate sentence is rewritten,
 * and then it is rejoined one sentence per line, the same layout the workspace's
 * own merge writes.
 */
export function collapseDuplicateSentences(block: string): string {
  const sentences = splitToSentences(block);
  const seen = new Set<string>();
  const kept: string[] = [];
  let dropped = false;
  for (const s of sentences) {
    const key = normalizeForDedupe(s);
    if (!key) continue;
    if (seen.has(key)) {
      dropped = true;
      continue;
    }
    seen.add(key);
    kept.push(s);
  }
  if (!dropped) return block;
  return kept.join("\n");
}