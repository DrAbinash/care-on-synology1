/**
 * ohifViewerBridge.ts — listen for postMessage from OHIF (or Frames helper)
 * and forward measurements / key-image picks / capture results into ERP APIs.
 *
 * Contract (OHIF extension or bookmarklet must emit):
 *   { source: "care-ohif", type: "measurement", … annotationId?, intent? }
 *   { source: "care-ohif", type: "key-image", … }
 *   { source: "care-ohif", type: "active-anchor", … }
 *   { source: "care-ohif", type: "displayed-anchor-unavailable", error, requestId }
 *   { source: "care-ohif", type: "viewport-capture-result", … }  // annotated freeze
 *   { source: "care-ohif", type: "measurement-deleted", annotationId }
 *
 * CARE → OHIF (outbound, when iframe same-policy allows):
 *   { source: "care-reporting", type: "viewport-capture-request", version: 1, requestId }
 *   { source: "care-reporting", type: "displayed-anchor-request", version: 1, requestId }
 *   { source: "care-reporting", type: "navigate-to-anchor", version: 1, …UIDs }
 *
 * Security: validate event.origin against allowlist; validate event.source against
 * the OHIF iframe Window when known. No iframe DOM access.
 */

import { api } from "@/lib/fetchApi";
import { buildViewerStillBody, keyImageAttachWarning, type KeyImageAttachResponse } from "@/lib/pacsImagePicker";
import { discLevelFromLabel, parseCanalApNumber } from "@/lib/spineCanalAp";
import type { ViewportContext } from "@/lib/observationAnchor";
import type { MeasurementIntent } from "@/lib/structuredViewerMeasurements";

export const CARE_OHIF_SOURCE = "care-ohif";
export const CARE_REPORTING_SOURCE = "care-reporting";

const MAX_CAPTURE_DATA_URL_CHARS = 8_000_000; // ~6 MB base64 JPEG budget

// OHIF fires MEASUREMENT_UPDATED on every caliper drag tick, so one drag became
// dozens of POSTs. Measured 23 Nov 2026 11:41:27Z: 97 POSTs in 16 s for one film,
// 87 of them 500 from a saturated pool — and the bridge dropped every failure
// without a word, so the radiologist's measurements were gone. Settle, then save
// once. Retrying without settling first would multiply the same storm.
const MEASUREMENT_SETTLE_MS = 250;
// A retry is only safe when the server can upsert by annotationId. Without one it
// INSERTs, so a retry could duplicate a row whose response was merely lost.
const MEASUREMENT_RETRY_DELAYS_MS = [600, 2_000, 5_000];
const pendingMeasurementSeq = new Map<string, number>();
let measurementSeqCounter = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export type CareOhifMeasurementMessage = {
  source: typeof CARE_OHIF_SOURCE;
  type: "measurement";
  studyInstanceUID: string;
  seriesInstanceUID?: string;
  sopInstanceUID?: string;
  frameNumber?: number;
  label?: string;
  value: string | number;
  unit?: string;
  measurementType?: string;
  /** Stable OHIF/Cornerstone annotation id for idempotent upserts. */
  annotationId?: string;
  /** Explicit CARE intent when the extension knows it. */
  intent?: MeasurementIntent;
  patientId?: number;
  studyId?: number;
};

export type CareOhifKeyImageMessage = {
  source: typeof CARE_OHIF_SOURCE;
  type: "key-image";
  studyInstanceUID: string;
  seriesInstanceUID: string;
  sopInstanceUID: string;
  frameNumber?: number;
  caption?: string;
  draftId?: number;
  studyId?: number;
};

export type CareOhifActiveAnchorMessage = {
  source: typeof CARE_OHIF_SOURCE;
  type: "active-anchor";
  studyInstanceUID: string;
  seriesInstanceUID?: string;
  sopInstanceUID?: string;
  frameNumber?: number;
  seriesDescription?: string;
  /** Present when this anchor answers a displayed-anchor-request. */
  requestId?: string;
  /**
   * The VOI of the same viewport the identity was read from (optional, viewer
   * side decides). Validated before use: a window that is not two finite
   * numbers with width > 0 is dropped here and the identity keeps flowing —
   * the PACS's own windowing is then used, as before these fields existed.
   */
  windowWidth?: number;
  windowCenter?: number;
};

export type CareOhifViewportCaptureResult = {
  source: typeof CARE_OHIF_SOURCE;
  type: "viewport-capture-result";
  version: 1;
  requestId: string;
  studyInstanceUID: string;
  seriesInstanceUID?: string;
  sopInstanceUID?: string;
  frameNumber?: number;
  mimeType?: string;
  /** data:image/jpeg;base64,… or raw base64 */
  imageData: string;
  annotations?: unknown;
  error?: string;
};

export type CareOhifMeasurementDeleted = {
  source: typeof CARE_OHIF_SOURCE;
  type: "measurement-deleted";
  annotationId: string;
  studyInstanceUID?: string;
};

/**
 * The viewer's honest "I cannot name the image on screen" — no identity fields,
 * only a reason and the requestId of the request it answers.
 */
export type CareOhifDisplayedAnchorUnavailable = {
  source: typeof CARE_OHIF_SOURCE;
  type: "displayed-anchor-unavailable";
  version?: number;
  error?: string;
  requestId?: string;
};

export type CareOhifMessage =
  | CareOhifMeasurementMessage
  | CareOhifKeyImageMessage
  | CareOhifActiveAnchorMessage
  | CareOhifViewportCaptureResult
  | CareOhifMeasurementDeleted
  | CareOhifDisplayedAnchorUnavailable;

export function isCareOhifMessage(data: unknown): data is CareOhifMessage {
  if (!data || typeof data !== "object") return false;
  const d = data as Record<string, unknown>;
  if (d.source !== CARE_OHIF_SOURCE) return false;
  return (
    d.type === "measurement"
    || d.type === "key-image"
    || d.type === "active-anchor"
    || d.type === "viewport-capture-result"
    || d.type === "measurement-deleted"
    || d.type === "displayed-anchor-unavailable"
  );
}

/**
 * Origin allowlist check.
 * Empty / null allowlist → reject (no silent accept-any production default).
 * Explicit "*" entry is allowed for tests / explicit dev config only.
 */
export function isAllowedOhifOrigin(origin: string, allowlist: string[] | null | undefined): boolean {
  if (!allowlist || allowlist.length === 0) return false;
  return allowlist.some((o) => o === origin || o === "*");
}

/**
 * The allowlist as it stands *now*: the snapshot taken at subscribe time plus the origin of
 * the URL the viewer is currently loaded from. Nothing else is added, so an empty snapshot
 * with no known launch URL still rejects everything — the one widening is the host CARE
 * itself put in the iframe, and the source-window check below still has to agree.
 */
export function effectiveOhifOrigins(
  ctx: Pick<OhifBridgeContext, "allowedOrigins" | "getOhifLaunchUrl">,
): string[] {
  const base = ctx.allowedOrigins ?? [];
  const launch = (ctx.getOhifLaunchUrl?.() ?? "").trim();
  if (!launch) return base;
  let origin = "";
  try {
    origin = new URL(launch).origin;
  } catch {
    return base;
  }
  if (!origin || origin === "null" || base.includes(origin)) return base;
  return [...base, origin];
}

/**
 * Build an OHIF postMessage origin allowlist.
 * Never returns null as an "accept any" signal.
 * - Prefer real OHIF launch URL origin + page origin + extras.
 * - When launch URL unknown: page origin only (same-origin embeds).
 * - When nothing known: empty array (reject until source window + origin resolve).
 */
export function deriveOhifAllowedOrigins(opts: {
  pageOrigin?: string | null;
  ohifLaunchUrl?: string | null;
  extraOrigins?: string[] | null;
  /** When true, include explicit "*" (tests / explicit VITE_OHIF_ALLOW_ANY=1). */
  allowAny?: boolean;
}): string[] {
  if (opts.allowAny) return ["*"];
  const out = new Set<string>();
  const page = (opts.pageOrigin || "").trim();
  if (page) out.add(page);
  const launch = (opts.ohifLaunchUrl || "").trim();
  if (launch) {
    try {
      out.add(new URL(launch).origin);
    } catch {
      /* ignore bad URL */
    }
  }
  for (const e of opts.extraOrigins ?? []) {
    const t = (e || "").trim();
    if (t) out.add(t);
  }
  return [...out];
}

/** Prefer known OHIF origin for outbound postMessage; never invent "*". */
export function resolveOhifTargetOrigin(opts: {
  ohifLaunchUrl?: string | null;
  allowedOrigins?: string[] | null;
  pageOrigin?: string | null;
}): string | null {
  const launch = (opts.ohifLaunchUrl || "").trim();
  if (launch) {
    try {
      return new URL(launch).origin;
    } catch {
      /* fall through */
    }
  }
  const list = opts.allowedOrigins ?? [];
  const nonWild = list.filter((o) => o && o !== "*");
  if (nonWild.length === 1) return nonWild[0];
  const page = (opts.pageOrigin || "").trim();
  if (page && nonWild.includes(page) && nonWild.length <= 2) {
    const other = nonWild.find((o) => o !== page);
    if (other) return other;
  }
  if (nonWild.length > 0) return nonWild[0];
  return null;
}

/**
 * The outbound counterpart of `effectiveOhifOrigins`: a ref-shaped value that answers
 * "which origin is the viewer at right now" each time it is read, instead of holding the
 * answer frozen at subscribe time.
 *
 * This exists because the iframe URL arrives asynchronously. A value captured before it
 * does names the ERP's own origin, and a `postMessage` addressed to the wrong origin is
 * dropped by the browser without an error, a rejection or a console line — the click simply
 * never reaches the viewer, and the radiologist gets "the viewer could not identify the
 * displayed image" for a request that was never actually sent.
 */
export function liveOhifTargetOriginRef(read: () => {
  ohifLaunchUrl?: string | null;
  allowedOrigins?: string[] | null;
  pageOrigin?: string | null;
}): { current: string | null } {
  return { get current() { return resolveOhifTargetOrigin(read()); } };
}

export function ohifActiveAnchorToViewport(msg: CareOhifActiveAnchorMessage): ViewportContext {
  const voi = validOhifVoi(msg);
  return {
    studyInstanceUID: msg.studyInstanceUID,
    seriesInstanceUID: msg.seriesInstanceUID,
    sopInstanceUID: msg.sopInstanceUID,
    frameNumber: msg.frameNumber,
    seriesDescription: msg.seriesDescription,
    viewer: "ohif",
    ...(voi ? { windowWidth: voi.windowWidth, windowCenter: voi.windowCenter } : {}),
  };
}

/**
 * Acceptance rule for the viewer's VOI claim — the ERP-side mirror of the
 * viewer's own rule: both values finite numbers and width > 0, or null. A
 * partial or non-finite window is dropped, never repaired; identity is not
 * affected by an unusable window.
 */
export function validOhifVoi(
  msg: Pick<CareOhifActiveAnchorMessage, "windowWidth" | "windowCenter">,
): { windowWidth: number; windowCenter: number } | null {
  const ww = msg.windowWidth;
  const wc = msg.windowCenter;
  if (typeof ww !== "number" || !Number.isFinite(ww) || ww <= 0) return null;
  if (typeof wc !== "number" || !Number.isFinite(wc)) return null;
  return { windowWidth: ww, windowCenter: wc };
}

export type OhifBridgeContext = {
  studyInstanceUID: string | null | undefined;
  patientId: number | null | undefined;
  studyId: number | null | undefined;
  draftId: number | null | undefined;
  /** Stored with a frozen image so the printed report can be traced to a bill. */
  accessionNumber?: string | null;
  onMeasurementSaved?: () => void;
  /**
   * A measurement the viewer took that did NOT reach the record. Same rule as
   * `onKeyImageDropped`: a caliper value the radiologist believes is saved is
   * clinical evidence, so the drop must be visible, never silent.
   */
  onMeasurementDropped?: (reason: "save_failed") => void;
  onKeyImageSaved?: () => void;
  /**
   * The workspace's own draft-creation path. A key-image arriving before any
   * draft exists (fresh study, nothing saved yet) used to be silently dropped;
   * with this the bridge can create the draft the image needs — the same
   * ensure-draft the button-driven capture paths already use.
   */
  ensureDraft?: () => Promise<number | null>;
  /**
   * A key image the viewer saved that did NOT reach the report. `reason` is
   * CARE's own word (`no_draft`, `save_failed`) — the drop must be visible,
   * never silent: an image the radiologist believes is attached is evidence.
   */
  onKeyImageDropped?: (reason: "no_draft" | "save_failed") => void;
  /**
   * The image was stored, but CARE could not verify it belongs to this study. Not a
   * drop — the picture is in the report — so it needs its own channel and its own
   * words, or the radiologist only ever sees "Added to report images".
   */
  onKeyImageUnverified?: (warning: string) => void;
  /**
   * `requestId` is the id of the `displayed-anchor-request` this answer belongs to,
   * or null for an anchor the viewer pushed on its own. Callers that asked "which
   * image is on screen NOW" must match on it — otherwise an answer to an earlier
   * question is served as a fresh one.
   */
  onActiveAnchor?: (ctx: ViewportContext, requestId: string | null) => void;
  /**
   * Called when the viewer answers that it cannot identify the displayed image.
   * `reason` is the viewer's own word (`no_displayed_image`, `services_unavailable`,
   * …) and `requestId` is the question it answers.
   */
  onActiveAnchorUnavailable?: (reason?: string, requestId?: string | null) => void;
  /**
   * Anchor requests CARE has asked the viewer to answer. An `active-anchor`
   * carrying a requestId that was never asked for is stale or foreign and is
   * dropped — the reply must belong to the question.
   */
  pendingAnchorRequestIds?: Set<string>;
  /** Pending capture request ids (reject stale/unknown). */
  pendingCaptureRequestIds?: Set<string>;
  onViewportCaptureResult?: (msg: CareOhifViewportCaptureResult) => void | Promise<void>;
  onMeasurementDeleted?: (annotationId: string) => void;
  /** Origin allowlist — empty rejects all. */
  allowedOrigins?: string[] | null;
  /**
   * The viewer's launch URL, read on every message. `allowedOrigins` is a snapshot taken
   * when the bridge subscribed, but that URL is resolved asynchronously (a server round trip
   * plus a LAN/Tailscale/Cloudflare route plan), so for the first seconds of every workspace
   * mount the snapshot does not yet contain the origin the iframe is really loaded from — and
   * every reply the viewer sends in that window is dropped as foreign. Same reason
   * `getExpectedSourceWindow` exists.
   */
  getOhifLaunchUrl?: () => string | null | undefined;
  /**
   * Expected OHIF iframe Window. When set, inbound care-ohif events must have
   * ev.source === this window (or the live getter result).
   */
  expectedSourceWindow?: Window | null;
  /** Prefer getter so the live iframe Window is checked on each message. */
  getExpectedSourceWindow?: () => Window | null | undefined;
  /** When false, ignore mutating OHIF events (measurement/key-image/capture/delete). */
  mutationsAllowed?: boolean;
};

export function isExpectedOhifSource(
  evSource: MessageEventSource | null,
  ctx: Pick<OhifBridgeContext, "expectedSourceWindow" | "getExpectedSourceWindow">,
): boolean {
  const expected =
    ctx.getExpectedSourceWindow?.()
    ?? ctx.expectedSourceWindow
    ?? null;
  if (!expected) {
    // No iframe Window yet — origin allowlist alone must be non-permissive.
    return true;
  }
  return evSource === expected;
}

export async function handleCareOhifMessage(
  msg: CareOhifMessage,
  ctx: OhifBridgeContext,
): Promise<"ok" | "ignored" | "error"> {
  // Finalize / lock gate — refuse mutating events after report is locked.
  if (ctx.mutationsAllowed === false) {
    if (
      msg.type === "measurement"
      || msg.type === "key-image"
      || msg.type === "viewport-capture-result"
      || msg.type === "measurement-deleted"
    ) {
      return "ignored";
    }
  }

  // The viewer's refusal names no image and no study, so it is matched before the
  // identity gate below — and it only means anything for the request that asked.
  // Without this the ERP would sit until its own timeout for an answer it already
  // has, which is a slower "unknown", not a wrong one.
  if (msg.type === "displayed-anchor-unavailable") {
    const rid = String(msg.requestId ?? "").trim();
    if (!rid || !ctx.pendingAnchorRequestIds?.has(rid)) return "ignored";
    ctx.pendingAnchorRequestIds.delete(rid);
    ctx.onActiveAnchorUnavailable?.(msg.error, rid);
    return "ok";
  }

  // D2-I1: an identity-bearing event has to name the study it belongs to. An
  // empty claim used to fall straight through this check — the CARE measurement
  // adapter sends "" when the viewer cannot resolve a study — and the row was
  // then processed against whatever study happened to be open. No claim means no
  // claim to check, so it is refused rather than borrowed.
  if (msg.type !== "measurement-deleted") {
    const claimed = "studyInstanceUID" in msg ? String(msg.studyInstanceUID ?? "").trim() : "";
    if (!claimed) return "ignored";
    if (ctx.studyInstanceUID && claimed !== ctx.studyInstanceUID) return "ignored";
  }

  if (msg.type === "active-anchor") {
    const rid = String(msg.requestId ?? "").trim();
    if (rid) {
      if (!ctx.pendingAnchorRequestIds?.has(rid)) return "ignored"; // stale / unasked
      ctx.pendingAnchorRequestIds?.delete(rid);
    }
    if (!msg.sopInstanceUID && !msg.seriesInstanceUID) {
      // The viewer could not name the displayed image. Keep the study context and
      // say so — do not turn an unknown into an anchor.
      ctx.onActiveAnchorUnavailable?.(undefined, rid || null);
      return "ignored";
    }
    ctx.onActiveAnchor?.(ohifActiveAnchorToViewport(msg), rid || null);
    return "ok";
  }

  if (msg.type === "measurement-deleted") {
    const id = String(msg.annotationId || "").trim();
    if (!id) return "error";
    ctx.onMeasurementDeleted?.(id);
    return "ok";
  }

  if (msg.type === "viewport-capture-result") {
    if (msg.version !== 1) return "error";
    const rid = String(msg.requestId || "").trim();
    if (!rid) return "error";
    if (ctx.pendingCaptureRequestIds && !ctx.pendingCaptureRequestIds.has(rid)) {
      return "ignored"; // stale / unknown
    }
    const clearPending = () => {
      ctx.pendingCaptureRequestIds?.delete(rid);
    };
    if (msg.error) {
      clearPending();
      return "error";
    }
    if (!msg.imageData || typeof msg.imageData !== "string") {
      clearPending();
      return "error";
    }
    if (msg.imageData.length > MAX_CAPTURE_DATA_URL_CHARS) {
      clearPending();
      return "error";
    }
    const mime = (msg.mimeType || "image/jpeg").toLowerCase();
    if (!mime.startsWith("image/jpeg") && !mime.startsWith("image/png") && !mime.startsWith("image/webp")) {
      clearPending();
      return "error";
    }
    try {
      await ctx.onViewportCaptureResult?.(msg);
      clearPending();
      return "ok";
    } catch {
      clearPending();
      return "error";
    }
  }

  if (msg.type === "measurement") {
    // Never trust iframe-supplied patient/study ids — bind to CARE session context.
    const patientId = ctx.patientId;
    if (!patientId) return "error";
    const label = msg.label ?? "";
    const level = discLevelFromLabel(label);
    const value = parseCanalApNumber(String(msg.value)) || String(msg.value);
    const intent = msg.intent;
    // Explicit Canal AP intent only — never infer canal from a bare disc-level label.
    const isCanal = intent === "CANAL_AP";
    const annotationId = msg.annotationId ?? null;
    const coords = JSON.stringify({
      annotationId,
      intent: intent ?? null,
      label: label || null,
    });
    const body = {
      patientId,
      studyId: ctx.studyId ?? undefined,
      studyInstanceUID: msg.studyInstanceUID,
      seriesInstanceUID: msg.seriesInstanceUID,
      sopInstanceUID: msg.sopInstanceUID,
      frameNumber: msg.frameNumber,
      viewerName: "OHIF",
      measurementType: level || msg.measurementType || label || "linear",
      measurementId: isCanal ? "CANAL_AP" : undefined,
      value,
      unit: msg.unit || "mm",
      imageCoordinates: coords,
      status: "pending",
    };

    // A drag tick a newer tick supersedes never reaches the network. The server
    // upserts by annotationId, so only the settled value is worth a write.
    if (annotationId) {
      const key = `${msg.studyInstanceUID}|${annotationId}`;
      const seq = ++measurementSeqCounter;
      pendingMeasurementSeq.set(key, seq);
      await sleep(MEASUREMENT_SETTLE_MS);
      if (pendingMeasurementSeq.get(key) !== seq) return "ok";
      pendingMeasurementSeq.delete(key);
    }

    const attempts = annotationId ? MEASUREMENT_RETRY_DELAYS_MS.length + 1 : 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        await api.post("/api/radiology-lesions/viewer-measurements", body);
        ctx.onMeasurementSaved?.();
        return "ok";
      } catch {
        if (attempt + 1 < attempts) await sleep(MEASUREMENT_RETRY_DELAYS_MS[attempt]);
      }
    }
    ctx.onMeasurementDropped?.("save_failed");
    return "error";
  }

  let draftId = ctx.draftId;
  if (!draftId && ctx.ensureDraft) {
    // Fresh study, nothing saved yet — create the draft the image needs, the
    // same path the button-driven capture uses. A first key image from the
    // OHIF toolbar used to be silently dropped here.
    draftId = await ctx.ensureDraft();
  }
  if (!draftId) {
    ctx.onKeyImageDropped?.("no_draft");
    return "error";
  }
  try {
    // The same endpoint and the same frozen store the PACS picker writes to. This
    // used to POST /image-references, which lands in a different table and only
    // renders at print time if Orthanc is still up — one report, two competing
    // sets of images. CARE now re-checks the claim against PACS and keeps the
    // picture itself, so the printed report survives an Orthanc outage.
    const response = await api.post<KeyImageAttachResponse>(
      "/api/radiology/report-generator/key-images/from-pacs",
      buildViewerStillBody(
        {
          seriesInstanceUid: msg.seriesInstanceUID,
          sopInstanceUid: msg.sopInstanceUID,
          frameNumber: msg.frameNumber ?? null,
          caption: msg.caption ?? "",
        },
        {
          draftId,
          studyId: ctx.studyId ?? null,
          patientId: ctx.patientId ?? null,
          accessionNumber: ctx.accessionNumber ?? null,
          studyInstanceUid: msg.studyInstanceUID,
        },
      ),
    );
    const warning = keyImageAttachWarning(response);
    if (warning) ctx.onKeyImageUnverified?.(warning);
    ctx.onKeyImageSaved?.();
    return "ok";
  } catch {
    ctx.onKeyImageDropped?.("save_failed");
    return "error";
  }
}

export function subscribeCareOhifBridge(
  ctx: OhifBridgeContext,
): () => void {
  const handler = (ev: MessageEvent) => {
    if (!isAllowedOhifOrigin(ev.origin, effectiveOhifOrigins(ctx))) return;
    if (!isCareOhifMessage(ev.data)) return;
    // Mandatory source-window check for all care-ohif event types when known.
    if (!isExpectedOhifSource(ev.source, ctx)) return;
    void handleCareOhifMessage(ev.data, ctx);
  };
  window.addEventListener("message", handler);
  return () => window.removeEventListener("message", handler);
}

/** Outbound: ask OHIF extension to capture annotated viewport. */
export function requestOhifViewportCapture(opts: {
  target: Window | null | undefined;
  requestId: string;
  targetOrigin?: string | null;
}): boolean {
  if (!opts.target || !opts.requestId) return false;
  const origin = (opts.targetOrigin || "").trim();
  if (!origin) return false; // refuse silent "*"
  opts.target.postMessage(
    {
      source: CARE_REPORTING_SOURCE,
      type: "viewport-capture-request",
      version: 1,
      requestId: opts.requestId,
    },
    origin,
  );
  return true;
}

/** Outbound: navigate OHIF to provenance anchor (best-effort). */
export function requestOhifNavigateToAnchor(opts: {
  target: Window | null | undefined;
  studyInstanceUID: string;
  seriesInstanceUID?: string | null;
  sopInstanceUID?: string | null;
  frameNumber?: number | null;
  targetOrigin?: string | null;
}): boolean {
  if (!opts.target || !opts.studyInstanceUID) return false;
  const origin = (opts.targetOrigin || "").trim();
  if (!origin) return false;
  opts.target.postMessage(
    {
      source: CARE_REPORTING_SOURCE,
      type: "navigate-to-anchor",
      version: 1,
      studyInstanceUID: opts.studyInstanceUID,
      seriesInstanceUID: opts.seriesInstanceUID ?? undefined,
      sopInstanceUID: opts.sopInstanceUID ?? undefined,
      frameNumber: opts.frameNumber ?? undefined,
    },
    origin,
  );
  return true;
}

/**
 * Outbound (D2 Phase 6): ask the viewer which image it is displaying *right now*.
 *
 * The anchor is pulled at the moment CARE needs it instead of being cached from
 * an earlier push, so the click → delay → radiologist scrolls → read-the-stale-
 * viewport window cannot exist. The viewer answers with the existing
 * `active-anchor` message carrying the same requestId.
 */
export function requestOhifDisplayedAnchor(opts: {
  target: Window | null | undefined;
  requestId: string;
  targetOrigin?: string | null;
}): boolean {
  if (!opts.target || !opts.requestId) return false;
  const origin = (opts.targetOrigin || "").trim();
  if (!origin) return false; // refuse silent "*"
  opts.target.postMessage(
    {
      source: CARE_REPORTING_SOURCE,
      type: "displayed-anchor-request",
      version: 1,
      requestId: opts.requestId,
    },
    origin,
  );
  return true;
}

/**
 * The viewer's refusal, in the radiologist's language. Every reason is a statement
 * that CARE does not know which image is on screen, so each message has to say
 * that NOTHING was attached — a failure that reads like a success is worse than
 * the failure.
 */
export function ohifAnchorFailureText(reason: string | null | undefined): string {
  const r = (reason ?? "").trim();
  let sentence: string;
  switch (r) {
    case "no_viewer":
    case "not_sent":
      sentence = "OHIF is not open in this workspace, so there was no viewer to ask. Use Frames, or open the study in OHIF first.";
      break;
    case "no_origin":
      sentence = "CARE is not allowed to address this OHIF viewer.";
      break;
    case "timeout":
      sentence = "OHIF did not answer which image it is showing. Try again, or use Frames.";
      break;
    case "services_unavailable":
      sentence = "OHIF is still starting and cannot name the image yet. Wait for the study to appear, then try again.";
      break;
    case "no_active_viewport":
    case "no_displayed_image":
    case "no_viewport":
    case "viewport_lookup_failed":
    case "active_viewport_query_failed":
      sentence = "No single image is displayed in OHIF right now. Select the image in the viewer, then try again.";
      break;
    case "unparsable_image_id":
    case "incomplete_identity":
      sentence = "OHIF cannot name what it is showing as one DICOM image (a 3D reconstruction or a whole-series view).";
      break;
    case "unsupported_version":
      sentence = "This viewer is too old for CARE's image identity protocol — it needs rebuilding.";
      break;
    default:
      sentence = `OHIF could not identify the displayed image${r ? ` (${r})` : ""}.`;
  }
  // Stated once, for every reason: a failure that reads like a success is how an
  // image ends up believed to be in the report when it is not.
  return `${sentence} Nothing was attached to this report.`;
}

/** Decode capture imageData to a Blob for Phase 1 upload. */
export function captureResultToBlob(msg: CareOhifViewportCaptureResult): Blob | null {
  try {
    let dataUrl = msg.imageData;
    if (!dataUrl.startsWith("data:")) {
      const mime = msg.mimeType || "image/jpeg";
      dataUrl = `data:${mime};base64,${dataUrl}`;
    }
    const comma = dataUrl.indexOf(",");
    if (comma < 0) return null;
    const header = dataUrl.slice(0, comma);
    const b64 = dataUrl.slice(comma + 1);
    const mimeMatch = /data:([^;]+)/.exec(header);
    const mime = mimeMatch?.[1] || "image/jpeg";
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  } catch {
    return null;
  }
}
