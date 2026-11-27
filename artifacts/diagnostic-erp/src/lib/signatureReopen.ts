import {
  withdrawalBlockReason,
  type WithdrawableReportRow,
} from "./reportSignatureWithdrawal";

/**
 * signatureReopen.ts — the reporting-workspace half of "I signed it and now it
 * needs changing".
 *
 * The correction path already exists and is audited: POST
 * /api/patient-reports/:id/withdraw-signature nulls the signature, puts the row
 * back to draft, reopens the bound worklist row and writes a hash-chained audit
 * event carrying the reason (`lib/reportSignatureWithdrawal.ts` is its client
 * half). Until now its only caller was Report Hub, so a radiologist who signed
 * at the reading desk had to leave the desk, find the row in a list and re-enter
 * a reason to undo something one click made — which is why the same workspace
 * that shows "Locked — corrections need an administrator" had no way to act on
 * it, and why Settings → Report Style → Font and the ± steppers read as broken
 * rather than as locked (patient-reports.ts:4110 drops the typography nudge for
 * anything signed, on purpose: two PDFs of one signed document is the defect
 * that guard exists to prevent).
 *
 * What this module decides is only WHETHER the workspace may offer that
 * withdrawal. It never unlocks an editor and never edits a signed row in place:
 * the invariant that a signed document is exactly what its signer authorized is
 * kept by removing the signature first, through the same route, with the same
 * attributed audit row. `signedReportCorrectionTruth.test.ts` pins the older
 * lie this replaces — an "Edit report" button that flipped `allowEditSigned` and
 * re-signed an unchanged document — and nothing here reintroduces it.
 */

/**
 * The reason recorded against a workspace reopen. Mandatory server-side
 * (:3530-3534 answers 400 `reason required`), so a one-press control cannot
 * leave it blank; it names the surface and the intent, which is what an audit
 * reader wants, and it is editable nowhere because there is no dialog.
 */
export const REOPEN_WITHDRAWAL_REASON = "Reopened for editing from the reporting workspace";

/** Written by Settings → Radiology → Reading Suite, category `radiology`. */
export const REPORT_FINAL_LOCK_KEY = "report_final_lock";
export const REPORT_FINAL_LOCK_CATEGORY = "radiology";

export type PacsSettingRow = { key: string; value: string | null; category?: string | null };

/**
 * Whether the clinic asked for the hard lock.
 *
 * The comparison is `value === "true"` with no trimming or truthiness, because
 * that is exactly what the switch itself reads (`svOn` in
 * `RadiologySettingsCenter.tsx:373`): a stricter or laxer parse here would let
 * the settings screen show ON while the workspace behaved as OFF. An absent row
 * means OFF, which is the documented trial default.
 */
export function reportFinalLockEnabled(
  rows: readonly PacsSettingRow[] | null | undefined,
): boolean {
  if (!rows?.length) return false;
  const preferred = rows.find(
    (r) => r.key === REPORT_FINAL_LOCK_KEY && r.category === REPORT_FINAL_LOCK_CATEGORY,
  );
  const row = preferred ?? rows.find((r) => r.key === REPORT_FINAL_LOCK_KEY);
  return row?.value === "true";
}

export type ReopenBlock =
  /** No report row behind the study: there is no signature to withdraw. */
  | "no_report_row"
  /** The signature witness has not been read back; the workspace may not guess. */
  | "awaiting_signature_read"
  /** The clinic turned the hard lock on, so correction goes through Report Hub. */
  | "final_lock_on"
  /** Withdrawal would be refused; `withdrawalBlockReason` names which. */
  | "withdrawal_refused";

export type ReopenControl = {
  offer: boolean;
  block: ReopenBlock | null;
  /** Set only with `block === "withdrawal_refused"` — the server's own code. */
  refusalCode: string | null;
  /** What the control says when it is offered. */
  label: string;
  /** Sentence shown in place of the control, or as its tooltip. */
  note: string;
};

export const REOPEN_LABEL = "Withdraw signature and edit";

/**
 * Whether to offer the one-press reopen, and what to say when not.
 *
 * Order matters: the reasons are stated in the order a radiologist would hit
 * them, and "the row has not been read yet" must win over "locked", because the
 * chip above this control already refuses to claim a signature it has not seen
 * (`signedReportDisplayState`, radiologyReportLifecycle.ts:674-686).
 */
export function reopenControl(args: {
  finalLockEnabled: boolean;
  reportId: number | null | undefined;
  report: WithdrawableReportRow | null | undefined;
}): ReopenControl {
  if (!args.reportId) {
    return {
      offer: false,
      block: "no_report_row",
      refusalCode: null,
      label: REOPEN_LABEL,
      note: "This study has no report behind it, so there is no signature to withdraw.",
    };
  }
  if (!args.report) {
    return {
      offer: false,
      block: "awaiting_signature_read",
      refusalCode: null,
      label: REOPEN_LABEL,
      note: "Reading the report's signature before offering anything.",
    };
  }
  const refusal = withdrawalBlockReason(args.report);
  if (refusal === "not_signed") {
    return {
      offer: false,
      block: "withdrawal_refused",
      refusalCode: refusal,
      label: REOPEN_LABEL,
      note: "This report carries no signature to withdraw.",
    };
  }
  if (refusal === "already_verified") {
    return {
      offer: false,
      block: "withdrawal_refused",
      refusalCode: refusal,
      label: REOPEN_LABEL,
      note: "A verified or delivered report cannot be un-signed. Correct it with an amended version in Report Hub.",
    };
  }
  if (refusal === "structured_signed_report") {
    return {
      offer: false,
      block: "withdrawal_refused",
      refusalCode: refusal,
      label: REOPEN_LABEL,
      note: "This report was signed as a structured document, so it is corrected by an amendment rather than by withdrawing the signature.",
    };
  }
  if (args.finalLockEnabled) {
    return {
      offer: false,
      block: "final_lock_on",
      refusalCode: null,
      label: REOPEN_LABEL,
      note: "Report locking is ON in Settings → Radiology → Reading Suite, so corrections go through Report Hub → Withdraw.",
    };
  }
  return {
    offer: true,
    block: null,
    refusalCode: null,
    label: REOPEN_LABEL,
    note:
      "Withdraws the signature so this report can be edited again. The reason and your name are recorded "
      + "against the report, the text itself is not changed, and it must be signed again when you are done.",
  };
}
