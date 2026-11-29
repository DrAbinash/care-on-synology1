/**
 * AI Draft Panel — Phase P3 / Gate G11.
 *
 * Surfaces SHADOW / overnight AI drafts. Accept/Edit STAGE proposals for the
 * Report Composer Apply culture — they do NOT write the report directly.
 * Apply (Composer / staged Apply) materializes text. AI never signs.
 */
import { useEffect, useState, useCallback, useRef } from "react";
import { Bot, Check, Pencil, X, ChevronDown, ChevronUp, ShieldCheck, AlertTriangle, Image as ImageIcon } from "lucide-react";
import { aiClient, type AiEnablement, type AiWorkspaceDraft } from "../../lib/aiClient";
import { describeAiGenerateFailure, describeAiGenerateOutcome } from "../../lib/aiDraftGenerateOutcome";
import {
  ARRIVAL_POLL_MS,
  describeArrival,
  judgeArrival,
  type ArrivalVerdict,
} from "../../lib/aiDraftArrival";
import {
  clearFeedbackFailure,
  feedbackKey,
  pendingForDraft,
  recordFeedbackFailure,
  describeFeedbackFailures,
  type FeedbackLedger,
} from "../../lib/aiDraftFeedbackOutcome";
import { formatFindingForInsertion, shouldStageOnAction, type DraftAction } from "../../lib/aiDraftBinding";

interface Props {
  studyInstanceUid: string | null;
  modality: string | null;
  /**
   * Stage accepted/edited findings for Composer-style review + Apply.
   * Must NOT silently write the report editor.
   */
  onStageProposal?: (proposal: { findingKey: string; text: string; draftId?: number | string | null }) => void;
  /** @deprecated Prefer onStageProposal — kept for non-workspace callers. */
  onInsertText?: (text: string) => void;
  /** When true (e.g. worklist deep-link ?ai=1), keep the panel expanded. */
  preferOpen?: boolean;
  /** When true (Reporting Workspace), Accept stages; never inserts. */
  composerReviewOnly?: boolean;
  /**
   * `floating` — fixed bottom-right overlay (legacy workspace).
   * `rail` — in-flow card for Orient / right Copilot rail (default reporting workspace).
   */
  variant?: "floating" | "rail";
}

export function AiDraftPanel({
  studyInstanceUid,
  modality,
  onStageProposal,
  onInsertText,
  preferOpen = false,
  composerReviewOnly = false,
  variant = "floating",
}: Props) {
  const [enablement, setEnablement] = useState<AiEnablement | null>(null);
  const [draft, setDraft] = useState<AiWorkspaceDraft | null>(null);
  // Floating overlay starts minimized so it does not cover the report editor.
  // Orient-rail embedding starts open so the draft is reachable without an extra click.
  const [open, setOpen] = useState(() => variant === "rail" || preferOpen === true);
  const [busy, setBusy] = useState(false);
  const [handled, setHandled] = useState<Record<string, DraftAction>>({});
  /** What the last "Generate Draft with AI" press actually did, in the server's own words. */
  const [generateNote, setGenerateNote] = useState<string | null>(null);
  /** Where the watch for that press got to. Own state, because it must outlive `generateNote`. */
  const [arrival, setArrival] = useState<{ kind: ArrivalVerdict["kind"]; text: string } | null>(null);
  /** A draft that landed while another one was open, held back until the radiologist asks for it. */
  const [newerDraft, setNewerDraft] = useState<AiWorkspaceDraft | null>(null);
  const arrivalTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * Bumped whenever a watch stops owning the panel (study switch, modality switch,
   * unmount, re-press). A poll that answers after that is about a film nobody is
   * looking at, and writing it would put another patient's draft on this screen.
   */
  const arrivalToken = useRef(0);

  const stopArrivalWatch = useCallback(() => {
    arrivalToken.current += 1;
    if (arrivalTimer.current != null) {
      clearTimeout(arrivalTimer.current);
      arrivalTimer.current = null;
    }
  }, []);
  /**
   * Presses whose feedback POST never reached the server, kept so the radiologist
   * can send the SAME action again. The report-side stage is never rolled back —
   * this ledger is only about the record the AI dataset is built from.
   */
  const [feedbackPending, setFeedbackPending] = useState<FeedbackLedger>({});
  const [feedbackRetrying, setFeedbackRetrying] = useState(false);

  useEffect(() => {
    if (preferOpen === true || variant === "rail") setOpen(true);
    else if (variant === "floating") setOpen(false);
  }, [preferOpen, studyInstanceUid, variant]);

  // Resolve enablement (gates the whole panel).
  useEffect(() => {
    let alive = true;
    aiClient.getPolicy(modality).then((e) => { if (alive) setEnablement(e); }).catch(() => { if (alive) setEnablement(null); });
    return () => { alive = false; };
  }, [modality]);

  const loadDraft = useCallback(() => {
    if (!studyInstanceUid) return;
    aiClient
      .getDraft(studyInstanceUid, modality)
      .then((d) => setDraft(d))
      .catch(() => setDraft(null));
  }, [studyInstanceUid, modality]);

  useEffect(() => {
    if (enablement?.visibleToRadiologist && studyInstanceUid) loadDraft();
  }, [enablement, studyInstanceUid, loadDraft]);

  // Reset the per-finding accept/edit/reject state whenever the study changes or
  // a NEW draft version loads. The panel is reused (not remounted) across studies
  // in the workspace, so without this the `handled` map from a prior study leaks
  // in — positional finding keys (f0/f1…) collide and the new study's findings
  // render as already-handled and become silently un-insertable (P5 fix).
  useEffect(() => {
    setHandled({});
    // A refusal belongs to the study it was refused on, and it is answered the
    // moment a draft for this study actually arrives — neither note survives a
    // study switch or the draft it was talking about.
    setGenerateNote(null);
    // `feedbackPending` is deliberately NOT reset here. An unsent record is still
    // unsent when the radiologist comes back, and dropping it would recreate the
    // silent loss this panel exists to prevent. Cross-study leakage is impossible
    // instead: every entry carries its `draftId` and the box below renders only the
    // entries for the draft on screen.
  }, [studyInstanceUid, draft?.draftId]);

  // Arrival belongs to the film it was pressed on, so it resets on the study — and only
  // the study — not on `draft?.draftId`: the "has arrived" line is written in the same
  // breath as the new draft, and clearing it on that id change would delete it instantly.
  useEffect(() => {
    setArrival(null);
    setNewerDraft(null);
    return stopArrivalWatch;
  }, [studyInstanceUid, modality, stopArrivalWatch]);

  /**
   * Follow one successful enqueue through to the draft it promised. Started only when the
   * server said `enqueued: true`, because that is the only answer that creates an obligation.
   */
  const watchForDraft = (shownDraftId: number | null, jobId: number | null, uid: string) => {
    stopArrivalWatch();
    const token = arrivalToken.current;
    const startedAt = Date.now();
    let pollErrors = 0;
    const mine = () => arrivalToken.current === token;
    // Which sentence this press owes depends on what was on screen when it happened: "no
    // draft yet" is a true statement about an empty panel and a false one about a panel
    // already showing an older version.
    const hasDraft = shownDraftId != null;
    const say = (verdict: ArrivalVerdict) =>
      setArrival({
        kind: verdict.kind,
        text: describeArrival(verdict, { jobId, waitedMs: Date.now() - startedAt, pollErrors, hasDraft }),
      });

    const tick = async () => {
      arrivalTimer.current = null;
      let fetched: AiWorkspaceDraft | null = null;
      try {
        fetched = await aiClient.getDraft(uid, modality);
      } catch {
        // A poll that did not reach the server is not an answer about the draft. Keep the
        // watch running, but count it so the line cannot read as three clean checks.
        pollErrors += 1;
      }
      if (!mine()) return;
      const verdict = judgeArrival({
        shownDraftId,
        fetchedDraftId: fetched?.draftId ?? null,
        elapsedMs: Date.now() - startedAt,
      });
      if (verdict.kind === "arrived" && fetched) {
        // Safe to place directly: an empty panel has nothing to disturb, and a panel with no
        // draft cannot have staged anything (`act` returns early on `!draft`).
        setDraft(fetched);
        setNewerDraft(null);
        say(verdict);
        return;
      }
      if (verdict.kind === "newer_version" && fetched) {
        // Held, not applied: `handled` resets when `draft?.draftId` moves, so swapping here
        // would quietly un-accept the findings the radiologist has already worked through.
        setNewerDraft(fetched);
        say(verdict);
        return;
      }
      say(verdict);
      if (verdict.kind === "expired") return;
      arrivalTimer.current = setTimeout(() => void tick(), ARRIVAL_POLL_MS);
    };

    setArrival({ kind: "waiting", text: describeArrival({ kind: "waiting" }, { jobId, hasDraft }) });
    arrivalTimer.current = setTimeout(() => void tick(), ARRIVAL_POLL_MS);
  };

  const showNewerDraft = () => {
    if (!newerDraft) return;
    const shown = newerDraft;
    setNewerDraft(null);
    stopArrivalWatch();
    setArrival(null);
    setDraft(shown);
  };

  const act = async (finding: { key: string; text: string; laterality?: string }, action: DraftAction) => {
    if (!draft) return;
    setHandled((h) => ({ ...h, [finding.key]: action }));
    const insertText = formatFindingForInsertion(finding);
    if (shouldStageOnAction(action)) {
      if (composerReviewOnly || onStageProposal) {
        onStageProposal?.({
          findingKey: finding.key,
          text: insertText,
          draftId: draft.draftId,
        });
      } else if (onInsertText) {
        // Legacy non-workspace binding
        onInsertText(insertText);
      }
    }
    const editedText = shouldStageOnAction(action) ? insertText : undefined;
    const key = feedbackKey(draft.draftId, finding.key);
    try {
      await aiClient.feedback(draft.draftId, {
        studyInstanceUid: draft.studyInstanceUid, findingKey: finding.key, action, editedText,
      });
      setFeedbackPending((l) => clearFeedbackFailure(l, key));
    } catch {
      // The press itself is never undone — only the record is kept for one retry.
      setFeedbackPending((l) => recordFeedbackFailure(l, key, {
        draftId: draft.draftId,
        findingKey: finding.key,
        action, studyInstanceUid: draft.studyInstanceUid, editedText,
      }));
    }
  };

  /** Re-sends exactly the presses still missing, and drops each one as the server takes it. */
  const retryFeedback = async () => {
    const stale = pendingForDraft(feedbackPending, draft?.draftId);
    if (stale.length === 0) return;
    setFeedbackRetrying(true);
    for (const entry of stale) {
      const key = feedbackKey(entry.draftId, entry.findingKey);
      try {
        await aiClient.feedback(entry.draftId, {
          studyInstanceUid: entry.studyInstanceUid,
          findingKey: entry.findingKey,
          action: entry.action,
          editedText: entry.editedText,
        });
        setFeedbackPending((l) => clearFeedbackFailure(l, key));
      } catch {
        // Stays in the ledger; the sentence keeps counting it and the press stays offered.
      }
    }
    setFeedbackRetrying(false);
  };

  const acceptAll = async () => {
    const findings = draft?.findings ?? [];
    if (!draft || findings.length === 0) return;
    const verb = composerReviewOnly || onStageProposal
      ? `Stage all ${findings.length} grounded finding(s) for Composer review? Apply still required.`
      : `Insert all ${findings.length} grounded finding(s) into the report? You can still edit them.`;
    if (!window.confirm(verb)) return;
    for (const f of findings) if (!handled[f.key]) await act(f, "accept");
  };

  const generate = async () => {
    if (!studyInstanceUid) return;
    setBusy(true);
    setGenerateNote(null);
    // A second press replaces the first watch rather than stacking on it: the newest press is
    // the promise that is live, and two pollers would each write the same one line.
    stopArrivalWatch();
    const tokenAtPress = arrivalToken.current;
    const shownAtPress = draft?.draftId ?? null;
    const uid = studyInstanceUid;
    setArrival(null);
    setNewerDraft(null);
    // The server answers this call with `{ enqueued, reason }` and the reason is the
    // whole story — `schedulerService.ts` refuses with "master flag off", a duplicate
    // notice, or the scheduler's own deferral text, and `routes/aiClinical.ts:82,88`
    // answers 403 when AI is off for the account or the modality. Discarding the
    // answer, which is what this call used to do, left the spinner stopping on a
    // study that was never queued, so a refusal and a broken button looked identical.
    // The sentence itself lives in `lib/aiDraftGenerateOutcome.ts`, where every branch
    // is tested; this component only decides where it appears — and, since this leg,
    // whether an accepted press is then followed through by `watchForDraft`.
    try {
      const outcome = await aiClient.generate(studyInstanceUid, modality);
      setGenerateNote(describeAiGenerateOutcome(outcome));
      // Only `enqueued: true` buys a watch. A refusal has nothing arriving, and polling
      // after one would end in "still no AI draft" on top of the real answer.
      if (outcome?.enqueued && arrivalToken.current === tokenAtPress) {
        watchForDraft(shownAtPress, outcome.jobId ?? null, uid);
      }
    } catch (e) {
      setGenerateNote(describeAiGenerateFailure(e));
    } finally {
      setBusy(false);
    }
  };

  // Hard gate: invisible unless AI is enabled AND visible for this radiologist.
  if (!enablement?.visibleToRadiologist || !studyInstanceUid) return null;

  const unsentFeedback = pendingForDraft(feedbackPending, draft?.draftId);
  const shellClass =
    variant === "rail"
      ? "w-full rounded-lg border border-indigo-300 bg-white shadow-sm dark:bg-neutral-900 dark:border-indigo-700"
      : "fixed bottom-4 right-4 z-50 w-96 max-w-[95vw] rounded-lg border border-indigo-300 bg-white shadow-xl dark:bg-neutral-900 dark:border-indigo-700";
  const bodyMaxClass = variant === "rail" ? "max-h-[min(40vh,28rem)]" : "max-h-[60vh]";

  return (
    <div
      className={shellClass}
      data-testid="ai-draft-panel"
      data-variant={variant}
    >
      <div className="flex items-center justify-between rounded-t-lg bg-indigo-600 px-3 py-2 text-white">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <Bot size={16} /> AI Draft
          <span className="rounded bg-indigo-800/60 px-1.5 py-0.5 text-[10px] uppercase tracking-wide">
            {enablement.mode} · shadow
          </span>
        </div>
        <button onClick={() => setOpen((o) => !o)} className="opacity-90 hover:opacity-100" aria-label="toggle">
          {open ? <ChevronDown size={16} /> : <ChevronUp size={16} />}
        </button>
      </div>

      {open && (
        <div className={`${bodyMaxClass} overflow-y-auto p-3 text-sm`}>
          <div className="mb-2 flex items-center justify-between text-xs text-neutral-500">
            <span>
              {composerReviewOnly || onStageProposal
                ? "Accept stages for Composer Apply — AI never writes the report alone."
                : "Radiologist approves — AI never signs."}
            </span>
            <button onClick={generate} disabled={busy} className="rounded bg-indigo-50 px-2 py-1 text-indigo-700 hover:bg-indigo-100 disabled:opacity-50 dark:bg-indigo-950 dark:text-indigo-300">
              {/* Never a bare "Generate": the report body's own generator is
                  Generate Professional Report and runs with no AI at all. Two
                  buttons that both say "Generate" is how an optional AI draft
                  ends up being pressed instead of the deterministic report. */}
              {busy ? "Queuing…" : "Generate Draft with AI"}
            </button>
          </div>

          {generateNote && (
            <div
              data-testid="ai-generate-outcome"
              className="mb-2 rounded bg-neutral-100 px-2 py-1.5 text-[11px] text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
            >
              {generateNote}
            </div>
          )}

          {arrival && (
            <div
              data-testid="ai-draft-arrival"
              data-arrival={arrival.kind}
              className={`mb-2 rounded px-2 py-1.5 text-[11px] ${
                arrival.kind === "arrived"
                  ? "bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200"
                  : arrival.kind === "newer_version"
                    ? "border border-fuchsia-300 bg-fuchsia-50 text-fuchsia-800 dark:border-fuchsia-800 dark:bg-fuchsia-950 dark:text-fuchsia-200"
                    : arrival.kind === "expired"
                      ? "bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-200"
                      : "bg-neutral-100 text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
              }`}
            >
              {arrival.text}
              {newerDraft && (
                <button
                  data-testid="ai-draft-show-newer"
                  onClick={showNewerDraft}
                  className="mt-1 block w-full rounded border border-fuchsia-400 bg-white px-2 py-1 text-[11px] font-semibold text-fuchsia-800 hover:bg-fuchsia-100 dark:border-fuchsia-700 dark:bg-neutral-900 dark:text-fuchsia-200"
                >
                  Show the newer draft
                </button>
              )}
            </div>
          )}

          {unsentFeedback.length > 0 && (
            <div
              data-testid="ai-feedback-failure"
              className="mb-2 rounded border border-amber-300 bg-amber-50 px-2 py-1.5 text-[11px] text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
            >
              {describeFeedbackFailures(unsentFeedback.length)}
              <button
                data-testid="ai-feedback-retry"
                onClick={() => void retryFeedback()}
                disabled={feedbackRetrying}
                className="mt-1 block w-full rounded border border-amber-400 bg-white px-2 py-1 text-[11px] font-semibold text-amber-800 hover:bg-amber-100 disabled:opacity-50 dark:border-amber-700 dark:bg-neutral-900 dark:text-amber-200"
              >
                {feedbackRetrying ? "Retrying…" : "Retry sending feedback"}
              </button>
            </div>
          )}

          {!draft && <div className="py-6 text-center text-neutral-400">No AI draft yet for this study.</div>}

          {draft && (() => {
            const findings = draft.findings ?? [];
            const impression = draft.impression ?? [];
            const provenance = draft.provenance ?? {
              modelVersion: "unknown",
              promptVersion: "unknown",
              rulesVersion: "unknown",
              degraded: false,
              createdAt: "",
            };
            return (
            <>
              <div className="mb-2 flex flex-wrap items-center gap-2 text-[11px]">
                {draft.degraded
                  ? <span className="inline-flex items-center gap-1 rounded bg-amber-100 px-1.5 py-0.5 text-amber-800"><AlertTriangle size={11} /> degraded (deterministic-only)</span>
                  : <span className="inline-flex items-center gap-1 rounded bg-emerald-100 px-1.5 py-0.5 text-emerald-800"><ShieldCheck size={11} /> grounded</span>}
                {draft.qualityScore != null && <span className="rounded bg-neutral-100 px-1.5 py-0.5 text-neutral-600 dark:bg-neutral-800">quality {draft.qualityScore}</span>}
                {(draft.quarantinedCount ?? 0) > 0 && <span className="rounded bg-red-50 px-1.5 py-0.5 text-red-700">{draft.quarantinedCount} quarantined</span>}
              </div>

              {findings.length === 0 && (
                <div className="py-3 text-center text-neutral-400">
                  No grounded findings.
                  {/* Only when nothing at all arrived: a draft with an impression is usable,
                      and its pointer can still hold a stale empty-reason from an earlier run. */}
                  {impression.length === 0 && draft.emptyReasonLabel && (
                    <div
                      data-testid="ai-draft-empty-reason"
                      className="mx-auto mt-1 max-w-[46ch] text-[11px] leading-snug text-neutral-500"
                    >
                      {draft.emptyReasonLabel}
                    </div>
                  )}
                </div>
              )}

              {findings.length > 0 && (
                <div className="mb-2 flex justify-end">
                  <button onClick={acceptAll} className="rounded bg-emerald-600 px-2 py-1 text-xs text-white hover:bg-emerald-700">
                    {composerReviewOnly || onStageProposal ? "Stage all for review" : "Accept all grounded"}
                  </button>
                </div>
              )}

              <ul className="space-y-2">
                {findings.map((f) => {
                  const status = handled[f.key];
                  const evidence = f.evidence ?? [];
                  const conf = evidence.find((e) => e.confidence != null)?.confidence ?? null;
                  return (
                    <li key={f.key} className={`rounded border p-2 ${status ? "opacity-60" : ""} border-neutral-200 dark:border-neutral-700`}>
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex-1">
                          <div className="text-neutral-800 dark:text-neutral-100">{f.text}</div>
                          <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-neutral-500">
                            {f.laterality && f.laterality !== "none" && <span className="rounded bg-neutral-100 px-1 dark:bg-neutral-800">{f.laterality}</span>}
                            {conf != null && <span className="rounded bg-indigo-50 px-1 text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300">conf {conf}</span>}
                            {evidence.filter((e) => e.sopInstanceUid).map((e, i) => (
                              <span key={i} className="inline-flex items-center gap-0.5" title={`${e.seriesInstanceUid}/${e.sopInstanceUid} f${e.frameNumber ?? 1}`}>
                                <ImageIcon size={11} /> img
                              </span>
                            ))}
                            {evidence.filter((e) => e.measurementRef).map((e, i) => (
                              <span key={`m${i}`} className="rounded bg-neutral-100 px-1 dark:bg-neutral-800">{e.measurementRef}</span>
                            ))}
                          </div>
                        </div>
                        {status
                          ? <span className="text-[11px] uppercase text-neutral-400">{status === "accept" || status === "edit" ? "staged" : status}</span>
                          : (
                            <div className="flex shrink-0 gap-1">
                              <button title="Accept for Composer review (Apply still required)" onClick={() => act(f, "accept")} className="rounded p-1 text-emerald-600 hover:bg-emerald-50"><Check size={14} /></button>
                              <button title="Edit & stage for Composer review" onClick={() => act(f, "edit")} className="rounded p-1 text-amber-600 hover:bg-amber-50"><Pencil size={14} /></button>
                              <button title="Ignore / reject (no change to report)" onClick={() => act(f, "reject")} className="rounded p-1 text-red-600 hover:bg-red-50"><X size={14} /></button>
                            </div>
                          )}
                      </div>
                    </li>
                  );
                })}
              </ul>

              {impression.length > 0 && (
                <div className="mt-3">
                  <div className="mb-1 text-[11px] font-semibold uppercase text-neutral-400">Impression</div>
                  <ul className="list-disc pl-4 text-neutral-700 dark:text-neutral-200">
                    {impression.map((imp, i) => <li key={i}>{imp}</li>)}
                  </ul>
                </div>
              )}

              <div className="mt-3 border-t pt-2 text-[10px] text-neutral-400">
                model {provenance.modelVersion} · prompt {provenance.promptVersion} · rules {provenance.rulesVersion}
              </div>
            </>
            );
          })()}
        </div>
      )}
    </div>
  );
}
