/**
 * Reporting ↔ Viewer pane focus helpers for the Radiology Reporting Workspace.
 *
 * Pure math + viewport policy only — no React, no clinical state.
 * Integrates with existing WorkspaceLayoutMode ("split" = reporting-biased,
 * "viewerFocus" = viewer-biased) and react-resizable-panels via .resize().
 */

/** Below this CSS viewport width, enable exclusive accordion + auto 2/3 focus. */
export const CONSTRAINED_REPORTING_VIEWPORT_MAX_PX = 1366;

/** Very narrow: keep both panes usable rather than crushing either. */
export const NARROW_REPORTING_VIEWPORT_MAX_PX = 1100;

/** Phone portrait / small mobile — OHIF needs nearly the full width. */
export const PHONE_REPORTING_VIEWPORT_MAX_PX = 767;

export type ReportingPaneBias = "reporting" | "viewer";

/** Target shares of the OHIF+Report band (queue excluded).
 *  CALM LAYOUT 2026-11-16: the reporting-biased split was ~1/3 : 2/3 — on the
 *  clinic's 1366-1920px laptops that priced the DICOM viewer at 381-614px, too
 *  narrow to read an MR series without reaching for the full-screen route. The
 *  calm default is ~55/45, and VIEWER_FOCUS keeps the viewer-biased 2/3 it had. */
export const REPORTING_FOCUS_VIEWER_SHARE = 0.55;
export const VIEWER_FOCUS_VIEWER_SHARE = 0.67;
/** Phone: give OHIF almost the full band so images are clinically usable. */
export const PHONE_VIEWER_FOCUS_VIEWER_SHARE = 0.88;
export const PHONE_REPORTING_FOCUS_VIEWER_SHARE = 0.72;

export const DEFAULT_QUEUE_EXPANDED_PCT = 18;
export const DEFAULT_QUEUE_COLLAPSED_PCT = 3;

export function isConstrainedReportingViewport(widthPx: number): boolean {
  if (!Number.isFinite(widthPx) || widthPx <= 0) return true;
  return widthPx <= CONSTRAINED_REPORTING_VIEWPORT_MAX_PX;
}

export function isNarrowReportingViewport(widthPx: number): boolean {
  if (!Number.isFinite(widthPx) || widthPx <= 0) return true;
  return widthPx <= NARROW_REPORTING_VIEWPORT_MAX_PX;
}

export function isPhoneReportingViewport(widthPx: number): boolean {
  if (!Number.isFinite(widthPx) || widthPx <= 0) return true;
  return widthPx <= PHONE_REPORTING_VIEWPORT_MAX_PX;
}

/**
 * Map radiologist intent → existing WorkspaceLayoutMode without inventing a
 * parallel mode enum. Dual/reportFocus (viewer hidden) are left alone.
 */
export function layoutModeForPaneBias(bias: ReportingPaneBias): "split" | "viewerFocus" {
  return bias === "viewer" ? "viewerFocus" : "split";
}

export function paneBiasForLayoutMode(mode: string): ReportingPaneBias | null {
  if (mode === "viewerFocus") return "viewer";
  if (mode === "split") return "reporting";
  return null;
}

/**
 * Outer ResizablePanelGroup percents: Queue | Viewer | Report.
 * Queue stays collapsed during automatic focus so the clinical 2/3 is usable.
 */
export function outerPanelPercents(opts: {
  bias: ReportingPaneBias;
  queueCollapsed?: boolean;
  queueExpandedPct?: number;
  queueCollapsedPct?: number;
  /** Soften toward 50/50 when the whole window is very narrow. */
  narrow?: boolean;
  /** Phone: bias hard toward OHIF so the image is not a thin vertical slit. */
  phone?: boolean;
}): { queue: number; viewer: number; report: number } {
  const queueCollapsed = opts.queueCollapsed !== false;
  const queue = queueCollapsed
    ? (opts.queueCollapsedPct ?? DEFAULT_QUEUE_COLLAPSED_PCT)
    : (opts.queueExpandedPct ?? DEFAULT_QUEUE_EXPANDED_PCT);
  const remainder = Math.max(1, 100 - queue);

  let viewerShare =
    opts.bias === "viewer" ? VIEWER_FOCUS_VIEWER_SHARE : REPORTING_FOCUS_VIEWER_SHARE;
  if (opts.phone) {
    viewerShare =
      opts.bias === "viewer"
        ? PHONE_VIEWER_FOCUS_VIEWER_SHARE
        : PHONE_REPORTING_FOCUS_VIEWER_SHARE;
  } else if (opts.narrow) {
    // Avoid 70/30 when both panes would become clinically awkward.
    viewerShare = opts.bias === "viewer" ? 0.58 : 0.42;
  }

  const viewer = Math.round(remainder * viewerShare);
  const report = Math.max(1, remainder - viewer);
  return { queue, viewer, report };
}

/**
 * CSS shell for the embedded DICOM viewer when enlarged.
 * Phone uses true edge-to-edge so OHIF can fill the viewport.
 */
export function viewerOverlayShellClass(opts: {
  expanded: boolean;
  phone: boolean;
}): string {
  if (!opts.expanded) return "relative h-full flex flex-col rounded-lg border overflow-hidden min-h-0";
  if (opts.phone) {
    return "fixed inset-0 z-[70] flex flex-col bg-background overflow-hidden min-h-0";
  }
  return "fixed inset-4 z-50 flex flex-col rounded-lg border overflow-hidden min-h-0 bg-background shadow-2xl";
}

/**
 * Inactive accordion rows use single-line compact chrome.
 *
 * Always on: comfortable two-line summaries on ultrawide monitors were
 * starving Findings/Impression of height (clinic feedback 2026-09-26).
 * Viewport args remain for call-site compatibility / future tuning.
 */
export function shouldUseCompactAccordion(_opts: {
  viewportWidthPx: number;
  layoutMode: string;
}): boolean {
  return true;
}

/**
 * Exclusive one-active section (no continuous Findings+Impression).
 * Always on so the active clinical editor owns remaining height on every
 * clinic monitor — not only laptops ≤1366px.
 */
export function shouldUseExclusiveReportSections(_opts: {
  viewportWidthPx: number;
  layoutMode: string;
}): boolean {
  return true;
}

/**
 * FEW-CLICKS (pass 2) — the wide-desktop Findings+Impression cockpit.
 *
 * Exclusive mode (above) is the correct default on every clinic monitor, but
 * it prices the Findings→Impression transition at one click per report — the
 * single most-traveled hop in the whole composer. On a desktop wide enough to
 * spare the report column beside the viewer AND tall enough to seat two
 * editors, the two primary sections additionally render CONTINUOUSLY (the
 * accordion's `continuous` chrome, built for exactly this and previously
 * never wired): both bodies stay open, each with its own scrolling editor, so
 * dictate-Findings-then-Impression needs no section switching at all.
 *
 * Gates, all required:
 *  - width ≥ 1536 (the 2xl breakpoint): the workspace keeps real width for
 *    the viewer beside a two-editor report column;
 *  - height ≥ 800: two stacked editors plus accordion chrome fit (the
 *    continuous-primary min-height yields to the viewport below 42vh — see
 *    report-section-accordion — so this is a comfort floor, not a clip guard);
 *  - layout is not viewerFocus: that mode deliberately starves the report
 *    column, which is the opposite of what the cockpit needs.
 *
 * A NON-primary section activating still collapses the primaries back to
 * headers (the call site yields `continuous` then) so exclusive height
 * economics keep applying to Technique / Recommendation / Report.
 */
export const CONTINUOUS_PRIMARY_MIN_WIDTH_PX = 1536;
export const CONTINUOUS_PRIMARY_MIN_HEIGHT_PX = 800;

export function shouldUseContinuousPrimarySections(opts: {
  viewportWidthPx: number;
  viewportHeightPx: number;
  layoutMode: string;
}): boolean {
  if (opts.layoutMode === "viewerFocus") return false;
  return (
    opts.viewportWidthPx >= CONTINUOUS_PRIMARY_MIN_WIDTH_PX &&
    opts.viewportHeightPx >= CONTINUOUS_PRIMARY_MIN_HEIGHT_PX
  );
}

/** Setup rows that live inside the Study details disclosure. */
export function isStudyDetailsSection(
  id: string | null | undefined,
): boolean {
  return id === "demography" || id === "refDoctor" || id === "region";
}

/**
 * When Findings/Impression (or other clinical rows) are active, collapse
 * Starting Canvas and Study details so the editor can grow.
 */
export function shouldCollapseSetupChrome(
  activeSection: string | null | undefined,
): boolean {
  if (!activeSection) return false;
  if (isStudyDetailsSection(activeSection)) return false;
  return true;
}

/**
 * Collapse a two-line summary into a short inline fragment for compact rows.
 * Presentation only — does not mutate clinical data.
 */
export function compactAccordionSummary(summary: string, maxChars = 42): string {
  const cleaned = summary
    .replace(/\s+/g, " ")
    .replace(/\s*[•·|]\s*/g, " · ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * Whether a pointer target should be ignored for pane-focus switching
 * (menus, inputs, resize handles, etc.).
 */
export function shouldIgnorePaneFocusTarget(target: EventTarget | null): boolean {
  if (target == null || typeof Element === "undefined") return false;
  if (!(target instanceof Element)) return false;
  return !!target.closest(
    [
      "[data-pane-focus-ignore]",
      "[data-panel-resize-handle]",
      "[data-radix-popper-content-wrapper]",
      "[role='menu']",
      "[role='listbox']",
      "[role='dialog']",
      "input",
      "textarea",
      "select",
      "button",
      "a",
      "[contenteditable='true']",
    ].join(","),
  );
}

/** Modes that participate in Reporting ↔ Viewer auto-focus. */
export type PaneFocusLayoutMode = "split" | "viewerFocus";

/**
 * Session-only flags: after a manual splitter drag, automatic 55/45 focus must
 * not fight the radiologist until they explicitly change/reset that mode.
 * Not persisted to localStorage — byMode remains manual/intentional memory only.
 */
export type PaneManualOverrideState = Partial<Record<PaneFocusLayoutMode, boolean>>;

export function isPaneFocusLayoutMode(mode: string): mode is PaneFocusLayoutMode {
  return mode === "split" || mode === "viewerFocus";
}

export function markPaneManualOverride(
  state: PaneManualOverrideState,
  mode: string,
): PaneManualOverrideState {
  if (!isPaneFocusLayoutMode(mode)) return state;
  if (state[mode]) return state;
  return { ...state, [mode]: true };
}

/** Clear one mode (toolbar mode pick) or all (full reset). */
export function clearPaneManualOverride(
  state: PaneManualOverrideState,
  mode?: string | null,
): PaneManualOverrideState {
  if (mode == null) return {};
  if (!isPaneFocusLayoutMode(mode)) return state;
  if (!state[mode]) return state;
  const next = { ...state };
  delete next[mode];
  return next;
}

/**
 * Automatic laptop focus may resize panels, but only when the viewport is
 * constrained and the user has not manually overridden that mode this session.
 */
export function shouldApplyAutomaticPaneFocus(opts: {
  constrained: boolean;
  mode: string;
  manualOverride: PaneManualOverrideState;
}): boolean {
  if (!opts.constrained) return false;
  if (!isPaneFocusLayoutMode(opts.mode)) return false;
  return !opts.manualOverride[opts.mode];
}

/**
 * Auto focus is transient: it must never produce a byMode viewer/report patch.
 * Manual drag / explicit save paths are the only writers of remembered sizes.
 */
export function autoFocusPersistsByModeSizes(): false {
  return false;
}

/**
 * How many consecutive unanswered steals one typing episode may hand back to the
 * editor. Bounded because the framed application owns its own focus policy: if it
 * insists on focusing itself repeatedly, the workspace must end up in a stable
 * state rather than in a focus tug-of-war with the caret.
 *
 * It counts steals since the last keystroke that reached the field — not steals
 * since the study opened — because a frame that re-asserts its viewport every few
 * tens of milliseconds exhausts a session-wide count inside a single sentence.
 * Measured 2026-11-07: one 100-character sentence needed three hand-backs, and on
 * the third the old budget refused, so 34 characters went into the viewer and the
 * draft saved 66.
 */
export const VIEWER_FOCUS_HANDBACKS_PER_EPISODE = 3;

/**
 * Whether the radiologist is still mid-sentence: the one clock the caret guard
 * runs on. It replaces the fixed 300 ms wait after a `focusout`, which cannot see
 * the steal that matters — when a cross-origin iframe re-asserts focus moments
 * after it was itself re-focused, Chromium delivers the parent no focusout and no
 * window blur at all, so an event-triggered watch simply never starts.
 * `document.activeElement` is always readable, so the guard reads that instead,
 * and stops as soon as the keystrokes stop, which is exactly when a deliberate
 * click into the viewer becomes a pane switch again.
 */
export function isTypingEpisodeActive(opts: {
  msSinceLastKeystroke: number;
  windowMs?: number;
}): boolean {
  return opts.msSinceLastKeystroke < (opts.windowMs ?? VIEWER_FOCUS_TYPING_WINDOW_MS);
}

/**
 * The budget after one keystroke.
 *
 * A keystroke that reached the field is proof the previous hand-back worked and he
 * is still dictating, so the next steal is a new episode and gets the budget back.
 * Without one, the steals were unanswered — the fight the cap exists to end.
 */
export function viewerFocusHandbacksAfterKeystroke(opts: {
  handbacksLeft: number;
  keystrokeReachedEditor: boolean;
  budget?: number;
}): number {
  if (!opts.keystrokeReachedEditor) return opts.handbacksLeft;
  return opts.budget ?? VIEWER_FOCUS_HANDBACKS_PER_EPISODE;
}

/**
 * How recently a keystroke must have reached an editor for the frame's focus to
 * count as taken mid-sentence. Measured from the parent side, which is the only
 * side that can act: while typing, keystrokes arrive every few tens of
 * milliseconds, and a radiologist who reaches for the mouse to click into the
 * viewer leaves a gap of hundreds of milliseconds first. Deliberately short —
 * the asymmetry is what makes the guess safe, because a false positive costs one
 * re-click while a false negative costs the rest of a clinical sentence.
 */
export const VIEWER_FOCUS_TYPING_WINDOW_MS = 400;

/**
 * Whether a focus that has landed in the embedded viewer belongs to the editor
 * the radiologist was typing in.
 *
 * A focus inside the viewer is normally a pane switch he asked for, and the
 * layout then follows it (see `enterViewerPaneFocus`). This is the other case:
 * the framed OHIF document focuses its own viewport when it finishes booting,
 * with no interaction behind it. Reproduced on the pre-fix build by holding the
 * viewer document response 2s so the frame boots while the string is being typed
 * (`node tmp/bs2-p4type100b.cjs 7 1200 2000 60`): 100 consecutive characters into
 * Findings, caret moved to `IFRAME#ohif-embed` at character 70 and stayed there,
 * 37 never arrived — and the same command with this rule in place loses 1 and keeps
 * the caret in the editor. How many are lost depends only on when the frame finishes
 * booting; that it is lost at all does not. Nothing on screen says so, and the draft
 * saves what reached the field, so the sentence is silently truncated in the
 * patient's report.
 *
 * The answer is deliberately narrow. Only a focus taken while he was still
 * typing is returned, only while a field exists to return it to, and never past
 * the per-session budget — so the deliberate route (stop typing, click the
 * viewer, use OHIF's keyboard bindings) is untouched.
 */
export function shouldHandBackUnpromptedViewerFocus(input: {
  /** A keystroke reached an editor within `VIEWER_FOCUS_TYPING_WINDOW_MS`. */
  wasTyping: boolean;
  /** The field that held the caret immediately before the frame took focus. */
  editor: { connected: boolean } | null;
  handbacksLeft: number;
}): boolean {
  if (!input.wasTyping) return false;
  if (input.handbacksLeft <= 0) return false;
  return input.editor !== null && input.editor.connected;
}

/** The embedded framed viewer is the only iframe the workspace renders itself. */
export const EMBEDDED_VIEWER_TESTID = "ohif-embed";

/**
 * Whether the element the parent document reports as focused is the embedded
 * viewer's frame.
 *
 * Read from the parent, the frame element *is* the focused element — Chromium
 * moves `document.activeElement` to the `<iframe>` when focus enters a
 * cross-origin document — so this is the only parent-side signal that a focus
 * went to OHIF rather than somewhere outside the page. Structural on purpose
 * (`tagName` + attribute, no `instanceof`): the same rule has to answer in a
 * node-environment test, where `HTMLIFrameElement` does not exist.
 */
export function isEmbeddedViewerFrame(el: {
  tagName: string;
  getAttribute: (name: string) => string | null;
} | null | undefined): boolean {
  return el?.tagName === "IFRAME" && el.getAttribute("data-testid") === EMBEDDED_VIEWER_TESTID;
}
