/**
 * Overnight model provenance — is the box still running the binary that made the
 * drafts on the shelf? Pure: no DB, no clock, no imports, so a test can run it
 * without either (the same shape as `overnightDraftYield.ts`).
 *
 * WHY THIS EXISTS
 * `ollama pull gemma3:12b` replaces the weights under a name that never changes.
 * Until #1507 nothing recorded which binary produced a draft at all
 * (`model_digest` was NULL on all 634 rows), so a re-pull was invisible in the
 * data and in the UI: the reports kept saying "gemma3:12b" while a different
 * model wrote them. #1507 fills the column; this turns the column into a
 * sentence an operator reads, because a recorded fact nobody looks at is the
 * same failure as an unrecorded one — which is precisely how #1494's
 * `gateway_attempts = 0` sat unread for ~100 days beside a green panel.
 *
 * WHAT IT REFUSES TO SAY
 * It never infers a digest, never substitutes one model's binary for another's,
 * and never reports UNCHANGED on the strength of two unknowns: "the box would
 * not say" and "no draft recorded one yet" are their own verdicts, because a
 * green light built on absence is how the last outage looked. Each label is
 * written from the counts it was given, so a window where SOME drafts carry a
 * binary is never described as one where none do.
 */

export interface ModelProvenanceCounts {
  /** The tag the overnight lane is configured to run ("" when unresolved). */
  tag: string;
  /** Draft rows written inside the window. */
  drafts: number;
  /** Of those, rows that record a model digest (i.e. written after #1507). */
  rowsWithDigest: number;
  /** Distinct binaries among those rows — more than one means the lane switched mid-window. */
  distinctDigests: number;
  /** Digest recorded on the newest draft in the window (null when it records none). */
  lastDraftDigest: string | null;
  /** When that draft was written (Date or ISO string, as the driver returns it). */
  lastDraftAt: string | Date | null;
  /** What the box reports for that tag right now (null = not established). */
  currentDigest: string | null;
}

export type ModelProvenanceVerdict =
  | "NOT_CONFIGURED"
  | "NO_DRAFTS"
  | "UNCHANGED"
  | "CHANGED"
  | "NOT_RECORDED_YET"
  | "DIGEST_LOST"
  | "BOX_SILENT"
  | "NOTHING_ESTABLISHED";

export interface ModelProvenance extends ModelProvenanceCounts {
  windowHours: number;
  verdict: ModelProvenanceVerdict;
  /** One sentence an operator can act on — the panel prints this verbatim. */
  verdictLabel: string;
}

/** Enough of a sha to tell two apart on a screen, without a 64-char wall. */
export function shortDigest(digest: string | null | undefined): string {
  const d = (digest || "").trim();
  if (!d) return "—";
  const bare = d.replace(/^sha256:/i, "");
  return bare.slice(0, 12) || "—";
}

/** Two spellings of one digest (with/without the algorithm prefix, any case) must
 *  not read as a re-pull: a false CHANGED sends someone to check a box that did not
 *  change, and the next real one stops being believed. */
function sameDigest(a: string, b: string): boolean {
  const n = (d: string) => d.trim().replace(/^sha256:/i, "").toLowerCase();
  return n(a) === n(b) && n(a) !== "";
}

/** `created_at` arrives as a Date or a string depending on the driver, and a garbage
 *  value must read as "unknown" rather than throw and take the panel down with it.
 *  Rendered in UTC and labelled as such: the panel's own clock is IST, so an
 *  unmarked timestamp here would be read against the wrong zone. */
function stamp(value: string | Date | null | undefined): string | null {
  if (value == null || value === "") return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function classifyOvernightModelProvenance(
  counts: ModelProvenanceCounts,
  windowHours: number,
): ModelProvenance {
  const drafts = Math.max(0, counts.drafts || 0);
  const rowsWithDigest = Math.max(0, counts.rowsWithDigest || 0);
  const distinctDigests = Math.max(0, counts.distinctDigests || 0);
  const span = `${windowHours} h`;
  const tag = (counts.tag || "").trim();
  const current = (counts.currentDigest || "").trim() || null;
  const last = (counts.lastDraftDigest || "").trim() || null;
  const when = stamp(counts.lastDraftAt);
  const written = when ? `, written ${when}` : "";

  let verdict: ModelProvenanceVerdict;
  let verdictLabel: string;

  if (!tag) {
    verdict = "NOT_CONFIGURED";
    verdictLabel = "No overnight model tag is resolved, so nothing can be said about which binary the lane is running.";
  } else if (drafts === 0) {
    verdict = "NO_DRAFTS";
    verdictLabel =
      `No draft in the last ${span}, so there is no recorded binary to compare the box against` +
      (current ? ` — the box reports ${tag} at ${shortDigest(current)}.` : ` for ${tag}, and the model server is not reporting a current digest either.`);
  } else if (current && last) {
    // The labels speak of the box's binary for `tag` and of the binary a draft
    // recorded, never of the model a draft "was" — the row has no provider column, so
    // a name switch and a re-pull look identical here and both belong to CHANGED.
    if (sameDigest(current, last)) {
      verdict = "UNCHANGED";
      verdictLabel =
        `The newest draft in the last ${span} recorded the same binary the box runs for ${tag} now ` +
        `(${shortDigest(current)})${written}.`;
    } else {
      verdict = "CHANGED";
      verdictLabel =
        `The box's current ${tag} binary (${shortDigest(current)}) is not the one the newest draft in the last ` +
        `${span} recorded (${shortDigest(last)}${written}). Drafts already on the shelf came from the old one; ` +
        `new ones will come from the new one.`;
    }
  } else if (current && rowsWithDigest === 0) {
    verdict = "NOT_RECORDED_YET";
    verdictLabel =
      `The box reports ${tag} at ${shortDigest(current)}, but none of the ${drafts} draft(s) in the last ${span} ` +
      `records a binary — they were written before the digest was recorded. The next draft will carry it.`;
  } else if (rowsWithDigest > 0 && !last) {
    // Rows in this window DO carry a binary and the newest does not: from that draft
    // onwards the lane is unattributed again. Both causes are named because the row
    // cannot tell them apart — #1507 probes only when the answer came from the local
    // box, so a cloud answer has no digest by design, and a silent box loses it.
    verdict = "DIGEST_LOST";
    verdictLabel =
      `${rowsWithDigest} of ${drafts} draft(s) in the last ${span} record a binary but the newest one does not` +
      (current ? `, while the box reports ${tag} at ${shortDigest(current)}` : ", and the model server is not reporting a current digest either") +
      `. Either that draft was answered by a different provider (which records no Ollama digest) or the digest stopped being read; ` +
      `drafts from here on are unattributed.`;
  } else if (!current && last) {
    verdict = "BOX_SILENT";
    verdictLabel =
      `The newest draft in the last ${span} records binary ${shortDigest(last)}${written}, but the model server did ` +
      `not report a current digest for ${tag}, so a re-pull since then would not be visible here.`;
  } else {
    verdict = "NOTHING_ESTABLISHED";
    verdictLabel =
      `Neither the box nor any of the ${drafts} draft(s) in the last ${span} reports a binary for ${tag}. ` +
      `Nothing here can distinguish the current model from the one that wrote these reports.`;
  }

  if (distinctDigests > 1) {
    // The lane switched mid-window: which drafts a radiologist is looking at stops
    // being a single-model question, and that has to be said rather than averaged.
    verdictLabel += ` ${distinctDigests} different binaries produced drafts inside this window.`;
  }

  return {
    ...counts,
    tag,
    drafts,
    rowsWithDigest,
    distinctDigests,
    currentDigest: current,
    lastDraftDigest: last,
    windowHours,
    verdict,
    verdictLabel,
  };
}
