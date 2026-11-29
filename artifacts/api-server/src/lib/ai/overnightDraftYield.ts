/**
 * Overnight draft yield — what the last N hours of drafts say about the lane.
 * Pure: no DB, no clock, no imports, so a test can run it without either.
 *
 * It exists because the stale-circuit-breaker outage that spent ~100 days of
 * overnight studies (fixed in #1494) was invisible on every screen the clinic
 * has: the job reported success, the queue drained, the worker stayed healthy,
 * and nothing said that zero model answers had been validated. Job completion is
 * a technical fact; "did a checked draft come out" is the clinical one.
 *
 * The counts come from one aggregate query over `ai_shadow_drafts`, reading the
 * attestation the pipeline writes into `draft_json` (#1503).
 */

export interface DraftYieldCounts {
  /** Draft rows written inside the window. */
  drafts: number;
  /** Rows carrying an attestation block at all (absent before #1503 deployed). */
  attested: number;
  /** Rows the export gate accepts (`validated = true`). */
  validated: number;
  /** Attested rows where the gateway never looked at the model's answer. */
  skippedValidation: number;
  /** Attested rows where validation ran but no readable text survived. */
  noUsableText: number;
  /** Attested rows marked `validated = true` the attestation does not support. */
  inconsistent: number;
}

export type DraftYieldVerdict =
  | "NO_TRAFFIC"
  | "NOT_ATTESTED"
  | "NOT_VALIDATING"
  | "PARTIAL"
  | "VALIDATING";

export interface DraftYield extends DraftYieldCounts {
  windowHours: number;
  verdict: DraftYieldVerdict;
  /** One sentence an operator can act on — the panel prints this verbatim. */
  verdictLabel: string;
}

export function classifyOvernightDraftYield(counts: DraftYieldCounts, windowHours: number): DraftYield {
  const drafts = Math.max(0, counts.drafts);
  const attested = Math.max(0, counts.attested);
  const validated = Math.max(0, counts.validated);
  const skippedValidation = Math.max(0, counts.skippedValidation);
  const noUsableText = Math.max(0, counts.noUsableText);
  const inconsistent = Math.max(0, counts.inconsistent);
  const span = `${windowHours} h`;

  let verdict: DraftYieldVerdict;
  let verdictLabel: string;

  if (drafts === 0) {
    verdict = "NO_TRAFFIC";
    verdictLabel = `No draft was written in the last ${span} — nothing to judge. This is not the same as the lane working: check the queue and the night window.`;
  } else if (attested === 0) {
    verdict = "NOT_ATTESTED";
    verdictLabel = `${drafts} draft(s) in the last ${span}, none carrying an attestation — they were written by a build older than the attestation fix, so this window cannot answer whether validation ran.`;
  } else if (validated === 0) {
    verdict = "NOT_VALIDATING";
    verdictLabel =
      `0 of ${drafts} draft(s) in the last ${span} were validated, so none is exportable and none is ` +
      `sign-out-able: ${skippedValidation} never reached the validation contract and ${noUsableText} ` +
      `came back with no readable report text.`;
  } else if (validated < drafts) {
    verdict = "PARTIAL";
    verdictLabel =
      `${validated} of ${drafts} draft(s) in the last ${span} were validated: ` +
      `${skippedValidation} skipped validation, ${noUsableText} produced no readable text.`;
  } else {
    verdict = "VALIDATING";
    verdictLabel = `All ${drafts} draft(s) in the last ${span} were validated and carry readable report text.`;
  }

  if (inconsistent > 0) {
    // A partial rollout or a writer that bypasses the gate: the column and the
    // row's own evidence disagree, which is exactly the state that hid the
    // 100-day outage, so it is said out loud rather than averaged away.
    verdictLabel += ` ${inconsistent} row(s) claim validated while their own attestation contradicts it.`;
  }

  return { ...counts, drafts, attested, validated, skippedValidation, noUsableText, inconsistent, windowHours, verdict, verdictLabel };
}
