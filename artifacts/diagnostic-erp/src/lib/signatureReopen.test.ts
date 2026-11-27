/**
 * signatureReopen.test.ts — the one-press way back from a signature.
 *
 * THE GAP UNDER GUARD
 *   The reporting workspace told a radiologist the signed report was locked and
 *   had no way to unlock it. The withdrawal route that does unlock it existed,
 *   worked and was audited, and its only caller was Report Hub — a different
 *   page, with a reason box to type into. Meanwhile Settings → Radiology →
 *   Reading Suite had a "Lock report after Final sign-off" switch that nothing
 *   read: the sentence it documented ("OFF: you can keep editing after
 *   Finalize") was false in both positions, because the server refuses an
 *   in-place edit of a signed report either way.
 *
 *   So this guards four things that fail independently:
 *     1. the decision table — which rows get the button, and what each refusal
 *        says — including that it agrees with the gate Report Hub already uses,
 *        rather than being a second opinion about what can be withdrawn;
 *     2. the switch actually being read by the same key/category the settings
 *        page writes, and read the same way (`value === "true"`);
 *     3. the store flag that `refuseSignedMutation` reads coming off only after
 *        the server confirms the withdrawal — a refusal must leave the lock
 *        exactly where it was;
 *     4. that the workspace renders the decision. A correct module nobody
 *        mounts is the defect this file was written for once already.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  REOPEN_LABEL,
  REOPEN_WITHDRAWAL_REASON,
  REPORT_FINAL_LOCK_CATEGORY,
  REPORT_FINAL_LOCK_KEY,
  reportFinalLockEnabled,
  reopenControl,
  type PacsSettingRow,
  type ReopenControl,
} from "./signatureReopen";
import { canWithdrawSignature, type WithdrawableReportRow } from "./reportSignatureWithdrawal";
import { useWorkspace } from "@/lib/zai-workspace/store";

const here = dirname(fileURLToPath(import.meta.url));

/** A row the workspace holds for a signed-but-not-verified legacy report. */
const signedRow: WithdrawableReportRow = {
  status: "pending_verification",
  signedAt: "2026-11-27T01:20:00.000Z",
  signedByName: "A. Synthetic",
};
const draftRow: WithdrawableReportRow = { status: "draft", signedAt: null };
const verifiedRow: WithdrawableReportRow = { status: "verified", signedAt: "2026-11-27T01:20:00.000Z" };
const deliveredRow: WithdrawableReportRow = { status: "delivered", signedAt: "2026-11-27T01:20:00.000Z" };
const structuredSignedRow: WithdrawableReportRow = {
  status: "draft",
  signedAt: "2026-11-27T01:20:00.000Z",
  structuredJson: { audit: { signature: { state: "final" } } },
};

function controlFor(report: WithdrawableReportRow | null, finalLockEnabled = false): ReopenControl {
  return reopenControl({ finalLockEnabled, reportId: report ? 42 : null, report });
}

describe("reportFinalLockEnabled — the switch means what the settings page says", () => {
  const row = (value: string | null, category = REPORT_FINAL_LOCK_CATEGORY): PacsSettingRow =>
    ({ key: REPORT_FINAL_LOCK_KEY, value, category });

  it("is OFF when nothing has been written, which is the documented trial default", () => {
    expect(reportFinalLockEnabled(null)).toBe(false);
    expect(reportFinalLockEnabled(undefined)).toBe(false);
    expect(reportFinalLockEnabled([])).toBe(false);
    expect(reportFinalLockEnabled([{ key: "other", value: "true" }])).toBe(false);
  });

  it("reads ON exactly the way the switch reads ON", () => {
    // RadiologySettingsCenter's svOn() parses `value === "true"` and nothing
    // else. A parse here that also accepted "1" or "TRUE" would let the
    // settings screen show OFF while the workspace behaved as ON — and the
    // button would vanish for a clinic that never turned the lock on.
    expect(reportFinalLockEnabled([row("true")])).toBe(true);
    for (const value of ["1", "TRUE", "True", " true", "true ", "on", "", null]) {
      expect(reportFinalLockEnabled([row(value)]), `value ${JSON.stringify(value)}`).toBe(false);
    }
  });

  it("prefers the canonical radiology row over a stray row of the same key", () => {
    // pacs-settings is a flat key/value store with a category column, and a
    // second surface can write the same key under a different category. The
    // settings page writes `category: "radiology"`, so that row wins — the same
    // preference the page's own canonical lookup applies.
    expect(reportFinalLockEnabled([row("false"), { key: REPORT_FINAL_LOCK_KEY, value: "true", category: "general" }]))
      .toBe(false);
    expect(reportFinalLockEnabled([{ key: REPORT_FINAL_LOCK_KEY, value: "true", category: "general" }])).toBe(true);
  });
});

describe("reopenControl — who gets the button, and what the rest are told", () => {
  it("offers the withdrawal for a legacy-signed row when the clinic has not locked it", () => {
    const control = controlFor(signedRow);
    expect(control.offer).toBe(true);
    expect(control.block).toBeNull();
    expect(control.label).toBe(REOPEN_LABEL);
  });

  it("states in the offer what the press does, because the button is not self-explanatory", () => {
    // Withdrawal is not cosmetic: the study reopens, the signature is gone, and
    // the report has to be signed again. The radiologist has to know that before
    // pressing, not after.
    const note = controlFor(signedRow).note;
    expect(note).toMatch(/withdraw/i);
    expect(note).toMatch(/reason/i);
    expect(note).toMatch(/signed again/i);
    expect(note).toMatch(/text itself is not changed/i);
  });

  it("refuses to offer anything for a row the server would refuse", () => {
    expect(controlFor(draftRow).block).toBe("withdrawal_refused");
    expect(controlFor(draftRow).refusalCode).toBe("not_signed");
    expect(controlFor(verifiedRow).refusalCode).toBe("already_verified");
    expect(controlFor(deliveredRow).refusalCode).toBe("already_verified");
    expect(controlFor(structuredSignedRow).refusalCode).toBe("structured_signed_report");
    for (const control of [controlFor(draftRow), controlFor(verifiedRow), controlFor(structuredSignedRow)]) {
      expect(control.offer).toBe(false);
    }
  });

  it("says where the correction goes for the states that cannot withdraw", () => {
    // Silence reads as "look harder". These three rows are the ones the server
    // answers 409 for, so the workspace names the path that does work.
    expect(controlFor(verifiedRow).note).toMatch(/Report Hub/);
    expect(controlFor(verifiedRow).note).toMatch(/amend/i);
    expect(controlFor(structuredSignedRow).note).toMatch(/amend/i);
  });

  it("agrees with Report Hub's own gate on every row, in both directions", () => {
    // The one decision table for both surfaces. If these two diverge, the
    // workspace shows a button Report Hub hides, or hides one that works — and
    // nothing else in the repo notices, because each surface tests its own.
    for (const report of [signedRow, draftRow, verifiedRow, deliveredRow, structuredSignedRow]) {
      expect(controlFor(report).offer, JSON.stringify(report)).toBe(canWithdrawSignature(report));
    }
  });

  it("withholds the shortcut when the clinic turned the hard lock on, and names Report Hub", () => {
    const control = controlFor(signedRow, true);
    expect(control.offer).toBe(false);
    expect(control.block).toBe("final_lock_on");
    expect(control.note).toMatch(/Report Hub/);
  });

  it("ranks a refusal above the lock switch", () => {
    // A verified row under lock ON must still be told it is verified, not sent
    // to a Report Hub withdrawal that would also be refused. Swap these two
    // branches and every locked clinic gets the wrong remedy.
    expect(controlFor(verifiedRow, true).block).toBe("withdrawal_refused");
    expect(controlFor(verifiedRow, true).refusalCode).toBe("already_verified");
  });

  it("never claims a signature it has not read yet", () => {
    // The report row arrives asynchronously. Offering a withdrawal before that
    // read lands would be a button on a guess about whether there is anything
    // to withdraw — the same fabrication `signedReportDisplayState` refuses.
    const control = reopenControl({ finalLockEnabled: false, reportId: 42, report: null });
    expect(control.offer).toBe(false);
    expect(control.block).toBe("awaiting_signature_read");
    expect(controlFor(null)).toMatchObject({ block: "no_report_row", offer: false });
    expect(reopenControl({ finalLockEnabled: false, reportId: 0, report: signedRow }).block).toBe("no_report_row");
  });

  it("keeps the prefilled reason usable, because the route answers 400 to a blank one", () => {
    // patient-reports.ts requires a reason before it reads the row at all, so a
    // one-press control with an empty reason is a click that cannot work.
    expect(REOPEN_WITHDRAWAL_REASON.trim().length).toBeGreaterThan(0);
  });
});

describe("the withdrawal the control performs", () => {
  const hook = readFileSync(
    resolve(here, "../hooks/radiology-workspace/useSignatureReopen.ts"),
    "utf8",
  );
  const overlays = readFileSync(
    resolve(here, "../components/radiology/workspace/WorkspaceOverlays.tsx"),
    "utf8",
  );
  const shareHook = readFileSync(
    resolve(here, "../hooks/radiology-workspace/useWorkspaceExportShare.ts"),
    "utf8",
  );
  const settingsPage = readFileSync(resolve(here, "../pages/RadiologySettingsCenter.tsx"), "utf8");
  const reportHub = readFileSync(resolve(here, "../pages/ReportHub.tsx"), "utf8");

  /**
   * Production source with its comments removed.
   *
   * Three of the pins below ask whether the hook PERFORMS something. A
   * `toContain` on the raw text answers that question wrongly in one specific
   * way: commenting the call out leaves the sentence intact and the test green,
   * which is how a guard ends up certifying a corpse. `signedReportCorrectionTruth.test.ts`
   * strips for the same reason.
   */
  function stripComments(src: string): string {
    return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  }
  const hookCode = stripComments(hook);

  it("goes through the shared client, not a second copy of the endpoint", () => {
    expect(hookCode).toContain("withdrawReportSignature(reportId, REOPEN_WITHDRAWAL_REASON)");
    expect(hook).not.toContain("/withdraw-signature");
    // The workspace's report row already carries lifecycle.structuredSigned, and
    // without it the gate would offer withdrawal on a structured-signed report
    // — the one state Report Hub deliberately passes for exactly that reason.
    expect(stripComments(shareHook)).toContain("structuredSigned: finalReport.lifecycle?.structuredSigned,");
  });

  it("clears the same-session signed flag and drops the two worklist caches, on success only", () => {
    // `contentLocked` is `(isFinalized || studyIsSignedElsewhere) && !allowEditSigned`.
    // The store flag is written only by completeFinalize, so without this the
    // editors stay shut on a row the server has already returned to draft.
    // The cache drop is the other half of the same act: the route reverted the
    // worklist row server-side, and `["pacs-worklist-detail", studyId]` is what
    // `studyIsSignedElsewhere` reads with a 60-second staleTime, so without the
    // invalidation the desk keeps locking a report that is a draft again.
    expect(hookCode).toContain("useWorkspace.getState().reopenAfterWithdrawal()");
    expect(hookCode).toContain("invalidateWorklistCachesAfterWithdrawal(qc);");
    expect(hookCode).toContain('queryKey: ["workspace-final-report"]');
    const refused = hookCode.indexOf("if (!outcome.withdrawn) {");
    const bail = hookCode.indexOf("return;", refused);
    const cleared = hookCode.indexOf("useWorkspace.getState().reopenAfterWithdrawal()");
    const dropped = hookCode.indexOf("invalidateWorklistCachesAfterWithdrawal(qc);");
    expect(refused).toBeGreaterThan(-1);
    expect(bail).toBeGreaterThan(refused);
    expect(cleared, "a refusal must leave the lock exactly where it was").toBeGreaterThan(bail);
    expect(dropped, "a refusal changed nothing, so dropping the cache there is a flicker").toBeGreaterThan(bail);
  });

  it("flips only the signed flag, and leaves the completion bookkeeping alone", () => {
    const before = useWorkspace.getState().completedStudyIds.size;
    useWorkspace.setState({ isFinalized: true });
    expect(useWorkspace.getState().isFinalized).toBe(true);
    useWorkspace.getState().reopenAfterWithdrawal();
    expect(useWorkspace.getState().isFinalized).toBe(false);
    expect(useWorkspace.getState().completedStudyIds.size).toBe(before);
  });

  it("renders the control the decision table produced, and nothing else", () => {
    // The wording is not typed in the view: an overlay-local string is a second
    // copy of a promise no test reads.
    expect(overlays).toContain("{signatureReopen.control.label}");
    expect(overlays).toContain("signatureReopen.control.offer &&");
    expect(overlays).toContain('data-testid="signed-report-reopen"');
    expect(overlays).toContain("void signatureReopen.withdraw()");
    expect(overlays).toContain("disabled={signatureReopen.busy}");
    expect(overlays).not.toContain('"Withdraw signature and edit"');
  });

  it("does not reintroduce the in-place unlock it replaced", () => {
    // signedReportCorrectionTruth.test.ts pins the same rule for the banner
    // block; this is the whole file, because the new control sits next to it.
    expect(overlays).not.toContain("setAllowEditSigned(true)");
    expect(hook).not.toContain("setAllowEditSigned(true)");
  });

  it("is wired into the workspace's view-model, not just written", () => {
    const clinicalUi = readFileSync(
      resolve(here, "../hooks/radiology-workspace/useWorkspaceClinicalUi.tsx"),
      "utf8",
    );
    expect((clinicalUi.match(/signatureReopen,/g) ?? []).length).toBe(2);
    expect(shareHook).toContain("const signatureReopen = useSignatureReopen({");
  });

  it("reads the switch under the key and category the settings page writes", () => {
    // Drift here is invisible to both files and visible to the clinic: the
    // workspace would read the lock as OFF forever, or the shortcut would
    // disappear while the settings screen showed OFF.
    expect(REPORT_FINAL_LOCK_KEY).toBe("report_final_lock");
    expect(REPORT_FINAL_LOCK_CATEGORY).toBe("radiology");
    expect(settingsPage).toContain('key: "report_final_lock", value: String(v), category: "radiology"');
  });

  it("leaves Report Hub's withdrawal ungated, because ON means Report Hub only", () => {
    // The ruling this implements: the switch withholds the WORKSPACE shortcut.
    // Gating Report Hub with it would leave a locked clinic with no correction
    // path at all — the switch's own help text says so.
    expect(reportHub).not.toContain("report_final_lock");
    expect(reportHub).toContain("await withdrawReportSignature(report.id, reason)");
  });
});
