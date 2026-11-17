/**
 * FrozenKeyImagesRail — compact Reporting Canvas R2 rail for frozen viewport captures.
 * Print inclusion (`includeInReport`) is independent of AI selection.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Camera, ChevronDown, ChevronRight, Trash2, Unlink, Check, X, Sparkles, ScanLine, ArrowUp, ArrowDown, ImagePlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { api, isRateLimited, rateAwareRetry } from "@/lib/fetchApi";
import { frozenKeyImageRailState, type RailReadState } from "@/lib/frozenKeyImageRailState";
import { fetchKeyImageAccessUrls } from "@/lib/keyImageAccess";
import { KeyImageWithAccess } from "@/components/radiology/KeyImageWithAccess";
import { readStaffSession } from "@/lib/staffSession";
import { keyImageUploadWarning, describeKeyImageUploadFailure } from "@/lib/keyImageCaptureOutcome";
import {
  buildIntakeForm,
  classifyIntakeImage,
  describeIntakeRejection,
  imageFromPaste,
  isEditablePasteTarget,
} from "@/lib/keyImageIntake";
import { COMPOSER_MAX_SELECTED_KEY_IMAGES } from "@/lib/reportComposer/types";
import { reorderIds } from "@/lib/reportImageRefs";
import { useToast } from "@/hooks/use-toast";

/** The server's own reason for a refused write — HttpError.message is the
 * sanitized body ("Report finalized — its images can no longer be modified",
 * "Image not found", …), so the toast names the door that refused. */
const describeKeyImageWriteError = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

export type FrozenKeyImage = {
  id: number;
  draftId: number | null;
  imageUrl: string;
  thumbnailUrl: string | null;
  caption: string;
  captionManual: boolean;
  sortOrder: number;
  includeInReport: boolean;
  sourceType: string;
  observationId: string | null;
  seriesInstanceUid?: string | null;
  sopInstanceUid?: string | null;
  seriesDescription: string | null;
  frameNumber: number | null;
  modality: string | null;
  viewer: string | null;
  capturedAt: string | null;
};

/** Eligible frozen key images for AI selection (stored raster captures only). */
export function isEligibleForAiSelection(img: FrozenKeyImage): boolean {
  const url = (img.imageUrl || "").toLowerCase();
  return (
    url.includes("/uploads/radiology-key-images/") &&
    (url.endsWith(".jpg") ||
      url.endsWith(".jpeg") ||
      url.endsWith(".png") ||
      url.endsWith(".webp") ||
      /\.(jpe?g|png|webp)(\?|$)/i.test(url))
  );
}

export function frozenKeyImagesQueryKey(draftId: number | null | undefined) {
  return ["frozen-key-images", draftId ?? null] as const;
}

export function useFrozenKeyImages(draftId: number | null | undefined) {
  return useQuery<{ success: boolean; items: FrozenKeyImage[] }>({
    queryKey: frozenKeyImagesQueryKey(draftId),
    queryFn: () =>
      api.get(`/api/radiology/report-generator/key-images?draftId=${draftId}`),
    enabled: !!draftId,
    staleTime: 5_000,
    // A 429 is a scheduling problem, not an absence of images: fetchApi waits
    // out a short window itself and throws RateLimitedError for a longer one,
    // which is rescheduled here on the server's clock so the rail comes back by
    // itself instead of staying on "no images exist".
    ...rateAwareRetry,
  });
}

/**
 * What the strip says when it cannot show images. One component because both
 * places that need it — the no-draft-yet shell and the rail body — must say the
 * same true thing, and the second one used to fall through to "no frozen
 * captures yet".
 */
function RailReadNotice({ state, onRetry }: { state: RailReadState; onRetry: () => void }) {
  if (state.kind === "loading") {
    return (
      <p className="text-[10px] text-muted-foreground py-2" data-testid="frozen-key-images-loading" role="status">
        Loading the key images attached to this report…
      </p>
    );
  }
  if (state.kind !== "rate-limited" && state.kind !== "read-failed") return null;
  return (
    <div className="rounded border border-amber-300 bg-amber-50 px-2 py-1.5" data-testid="frozen-key-images-rail-error" role="status">
      <p className="text-[10px] font-semibold text-amber-900">
        {state.kind === "rate-limited"
          ? "The server is busy — these images are still attached to this report."
          : "The key images could not be loaded."}
      </p>
      <p className="text-[10px] text-amber-800">
        {state.kind === "rate-limited"
          ? `Retrying automatically in ${state.waitSeconds} s.`
          : "Nothing was deleted. Retry below, or reopen the study."}
      </p>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="mt-1 h-6 text-[10px]"
        onClick={onRetry}
        data-testid="frozen-key-images-retry"
      >
        Try again
      </Button>
    </div>
  );
}

export default function FrozenKeyImagesRail({
  draftId,
  disabled,
  filterObservationId,
  observationLabels,
  onFocusObservation,
  aiSelectedIds,
  onAiSelectedIdsChange,
  onCaptureRequest,
  captureBusy,
  captureBlockedTitle,
  onPickFromPacs,
  pacsBlockedTitle,
  draftReadPending,
  draftError,
  onRetryDraftRead,
}: {
  draftId: number | null;
  disabled?: boolean;
  filterObservationId?: string | null;
  observationLabels?: Record<string, string>;
  onFocusObservation?: (observationId: string) => void;
  /** Session AI selection — independent of includeInReport. */
  aiSelectedIds?: number[];
  onAiSelectedIdsChange?: (ids: number[]) => void;
  /** Capture frozen viewport from the active viewer (Frames or OHIF Annotate). */
  onCaptureRequest?: () => void;
  captureBusy?: boolean;
  /** When set, the camera stays visible but cannot start an OHIF annotated capture. */
  captureBlockedTitle?: string;
  /**
   * Opens the Orthanc series/instance picker. This is the path that must work
   * with no viewer at all, so it is deliberately independent of `ohifUnavailable`
   * and of whether a draft exists yet — the host creates one silently.
   */
  onPickFromPacs?: () => void;
  pacsBlockedTitle?: string;
  /** The study's draft anchor has not been read yet: images are unknown, not absent. */
  draftReadPending?: boolean;
  /** The anchor read failed — with a 429 among its causes. */
  draftError?: unknown;
  /** Re-run the anchor read; the images query is disabled while it has no draft id. */
  onRetryDraftRead?: () => void;
}) {
  const [open, setOpen] = useState(true);
  const [preview, setPreview] = useState<FrozenKeyImage | null>(null);
  const qc = useQueryClient();
  const { toast } = useToast();
  const q = useFrozenKeyImages(draftId);

  const items = useMemo(() => {
    const all = q.data?.items ?? [];
    if (!filterObservationId) return all;
    return all.filter((i) => i.observationId === filterObservationId);
  }, [q.data?.items, filterObservationId]);

  // A-10 — the state machine answers a question about the STUDY ("are there
  // no frozen captures, or do we not know yet?"), so it counts every capture
  // the read returned. Feeding it the FILTERED count let a filtered-empty rail
  // claim "No frozen captures yet" about a study that HAS captures — the
  // exact anti-lie property the machine exists to enforce. The filtered-empty
  // case is the filter's result, not the study's, and is worded as such below.
  const allItems = q.data?.items ?? [];
  const filteredEmpty = Boolean(filterObservationId) && items.length === 0 && allItems.length > 0;

  /**
   * Whether this strip is allowed to claim anything about the study's images.
   * `No frozen captures yet` and `Save a draft to capture key images` are
   * statements about the patient's report, so they are reachable only when a
   * read answered — never while one is in flight, waiting out a rate-limit
   * window, or has failed.
   */
  const readState = frozenKeyImageRailState({
    draftId,
    draftPending: Boolean(draftReadPending),
    draftError,
    imagesPending: q.isPending && draftId != null,
    imagesError: q.error,
    itemCount: allItems.length,
  });
  const anchorFailed = Boolean(draftError);
  const retryRead = () => {
    // The images query is `enabled: !!draftId`, so refetching it while the
    // anchor has no draft id asks nothing at all. Retry the read that failed.
    if (anchorFailed) onRetryDraftRead?.();
    else void q.refetch();
  };

  // One grant request for the whole rail instead of one per thumbnail; the
  // images then read the shared cache. See components/radiology/KeyImageWithAccess.tsx.
  useEffect(() => {
    const ids = items.map((i) => i.id);
    if (ids.length === 0) return;
    void fetchKeyImageAccessUrls(ids);
  }, [items]);

  const aiSelected = useMemo(() => new Set(aiSelectedIds ?? []), [aiSelectedIds]);
  const eligibleItems = useMemo(() => items.filter(isEligibleForAiSelection), [items]);
  const aiSelectionEnabled = typeof onAiSelectedIdsChange === "function";
  const canCapture = typeof onCaptureRequest === "function" && !disabled;
  const captureBlocked = Boolean(captureBlockedTitle);
  const canPickFromPacs = typeof onPickFromPacs === "function" && !disabled && !pacsBlockedTitle;

  const toggleAi = (id: number) => {
    if (!onAiSelectedIdsChange || disabled) return;
    const next = new Set(aiSelected);
    if (next.has(id)) next.delete(id);
    else {
      if (next.size >= COMPOSER_MAX_SELECTED_KEY_IMAGES) return;
      next.add(id);
    }
    onAiSelectedIdsChange([...next]);
  };

  const selectAllEligible = () => {
    if (!onAiSelectedIdsChange || disabled) return;
    onAiSelectedIdsChange(
      eligibleItems.slice(0, COMPOSER_MAX_SELECTED_KEY_IMAGES).map((i) => i.id),
    );
  };

  const clearAiSelection = () => {
    if (!onAiSelectedIdsChange || disabled) return;
    onAiSelectedIdsChange([]);
  };

  const patchMut = useMutation({
    mutationFn: (opts: { id: number; body: Record<string, unknown> }) =>
      api.put(`/api/radiology/report-generator/key-images/${opts.id}`, opts.body),
    onSuccess: () => void qc.invalidateQueries({ queryKey: frozenKeyImagesQueryKey(draftId) }),
    // A refused write must say so: the include/exclude, detach and caption
    // doors are refused with the finalize 409 once the report is signed, and
    // silence let the badge stay flipped-on while the server kept the row.
    onError: (err) => {
      toast({
        title: "Key image change not saved",
        description: describeKeyImageWriteError(err),
        variant: "destructive",
      });
    },
  });

  const delMut = useMutation({
    mutationFn: (id: number) =>
      api.delete(`/api/radiology/report-generator/key-images/${id}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: frozenKeyImagesQueryKey(draftId) }),
    onError: (err) => {
      toast({
        title: "Key image not deleted",
        description: describeKeyImageWriteError(err),
        variant: "destructive",
      });
    },
  });

  // Reorder sends the draft's whole id list so every row gets a distinct
  // sortOrder — a partial list would renumber only the ids it names and leave
  // the rest colliding on the same positions.
  const orderMut = useMutation({
    mutationFn: (orderedIds: number[]) =>
      api.post("/api/radiology/report-generator/key-images/reorder", { draftId, orderedIds }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: frozenKeyImagesQueryKey(draftId) }),
    onError: (err) => {
      toast({
        title: "Key image order not saved",
        description: describeKeyImageWriteError(err),
        variant: "destructive",
      });
    },
  });

  const move = (id: number, dir: -1 | 1) => {
    const all = q.data?.items ?? [];
    const i = all.findIndex((r) => r.id === id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= all.length) return;
    const next = all.map((r) => r.id);
    [next[i], next[j]] = [next[j], next[i]];
    orderMut.mutate(next);
  };

  /**
   * I4 — attach a picture the viewer's capture doors cannot reach.
   *
   * The two existing doors (the viewport capture, the Orthanc picker) both need
   * CARE's viewer to be showing the image. A screenshot from outside it had no
   * way into the report, so it went into a Word document instead. Both new doors
   * here post `sourceType: "UPLOAD"` — the label the legacy report page already
   * used, and one `PATIENT_DERIVED_IMAGE_SOURCES` already treats as the patient's
   * own pixels — so a pasted picture inherits the clinic's cloud-egress rules
   * rather than stepping outside them.
   *
   * What it does NOT do is select the picture for the AI draft. Ticking it is the
   * radiologist's decision, and the cloud consent checkbox is worded by how many
   * images are in the selection; an intake path that also enrolled the image would
   * change what leaves the building as a side effect of attaching it.
   */
  const [intakeBusy, setIntakeBusy] = useState(false);
  const intakeInFlight = useRef(false);
  const intakeInputRef = useRef<HTMLInputElement | null>(null);

  const attachIntake = useCallback(
    async (source: { name?: string; type?: string; size?: number } | null | undefined, origin: "paste" | "file") => {
      if (!draftId || disabled) return;
      if (intakeInFlight.current) {
        toast({
          title: "One picture at a time",
          description: "The attachment you started is still being saved. Wait for it to finish, then attach again.",
          variant: "destructive",
        });
        return;
      }
      const classified = classifyIntakeImage(source);
      if (!classified.ok) {
        const notice = describeIntakeRejection(classified.reason);
        toast({ ...notice, variant: "destructive" });
        return;
      }
      intakeInFlight.current = true;
      setIntakeBusy(true);
      try {
        const upload = await uploadFrozenKeyImage(
          buildIntakeForm(classified.image, { draftId, origin }),
        );
        void qc.invalidateQueries({ queryKey: frozenKeyImagesQueryKey(draftId) });
        if (upload.warning) {
          toast({ title: "Image needs a check", description: upload.warning, variant: "destructive" });
        } else {
          toast({
            title: "Picture attached",
            description: typeof onAiSelectedIdsChange === "function"
              ? "Attached to this report. Tick it in this strip to include it in the AI draft — it is not selected until you do."
              : "Attached to this report.",
          });
        }
      } catch (e) {
        toast({
          title: "Picture not attached",
          description: describeKeyImageUploadFailure(e),
          variant: "destructive",
        });
      } finally {
        intakeInFlight.current = false;
        setIntakeBusy(false);
      }
    },
    // `toast` is stable in this app's provider; `onAiSelectedIdsChange` is read
    // only for the wording of the success line, so a new identity does not change
    // what gets posted.
    [draftId, disabled, onAiSelectedIdsChange, qc, toast],
  );

  /**
   * Ctrl+V for a screenshot, while the reporting workspace holds focus.
   *
   * Deliberately on `document`, not on the strip: after taking a screenshot the
   * focus is wherever the radiologist last clicked — usually the viewer, which is
   * often a different document entirely — and a handler that required the strip to
   * be focused would never run. An OHIF iframe's own clipboard events cannot reach
   * this document at all, which is why the file door beside it is not optional.
   */
  useEffect(() => {
    if (!draftId || disabled) return;
    const onPaste = (event: ClipboardEvent) => {
      const data = event.clipboardData;
      if (!data) return;
      if (isEditablePasteTarget(event.target)) return;
      const items = Array.from(data.items ?? []);
      if (items.length === 0) return;
      const picked = imageFromPaste(items);
      if (!picked.ok) {
        // A clipboard with only text is an ordinary paste, and the browser's own
        // answer is correct. `clipboard-has-text` is the one case that needs a
        // word, because a picture WAS on the clipboard and nothing appeared.
        if (picked.reason === "clipboard-has-text") {
          toast(describeIntakeRejection(picked.reason));
        }
        return;
      }
      event.preventDefault();
      void attachIntake(picked.file, "paste");
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [attachIntake, disabled, draftId, toast]);

  // E-3 — drag-to-reorder, the same atomic pattern the picker panel's list
  // uses. The drag operates on the FULL id list (a filtered strip drags across
  // invisible items), so the dragged tile and the drop target are matched by
  // id, never by the filtered index; reorderIds does the pure move and the
  // same orderMut makes it server-atomic (advisory-locked, toast on refusal).
  const [dragId, setDragId] = useState<number | null>(null);
  const dropOn = (targetId: number) => {
    if (dragId == null || dragId === targetId) { setDragId(null); return; }
    const all = q.data?.items ?? [];
    const ids = all.map((r) => r.id);
    const from = ids.indexOf(dragId);
    const to = ids.indexOf(targetId);
    if (from < 0 || to < 0) { setDragId(null); return; }
    orderMut.mutate(reorderIds(ids, from, to));
    setDragId(null);
  };

  // Every hook above must run on every render, so both early returns below stay
  // after them.
  //
  // The anchor is unknown — still being read, or refused. The study may hold
  // fourteen images; nothing here is allowed to imply otherwise, and the picker
  // stays closed because it would create a second draft behind the read's back.
  if (!draftId && readState.kind !== "empty") {
    return (
      <div className="border-t border-border px-2 py-1.5" data-testid="frozen-key-images-rail-empty">
        <RailReadNotice state={readState} onRetry={retryRead} />
      </div>
    );
  }

  if (!draftId) {
    return (
      <div className="border-t border-border px-2 py-1.5" data-testid="frozen-key-images-rail-empty">
        {canPickFromPacs && !disabled ? (
          <Button
            type="button"
            size="sm"
            className="h-7 w-full justify-center gap-1.5 bg-indigo-600 text-[11px] font-bold uppercase tracking-wide text-white hover:bg-indigo-700"
            onClick={onPickFromPacs}
            data-testid="select-images-from-pacs"
          >
            <ScanLine className="h-3.5 w-3.5" />
            Select images from PACS
          </Button>
        ) : (
          <p className="text-[10px] text-muted-foreground">Save a draft to capture key images.</p>
        )}
      </div>
    );
  }

  return (
    <div className="border-t border-border shrink-0" data-testid="frozen-key-images-rail">
      <div className="flex items-center gap-1 px-2 py-1.5">
        <button
          type="button"
          className="flex flex-1 items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-700 hover:bg-muted/40 rounded"
          onClick={() => setOpen((v) => !v)}
          data-testid="frozen-key-images-rail-toggle"
        >
          {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
          {/* A-10 — the count is the study's, not the filter's: the "filtered"
              badge already says the strip below is a subset. */}
          Key Images ({q.isError ? "—" : allItems.length})
          {aiSelectionEnabled && aiSelected.size > 0 ? (
            <Badge variant="outline" className="text-[9px] h-4 border-violet-300 text-violet-800" data-testid="frozen-key-images-ai-count">
              AI {aiSelected.size}/{COMPOSER_MAX_SELECTED_KEY_IMAGES}
            </Badge>
          ) : null}
          {filterObservationId ? (
            <Badge variant="outline" className="text-[9px] h-4" title={`Showing ${items.length} of ${allItems.length} captures linked to this observation`}>filtered</Badge>
          ) : null}
        </button>
        {typeof onPickFromPacs === "function" && !disabled ? (
          <Button
            type="button"
            size="sm"
            variant={canPickFromPacs ? "default" : "outline"}
            className="h-6 shrink-0 gap-1 bg-indigo-600 px-1.5 text-[9px] font-bold uppercase tracking-wide hover:bg-indigo-700"
            title={pacsBlockedTitle ?? "Browse this study's sequences in PACS and attach chosen images to the report"}
            data-testid="select-images-from-pacs"
            onClick={(e) => {
              e.stopPropagation();
              if (!canPickFromPacs) return;
              onPickFromPacs();
            }}
            disabled={!canPickFromPacs}
          >
            <ScanLine className="h-3 w-3" />
            Select images from PACS
          </Button>
        ) : null}
        {canCapture || captureBlocked ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-6 w-6 p-0 shrink-0 text-sky-700 hover:text-sky-900 hover:bg-sky-50"
            title={captureBlocked ? captureBlockedTitle : captureBusy ? "Capturing…" : "Capture key image from active viewer"}
            data-testid="frozen-key-images-capture"
            disabled={!!captureBusy || captureBlocked}
            onClick={(e) => {
              e.stopPropagation();
              if (captureBlocked) return;
              onCaptureRequest?.();
            }}
          >
            <Camera className={`h-3.5 w-3.5 ${captureBusy ? "animate-pulse" : ""}`} />
            <span className="sr-only">{captureBusy ? "Capturing" : "Capture key image"}</span>
          </Button>
        ) : (
          <span className="inline-flex h-6 w-6 items-center justify-center text-slate-400" aria-hidden>
            <Camera className="h-3.5 w-3.5" />
          </span>
        )}
        {/* I4 — the file door, beside the doors that already exist. An icon of the
            same size as the camera, so the strip does not grow a second row for it. */}
        {!disabled ? (
          <>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 w-6 p-0 shrink-0 text-slate-700 hover:text-slate-900 hover:bg-muted/50"
              title={intakeBusy
                ? "Attaching…"
                : "Attach a picture or screenshot from this computer (or paste it with Ctrl+V)"}
              data-testid="frozen-key-images-attach"
              disabled={intakeBusy}
              onClick={(e) => {
                e.stopPropagation();
                intakeInputRef.current?.click();
              }}
            >
              <ImagePlus className={`h-3.5 w-3.5 ${intakeBusy ? "animate-pulse" : ""}`} />
              <span className="sr-only">Attach a picture from this computer</span>
            </Button>
            <input
              ref={intakeInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              className="hidden"
              data-testid="frozen-key-images-attach-input"
              onChange={(e) => {
                const file = e.target.files?.[0];
                // Cleared before the upload, not after: choosing the same file
                // twice in a row must fire, and a change handler that left the
                // selection in place would silently do nothing on the second try.
                e.target.value = "";
                if (!file) return;
                void attachIntake(file, "file");
              }}
            />
          </>
        ) : null}
        {aiSelectionEnabled && !disabled && eligibleItems.length > 0 ? (
          <div className="flex gap-0.5 shrink-0">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-5 px-1 text-[9px]"
              title="Select all eligible for AI"
              data-testid="frozen-key-images-ai-select-all"
              onClick={selectAllEligible}
            >
              AI all
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-5 px-1 text-[9px]"
              title="Clear AI selection"
              data-testid="frozen-key-images-ai-clear"
              onClick={clearAiSelection}
              disabled={aiSelected.size === 0}
            >
              Clear AI
            </Button>
          </div>
        ) : null}
      </div>
      {/* The images live on the server. When the read fails, saying "no frozen
          captures yet" is a statement about the study that is not true, and a
          radiologist who believes it re-attaches images they already have — or
          signs a report thinking the pictures are missing. So a failed read is
          named as a failed read, with what to do next and a manual retry, and it
          shows even when the strip is collapsed. */}
      {readState.kind !== "images" && readState.kind !== "empty" ? (
        <div className="mx-2 mb-1.5">
          <RailReadNotice state={readState} onRetry={retryRead} />
        </div>
      ) : null}
      {open && (
        <div className="flex gap-2 overflow-x-auto px-2 pb-2">
          {items.length === 0 ? (
            filteredEmpty ? (
              // A-10 — the study HAS captures (readState "images"); the
              // observation filter shows none of them. This is the filter's
              // result, so the study-level "No frozen captures yet" claim is
              // not allowed here.
              <p className="text-[10px] text-muted-foreground py-2" data-testid="frozen-key-images-filtered-empty-hint">
                No images linked to this observation yet.
              </p>
            ) : readState.kind === "empty" ? (
              <p className="text-[10px] text-muted-foreground py-2" data-testid="frozen-key-images-empty-hint">
                {canCapture
                  ? "No images attached yet. Click the camera to capture the active viewer, or the picture icon to attach a file or a pasted screenshot."
                  : "No images attached yet. Use Capture key image in Frames mode, or the picture icon to attach a file or a pasted screenshot."}
              </p>
            ) : null
          ) : (
            items.map((img) => {
              const label = img.observationId
                ? (observationLabels?.[img.observationId] || "Linked")
                : "Report";
              const eligible = isEligibleForAiSelection(img);
              const forAi = aiSelected.has(img.id);
              return (
                <div
                  key={img.id}
                  className={`w-[112px] shrink-0 rounded border bg-white overflow-hidden ${forAi ? "ring-2 ring-violet-400 border-violet-300" : ""} ${dragId === img.id ? "opacity-50" : ""}`}
                  draggable={!disabled && !orderMut.isPending}
                  onDragStart={(e) => {
                    setDragId(img.id);
                    e.dataTransfer.effectAllowed = "move";
                  }}
                  onDragEnd={() => setDragId(null)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    dropOn(img.id);
                  }}
                  data-testid={`frozen-key-image-${img.id}`}
                  data-ai-selected={forAi ? "1" : "0"}
                >
                  <button
                    type="button"
                    className="block w-full aspect-square bg-black"
                    onClick={() => setPreview(img)}
                    title="Preview"
                  >
                    <KeyImageWithAccess
                      id={img.id}
                      src={img.thumbnailUrl || img.imageUrl}
                      variant="thumbnail"
                      alt={img.caption}
                      className="h-full w-full object-contain"
                      loading="lazy"
                    />
                  </button>
                  <div className="px-1.5 py-1 space-y-0.5">
                    {img.caption.trim() ? (
                      <p className="text-[9px] font-medium text-slate-800 line-clamp-2" title={img.caption}>
                        {img.caption}
                      </p>
                    ) : null}
                    <div className="flex flex-wrap items-center gap-1 text-[8px] text-slate-500">
                      <span className="truncate">{label}</span>
                      {img.sourceType === "DICOM" && img.sopInstanceUid ? (
                        <span
                          className="shrink-0 font-semibold text-indigo-700"
                          title="Attached from PACS by the image picker"
                          data-testid={`frozen-key-image-pacs-badge-${img.id}`}
                        >
                          PACS
                        </span>
                      ) : null}
                      {img.includeInReport ? (
                        <span className="text-emerald-700 shrink-0">✓ report</span>
                      ) : (
                        <span className="text-slate-400 shrink-0">excluded</span>
                      )}
                      {forAi ? (
                        <span className="text-violet-700 shrink-0 font-semibold" data-testid={`frozen-key-image-ai-badge-${img.id}`}>
                          AI selected
                        </span>
                      ) : null}
                    </div>
                    {!disabled && (
                      <div className="flex flex-wrap gap-0.5 pt-0.5">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-5 px-1 text-[9px] text-slate-500"
                          title="Move earlier in the report"
                          data-testid={`frozen-key-image-up-${img.id}`}
                          disabled={orderMut.isPending}
                          onClick={() => move(img.id, -1)}
                        >
                          <ArrowUp className="h-3 w-3" />
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-5 px-1 text-[9px] text-slate-500"
                          title="Move later in the report"
                          data-testid={`frozen-key-image-down-${img.id}`}
                          disabled={orderMut.isPending}
                          onClick={() => move(img.id, 1)}
                        >
                          <ArrowDown className="h-3 w-3" />
                        </Button>
                        {aiSelectionEnabled && eligible ? (
                          <Button
                            type="button"
                            size="sm"
                            variant={forAi ? "default" : "ghost"}
                            className={`h-5 px-1 text-[9px] ${forAi ? "bg-violet-600 hover:bg-violet-700" : ""}`}
                            title={forAi ? "Deselect for AI" : "Select for AI draft"}
                            data-testid={`frozen-key-image-ai-toggle-${img.id}`}
                            onClick={() => toggleAi(img.id)}
                          >
                            <Sparkles className="h-3 w-3" />
                          </Button>
                        ) : null}
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-5 px-1 text-[9px]"
                          title={img.includeInReport ? "Exclude from report" : "Include in report"}
                          disabled={patchMut.isPending}
                          onClick={() =>
                            patchMut.mutate({
                              id: img.id,
                              body: { includeInReport: !img.includeInReport },
                            })
                          }
                        >
                          {img.includeInReport ? <Check className="h-3 w-3" /> : <X className="h-3 w-3" />}
                        </Button>
                        {img.observationId && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="h-5 px-1 text-[9px]"
                            title="Detach to report-level"
                            disabled={patchMut.isPending}
                            onClick={() =>
                              patchMut.mutate({ id: img.id, body: { observationId: null } })
                            }
                          >
                            <Unlink className="h-3 w-3" />
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-5 px-1 text-[9px] text-destructive"
                          title="Delete"
                          disabled={delMut.isPending}
                          onClick={() => {
                            if (window.confirm("Delete this key image?")) {
                              if (aiSelected.has(img.id) && onAiSelectedIdsChange) {
                                onAiSelectedIdsChange(aiSelectedIds!.filter((x) => x !== img.id));
                              }
                              delMut.mutate(img.id);
                            }
                          }}
                        >
                          <Trash2 className="h-3 w-3" />
                        </Button>
                      </div>
                    )}
                    {img.observationId && onFocusObservation && (
                      <button
                        type="button"
                        className="text-[8px] text-sky-700 underline"
                        onClick={() => onFocusObservation(img.observationId!)}
                      >
                        Show observation
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {preview && (
        <div
          className="fixed inset-0 z-[80] bg-black/70 flex items-center justify-center p-4"
          onClick={() => setPreview(null)}
          data-testid="frozen-key-image-preview"
        >
          <div
            className="max-w-3xl w-full bg-white rounded-lg overflow-hidden shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <KeyImageWithAccess
              id={preview.id}
              src={preview.imageUrl}
              alt={preview.caption}
              className="w-full max-h-[70vh] object-contain bg-black"
              loading="eager"
            />
            <div className="p-3 space-y-2">
              {disabled ? (
                preview.caption.trim() ? <p className="text-sm">{preview.caption}</p> : null
              ) : (
                <input
                  className="w-full border rounded px-2 py-1 text-sm"
                  defaultValue={preview.caption}
                  disabled={patchMut.isPending}
                  onBlur={(e) => {
                    const caption = e.target.value.slice(0, 500);
                    if (caption !== preview.caption) {
                      patchMut.mutate({ id: preview.id, body: { caption, captionManual: true } });
                    }
                  }}
                />
              )}
              <div className="flex justify-end">
                <Button type="button" size="sm" variant="outline" onClick={() => setPreview(null)}>
                  Close
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** Multipart upload helper for viewport capture / file upload.
 *
 *  Returns the whole answer, not just the row: `POST /key-images` says 201 AND
 *  `warningCode` when it stored an image whose study identity it could not
 *  verify (`radiology-report-generator.ts:3125-3130`). Reading only `data.item`
 *  threw that sentence away, so both viewer doors reported a clean capture for
 *  an image the server itself was not sure belongs to this study.
 */
export type FrozenKeyImageUpload = { image: FrozenKeyImage; warning: string | null };

export async function uploadFrozenKeyImage(form: FormData): Promise<FrozenKeyImageUpload> {
  const session = readStaffSession();
  const res = await fetch("/api/radiology/report-generator/key-images", {
    method: "POST",
    headers: session?.token ? { Authorization: `Bearer ${session.token}` } : {},
    body: form,
  });
  const data = (await res.json()) as {
    success?: boolean;
    item?: FrozenKeyImage;
    error?: string;
    warningCode?: string | null;
    warning?: string | null;
  };
  if (!res.ok || !data.item) {
    throw new Error(data.error || `Upload failed (${res.status})`);
  }
  return { image: data.item, warning: keyImageUploadWarning(data) };
}
