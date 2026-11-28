/**
 * OHIF viewer bridge + viewer measurement ingest for RadiologyReportingWorkspace.
 * Phase 4 extraction — behavior unchanged.
 *
 * Owns: viewerMeasurementsQ + ingest, canalApByLevel, OHIF capture/preflight,
 * subscribeCareOhifBridge, caption-refresh, key-image detach / slot-displace.
 */

import {
  useCallback, useEffect, useMemo, useRef, useState,
  type RefObject,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/fetchApi";
import { useWorkspace } from "@/lib/zai-workspace/store";
import {
  useViewerMeasurements,
} from "@/components/radiology/ViewerMeasurementsPanel";
import {
  subscribeCareOhifBridge,
  captureResultToBlob,
  requestOhifViewportCapture,
  requestOhifDisplayedAnchor,
  deriveOhifAllowedOrigins,
  liveOhifTargetOriginRef,
  ohifAnchorFailureText,
} from "@/lib/ohifViewerBridge";
import { viewportToAnchor, type ViewportContext } from "@/lib/observationAnchor";
import { buildViewerStillBody, keyImageAttachWarning, type KeyImageAttachResponse } from "@/lib/pacsImagePicker";
import { describeKeyImageUploadFailure } from "@/lib/keyImageCaptureOutcome";
import type { StudyIdentity } from "@/lib/openStudyIdentity";
import { formatViewerMeasurementLabel } from "@/lib/formatViewerMeasurementLine";
import {
  removeStructuredMeasurementByAnnotation,
  structuredFromViewerRow,
  annotationIdFromCoordinates,
  classifyViewerRowIngestMode,
} from "@/lib/structuredViewerMeasurements";
import {
  uploadFrozenKeyImage,
  frozenKeyImagesQueryKey,
  type FrozenKeyImage,
} from "@/components/radiology/FrozenKeyImagesRail";
import { buildObservationKeyImageCaption, maybeRefreshCaption } from "@/lib/keyImageCaption";
import { canalApValue, discLevelFromLabel, parseCanalApNumber } from "@/lib/spineCanalAp";
import type { EmbeddedViewerHandle } from "@/components/EmbeddedWadoViewer";
import type { WorkspaceLayoutMode } from "@/lib/workspaceLayoutPrefs";

export type UseOhifViewerBridgeOptions = {
  studyId: number | undefined;
  draftId: number | null | undefined;
  isLocked: boolean;
  isFinalized: boolean;
  captureBusy: boolean;
  showEmbeddedViewer: boolean;
  layoutMode: WorkspaceLayoutMode;
  embeddedViewerRef: RefObject<EmbeddedViewerHandle | null>;
  toast: ReturnType<typeof import("@/hooks/use-toast").useToast>["toast"];
  ensureDraftOnce: () => Promise<number | null>;
  /**
   * The open report's study, resolved by id. The bridge deliberately has no access
   * to the reading queue: `currentRow` answers to the modality/date filter and is
   * null for a report opened by link, and an image must never be attached to — or
   * read from — a study that is merely the queue's first row.
   */
  reportIdentity?: StudyIdentity | null;
  /**
   * Optional: attaching a viewer image now lets the server assign the next sort
   * position, so the live-reference list is no longer read here. The workspace
   * still passes it.
   */
  imageRefs?: any[];
  frozenKeyImagesQ: {
    data?: { items?: FrozenKeyImage[] } | undefined;
  };
  appliedPathologyPatches: any[];
};

/** The answer to "which image is on screen right now", or why it is unknown. */
export type DisplayedImageOutcome =
  | { ok: true; anchor: ViewportContext }
  | { ok: false; reason: string };

/**
 * How long to wait for the viewer's answer before saying so out loud. The pinned
 * OHIF answers in the same tick it is asked; anything slower than this is a viewer
 * that is not going to answer at all.
 */
const ANCHOR_ANSWER_TIMEOUT_MS = 6_000;

export function useOhifViewerBridge(opts: UseOhifViewerBridgeOptions) {
  const {
    studyId,
    draftId,
    isLocked,
    isFinalized,
    captureBusy,
    showEmbeddedViewer,
    layoutMode,
    embeddedViewerRef,
    toast,
    ensureDraftOnce,
    reportIdentity,
    frozenKeyImagesQ,
    appliedPathologyPatches,
  } = opts;

  /**
   * The study this report is about, independent of the reading-queue filter.
   * `reportIdentity` already merges the queue row when that row IS the anchored
   * study, so a raw `workflow.currentRow` fallback here would only ever fire for
   * a row belonging to some other study — which is how an image ends up attached
   * to the queue's first patient instead of the open report.
   */
  const openStudyUid = reportIdentity?.studyInstanceUID ?? null;
  const openPatientId = reportIdentity?.patientId ?? null;
  const openLinkedStudyId = reportIdentity?.studyId ?? studyId ?? null;
  const openAccession = reportIdentity?.accessionNumber ?? null;

  const qc = useQueryClient();
  const [ohifUnavailable, setOhifUnavailable] = useState(false);
  /**
   * requestId → the promise the "Add Current OHIF Image" click is waiting on. An
   * answer only settles the request that asked for it, so a reply to an earlier
   * question can never be attached as if it were the current image.
   */
  const anchorWaitersRef = useRef<Map<string, (outcome: DisplayedImageOutcome) => void>>(new Map());
  const [ohifImageAdding, setOhifImageAdding] = useState(false);
  const canalApProvenance = useWorkspace((s) => s.canalApProvenance);

  // Detach frozen key images when an observation is removed (preserve evidence).
  useEffect(() => {
    const handler = (ev: Event) => {
      const observationId = (ev as CustomEvent<{ observationId?: string }>).detail?.observationId;
      const id = draftId;
      if (!observationId || !id || isLocked || isFinalized) return;
      void api
        .post("/api/radiology/report-generator/key-images/detach-observation", {
          draftId: id,
          observationId,
        })
        .then(() => qc.invalidateQueries({ queryKey: frozenKeyImagesQueryKey(id) }))
        .catch(() => undefined);
    };
    window.addEventListener("care:observation-removed", handler as EventListener);
    return () => window.removeEventListener("care:observation-removed", handler as EventListener);
  }, [draftId, isLocked, isFinalized, qc]);

  // Slot-displace merge: remap key-image observationId onto the surviving observation.
  useEffect(() => {
    const handler = (ev: Event) => {
      const detail = (ev as CustomEvent<{ fromObservationId?: string; toObservationId?: string }>).detail;
      const fromId = detail?.fromObservationId;
      const toId = detail?.toObservationId;
      const id = draftId;
      if (!fromId || !toId || !id || isLocked || isFinalized) return;
      const items = frozenKeyImagesQ.data?.items ?? [];
      const toRemap = items.filter((img) => img.observationId === fromId);
      if (toRemap.length === 0) return;
      void Promise.all(
        toRemap.map((img) =>
          api.put(`/api/radiology/report-generator/key-images/${img.id}`, {
            observationId: toId,
          }).catch(() => undefined),
        ),
      ).then(() => qc.invalidateQueries({ queryKey: frozenKeyImagesQueryKey(id) }));
    };
    window.addEventListener("care:observation-reassigned", handler as EventListener);
    return () => window.removeEventListener("care:observation-reassigned", handler as EventListener);
  }, [draftId, isLocked, isFinalized, qc, frozenKeyImagesQ.data?.items]);

  const viewerMeasurementsQ = useViewerMeasurements(openStudyUid);

  // Bridge viewer_measurements → MEASURE rail (Zustand) + structured measurements.
  // Historical hydration never uses live Measure toolbar / selection / activeAnchor.
  // Only rows first seen AFTER the study's first successful query resolution are new_event.
  const knownViewerRowIdsRef = useRef<Set<number>>(new Set());
  const viewerHydratedStudyUidRef = useRef<string | null>(null);
  const viewerHydrationCompleteRef = useRef(false);
  useEffect(() => {
    if (isLocked || isFinalized) return;
    const uid = openStudyUid;
    if (uid !== viewerHydratedStudyUidRef.current) {
      knownViewerRowIdsRef.current = new Set();
      viewerHydrationCompleteRef.current = false;
      viewerHydratedStudyUidRef.current = uid;
    }
    // Wait for the first successful resolution (data may be []). While loading /
    // undefined, do not mark hydration complete and do not ingest.
    if (!viewerMeasurementsQ.isSuccess) return;

    const rows = viewerMeasurementsQ.data ?? [];
    const mapped = rows
      .filter((m) => m.status !== "ignored")
      .map((m) => {
        const label =
          discLevelFromLabel(m.measurementType)
          ?? discLevelFromLabel(m.measurementId)
          ?? formatViewerMeasurementLabel(m);
        const num = Number(parseCanalApNumber(m.value) || m.value);
        return {
          id: `vm-${m.id}`,
          name: label,
          value: Number.isFinite(num) ? num : 0,
          unit: m.unit || "mm",
          source: "viewer" as const,
          inserted: m.status === "imported",
        };
      });
    useWorkspace.getState().setMeasurements(mapped);

    const store = useWorkspace.getState();
    const existingItems = store.structuredViewerMeasurements.items;
    const seenBefore = knownViewerRowIdsRef.current;
    const hydrationComplete = viewerHydrationCompleteRef.current;
    for (const m of rows) {
      const prior = existingItems.find(
        (x) =>
          x.viewerMeasurementRowId === m.id
          || (() => {
            const ann = annotationIdFromCoordinates(m.imageCoordinates);
            return Boolean(ann && x.viewerAnnotationId === ann);
          })(),
      );
      const mode = classifyViewerRowIngestMode({
        hydrationComplete,
        rowId: m.id,
        knownRowIds: seenBefore,
        hasPriorStructured: Boolean(prior),
      });
      // Track every row id from the successful response (including ignored).
      seenBefore.add(m.id);
      if (m.status === "ignored") continue;
      const isNewEvent = mode === "new_event";
      const payload = structuredFromViewerRow({
        row: m,
        mode,
        liveIntent: isNewEvent ? store.measurementIntent : null,
        liveCanalLevel: isNewEvent ? store.canalIntentLevel : null,
        liveSelectedObservationId: isNewEvent ? store.selectedObservationId : null,
        prior: prior ?? null,
      });
      store.upsertStructuredViewerMeasurement(payload);
    }
    // First successful resolution — even [] or ignored-only — completes hydration.
    viewerHydrationCompleteRef.current = true;
  }, [
    viewerMeasurementsQ.data,
    viewerMeasurementsQ.isSuccess,
    isLocked,
    isFinalized,
    openStudyUid,
  ]);

  /**
   * The level blocks' view of the canal numbers — a READ of the canonical
   * record, keyed by canonical level.
   *
   * This used to parse a disc level out of each measurement's NAME text, which
   * meant the number that reached the report came from a different place than
   * the number in the canal table, and only existed at all if somebody had
   * typed "L4-L5" into the OHIF caliper label.
   */
  const canalApByLevel = useMemo(() => {
    const out: Record<string, number | null> = {};
    for (const [level, rec] of Object.entries(canalApProvenance)) {
      const value = canalApValue(rec);
      if (value != null) out[level] = value;
    }
    return out;
  }, [canalApProvenance]);

  // OHIF postMessage → viewer_measurements / report image-references / capture
  const ohifCapturePendingRef = useRef<Set<string>>(new Set());
  const ohifAnchorPendingRef = useRef<Set<string>>(new Set());
  const ohifOriginsRef = useRef<string[]>([]);
  const captionRefreshInFlightRef = useRef<Set<number>>(new Set());

  /**
   * The viewer's launch URL, read at the moment it is needed. The iframe URL comes back from
   * a server round trip plus a LAN/Tailscale/Cloudflare route plan, so it does not exist yet
   * when this hook first runs — and localStorage holds the last-known URL, kept fresh by
   * EmbeddedWadoViewer.
   */
  const readLiveOhifLaunchUrl = useCallback((): string | null => {
    const fromViewer = embeddedViewerRef.current?.getOhifLaunchUrl?.() ?? null;
    if (fromViewer) return fromViewer;
    try {
      return typeof window !== "undefined" ? window.localStorage.getItem("care_ohif_launch_url") : null;
    } catch {
      return null;
    }
  }, [embeddedViewerRef]);

  /**
   * Resolved on every read, not frozen when the bridge subscribed. A target origin captured
   * before the launch URL exists names the ERP's own origin, and the browser then drops the
   * request to the viewer without an error of any kind.
   */
  const ohifTargetOriginRef = useMemo(
    () => liveOhifTargetOriginRef(() => ({
      ohifLaunchUrl: readLiveOhifLaunchUrl(),
      allowedOrigins: ohifOriginsRef.current,
      pageOrigin: typeof window !== "undefined" ? window.location.origin : null,
    })),
    [readLiveOhifLaunchUrl],
  );

  /**
   * D2 — ask the viewer which image it is showing *right now* and wait for the
   * answer. Nothing here reads the anchor already in the store: that is a record of
   * what was on screen at some earlier moment, and attaching it as "the image I
   * chose" is precisely the mistake D2 exists to prevent.
   */
  const askOhifForDisplayedImage = useCallback((): Promise<DisplayedImageOutcome> => {
    const win = embeddedViewerRef.current?.getOhifWindow?.() ?? null;
    if (!win) return Promise.resolve({ ok: false, reason: "no_viewer" });
    const origin = ohifTargetOriginRef.current;
    if (!origin) return Promise.resolve({ ok: false, reason: "no_origin" });

    const requestId = `anc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    return new Promise<DisplayedImageOutcome>((resolve) => {
      let settled = false;
      let timer = 0;
      const finish = (outcome: DisplayedImageOutcome) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        ohifAnchorPendingRef.current.delete(requestId);
        anchorWaitersRef.current.delete(requestId);
        resolve(outcome);
      };
      anchorWaitersRef.current.set(requestId, finish);
      // The bridge drops an active-anchor whose requestId it was never told to
      // expect, so the question has to be on record before it is asked.
      ohifAnchorPendingRef.current.add(requestId);
      timer = window.setTimeout(() => finish({ ok: false, reason: "timeout" }), ANCHOR_ANSWER_TIMEOUT_MS);
      if (!requestOhifDisplayedAnchor({ target: win, requestId, targetOrigin: origin })) {
        finish({ ok: false, reason: "not_sent" });
      }
    });
  }, [embeddedViewerRef]);

  /**
   * Attach one displayed image to this report — the only place a viewer-selected
   * image is persisted, shared by Frames and OHIF so the two cannot drift apart.
   * CARE's server re-checks the claim against PACS before storing it; a refusal is
   * shown in the server's own words and nothing is written.
   */
  const attachDisplayedImageRef = useCallback(async (ref: {
    studyInstanceUID: string;
    seriesInstanceUID: string;
    sopInstanceUID: string;
    frameNumber?: number | null;
    caption?: string;
    /** The window the viewer named with this identity, when it did. */
    windowWidth?: number | null;
    windowCenter?: number | null;
  }): Promise<boolean> => {
    let id = draftId;
    if (!id) id = await ensureDraftOnce();
    if (!id) {
      toast({
        title: "Could not save draft",
        description: "Save a draft before adding key images.",
        variant: "destructive",
      });
      return false;
    }
    // The same call and the same request builder the PACS picker uses, so a
    // viewer-selected image and a picked image are the same kind of thing: CARE
    // re-checks the claim against Orthanc, renders the picture server-side and
    // FREEZES it into radiology_report_key_images. Before this, the viewer wrote a
    // live reference instead — it needed Orthanc to be up at print time, and it
    // landed in a different store from the picker's images, which is how one
    // report ended up with two competing image sets.
    try {
      const response = await api.post<KeyImageAttachResponse>(
        "/api/radiology/report-generator/key-images/from-pacs",
        buildViewerStillBody(
          {
            seriesInstanceUid: ref.seriesInstanceUID,
            sopInstanceUid: ref.sopInstanceUID,
            frameNumber: ref.frameNumber ?? null,
            caption: ref.caption,
            windowWidth: ref.windowWidth ?? null,
            windowCenter: ref.windowCenter ?? null,
          },
          {
            draftId: id,
            studyId: openLinkedStudyId,
            patientId: openPatientId,
            accessionNumber: openAccession,
            studyInstanceUid: ref.studyInstanceUID,
          },
        ),
      );
      void qc.invalidateQueries({ queryKey: frozenKeyImagesQueryKey(id) });
      // An image the server could not tie to this study still lands in the report.
      // Say so instead of the flat success that hid it.
      const warning = keyImageAttachWarning(response);
      if (warning) {
        toast({ title: "Image needs a check", description: warning, variant: "destructive" });
      } else {
        toast({ title: "Added to report images" });
      }
      return true;
    } catch (e) {
      toast({
        title: "Could not add image",
        description: e instanceof Error ? e.message : String(e),
        variant: "destructive",
      });
      return false;
    }
  }, [
    draftId,
    ensureDraftOnce,
    qc,
    studyId,
    toast,
    openAccession,
    openPatientId,
    openLinkedStudyId,
  ]);

  /**
   * The radiologist's "Add Current OHIF Image": fresh identity, then CARE's own
   * verified persist — or an honest reason and nothing written. There is no
   * fallback to a cached anchor and none to another image.
   */
  const addCurrentOhifImageToReport = useCallback(async () => {
    if (isLocked || isFinalized || ohifImageAdding) return;
    setOhifImageAdding(true);
    try {
      const outcome = await askOhifForDisplayedImage();
      if (!outcome.ok) {
        toast({ title: "Image not added", description: ohifAnchorFailureText(outcome.reason), variant: "destructive" });
        return;
      }
      const a = outcome.anchor;
      if (!a.studyInstanceUID || !a.seriesInstanceUID || !a.sopInstanceUID) {
        toast({ title: "Image not added", description: ohifAnchorFailureText("incomplete_identity"), variant: "destructive" });
        return;
      }
      await attachDisplayedImageRef({
        studyInstanceUID: a.studyInstanceUID,
        seriesInstanceUID: a.seriesInstanceUID,
        sopInstanceUID: a.sopInstanceUID,
        frameNumber: a.frameNumber ?? null,
        // The window the radiologist was looking through, when the viewer named
        // it — CARE's server renders the frozen image under it, so the printed
        // evidence matches what was on screen. Absent ⇒ PACS's own windowing.
        windowWidth: a.windowWidth ?? null,
        windowCenter: a.windowCenter ?? null,
        // No caption: the viewer was asked what is on screen, not what to call it.
        // The series description is kept as DICOM metadata by the server, and a
        // printed label is only ever the radiologist's own words.
        caption: "",
      });
    } finally {
      setOhifImageAdding(false);
    }
  }, [askOhifForDisplayedImage, attachDisplayedImageRef, isFinalized, isLocked, ohifImageAdding, toast]);

  const requestOhifAnnotatedCapture = useCallback(() => {
    if (isLocked || isFinalized || ohifUnavailable) return;
    const requestId = `cap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    ohifCapturePendingRef.current.add(requestId);
    const win = embeddedViewerRef.current?.getOhifWindow?.();
    let targetOrigin = ohifTargetOriginRef.current;
    if (!targetOrigin) {
      const launch = embeddedViewerRef.current?.getOhifLaunchUrl?.();
      if (launch) {
        try { targetOrigin = new URL(launch).origin; } catch { /* ignore */ }
      }
    }
    const ok = requestOhifViewportCapture({
      target: win,
      requestId,
      targetOrigin,
    });
    if (!ok) {
      ohifCapturePendingRef.current.delete(requestId);
      toast({
        title: "OHIF capture unavailable",
        description: "OHIF iframe is not ready. Switch to Frames or open OHIF in a new tab.",
        variant: "destructive",
      });
      return;
    }
    toast({
      title: "Annotated capture requested",
      description: "Waiting for CARE OHIF extension. Falls back to Frames/upload if unsupported.",
    });
    window.setTimeout(() => {
      ohifCapturePendingRef.current.delete(requestId);
    }, 60_000);
  }, [isLocked, isFinalized, ohifUnavailable, toast, embeddedViewerRef]);

  /** Key Images rail camera — same capture paths as Frames / OHIF Annotate buttons. */
  const requestFrozenKeyImageCapture = useCallback(async () => {
    if (isLocked || isFinalized || captureBusy) return;
    const result = await embeddedViewerRef.current?.captureKeyImage?.();
    if (result === "frames" || result === "ohif") return;
    // "blocked" is a Frames attempt the viewer already explained, in the words
    // that fit the reason it refused ("Nothing to capture" / "Could not read the
    // image pixels"). This toast is for the case where no attempt ran at all —
    // the viewer is in OHIF, or OHIF has no annotate door — and its advice is
    // only correct for that case.
    if (result === "blocked") return;
    toast({
      title: "Capture unavailable",
      description: "Switch to Frames with a loaded image, or stay in OHIF and wait for the viewer to load.",
      variant: "destructive",
    });
  }, [isLocked, isFinalized, captureBusy, toast, embeddedViewerRef]);

  useEffect(() => {
    const uid = openStudyUid;
    if (!uid || !showEmbeddedViewer) {
      setOhifUnavailable(false);
      return;
    }
    let cancelled = false;
    const check = () => {
      if (cancelled) return;
      const url = embeddedViewerRef.current?.getOhifLaunchUrl?.() ?? null;
      setOhifUnavailable(!url);
    };
    check();
    const raf = requestAnimationFrame(check);
    const timer = window.setTimeout(check, 600);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [openStudyUid, studyId, showEmbeddedViewer, layoutMode, embeddedViewerRef]);

  useEffect(() => {
    const uid = openStudyUid;
    if (!uid) return;
    const mutationsAllowed = !(isLocked || isFinalized);
    const liveLaunchUrl = readLiveOhifLaunchUrl();
    const viteExtras =
      typeof import.meta !== "undefined"
      && typeof (import.meta as ImportMeta & { env?: { VITE_OHIF_ALLOWED_ORIGINS?: string } }).env?.VITE_OHIF_ALLOWED_ORIGINS === "string"
        ? (import.meta as ImportMeta & { env: { VITE_OHIF_ALLOWED_ORIGINS: string } }).env.VITE_OHIF_ALLOWED_ORIGINS
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : null;
    const allowAny =
      typeof import.meta !== "undefined"
      && (import.meta as ImportMeta & { env?: { VITE_OHIF_ALLOW_ANY?: string } }).env?.VITE_OHIF_ALLOW_ANY === "1";
    const ohifOrigins = deriveOhifAllowedOrigins({
      pageOrigin: typeof window !== "undefined" ? window.location.origin : null,
      ohifLaunchUrl: liveLaunchUrl,
      extraOrigins: viteExtras,
      allowAny,
    });
    // The snapshot this effect could take; the live viewer origin is added per message by
    // the bridge itself, so nothing here has to be re-derived when the URL arrives.
    ohifOriginsRef.current = ohifOrigins;

    return subscribeCareOhifBridge({
      studyInstanceUID: uid,
      patientId: openPatientId,
      studyId: openLinkedStudyId,
      draftId: draftId ?? null,
      accessionNumber: openAccession,
      pendingCaptureRequestIds: ohifCapturePendingRef.current,
      pendingAnchorRequestIds: ohifAnchorPendingRef.current,
      mutationsAllowed,
      allowedOrigins: ohifOrigins,
      getOhifLaunchUrl: readLiveOhifLaunchUrl,
      getExpectedSourceWindow: () => embeddedViewerRef.current?.getOhifWindow?.() ?? null,
      onMeasurementSaved: () => {
        if (!mutationsAllowed) return;
        void qc.invalidateQueries({ queryKey: ["viewer-measurements", uid] });
      },
      // A caliper value the radiologist took that never reached the record must
      // be VISIBLE. The bridge used to return "error" to a caller that discarded
      // it, so a measurement lost to a failed save vanished without a word.
      onMeasurementDropped: () => {
        toast({
          title: "Measurement was NOT saved",
          description:
            "Saving the measurement failed. Check the connection and take the measurement again — "
            + "the value on screen is not in the report.",
          variant: "destructive",
          duration: 12000,
        });
      },
      onKeyImageSaved: () => {
        if (!mutationsAllowed) return;
        // The viewer's image now lands in the frozen store, not the live
        // reference list, so that is the query the rail needs to refetch.
        void qc.invalidateQueries({ queryKey: frozenKeyImagesQueryKey(draftId) });
        toast({ title: "Key image added from viewer" });
      },
      // A key image the viewer saved that never reached the report must be
      // VISIBLE — the old bridge returned "error" to a caller that discarded
      // it, so the first image on a fresh study vanished without a word.
      ensureDraft: mutationsAllowed ? ensureDraftOnce : undefined,
      onKeyImageDropped: (reason) => {
        toast({
          title: "Key image was NOT attached",
          description:
            reason === "no_draft"
              ? "The report has no draft to attach to yet — save the report once, then press the viewer's key-image button again."
              : "Saving the key image failed. Check the connection and press the viewer's key-image button again.",
          variant: "destructive",
          duration: 12000,
        });
      },
      onKeyImageUnverified: (warning) => {
        toast({
          title: "Image attached without a verified study",
          description: warning,
          variant: "destructive",
          duration: 12000,
        });
      },
      onActiveAnchor: (ctx, requestId) => {
        useWorkspace.getState().setActiveAnchor(viewportToAnchor(ctx));
        if (requestId) {
          const settle = anchorWaitersRef.current.get(requestId);
          if (settle) {
            anchorWaitersRef.current.delete(requestId);
            settle({ ok: true, anchor: ctx });
          }
        }
      },
      onActiveAnchorUnavailable: (reason, requestId) => {
        if (requestId) {
          const settle = anchorWaitersRef.current.get(requestId);
          if (settle) {
            // The click that asked reports the reason itself; a second generic
            // toast would be the same sentence twice.
            anchorWaitersRef.current.delete(requestId);
            settle({ ok: false, reason: reason ?? "identity_unavailable" });
            return;
          }
        }
        // D2-I6: the viewer could not name the image it is showing. Say so and
        // leave the previous anchor alone — nothing here touches report text.
        toast({
          title: "Image identity unavailable",
          description: "The viewer could not identify the displayed image, so nothing was anchored to it.",
        });
      },
      onMeasurementDeleted: (annotationId) => {
        if (!mutationsAllowed) return;
        const store = useWorkspace.getState();
        const prev = store.structuredViewerMeasurements;
        const hit = prev.items.find((x) => x.viewerAnnotationId === annotationId);
        store.setStructuredViewerMeasurements(
          removeStructuredMeasurementByAnnotation(prev, annotationId),
        );
        // Persist ignore so refetch does not rehydrate the deleted annotation.
        if (hit?.viewerMeasurementRowId) {
          void api
            .patch(`/api/radiology-lesions/viewer-measurements/${hit.viewerMeasurementRowId}`, {
              status: "ignored",
            })
            .then(() => qc.invalidateQueries({ queryKey: ["viewer-measurements", uid] }))
            .catch(() => undefined);
        }
      },
      onViewportCaptureResult: async (msg) => {
        if (!mutationsAllowed) return;
        const blob = captureResultToBlob(msg);
        if (!blob) {
          toast({
            title: "OHIF capture failed",
            description: "Annotated image payload was unreadable.",
            variant: "destructive",
          });
          return;
        }
        let id = draftId;
        if (!id) id = await ensureDraftOnce();
        if (!id) {
          toast({ title: "Could not save draft for capture", variant: "destructive" });
          return;
        }
        const selectedId = useWorkspace.getState().selectedObservationId;
        const selectedPatch = selectedId
          ? useWorkspace.getState().appliedPathologyPatches.find((p) => p.id === selectedId)
          : null;
        const caption = selectedPatch
          ? buildObservationKeyImageCaption({
              level: selectedPatch.observation?.level,
              laterality: selectedPatch.observation?.laterality,
              concept: selectedPatch.observation?.concept,
              region: selectedPatch.observation?.region,
              lastRenderedFindings: selectedPatch.lastRendered.findings,
            })
          : "Key image (OHIF annotated capture)";
        const fd = new FormData();
        fd.append("image", blob, "ohif-capture.jpg");
        fd.append("draftId", String(id));
        fd.append("sourceType", "VIEWPORT_CAPTURE");
        fd.append("caption", caption);
        fd.append("captionManual", "false");
        fd.append("includeInReport", "true");
        fd.append("viewer", "ohif");
        if (selectedId) fd.append("observationId", selectedId);
        if (msg.studyInstanceUID) fd.append("studyInstanceUID", msg.studyInstanceUID);
        if (msg.seriesInstanceUID) fd.append("seriesInstanceUID", msg.seriesInstanceUID);
        if (msg.sopInstanceUID) fd.append("sopInstanceUID", msg.sopInstanceUID);
        if (msg.frameNumber != null) fd.append("frameNumber", String(msg.frameNumber));
        if (msg.annotations != null) {
          fd.append("annotationMetadataJson", JSON.stringify(msg.annotations).slice(0, 8000));
        }
        // A-11 — the upload used to reject straight into the bridge's blanket
        // catch (ohifViewerBridge swallows it), so the capture looked successful
        // in the viewer, the image never landed in the rail, and nothing said
        // why. The sibling dropped-key-image path explains its failures; this
        // one now does too.
        try {
          const upload = await uploadFrozenKeyImage(fd);
          void qc.invalidateQueries({ queryKey: frozenKeyImagesQueryKey(id) });
          // 201 plus a `warningCode`: the row is saved, the server could not tie
          // it to the study it claims. A flat "captured" over that is how an
          // image of the wrong patient reaches a signature.
          toast(
            upload.warning
              ? { title: "Image needs a check", description: upload.warning, variant: "destructive", duration: 12000 }
              : { title: "Annotated key image captured from OHIF" },
          );
        } catch (e) {
          toast({
            title: "Annotated capture was NOT saved",
            description: describeKeyImageUploadFailure(e),
            variant: "destructive",
            duration: 12000,
          });
          return;
        }
      },
    });
  }, [
    openStudyUid,
    openPatientId,
    openLinkedStudyId,
    openAccession,
    studyId,
    draftId,
    qc,
    toast,
    ensureDraftOnce,
    isLocked,
    isFinalized,
    embeddedViewerRef,
    readLiveOhifLaunchUrl,
  ]);

  // Caption refresh: linked observation text changed + captionManual=false → refresh.
  // Harden: skip images already in-flight to avoid PUT storms.
  useEffect(() => {
    if (!draftId || isLocked || isFinalized) return;
    const items = frozenKeyImagesQ.data?.items ?? [];
    const patches = useWorkspace.getState().appliedPathologyPatches;
    for (const img of items) {
      if (!img.observationId || img.captionManual) continue;
      if (captionRefreshInFlightRef.current.has(img.id)) continue;
      const patch = patches.find((p) => p.id === img.observationId);
      if (!patch) continue;
      const next = buildObservationKeyImageCaption({
        level: patch.observation?.level,
        laterality: patch.observation?.laterality,
        concept: patch.observation?.concept,
        region: patch.observation?.region,
        lastRenderedFindings: patch.lastRendered.findings,
      });
      const refreshed = maybeRefreshCaption({
        captionManual: Boolean(img.captionManual),
        currentCaption: img.caption || "",
        nextAutoCaption: next,
      });
      if (refreshed === (img.caption || "")) continue;
      captionRefreshInFlightRef.current.add(img.id);
      void api
        .put(`/api/radiology/report-generator/key-images/${img.id}`, {
          caption: refreshed,
          captionManual: false,
        })
        .then(() => qc.invalidateQueries({ queryKey: frozenKeyImagesQueryKey(draftId) }))
        .catch(() => undefined)
        .finally(() => {
          captionRefreshInFlightRef.current.delete(img.id);
        });
    }
  }, [
    draftId,
    isLocked,
    isFinalized,
    appliedPathologyPatches,
    frozenKeyImagesQ.data,
    qc,
  ]);

  return {
    ohifUnavailable,
    viewerMeasurementsQ,
    canalApByLevel,
    requestOhifAnnotatedCapture,
    attachDisplayedImageRef,
    addCurrentOhifImageToReport,
    ohifImageAdding,
    requestFrozenKeyImageCapture,
    ohifCapturePendingRef,
    ohifTargetOriginRef,
    captionRefreshInFlightRef,
    knownViewerRowIdsRef,
    viewerHydratedStudyUidRef,
    viewerHydrationCompleteRef,
  };
}
