import { useCallback, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/fetchApi";
import {
  invalidateWorklistCachesAfterWithdrawal,
  withdrawReportSignature,
  type QueryCacheInvalidator,
  type WithdrawableReportRow,
} from "@/lib/reportSignatureWithdrawal";
import {
  REOPEN_WITHDRAWAL_REASON,
  reportFinalLockEnabled,
  reopenControl,
  type PacsSettingRow,
  type ReopenControl,
} from "@/lib/signatureReopen";
import { useWorkspace } from "@/lib/zai-workspace/store";

/**
 * useSignatureReopen — the signed-report chip's one-press way back.
 *
 * `signatureReopen.ts` decides WHETHER the workspace may offer the withdrawal
 * this performs; this hook is the performing half, kept separate so the
 * decision stays testable in node and the side effects live where the query
 * client and the toast already are.
 *
 * It withdraws, it does not unlock. That distinction is the whole point: the
 * alternative — flipping `allowEditSigned` — was tried and removed, because the
 * server refuses a draft write on a signed study (`assertDraftWritable` answers
 * 409 REPORT_LOCKED) and re-finalize returns the existing row untouched, so the
 * radiologist retyped a report that never changed and signed it again.
 * `signedReportCorrectionTruth.test.ts` pins that history.
 */

type ToastFn = ReturnType<typeof import("@/hooks/use-toast").useToast>["toast"];

export type SignatureReopen = {
  control: ReopenControl;
  /** True while the withdrawal request is in flight; the button is disabled then. */
  busy: boolean;
  withdraw: () => Promise<void>;
};

export function useSignatureReopen(args: {
  /** The report bound to the open study, as the workspace resolves it. */
  reportId: number | null | undefined;
  /** GET /api/patient-reports/:id's row, or null until that read lands. */
  report: WithdrawableReportRow | null | undefined;
  qc: QueryCacheInvalidator;
  toast: ToastFn;
}): SignatureReopen {
  const { reportId, report, qc, toast } = args;

  // Same key, same staleTime the voice settings already use, so the lock switch
  // costs no extra request when the workspace has already read it.
  const { data: pacsSettingsRows } = useQuery<PacsSettingRow[]>({
    queryKey: ["pacs-settings"],
    queryFn: () => api.get("/api/radiology/pacs-settings"),
    staleTime: 5 * 60_000,
  });

  const control = reopenControl({
    finalLockEnabled: reportFinalLockEnabled(pacsSettingsRows),
    reportId,
    report,
  });

  const [busy, setBusy] = useState(false);

  const withdraw = useCallback(async () => {
    if (!reportId || busy) return;
    setBusy(true);
    try {
      const outcome = await withdrawReportSignature(reportId, REOPEN_WITHDRAWAL_REASON);
      if (!outcome.withdrawn) {
        // Nothing changed on the server, so nothing is invalidated here: a
        // refetch would land on the same signed row and the refusal would read
        // as a flicker rather than as a no. The server's own sentence is the
        // description — it is the one that knows whether this is the signer
        // gate, a DELIVERED worklist row, or a row that stopped being signed
        // in another tab.
        toast({
          title: "Signature still in place",
          description: outcome.error,
          variant: "destructive",
        });
        return;
      }
      // The row is draft again server-side. These three reads are what the
      // workspace decides its own locks from, and none of them refetches by
      // themselves: `isFinalized` is this session's own signed witness, the
      // worklist detail is what `studyIsSignedElsewhere` reads, and the report
      // row is what the badge and `printFormatLocked` — the Font/Spacing
      // steppers' own disable — read.
      useWorkspace.getState().reopenAfterWithdrawal();
      invalidateWorklistCachesAfterWithdrawal(qc);
      void qc.invalidateQueries({ queryKey: ["workspace-final-report"] });
      toast({
        title: "Signature withdrawn",
        description: "The report is a draft again and the editors are open. Sign it once more when it is right.",
      });
    } finally {
      setBusy(false);
    }
  }, [reportId, busy, qc, toast]);

  return { control, busy, withdraw };
}
