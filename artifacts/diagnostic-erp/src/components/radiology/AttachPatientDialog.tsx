import { useEffect, useMemo, useRef, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { api, HttpError } from "@/lib/fetchApi";
import {
  arrivalLine,
  attachRefusalCode,
  attachUrl,
  candidateBasis,
  candidateLine,
  candidatesUrl,
  heldPatientName,
  needsOverrideReason,
  ATTACH_PATIENT_MISMATCH,
  type AttachPatientAnswer,
  type PatientCandidateRow,
} from "@/lib/attachPatient";

/** How long after the last keystroke the search re-runs. The pool query is an
 *  ILIKE over the patient master on the same box as the PACS, so it is fired on
 *  a pause, not per character. */
const SEARCH_DEBOUNCE_MS = 300;

/**
 * One press to put a patient on a film that arrived with neither a bill nor a
 * resolvable PatientID.
 *
 * The list is the server's ranking, printed with the server's own reasons and
 * the server's own contradictions. Nothing here filters a row out for disagreeing
 * with the demographics — the row that disagrees is frequently the right one,
 * because it is the modality that typed the wrong age, not the register.
 *
 * The plain case is one press. Moving a row that already names a patient is not
 * the plain case: the server refuses it without a written reason, so the reason
 * box appears only over that row, and the press waits for it.
 */
export function AttachPatientDialog({
  open,
  onOpenChange,
  worklistId,
  onAttached,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  worklistId: number | null;
  onAttached: (answer: { patientId: number; overridden: boolean }) => void;
}) {
  const [search, setSearch] = useState("");
  const [debounced, setDebounced] = useState("");
  const [answer, setAnswer] = useState<AttachPatientAnswer | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<number | null>(null);
  const [refusal, setRefusal] = useState<{ code: string | null; message: string } | null>(null);
  const [reasonForRow, setReasonForRow] = useState<number | null>(null);
  const [reason, setReason] = useState("");
  const generation = useRef(0);

  useEffect(() => {
    if (!open) return;
    const t = window.setTimeout(() => setDebounced(search), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(t);
  }, [search, open]);

  useEffect(() => {
    if (!open || worklistId == null) return;
    const mine = ++generation.current;
    setLoading(true);
    setLoadError(null);
    let cancelled = false;
    api
      .get<AttachPatientAnswer>(candidatesUrl(worklistId, debounced))
      .then((next) => {
        if (cancelled || mine !== generation.current) return;
        setAnswer(next);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled || mine !== generation.current) return;
        setAnswer(null);
        setLoadError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, worklistId, debounced]);

  useEffect(() => {
    if (open) return;
    // Close resets everything: a stale reason box or refusal left on the
    // component would be sitting there the next time a different study is
    // opened, and the next press would carry the previous study's words.
    setReason("");
    setReasonForRow(null);
    setRefusal(null);
    setPendingId(null);
  }, [open]);

  async function attach(row: PatientCandidateRow, overrideReason: string | null) {
    if (worklistId == null) return;
    setPendingId(row.patientId);
    setRefusal(null);
    try {
      const result = await api.post<{ success: boolean; overridden?: boolean }>(
        attachUrl(worklistId),
        overrideReason ? { patientId: row.patientId, overrideReason } : { patientId: row.patientId },
      );
      onAttached({ patientId: row.patientId, overridden: result?.overridden === true });
      onOpenChange(false);
    } catch (err: unknown) {
      const code = attachRefusalCode(err);
      setRefusal({
        code,
        message: err instanceof HttpError ? err.message : String(err),
      });
      // The server refused for the reason this dialog predicts. Open the box on
      // the row he pressed instead of telling him to try again, so the correction
      // path stays one screen.
      if (code === ATTACH_PATIENT_MISMATCH) setReasonForRow(row.patientId);
    } finally {
      setPendingId(null);
    }
  }

  const rows = answer?.candidates ?? [];
  const held = heldPatientName(answer ?? { heldPatient: null, linkedBillPatient: null });
  const arrival = arrivalLine(answer?.arrival);

  const body = useMemo(() => {
    if (worklistId == null) {
      // Not the "nothing matched" message: with no row open there was no search,
      // and telling him the register came back empty would send him to the desk.
      return (
        <p className="p-3 text-xs text-muted-foreground" data-testid="attach-patient-no-study">
          No study is open, so there is nothing to attach a patient to.
        </p>
      );
    }
    if (loading && !answer) {
      return <p className="p-3 text-xs text-muted-foreground">Searching the patient register…</p>;
    }
    if (loadError) {
      return (
        <p className="p-3 text-xs text-destructive" data-testid="attach-patient-load-error">
          Could not search the register: {loadError}
        </p>
      );
    }
    if (!rows.length) {
      return (
        <p className="p-3 text-xs text-muted-foreground" data-testid="attach-patient-empty">
          Nothing in the register is like that name. Type part of the name, the UHID or the phone
          number and search again — the film's own spelling is often not the clinic's.
        </p>
      );
    }
    return rows.map((row) => {
      const basis = candidateBasis(row);
      const needsReason = answer ? needsOverrideReason(row, answer) : false;
      const reasoning = reasonForRow === row.patientId;
      const busy = pendingId === row.patientId;
      return (
        <div key={row.patientId} className="border-b px-3 py-2 last:border-b-0">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold leading-tight">{candidateLine(row)}</p>
              {basis.for.length > 0 && (
                <p className="mt-0.5 text-[10px] leading-snug text-emerald-800" data-testid={`attach-patient-basis-${row.patientId}`}>
                  Matches: {basis.for.join("; ")}
                </p>
              )}
              {basis.against.length > 0 && (
                <p className="mt-0.5 text-[10px] leading-snug text-amber-800" data-testid={`attach-patient-caution-${row.patientId}`}>
                  Check first: {basis.against.join("; ")}
                </p>
              )}
            </div>
            <Button
              type="button"
              size="sm"
              variant={needsReason ? "outline" : "default"}
              className="h-7 shrink-0 text-xs"
              disabled={busy || reasoning}
              data-testid={`attach-patient-row-${row.patientId}`}
              onClick={() => {
                if (needsReason && !reasoning) {
                  setReasonForRow(row.patientId);
                  return;
                }
                void attach(row, reasoning && reason.trim() ? reason.trim() : null);
              }}
            >
              {busy
                ? "Attaching…"
                : needsReason
                  ? reasoning
                    ? "Confirm attach"
                    : "Attach instead"
                  : "Attach"}
            </Button>
          </div>
          {reasoning && (
            <div className="mt-2" data-testid={`attach-patient-reason-${row.patientId}`}>
              <p className="text-[10px] leading-snug text-amber-800">
                This row already names {held ?? "another patient"}. Attaching {row.name} moves the
                study, its images and any report on it onto a different patient's record, so the
                server needs the reason and puts it in the audit beside the from/to patient ids.
              </p>
              <Textarea
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="How was the patient verified — wristband, referral letter, UHID on the film?"
                className="mt-1 min-h-[54px] text-xs"
                data-testid="attach-patient-reason-input"
              />
            </div>
          )}
        </div>
      );
    });
  }, [worklistId, loading, answer, loadError, rows, reasonForRow, reason, pendingId, held]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl" data-testid="attach-patient-dialog">
        <DialogHeader>
          <DialogTitle>Attach a patient to this study</DialogTitle>
          <DialogDescription>
            The film arrived without a bill and its PatientID resolves to nobody, so it cannot be
            signed. Pick the patient it belongs to — the study stays in this device's draft backup
            either way, and nothing is signed by this action.
          </DialogDescription>
          {arrival && (
            <p className="text-[11px] leading-snug text-muted-foreground" data-testid="attach-patient-arrival">
              The film says: {arrival}
            </p>
          )}
        </DialogHeader>
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search name, UHID or phone…"
          className="h-8 text-sm"
          data-testid="attach-patient-search"
          autoFocus
        />
        {refusal && (
          <p
            className="rounded border border-destructive/40 bg-destructive/5 p-2 text-[11px] leading-snug text-destructive"
            data-testid="attach-patient-refusal"
          >
            {refusal.message}
          </p>
        )}
        <div className="max-h-80 overflow-y-auto rounded border" data-testid="attach-patient-results">
          {body}
        </div>
      </DialogContent>
    </Dialog>
  );
}
