/**
 * Which AI draft version, if any, may be exported as DICOM SR / FHIR.
 *
 * Pure: no database, no clock, no Drizzle, no provider. `interopService` fetches the
 * study's versions and maps each one to `{ version, validated, readable }`; every
 * branch of the decision lives here so it can be tested without a server.
 *
 * It exists because `validated` alone does not mean "there is something to export".
 * The column was created `BOOLEAN NOT NULL DEFAULT true`
 * (`add_ai_provisional_report_versioning.sql:29`) and the overnight writer passed the
 * constant `true` rather than a verdict, so a stored row could claim "exportable" while
 * the validation contract had never run and the draft held no findings, no impression
 * and no measurement. `buildInteropReport` selected on that boolean and nothing else,
 * so such a study exported: HTTP 200, an SR document persisted, and a report that says
 * nothing about the patient. That path is reproduced here rather than assumed — on a
 * database built from this repo's own migrations, an insert that omitted `validated`
 * stored `true`, and the old predicate accepted it. How many such rows the clinic's
 * live database holds is not measured.
 *
 * And one sentence covered every refusal — "no validated provisional report for
 * study" — which is true whether the lane drafted nothing at all or drafted three
 * versions nobody attested to. Those need different follow-ups, so the rule is stated
 * as three answers, and each refusal names which one:
 *
 *   NO_DRAFT           nothing was ever drafted for this study
 *   NONE_VALIDATED     drafts exist; the validation contract never accepted one
 *   NO_READABLE_TEXT   a draft is validated and carries no report content
 *
 * When several validated versions exist, the newest one that carries content is
 * exported: a study that has anything validated to say is still shipped, and a refusal
 * means nothing validated holds any text at all.
 */
import { hasUsableClinicalDraft } from "../shadowDraftUsability";

export type ExportRefusalReason = "NO_DRAFT" | "NONE_VALIDATED" | "NO_READABLE_TEXT";

/** One draft version, reduced to what the gate asks about it. */
export type ExportCandidate = {
  version: number;
  /** The `validated` column, read from the row — never inferred. */
  validated: boolean;
  /** Whether the stored draft carries anything a report could contain. */
  readable: boolean;
};

export type ExportDecision =
  | {
      exportable: true;
      version: number;
      /** Validated versions NEWER than the exported one that were empty. */
      skippedEmpty: number;
      reason: null;
      detail: null;
    }
  | {
      exportable: false;
      version: null;
      skippedEmpty: 0;
      reason: ExportRefusalReason;
      detail: string;
    };

/**
 * Does this draft contain anything a radiologist could read?
 *
 * The same question the worklist pointer asks (`hasUsableClinicalDraft`), plus the
 * measurements the report builder emits, so the export can never claim a draft is a
 * report while the worklist calls the same row empty.
 */
export function draftCarriesContent(draftJson: unknown): boolean {
  const dj = (draftJson ?? {}) as {
    findings?: Array<{ text?: string | null }> | null;
    impression?: string[] | null;
    measurements?: unknown[] | null;
  };
  if (Array.isArray(dj.measurements) && dj.measurements.length > 0) return true;
  return hasUsableClinicalDraft({
    findings: Array.isArray(dj.findings) ? dj.findings : null,
    impression: Array.isArray(dj.impression) ? dj.impression : null,
  });
}

function refuse(reason: ExportRefusalReason, detail: string): ExportDecision {
  return { exportable: false, version: null, skippedEmpty: 0, reason, detail };
}

/**
 * Decide, for one study, whether an export may happen and of which version.
 *
 * `requestedVersion` pins a specific version (the compare/version-scoped surface).
 * Then the row either is or isn't exportable — an explicit request never falls back to
 * an older version, because the caller asked about that one.
 */
export function decideInteropExport(input: {
  requestedVersion?: number | null;
  drafts: ExportCandidate[];
}): ExportDecision {
  const drafts = Array.isArray(input.drafts) ? input.drafts : [];
  const requested = input.requestedVersion ?? null;

  if (requested != null) {
    const row = drafts.find((d) => d.version === requested);
    if (!row) {
      return refuse(
        "NO_DRAFT",
        `version ${requested} was never drafted for this study (${drafts.length} version(s) exist).`,
      );
    }
    if (!row.validated) {
      return refuse(
        "NONE_VALIDATED",
        `version ${requested} is not validated: the validation contract never accepted it, so it may not be shipped as SR/FHIR.`,
      );
    }
    if (!row.readable) {
      return refuse(
        "NO_READABLE_TEXT",
        `version ${requested} is validated but carries no findings, no impression and no measurement, so the exported document would be empty.`,
      );
    }
    return { exportable: true, version: requested, skippedEmpty: 0, reason: null, detail: null };
  }

  if (drafts.length === 0) {
    return refuse("NO_DRAFT", "No AI draft exists for this study, so there is nothing to export.");
  }

  const validated = drafts
    .filter((d) => d.validated)
    .sort((a, b) => b.version - a.version);
  if (validated.length === 0) {
    return refuse(
      "NONE_VALIDATED",
      `${drafts.length} draft version(s) exist and none is validated: the validation contract never accepted any of them, so none may be shipped as SR/FHIR.`,
    );
  }

  const usableIndex = validated.findIndex((d) => d.readable);
  if (usableIndex === -1) {
    const others = validated.length - 1;
    return refuse(
      "NO_READABLE_TEXT",
      `the newest validated version (v${validated[0].version}) carries no findings, no impression and no measurement` +
        (others > 0 ? `, and neither do the other ${others} validated version(s)` : "") +
        ": an export would be an empty document.",
    );
  }

  return {
    exportable: true,
    version: validated[usableIndex].version,
    skippedEmpty: usableIndex,
    reason: null,
    detail: null,
  };
}
