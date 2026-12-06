/**
 * Hook: Background AI Report Composer — enqueue, poll, reopen, apply via store.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useToast } from "@/hooks/use-toast";
import { useWorkspace } from "@/lib/zai-workspace/store";
import { reportComposerApi, type JobKind } from "@/lib/reportComposer/api";
import { composerApplyGate, composerApplyOutcome } from "@/lib/composerApplyGate";
import { readWorkspaceClinicalTexts } from "@/lib/zai-workspace/workspaceClinicalTexts";
import { deriveComposeObservations } from "@/lib/reportComposer/composeObservations";
import {
  resolveComposeIntent,
  type ComposeIntent,
  type ComposeModeChoice,
} from "@/lib/reportComposer/composeIntent";
import {
  buildComposerInputPreview,
  type ComposerInputPreview,
} from "@/lib/reportComposer/composerInputPreview";
import { resolveRefineTarget } from "@/lib/reportComposer/refineTarget";
import { failedComposeNotice } from "@/lib/reportComposer/jobStatusNotice";
import {
  composeDegradedReason,
  computeSnapshotHashes,
  liveComposeSnapshot,
  materializeAcceptedText,
  type ComposeJobView,
  type ComposeObservation,
  type ComposerInputSnapshot,
  type ComposerPersistenceTag,
  type TrackedChange,
} from "@/lib/reportComposer/types";

const POLL_MS = 2000;

/** What the composer panel's Mode control can ask for. `AUTO` is the unified
 *  action: one button, and CARE decides what kind of draft this study needs.
 *  Declared next to the resolver so the panel and this hook cannot hold two
 *  different answers to "what can the radio be set to". */
export type { ComposeModeChoice };

/** A mode a snapshot can actually carry — `AUTO` is a question about the
 *  snapshot, never a value inside it. */
type ComposeSnapshotMode = "TEXT_ONLY" | "SELECTED_IMAGES";

/** Only a whole-report draft may have its mode decided by CARE. Every other kind
 *  is a text operation by definition — the same list `enqueueComposeJob` pins on
 *  the server (`textOnlyKinds`), stated here as the question the UI asks. */
const autoCapableKind = (kind?: string | null): boolean =>
  (kind ?? "FULL_REPORT") === "FULL_REPORT";

/**
 * Put the mode and the image list into a snapshot together, because they are one
 * decision and not two fields, and hand back the reasoning alongside it.
 *
 * `AUTO` is answered by the same rule the server re-runs when the request declared
 * `modeSource: "auto"` — which is the only reason the browser is allowed to have an
 * opinion at all: the wire carries the DECISION, the panel's radio carries the
 * permission to make it. An explicit choice is taken at face value and never
 * rewritten, because a radiologist's instruction outranks a heuristic. The intent
 * is still returned in that case, because a label that describes what the report
 * contains is true whatever the radio says.
 *
 * The image list rides along with the answer rather than being read separately, and
 * that is the load-bearing half. A text-only freeze stores NO key images, so any
 * recomputation that hashed the live list anyway would produce a different
 * `inputHash` for a report nobody had changed — and a READY draft would arrive
 * flagged STALE purely because the radio was left on automatic. Both freshness
 * recomputations (the READY poll and the pre-Apply re-check) come through here for
 * exactly that reason, and both pin the job's OWN kind: a Refine or a micro-edit is
 * a text operation whatever the radio says.
 */
function applyComposeMode(
  base: ComposerInputSnapshot,
  requested: ComposeModeChoice,
  selectedKeyImages: NonNullable<ComposerInputSnapshot["selectedKeyImages"]>,
): { snapshot: ComposerInputSnapshot; intent: ComposeIntent } {
  const probe: ComposerInputSnapshot = { ...base, selectedKeyImages };
  const intent = resolveComposeIntent(probe);
  const aiMode: ComposeSnapshotMode = requested === "AUTO" ? intent.aiMode : requested;
  return {
    snapshot: {
      ...probe,
      aiMode,
      selectedKeyImages: aiMode === "SELECTED_IMAGES" ? selectedKeyImages : [],
    },
    intent,
  };
}


export function useReportComposer(opts: {
  worklistId: number | null;
  studyId: number | null;
  reportId: number | null;
  modality?: string;
  /** Primary reporting region. Mirrors ReportingStudyContext.region. */
  region?: string;
  /** All selected reporting regions (multi-select, primary first). Mirrors
   * ReportingStudyContext.regions. Carries screening context. */
  regions?: string[];
  /** Structured-template bodyPart code (BRAIN, SPINE_CERVICAL, …). */
  bodyPart?: string;
  /** Reporting family ("brain" | "spine" | "chest" | "abdomen" | "unknown"). */
  family?: string;
  /** Spine segment ("cervical" | "dorsal" | "lumbar" | "whole" | "generic"). */
  spineSegment?: string;
  /** DICOM / worklist StudyDescription — descriptive provenance only. */
  studyType?: string;
  /** Resolved protocol / sub-technique name (e.g. "Plain", "Epilepsy Protocol").
   * Source: ReportingStudyContext.protocolName (which is activeProtocol?.name).
   * Never inferred from StudyDescription. */
  protocol?: string;
  /** Resolved printed report heading (NOT library/display format name).
   * Source: resolvePrintedReportTitle(appliedFormatReportTitle, fallback). */
  reportTitle?: string;
  isFinalized: boolean;
  /**
   * `TEXT_ONLY` (draft from what was written) or `SELECTED_IMAGES` (draft with the
   * frozen key images). `AUTO` is the unified action: CARE derives which of the two
   * this study needs from the snapshot itself, exactly as the server does when the
   * request says `modeSource: "auto"`.
   *
   * AUTO is honoured only for a whole-report draft. Every other job kind is a
   * text-only operation by definition — an automatic micro-edit would rewrite a
   * selection nobody was looking at — so those still pin `TEXT_ONLY` here and send
   * no `modeSource` at all.
   */
  aiMode?: "TEXT_ONLY" | "SELECTED_IMAGES" | "AUTO";
  /** Radiologist AI-selected frozen key images (IDs + metadata; never base64). */
  selectedKeyImages?: ComposerInputSnapshot["selectedKeyImages"];
  /**
   * The clinician's per-request confirmation that the selected key images may
   * be sent to a cloud vision model. Required before an image-bearing enqueue
   * when the resolved provider may be cloud (Clinical mode demands it; a local
   * provider never needs it and ignores it). Sent as `imageConsent.confirmed`
   * — the server records WHO attested, from its own session, never from here.
   */
  imageConsentConfirmed?: boolean;
  /** Human-readable primary region for UI (e.g. MRI Brain). */
  primaryRegionLabel?: string;
  /** Session-only provider/model override (workspace A/B). Does not mutate Settings. */
  sessionProvider?: string | null;
  sessionModel?: string | null;
  /**
   * The radiologist's optional "Instructions to AI" text from the composer panel. It is
   * part of the frozen snapshot — and therefore of `inputHash` — for every job kind, so
   * the preview and the generation request cannot diverge on it.
   */
  instruction?: string;
  /**
   * Persist the accepted AI text through the workspace's own canonical draft-save
   * path and resolve once the server has recorded what it wrote. Required for
   * Apply: an accepted draft that was never saved is not a report, and "AI
   * Applied" has to mean the study's row holds the text.
   *
   * Resolves to the draft row id, or null when the save did not happen — a
   * refusal or a network failure both end here, and Apply then simply never gets
   * recorded, because the server's durability proof reads the row rather than
   * trusting this return value.
   */
  persistAccepted: (tag: ComposerPersistenceTag) => Promise<number | null>;
  /**
   * Called once when a polled job lands READY/STALE_READY — the moment a draft
   * starts waiting for review. The workspace uses it to open the rail's AI tab,
   * the surface the draft lives in (same call the queued-proposal effect
   * makes), so a finished draft is discoverable even with the rail collapsed.
   * Optional; no-op when absent.
   */
  onJobReady?: () => void;
}) {
  const { toast } = useToast();
  /**
   * What the panel's Mode control is asking for. Absent means `AUTO`, which is the
   * reporting screen's shipped default — not a licence for a browser to guess: the
   * guess is CARE's documented rule (`resolveComposeIntent`), the server re-runs it
   * on the freeze it receives, and its answer is the one that executes.
   */
  const requestedMode: ComposeModeChoice = opts.aiMode ?? "AUTO";
  const [job, setJob] = useState<ComposeJobView | null>(null);
  const [busy, setBusy] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  /** True while accept-all / reject-all is looping the server — the review
   *  action bar disables instead of looking frozen over a slow link. */
  const [reviewBusy, setReviewBusy] = useState(false);
  const [showAiChanges, setShowAiChanges] = useState(true);
  /** The AI input the radiologist last previewed; dropped whenever clinical input changes. */
  const [inputPreview, setInputPreview] = useState<ComposerInputPreview | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // U20 — edit-before-apply. The radiologist's local edits to proposed text
  // live here, keyed by change id. `acceptChange`/`rejectChange` round-trip
  // the server's copy of the change rows, and `applyAccepted` re-reads the
  // job before materializing, so local edits are re-applied to the accepted
  // list at Apply time (see the `editedText` map in applyAccepted). The
  // reviewState union already carries "EDITED" and materializeAcceptedText
  // already treats it as accepted — only the UI path to set it was missing.
  const editedTextRef = useRef<Record<string, string>>({});

  const findingsText = useWorkspace((s) => s.findingsText);
  const impressionText = useWorkspace((s) => s.impressionText);
  const recommendationText = useWorkspace((s) => s.recommendationText);
  const techniqueText = useWorkspace((s) => s.techniqueText);
  const clinicalHistoryText = useWorkspace((s) => s.clinicalHistoryText);
  const fieldProvenance = useWorkspace((s) => s.fieldProvenance);
  const appliedPathologyPatches = useWorkspace((s) => s.appliedPathologyPatches);
  const applyAiComposerAccepted = useWorkspace((s) => s.applyAiComposerAccepted);
  const undoLastPatch = useWorkspace((s) => s.undoLastPatch);

  const stopPoll = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  const refreshJob = useCallback(async (id: number) => {
    const res = await reportComposerApi.getJob(id);
    if (res.ok && res.job) {
      setJob(res.job);
      if (["READY", "STALE_READY", "FAILED", "APPLIED", "DISCARDED", "CANCELLED", "OBSOLETE"].includes(res.job.status)) {
        stopPoll();
        if (res.job.status === "READY" || res.job.status === "STALE_READY") {
          // Freshness check against the live editor + live canonical ledger +
          // live canonical study context. Three invalidation axes:
          //   1. Narrative text change (findings/impression/recommendation).
          //   2. Canonical observation change (PR #654) — captured in
          //      `reportRevision` via `obsCanon` inside `computeSnapshotHashes`.
          //   3. Canonical study-context change (PR #656) — modality, region,
          //      regions, bodyPart, family, spineSegment, protocol,
          //      reportTitle. Captured in `inputHash` via
          //      `canonicalStudyContextHashPayload` inside `computeSnapshotHashes`.
          //      WITHOUT this axis a Plain → Contrast protocol change with
          //      identical narrative text + identical observations would
          //      leave a READY draft silently applicable, which is unsafe.
          // The full snapshot we hash here MUST mirror the enqueue-time
          // snapshot shape — same canonical context fields, same observations,
          // same narrative. `computeSnapshotHashes` produces a hash that is
          // identical on client and server (mirrored verbatim in
          // api-server/src/lib/reportComposer/snapshot.ts).
          const liveObservations = deriveComposeObservations(appliedPathologyPatches);
          const liveDecision = applyComposeMode(
            {
              modality: opts.modality,
              region: opts.region,
              regions: opts.regions,
              bodyPart: opts.bodyPart,
              family: opts.family,
              spineSegment: opts.spineSegment,
              studyType: opts.studyType,
              protocol: opts.protocol,
              reportTitle: opts.reportTitle,
              clinicalHistory: clinicalHistoryText,
              technique: techniqueText,
              findings: findingsText,
              impression: impressionText,
              recommendation: recommendationText,
              observations: liveObservations,
              // Freshness is a question about THIS job, so it is answered with
              // THIS job's kind: a Refine draft is a text operation even while the
              // radio reads "Draft with Selected Images", and hashing the job's
              // frozen text against a live image list made it look edited when
              // nothing had been.
              jobKindHint: res.job.jobKind ?? "FULL_REPORT",
            },
            autoCapableKind(res.job.jobKind) ? requestedMode : "TEXT_ONLY",
            opts.selectedKeyImages ?? [],
          );
          const liveSnapshot: ComposerInputSnapshot = liveDecision.snapshot;
          // The four fields above are what this tab can still see. The job also
          // remembers the instruction and the selection it was built from, which
          // `inputHash` covers and this tab no longer holds — so they come back
          // on the view. Hashing without them was not a stale report, it was a
          // different snapshot: every Refine draft arrived already STALE.
          const hashes = await computeSnapshotHashes(
            liveComposeSnapshot(liveSnapshot, res.job.requestScope),
          );
          const fr = await reportComposerApi.freshness(id, {
            findings: findingsText,
            impression: impressionText,
            recommendation: recommendationText,
            reportRevision: hashes.reportRevision,
            inputHash: hashes.inputHash,
          });
          if (fr.stale && res.job.status === "READY") {
            const again = await reportComposerApi.getJob(id);
            if (again.ok) setJob(again.job);
          }
          // The reason the server wrote for THIS draft. The toast is the first
          // thing the radiologist reads, and one generic line for every fallback
          // named the wrong fix whenever a configured model had merely timed out.
          const isFallback = res.job.fallbackUsed || res.job.model === "deterministic";
          const fallbackReason = composeDegradedReason(res.job);
          toast({
            title: fr.stale
              ? (isFallback ? "Fallback draft STALE" : "AI report STALE")
              : (isFallback ? "Fallback draft ready" : "AI report ready"),
            description: fr.stale
              ? "Report changed since compose was requested — review carefully."
              : isFallback
                ? fallbackReason || "Local AI was not used — deterministic fallback. Review before apply."
                : `${opts.modality ?? "Study"} composition finished.`,
          });
          setReviewOpen(true);
          // A draft that landed while the rail is collapsed still has to call
          // the radiologist to the surface it lives in — the same one-liner
          // the queued-proposal effect uses. Without it a READY draft is
          // discoverable only when Finalize hits the unreviewed-AI guard.
          opts.onJobReady?.();
        } else if (res.job.status === "FAILED") {
          // The radiologist-visible half of B5: the reaper converts a dead
          // worker's job to FAILED, and every provider failure ends here too.
          // The failure text also renders inside the AI tab, but the rail is
          // usually collapsed while images are being read — without this
          // branch the poll stops in silence and the wait never ends.
          //
          // `failedComposeNotice` is what makes this branch readable at all. The
          // description used to begin with `res.job.safeError`, so the only
          // sentence a radiologist saw while reading images was a machine key —
          // `selected_images_total_size Nothing was written to the report.` — and
          // the mapped sentence, the reason and the door to fix it lived in a
          // function this hook never called.
          const notice = failedComposeNotice(res.job);
          if (notice) toast({ ...notice, duration: 10000 });
        } else if (res.job.status === "CANCELLED") {
          // Reached when the job was cancelled from elsewhere (another
          // window); the in-window Cancel button toasts for itself after
          // stopping this poll.
          toast({
            title: "AI compose cancelled",
            description: "The job was cancelled — nothing was written to the report.",
          });
        } else if (res.job.status === "OBSOLETE") {
          toast({
            title: "AI draft obsolete",
            description: "The report changed since compose was requested — generate again if it is still needed.",
          });
        }
      }
    }
  }, [
    findingsText, impressionText, recommendationText, clinicalHistoryText, techniqueText,
    appliedPathologyPatches, opts, stopPoll, toast,
  ]);

  const startPoll = useCallback((id: number) => {
    stopPoll();
    pollRef.current = setInterval(() => {
      void refreshJob(id);
    }, POLL_MS);
  }, [refreshJob, stopPoll]);

  // Reopen: load latest job for worklist.
  //
  // Keyed on worklistId ALONE, deliberately. This effect used to list
  // `startPoll` in its deps, and `startPoll` depends on `refreshJob`, which
  // depends on the whole live editor snapshot — so every re-render of the
  // workspace re-ran it and re-issued GET /report-composer/latest for the same
  // study. Measured in a real browser: 13 of those requests inside one 3.1 s
  // mount, and 11 more during 90 s in which the radiologist did nothing. Each
  // response was identical to the last, and the workspace shares a
  // 300-requests-per-minute-per-IP budget, so this one effect was the largest
  // consumer of it — and the reason the key-image rail's own request was the one
  // that got refused. An in-flight job is still followed by startPoll's 2 s tick.
  const startPollRef = useRef(startPoll);
  useEffect(() => {
    startPollRef.current = startPoll;
  }, [startPoll]);

  useEffect(() => {
    // A-1 — a composer job belongs to exactly one study. The workspace swaps
    // `opts.worklistId` in place (one mounted instance), so the previous
    // study's job must be dropped HERE, synchronously, before the fetch:
    // without this, study B's first committed render still carries study A's
    // READY draft — Accept/Reject act on A's job row, and Apply can write A's
    // text into B's draft when both studies hash identically (two untouched
    // normals of the same region). The freshness hash cannot tell two studies
    // apart; only the study identity can.
    setJob(null);
    setReviewOpen(false);
    setInputPreview(null);
    if (!opts.worklistId) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await reportComposerApi.latest(opts.worklistId!);
        if (cancelled || !res.ok || !res.job) return;
        setJob(res.job);
        if (["QUEUED", "COMPOSING"].includes(res.job.status)) startPollRef.current(res.job.id);
        if (["READY", "STALE_READY"].includes(res.job.status)) setReviewOpen(true);
      } catch {
        /* soft */
      }
    })();
    return () => {
      cancelled = true;
      stopPoll();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stopPoll is stable
    // ([] deps); the only value this effect must re-run on is the study it is for.
  }, [opts.worklistId]);

  const buildSnapshot = useCallback(async (extra?: Partial<ComposerInputSnapshot>, jobKind?: JobKind): Promise<ComposerInputSnapshot> => {
    // Canonical observations are derived from the live workspace observation
    // ledger (`appliedPathologyPatches`). This is the single authoritative
    // observation store in CARE — Quick Select, Finding Composer, structured
    // macros / Chocolate bundles, MRI lumbar level canvas, pathology overlay,
    // and committed Voice Composer plans all write into it through the
    // existing `apply*` entrypoints. Voice observations are already members
    // of the ledger (id `voice-*`, source `radiologist-voice`), so they are
    // included here automatically and do NOT need a second pass through
    // `voiceComposerObservations`.
    const observations: ComposeObservation[] = deriveComposeObservations(appliedPathologyPatches);
    const guidance = (opts.instruction ?? "").trim();
    const snap: ComposerInputSnapshot = {
      studyId: opts.studyId,
      worklistId: opts.worklistId,
      reportId: opts.reportId,
      modality: opts.modality,
      region: opts.region,
      regions: opts.regions,
      bodyPart: opts.bodyPart,
      family: opts.family,
      spineSegment: opts.spineSegment,
      studyType: opts.studyType,
      protocol: opts.protocol,
      reportTitle: opts.reportTitle,
      clinicalHistory: clinicalHistoryText,
      technique: techniqueText,
      findings: findingsText,
      impression: impressionText,
      recommendation: recommendationText,
      observations,
      fieldProvenanceSummary: {
        findings: fieldProvenance.findings as Record<string, string[]> | undefined,
        impression: fieldProvenance.impression as Record<string, string[]> | undefined,
        recommendation: fieldProvenance.recommendation as Record<string, string[]> | undefined,
      },
      jobKindHint: jobKind ?? "FULL_REPORT",
      ...(opts.sessionProvider?.trim()
        ? {
            sessionProvider: opts.sessionProvider.trim(),
            sessionModel: opts.sessionModel?.trim() || undefined,
          }
        : {}),
      // Radiologist guidance is part of the frozen clinical input for every kind, and is
      // already inside `inputHash` on both client and server. Spread before `extra` so an
      // explicit per-call instruction (micro-edit) still wins.
      ...(guidance ? { instruction: guidance } : {}),
      ...extra,
    };
    // The mode is decided LAST, from the finished freeze, so that a per-call
    // `extra.aiMode` (Generate Impression pins text-only; a micro-edit pins it too)
    // is what CARE reads rather than whatever the radio happened to show when this
    // closure was made.
    const { snapshot: decided } = applyComposeMode(
      snap,
      autoCapableKind(jobKind) ? (extra?.aiMode ?? requestedMode) : "TEXT_ONLY",
      extra?.selectedKeyImages ?? opts.selectedKeyImages ?? [],
    );
    const hashes = await computeSnapshotHashes(decided);
    return { ...decided, clientRevisionHint: hashes.reportRevision };
  }, [
    clinicalHistoryText, techniqueText, findingsText, impressionText, recommendationText,
    fieldProvenance, appliedPathologyPatches, opts, requestedMode,
  ]);

  // Bumped every time the clinical input changes, so an in-flight preview that raced a
  // Quick Select click is discarded instead of being believed.
  const previewInvalidation = useRef(0);

  /**
   * Project the frozen AI input for the radiologist to read, and send nothing. This calls
   * `buildSnapshot()` — the same function `enqueue()` freezes and the server validates —
   * so the preview is the request's own input rather than a second description of it.
   */
  const previewInput = useCallback(async (): Promise<ComposerInputPreview | null> => {
    const token = previewInvalidation.current;
    const snapshot = await buildSnapshot();
    const hashes = await computeSnapshotHashes(snapshot);
    const preview = buildComposerInputPreview(snapshot, hashes);
    if (previewInvalidation.current !== token) return null;
    setInputPreview(preview);
    return preview;
  }, [buildSnapshot]);

  const selectedImageSignature = (opts.selectedKeyImages ?? [])
    .map((r) => r.keyImageId)
    .join(",");

  // A preview is a claim about the CURRENT input. Any change to the ledger (a finding added
  // or deselected, a measurement, a level, a laterality, a macro, dictation), the narrative,
  // the clinical indication, the technique, the study identity, the image selection, the
  // mode, the radiologist's own instructions or the chosen provider/model makes that claim
  // false — so the preview is dropped instead of being left on screen after the finding it
  // showed has been deselected.
  useEffect(() => {
    previewInvalidation.current += 1;
    setInputPreview(null);
  }, [
    appliedPathologyPatches, findingsText, impressionText, recommendationText,
    clinicalHistoryText, techniqueText, opts.worklistId, opts.studyId, opts.modality,
    opts.region, opts.protocol, opts.reportTitle, opts.family, opts.bodyPart,
    opts.spineSegment, opts.studyType, opts.aiMode, opts.instruction,
    opts.sessionProvider, opts.sessionModel, selectedImageSignature,
  ]);

  const enqueue = useCallback(async (jobKind: JobKind = "FULL_REPORT", extra?: Partial<ComposerInputSnapshot>, hints?: { dispatch?: "auto" }) => {
    if (opts.isFinalized) {
      toast({ title: "Report finalized", description: "Composition not allowed.", variant: "destructive" });
      return null;
    }
    const choice: ComposeModeChoice = autoCapableKind(jobKind)
      ? (extra?.aiMode ?? requestedMode)
      : "TEXT_ONLY";
    // Explicitly choosing images with none selected is a dead request, and the
    // server would refuse it — but it refuses it in a sentence written for the
    // wire. The radiologist pressed a control, so the control answers first.
    if (choice === "SELECTED_IMAGES" && (extra?.selectedKeyImages ?? opts.selectedKeyImages ?? []).length === 0) {
      toast({
        title: "No images selected for this draft",
        description:
          "Tick the frames in the Key Images rail under the viewer, or use Draft from Observations.",
        variant: "destructive",
      });
      return null;
    }
    const automatic = choice === "AUTO";
    setBusy(true);
    try {
      // ── THE ONE AI ACTION ─────────────────────────────────────────────────
      // `buildSnapshot` freezes the report with the image selection still in it and
      // then lets CARE's own rule read that freeze, so the mode on the wire is the
      // mode the server will re-derive from the same bytes — `modeSource: "auto"`
      // is simply what authorises it to. An explicit choice never passes through
      // that branch: a human's instruction is not overwritten, and it sends no
      // `modeSource` at all.
      const snapshot = await buildSnapshot(extra, jobKind);
      // Only an image-bearing job carries a consent: the flag is about pixels
      // leaving the clinic, and a text-only request has none to send. It is read
      // from the DECIDED snapshot rather than the radio, because under AUTO the two
      // are the same thing only when the report actually holds images — and a
      // consent asked of a draft that sends no pixels is a consent nobody needed.
      const imageConsent =
        snapshot.aiMode === "SELECTED_IMAGES" && opts.imageConsentConfirmed === true
          ? { confirmed: true }
          : undefined;
      const res = await reportComposerApi.enqueue({
        snapshot,
        jobKind,
        ...(imageConsent ? { imageConsent } : {}),
        ...(automatic ? { modeSource: "auto" as const } : {}),
        ...(hints?.dispatch === "auto" ? { dispatch: "auto" as const } : {}),
      });
      if (!res.ok || !res.jobId) {
        toast({ title: "Compose failed", description: res.error ?? "Could not enqueue", variant: "destructive" });
        return null;
      }
      toast({
        title: res.deduped ? "Already composing" : "Compose queued",
        description: `Job #${res.jobId} — you can leave this study.`,
      });
      const got = await reportComposerApi.getJob(res.jobId);
      if (got.ok) setJob(got.job);
      startPoll(res.jobId);
      // Fast path: start the job immediately instead of waiting for the drain tick.
      // Authorization is the same `canUse()` grant as the enqueue that just succeeded
      // (`routes/reportComposer.ts:819`), so this is not an admin-only attempt whose
      // 403 we expect; the catch is only for the race with the background consumer.
      try {
        await reportComposerApi.processNow(res.jobId);
        await refreshJob(res.jobId);
      } catch {
        /* drained by worker */
      }
      return res.jobId;
    } catch (e) {
      toast({ title: "Compose failed", description: e instanceof Error ? e.message : String(e), variant: "destructive" });
      return null;
    } finally {
      setBusy(false);
    }
  }, [buildSnapshot, opts, refreshJob, requestedMode, startPoll, toast]);

  const updateLocalChanges = (changes: TrackedChange[]) => {
    setJob((j) => (j ? { ...j, trackedChanges: changes } : j));
  };

  /** One honest message for a review action the server refused — a silent
   *  !ok left the row looking accepted when nothing changed, and a mid-loop
   *  failure in accept-all was discovered only when Apply refused. */
  const reviewActionFailed = (what: string) => {
    toast({
      title: `${what} failed`,
      description: "The server did not record it — the change is still in its previous state. Check your connection and retry.",
      variant: "destructive",
    });
  };

  const acceptChange = async (changeId: string) => {
    if (!job) return false;
    const res = await reportComposerApi.acceptChange(job.id, changeId);
    if (res.ok && res.changes) {
      updateLocalChanges(res.changes);
      return true;
    }
    reviewActionFailed("Accept");
    return false;
  };

  const rejectChange = async (changeId: string) => {
    if (!job) return false;
    const res = await reportComposerApi.rejectChange(job.id, changeId);
    if (res.ok && res.changes) {
      updateLocalChanges(res.changes);
      return true;
    }
    reviewActionFailed("Reject");
    return false;
  };

  /** U20 + P1-2: edit a proposed change's text before Apply. The edit is now
   * persisted server-side (`POST …/changes/:id/edit` → `proposedText` +
   * `reviewState: "EDITED"`), so it survives the Apply-time job refresh, a page
   * reload, and a second reviewer. The local optimistic update + editedTextRef
   * remain as the offline fallback (they also keep the edit alive through the
   * Apply-time refresh when the server leg could not be reached). */
  const editChange = (changeId: string, text: string) => {
    setJob((j) => {
      if (!j) return j;
      return {
        ...j,
        trackedChanges: j.trackedChanges.map((c) =>
          c.id === changeId
            ? { ...c, proposedText: text, reviewState: "EDITED" as const }
            : c,
        ),
      };
    });
    editedTextRef.current[changeId] = text;
    const jobId = job?.id;
    if (!jobId) return;
    void reportComposerApi
      .editChange(jobId, changeId, text)
      .then((res) => {
        if (res.ok && res.changes) updateLocalChanges(res.changes);
        else reviewActionFailed("Edit");
      })
      .catch(() => {
        /* Offline / unreachable: the optimistic row plus editedTextRef keep the
         * edit alive through the Apply-time refresh — but it will not survive a
         * reload until the server leg succeeds. */
        toast({
          title: "Edit saved locally, not on the server",
          description: "It still applies in this session; retry the edit once you are back online.",
          variant: "destructive",
        });
      });
  };

  const acceptAllPending = async () => {
    if (!job || reviewBusy) return;
    setReviewBusy(true);
    try {
      for (const c of job.trackedChanges.filter((x) => x.reviewState === "PENDING")) {
        const ok = await acceptChange(c.id);
        if (!ok) break; // one toast names the failure; the rest stay PENDING
      }
    } finally {
      setReviewBusy(false);
    }
  };

  const rejectAllPending = async () => {
    if (!job || reviewBusy) return;
    setReviewBusy(true);
    try {
      for (const c of job.trackedChanges.filter((x) => x.reviewState === "PENDING")) {
        const ok = await rejectChange(c.id);
        if (!ok) break;
      }
    } finally {
      setReviewBusy(false);
    }
  };

  /** Apply accepted changes through canonical store (Guard 3). Never auto on READY. */
  const applyAccepted = async () => {
    if (!job) return;
    if (opts.isFinalized) {
      toast({ title: "Apply disabled", description: "Report is finalized.", variant: "destructive" });
      return;
    }
    if (job.status === "STALE_READY") {
      toast({
        title: "STALE draft",
        description: "Report changed since this draft. Compare or Regenerate — blind apply blocked.",
        variant: "destructive",
      });
      return;
    }

    // Re-check freshness at Apply time (poll stops on READY — edits after that
    // would otherwise overwrite the live report with a stale AI draft).
    const liveObservations = deriveComposeObservations(appliedPathologyPatches);
    const liveDecision = applyComposeMode(
      {
        modality: opts.modality,
        region: opts.region,
        regions: opts.regions,
        bodyPart: opts.bodyPart,
        family: opts.family,
        spineSegment: opts.spineSegment,
        studyType: opts.studyType,
        protocol: opts.protocol,
        reportTitle: opts.reportTitle,
        clinicalHistory: clinicalHistoryText,
        technique: techniqueText,
        findings: findingsText,
        impression: impressionText,
        recommendation: recommendationText,
        observations: liveObservations,
        jobKindHint: job.jobKind ?? "FULL_REPORT",
      },
      autoCapableKind(job.jobKind) ? requestedMode : "TEXT_ONLY",
      opts.selectedKeyImages ?? [],
    );
    const liveSnapshot: ComposerInputSnapshot = liveDecision.snapshot;
    const hashes = await computeSnapshotHashes(liveComposeSnapshot(liveSnapshot, job.requestScope));
    const fr = await reportComposerApi.freshness(job.id, {
      findings: findingsText,
      impression: impressionText,
      recommendation: recommendationText,
      reportRevision: hashes.reportRevision,
      inputHash: hashes.inputHash,
    });
    if (fr.stale) {
      const again = await reportComposerApi.getJob(job.id);
      if (again.ok) setJob(again.job);
      toast({
        title: "STALE draft",
        description: "Report changed since this draft. Compare or Regenerate — blind apply blocked.",
        variant: "destructive",
      });
      return;
    }

    const significantPending = job.trackedChanges.filter(
      (c) => c.reviewState === "PENDING" && c.clinicalSignificance,
    );
    if (significantPending.length > 0) {
      toast({
        title: "Clinically significant edits pending",
        description: `${significantPending.length} change(s) need explicit Accept/Reject.`,
        variant: "destructive",
      });
      return;
    }

    let changes = job.trackedChanges;
    // Accept All remaining non-significant pending as part of Apply All
    const pending = changes.filter((c) => c.reviewState === "PENDING");
    for (const c of pending) {
      await reportComposerApi.acceptChange(job.id, c.id);
    }
    const refreshed = await reportComposerApi.getJob(job.id);
    if (refreshed.ok) {
      changes = refreshed.job.trackedChanges;
      setJob(refreshed.job);
    }

    // U20 — the refresh above returns the SERVER's change rows, which would
    // wipe the radiologist's local edits ("EDITED" text). Re-apply them so
    // materializeAcceptedText writes the edited wording, and keep the edited
    // review state so the accepted filter below still sees them.
    if (Object.keys(editedTextRef.current).length > 0) {
      changes = changes.map((c) =>
        editedTextRef.current[c.id] != null
          ? { ...c, proposedText: editedTextRef.current[c.id]!, reviewState: "EDITED" as const }
          : c,
      );
    }

    const accepted = changes.filter((c) => c.reviewState === "ACCEPTED" || c.reviewState === "EDITED");
    if (accepted.length === 0) {
      toast({ title: "Nothing to apply", description: "Accept at least one change first." });
      return;
    }

    // F1 / D-13 — the last instant before the write. The freshness check above
    // compared the CLICK-TIME text against the server's record; it cannot see
    // edits made while those round trips ran, and neither can the closure
    // values it hashed. The live store can. One character typed inside the async
    // window — or a study switch, which puts another patient's content in the
    // same fields — stops the Apply rather than overwriting it. The draft stays
    // in the panel for a Compare or Regenerate; the radiologist's text wins.
    const gate = composerApplyGate(
      { findings: findingsText, impression: impressionText, recommendation: recommendationText },
      readWorkspaceClinicalTexts(),
    );
    if (!gate.proceed) {
      const again = await reportComposerApi.getJob(job.id);
      if (again.ok) setJob(again.job);
      toast({
        title: "Report changed while Apply was running",
        description: "Your newest edits are safe and nothing was written. Compare the draft against the current report, or Regenerate.",
        variant: "destructive",
      });
      return;
    }

    const text = materializeAcceptedText({
      currentFindings: findingsText,
      currentImpression: impressionText,
      currentRecommendation: recommendationText,
      changes: accepted,
    });
    // The narrative this tab is replacing, captured BEFORE the accepted text goes
    // into the store. The server compares the study's saved report against it and
    // against the baseline it took when the draft was generated; it is not asked
    // to believe either one.
    const tag: ComposerPersistenceTag = {
      jobId: job.id,
      previous: {
        findings: findingsText,
        impression: impressionText,
        recommendation: recommendationText,
      },
    };
    // P1-4 — the store answers "applied" or "blocked" and that answer used to be
    // dropped on the floor, which is how a study the signed boundary refused still
    // finished with a green "AI draft applied". The write is now read back from the
    // store before anything is asked to save it: an Apply that did not put the
    // accepted text into the editors is not persisted and not confirmed as applied,
    // because a draft nobody can see in their report has not been consumed.
    const verdict = applyAiComposerAccepted(text);
    const landedAtWrite = readWorkspaceClinicalTexts();
    const atWrite = composerApplyOutcome({
      verdict,
      intended: text,
      beforeWrite: tag.previous,
      landed: landedAtWrite,
      unreviewedAccepted: pending.length,
    });
    if (!atWrite.recordApplied) {
      const again = await reportComposerApi.getJob(job.id);
      if (again.ok) setJob(again.job);
      toast({ title: atWrite.title, description: atWrite.description, variant: "destructive" });
      return;
    }
    // PROMPT 4 — persist first, then confirm. The save runs through the
    // workspace's own canonical draft-save path (the same one the Save button,
    // the autosave and Finalize use), awaited, so the accepted sentences are in
    // `radiology_report_drafts` before anything claims they are. The order is the
    // guarantee: previously the sequence was mutate → mark APPLIED → maybe
    // autosave later, which let a closed tab or a failed save leave a job recorded
    // as applied with its text in no database.
    //
    // A null return (refused or offline) is not handled here on purpose. `/applied`
    // re-reads the row on the server, so the refusal — and its wording — comes
    // from the same place whichever step did not happen.
    //
    // F4 — a THROWN exception from either step must not escape with the applied
    // text still in the editor and the job recorded as nothing in particular.
    // The refusal branch below already restores the previous report on a server
    // `!ok`; the same rollback is owed to a network error, and the notice says
    // what was done about it rather than leaving an unhandled rejection.
    try {
      await opts.persistAccepted(tag);
      const applied = await reportComposerApi.confirmApplied(
        job.id,
        accepted.map((c) => c.id),
        hashes,
        // The study this apply is happening inside. The server resolves it from
        // its own rows and refuses unless it is the study the draft was created
        // for — so a draft generated for Patient A cannot be confirmed against
        // Patient B's report, whatever this tab has loaded.
        { worklistId: opts.worklistId, studyId: opts.studyId, reportId: opts.reportId },
      );
      if (!applied.ok) {
        useWorkspace.getState().undoLastPatch();
        const again = await reportComposerApi.getJob(job.id);
        if (again.ok) setJob(again.job);
        toast({
          title: "Apply blocked",
          // One source of refusal wording (the server), plus the promise that
          // the refusal cost nothing: the accepted text is rolled back, never
          // silently kept and never silently lost.
          description: `${applied.message ?? applied.error ?? "Server rejected apply"} Your previous report text has been restored.`,
          variant: "destructive",
        });
        return;
      }
    } catch (err) {
      useWorkspace.getState().undoLastPatch();
      const again = await reportComposerApi.getJob(job.id);
      if (again.ok) setJob(again.job);
      toast({
        title: "Apply did not complete",
        description: `${err instanceof Error ? err.message : "The apply request failed."} Your previous report text has been restored.`,
        variant: "destructive",
      });
      return;
    }
    const after = await reportComposerApi.getJob(job.id);
    if (after.ok) setJob(after.job);
    setReviewOpen(false);
    // The button says "Apply accepted changes" and the sweep above folded in every change
    // he had not reviewed, so the sentence that closes the action has to say what actually
    // happened. Anything the review panel left PENDING is now in his report under an
    // ACCEPTED stamp, and the only thing that tells him is this line — which is also why
    // the clinically significant ones are refused earlier instead of swept.
    //
    // P1-4 — the decision is made again from the live store at the moment of the
    // claim, not carried over from the write. Everything between the two is awaits,
    // and an await is a turn in which the workspace's own effects can rewrite the
    // narrative that was just accepted; production measured exactly that on the
    // Impression after a Save. A success sentence about text that is no longer in
    // the editors is the thing being fixed here, so the closing line reads whatever
    // the store holds right now.
    const closing = composerApplyOutcome({
      verdict,
      intended: text,
      beforeWrite: tag.previous,
      landed: readWorkspaceClinicalTexts(),
      unreviewedAccepted: pending.length,
    });
    toast({
      title: closing.title,
      description: closing.description,
      ...(closing.kind === "applied" || closing.kind === "already-there"
        ? {}
        : { variant: "destructive" as const }),
    });
  };

  const discard = async () => {
    if (!job) return;
    await reportComposerApi.discard(job.id);
    const after = await reportComposerApi.getJob(job.id);
    if (after.ok) setJob(after.job);
    setReviewOpen(false);
    toast({ title: "AI draft discarded" });
  };

  /**
   * Cancel a QUEUED/COMPOSING job. The server's discard path already knows how
   * to cancel an active job (`safeError: "cancelled_by_user"`); this is only
   * the missing UI door onto it. The poll is stopped FIRST so the terminal
   * CANCELLED status this produces is not also toasted by the poll's own
   * terminal branch — one action, one toast.
   */
  const cancelCompose = async () => {
    if (!job || !["QUEUED", "COMPOSING"].includes(job.status)) return;
    stopPoll();
    await reportComposerApi.discard(job.id);
    const after = await reportComposerApi.getJob(job.id);
    if (after.ok) setJob(after.job);
    toast({ title: "AI compose cancelled", description: "Nothing was written to the report." });
  };

  const regenerate = async () => {
    await enqueue("FULL_REPORT");
  };

  /**
   * "Refine Report" — the radiologist's sentence, sent as it was typed.
   *
   * Nothing here classifies the instruction. The path this replaces matched the
   * words against /translat|shorten|expand/ and fell through to REPHRASE, so
   * "organise the findings by anatomical level" reached the model labelled as a
   * request to rephrase — and it only ever saw `findingsText.slice(0, 800)`, so a
   * long report was refined from its first two paragraphs while everything after
   * character 800 was invisible to the prompt and could be dropped without anyone
   * noticing.
   *
   * With a selection, the selection is the target and its field is decided by
   * containment in the current text rather than by assumption. Without one, the
   * target is the whole draft — Findings and Impression, plus Recommendation when
   * the report has one — because "improve the impression" and "remove the
   * duplicated conclusion" are not Findings-only operations.
   */
  const refineReport = (instruction: string) => {
    const target = resolveRefineTarget({
      instruction,
      selection: window.getSelection?.()?.toString() ?? "",
      findings: findingsText,
      impression: impressionText,
      recommendation: recommendationText,
    });
    if (!target) return Promise.resolve(null);
    return enqueue(target.jobKind, {
      selectionText: target.selectionText,
      selectionField: target.selectionField,
      instruction: target.instruction,
    });
  };

  /**
   * What the one AI action would do RIGHT NOW, derived from the live report by the
   * same rule CARE runs on the server. The panel labels itself with this, so a
   * button can never promise image analysis to a study with no images selected —
   * which is exactly the defect the two-radio control carried.
   *
   * It is a preview and nothing more: the request re-freezes the report and the
   * server re-derives from those bytes, so a click that lands between two renders
   * is decided by the report, not by a label that had not repainted yet.
   */
  const composeIntent = useMemo(
    () =>
      applyComposeMode(
        {
          findings: findingsText,
          impression: impressionText,
          recommendation: recommendationText,
          observations: deriveComposeObservations(appliedPathologyPatches),
          // The attribution travels with the prose, because without it a report the
          // Complete-Normal format filled by itself looks exactly like one the
          // radiologist wrote — and this memo is what gates the button. `buildSnapshot`
          // freezes the same projection, so the label and the request cannot disagree.
          fieldProvenanceSummary: {
            findings: fieldProvenance.findings as Record<string, string[]> | undefined,
            impression: fieldProvenance.impression as Record<string, string[]> | undefined,
            recommendation: fieldProvenance.recommendation as Record<string, string[]> | undefined,
          },
        },
        requestedMode,
        opts.selectedKeyImages ?? [],
      ).intent,
    [
      findingsText, impressionText, recommendationText, fieldProvenance,
      appliedPathologyPatches, opts.selectedKeyImages, requestedMode,
    ],
  );

  /**
   * MODE A, HONOURED. The report builds itself while the radiologist works — the
   * one automatic path that has to pass through the Composer rather than a button,
   * and the reason `dispatch: "auto"` exists. It carries no images and no
   * selection: an unattended pass may restructure prose, and may not rewrite a
   * Conclusion the radiologist wrote by hand.
   *
   * Whether this runs at all is not this function's decision. The settings switch
   * (`reportComposerAutoCompose`) is read on the SERVER, fail-closed, and refuses
   * with `auto_not_enabled` — so a workstation that has cached the flag cannot
   * start an AI job the clinic switched off.
   */
  const composeAutoDraft = useCallback(
    () => enqueue("FULL_REPORT", { aiMode: "TEXT_ONLY", selectedKeyImages: [] }, { dispatch: "auto" }),
    [enqueue],
  );

  const pendingCount = job?.trackedChanges.filter((c) => c.reviewState === "PENDING").length ?? 0;

  return {
    job,
    busy,
    reviewBusy,
    reviewOpen,
    setReviewOpen,
    showAiChanges,
    setShowAiChanges,
    pendingCount,
    enqueue,
    inputPreview,
    previewInput,
    composeFull: () => enqueue("FULL_REPORT"),
    /** The automatic pass, for the effect that owns the debounce. Refused
     *  server-side unless the clinic switched auto-compose on, and never with
     *  pixels. */
    composeAutoDraft,
    refineReport,
    composeImpression: () => enqueue("IMPRESSION", { aiMode: "TEXT_ONLY", selectedKeyImages: [] }),
    microEdit: (kind: JobKind, selectionText: string, selectionField: "FINDINGS" | "IMPRESSION" | "RECOMMENDATION", instruction: string, targetLanguage?: string) =>
      enqueue(kind, {
        selectionText,
        selectionField,
        instruction,
        targetLanguage,
        aiMode: "TEXT_ONLY",
        selectedKeyImages: [],
      }),
    acceptChange,
    rejectChange,
    editChange,
    acceptAllPending,
    rejectAllPending,
    applyAccepted,
    discard,
    cancelCompose,
    regenerate,
    undoLastPatch,
    refreshJob,
    aiMode: requestedMode,
    /** What the one AI action would do to THIS report, decided by the same rule the
     *  server runs. The panel labels itself with it; the request re-freezes and
     *  re-derives, so a stale label can never decide anything. */
    composeIntent,
    selectedKeyImageCount: opts.selectedKeyImages?.length ?? 0,
    primaryRegionLabel: opts.primaryRegionLabel ?? opts.region ?? "Unknown region",
  };
}
