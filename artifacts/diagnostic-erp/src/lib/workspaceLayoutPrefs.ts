/**
 * workspaceLayoutPrefs — layout-mode + column-size persistence for the
 * Radiology Reporting Workspace.
 *
 * Live page (Queue | OHIF | Report stack):
 *   - `left` / `leftCollapsed` → Reading Queue panel
 *   - `viewerPct` / `reportPct` → OHIF vs report stack (when viewer shown)
 *   - `right` / `rightCollapsed` → nested Orient/Copilot rail (secondary)
 *
 * Legacy 3-column body used left/right as patient | tools; v2 storage is
 * shared. Missing viewerPct/reportPct fall back to mode defaults.
 *
 * Pure calculation + localStorage persistence only — no React, no report
 * content, no draft/finalize state.
 */

export type WorkspaceLayoutMode = "reportFocus" | "split" | "viewerFocus" | "dualScreen";

export const WORKSPACE_LAYOUT_MODES: readonly WorkspaceLayoutMode[] = [
  "reportFocus",
  "split",
  "viewerFocus",
  "dualScreen",
];

/** First visit defaults to Split so the embedded OHIF / WADO viewer is visible. */
export const DEFAULT_LAYOUT_MODE: WorkspaceLayoutMode = "split";

// ── Column-width constraints (percentage of the outer panel group) ─────────
export const LEFT_MIN_PCT = 12;
export const LEFT_MAX_PCT = 26;
export const LEFT_COLLAPSED_PCT = 3;
export const RIGHT_MIN_PCT = 16;
export const RIGHT_MAX_PCT = 40;
export const RIGHT_COLLAPSED_PCT = 3;
export const VIEWER_MIN_PCT = 22;
export const VIEWER_MAX_PCT = 72;
export const REPORT_MIN_PCT = 28;
export const REPORT_MAX_PCT = 82;
export const CENTER_MIN_PX = 480;

export interface ModeLayoutState {
  /** Expanded width of the Reading Queue (left) panel, in % of the outer group. */
  left: number;
  /** Expanded width of the nested Orient/Copilot rail (secondary), in %. */
  right: number;
  leftCollapsed: boolean;
  rightCollapsed: boolean;
  /**
   * OHIF/viewer column % of the outer Queue|Viewer|Report group.
   * Omitted in older prefs → mode default applied at restore time.
   */
  viewerPct?: number;
  /** Report stack % of the outer group when the embedded viewer is shown. */
  reportPct?: number;
}

export interface WorkspaceLayoutPrefs {
  mode: WorkspaceLayoutMode;
  byMode: Record<WorkspaceLayoutMode, ModeLayoutState>;
  /**
   * Preferred layout mode per modality bucket (MR/CT/XR/US/MG/OTHER).
   * Study-agnostic / protocol-agnostic — V1 memory only.
   */
  byModality: Record<string, WorkspaceLayoutMode>;
}

const DEFAULT_MODE_STATE: Record<WorkspaceLayoutMode, ModeLayoutState> = {
  // Report Focus: viewer hidden; report stack owns remaining width.
  reportFocus: {
    left: 18,
    right: 20,
    leftCollapsed: true,
    rightCollapsed: true,
    viewerPct: 0,
    reportPct: 82,
  },
  // Split / reporting-biased defaults (laptop auto-focus uses these targets;
  // wide desktop keeps last manual drag when persisted).
  // CALM LAYOUT 2026-11-16: 33/64 starved the DICOM viewer on clinic laptops
  // (measured 381px at 1366x768). Queue collapsed to its 3% strip leaves a 97%
  // band; 55/45 of that band is 53/44.
  split: {
    left: 18,
    right: 26,
    leftCollapsed: true,
    rightCollapsed: true,
    viewerPct: 53,
    reportPct: 44,
  },
  // Viewer Focus: OHIF ~2/3, report ~1/3.
  viewerFocus: {
    left: 18,
    right: 22,
    leftCollapsed: true,
    rightCollapsed: true,
    viewerPct: 65,
    reportPct: 32,
  },
  // Dual Screen: embedded viewer hidden (lives on second monitor).
  dualScreen: {
    left: 18,
    right: 20,
    leftCollapsed: true,
    rightCollapsed: true,
    viewerPct: 0,
    reportPct: 82,
  },
};

export function defaultModeState(mode: WorkspaceLayoutMode): ModeLayoutState {
  return { ...DEFAULT_MODE_STATE[mode] };
}

export function isWorkspaceLayoutMode(value: unknown): value is WorkspaceLayoutMode {
  return typeof value === "string" && (WORKSPACE_LAYOUT_MODES as readonly string[]).includes(value);
}

export function clampPct(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function clampLeftPct(value: number): number {
  return clampPct(value, LEFT_MIN_PCT, LEFT_MAX_PCT);
}

export function clampRightPct(value: number): number {
  return clampPct(value, RIGHT_MIN_PCT, RIGHT_MAX_PCT);
}

export function clampViewerPct(value: number): number {
  return clampPct(value, VIEWER_MIN_PCT, VIEWER_MAX_PCT);
}

export function clampReportPct(value: number): number {
  return clampPct(value, REPORT_MIN_PCT, REPORT_MAX_PCT);
}

/** Resolve viewer/report pair for a mode, filling defaults when prefs omit them. */
export function resolveViewerReportPcts(
  mode: WorkspaceLayoutMode,
  state: ModeLayoutState,
): { viewerPct: number; reportPct: number } {
  const fallback = defaultModeState(mode);
  const viewerPct =
    typeof state.viewerPct === "number" && Number.isFinite(state.viewerPct)
      ? mode === "reportFocus" || mode === "dualScreen"
        ? Math.max(0, state.viewerPct)
        : clampViewerPct(state.viewerPct)
      : (fallback.viewerPct ?? 33);
  const reportPct =
    typeof state.reportPct === "number" && Number.isFinite(state.reportPct)
      ? clampReportPct(state.reportPct)
      : (fallback.reportPct ?? 64);
  return { viewerPct, reportPct };
}

/** The embedded DICOM viewer only ever renders in these two modes — Report
 *  Focus and Dual Screen both intentionally hide it (Phase 2/4). */
export function shouldShowEmbeddedViewer(mode: WorkspaceLayoutMode): boolean {
  return mode === "split" || mode === "viewerFocus";
}

/** Dual Screen relies on a real popup window (the existing Open Study /
 *  OHIF / Weasis launch path). If the browser blocks that popup, fall back
 *  to Split View so the radiologist still has a working viewer in-page. */
export function fallbackModeWhenPopupBlocked(mode: WorkspaceLayoutMode): WorkspaceLayoutMode {
  return mode === "dualScreen" ? "split" : mode;
}

export function defaultWorkspaceLayoutPrefs(): WorkspaceLayoutPrefs {
  const byMode = {} as Record<WorkspaceLayoutMode, ModeLayoutState>;
  for (const m of WORKSPACE_LAYOUT_MODES) byMode[m] = defaultModeState(m);
  return { mode: DEFAULT_LAYOUT_MODE, byMode, byModality: {} };
}

/** Modality buckets for layout memory (not study/protocol specific). */
export type LayoutModalityBucket = "MR" | "CT" | "XR" | "US" | "MG" | "OTHER";

/**
 * Bucket a raw worklist/DICOM modality into a layout preference key.
 * XR covers CR/DX/XA/RF; US covers USG/Doppler aliases.
 */
export function layoutModalityBucket(raw: string | null | undefined): LayoutModalityBucket {
  const v = (raw ?? "").trim().toUpperCase();
  if (!v) return "OTHER";
  if (v === "US" || v === "USG" || v.startsWith("US ") || v.includes("USG") || v.includes("ULTRASOUND") || v.includes("DOPPLER")) {
    return "US";
  }
  if (v === "MR" || v.startsWith("MR")) return "MR";
  if (v === "CT" || v.startsWith("CT")) return "CT";
  if (v === "MG" || v.startsWith("MG") || v.includes("MAMMO")) return "MG";
  if (
    v === "XR" || v === "CR" || v === "DX" || v === "XA" || v === "RF"
    || v === "XRAY" || v === "X-RAY" || v.startsWith("XR")
  ) {
    return "XR";
  }
  return "OTHER";
}

export function resolveLayoutModeForModality(
  prefs: WorkspaceLayoutPrefs,
  rawModality: string | null | undefined,
): WorkspaceLayoutMode {
  const bucket = layoutModalityBucket(rawModality);
  const saved = prefs.byModality?.[bucket];
  if (isWorkspaceLayoutMode(saved)) return saved;
  return prefs.mode;
}

export function withModalityLayoutMode(
  prefs: WorkspaceLayoutPrefs,
  rawModality: string | null | undefined,
  mode: WorkspaceLayoutMode,
): WorkspaceLayoutPrefs {
  const bucket = layoutModalityBucket(rawModality);
  return {
    ...prefs,
    mode,
    byModality: { ...(prefs.byModality ?? {}), [bucket]: mode },
  };
}

function sanitizeModeState(raw: unknown, mode: WorkspaceLayoutMode): ModeLayoutState {
  const fallback = defaultModeState(mode);
  if (!raw || typeof raw !== "object") return fallback;
  const r = raw as Record<string, unknown>;
  const viewerPct =
    typeof r.viewerPct === "number" && Number.isFinite(r.viewerPct)
      ? r.viewerPct
      : fallback.viewerPct;
  const reportPct =
    typeof r.reportPct === "number" && Number.isFinite(r.reportPct)
      ? clampReportPct(r.reportPct)
      : fallback.reportPct;
  return {
    left: typeof r.left === "number" && Number.isFinite(r.left) ? clampLeftPct(r.left) : fallback.left,
    right: typeof r.right === "number" && Number.isFinite(r.right) ? clampRightPct(r.right) : fallback.right,
    leftCollapsed: typeof r.leftCollapsed === "boolean" ? r.leftCollapsed : fallback.leftCollapsed,
    rightCollapsed: typeof r.rightCollapsed === "boolean" ? r.rightCollapsed : fallback.rightCollapsed,
    viewerPct,
    reportPct,
  };
}

/** Parses a persisted JSON blob, tolerating missing/corrupt fields — any
 *  problem falls back to sane per-field defaults rather than throwing, the
 *  same defensive stance CollapsibleSection/useCopilotPrefs take. */
export function parseWorkspaceLayoutPrefs(json: string | null | undefined): WorkspaceLayoutPrefs {
  const defaults = defaultWorkspaceLayoutPrefs();
  if (!json) return defaults;
  try {
    const parsed = JSON.parse(json);
    if (!parsed || typeof parsed !== "object") return defaults;
    const p = parsed as Record<string, unknown>;
    const mode = isWorkspaceLayoutMode(p.mode) ? p.mode : defaults.mode;
    const byMode = {} as Record<WorkspaceLayoutMode, ModeLayoutState>;
    const rawByMode = p.byMode && typeof p.byMode === "object" ? (p.byMode as Record<string, unknown>) : {};
    for (const m of WORKSPACE_LAYOUT_MODES) byMode[m] = sanitizeModeState(rawByMode[m], m);
    const byModality: Record<string, WorkspaceLayoutMode> = {};
    const rawByMod =
      p.byModality && typeof p.byModality === "object" ? (p.byModality as Record<string, unknown>) : {};
    for (const [k, v] of Object.entries(rawByMod)) {
      if (isWorkspaceLayoutMode(v)) byModality[k] = v;
    }
    return { mode, byMode, byModality };
  } catch {
    return defaults;
  }
}

const STORAGE_PREFIX_V1 = "radiology_workspace_layout_v1";
const STORAGE_PREFIX_V2 = "radiology_workspace_layout_v2";

/** V2 slot (includes byModality). */
export function workspaceLayoutStorageKey(userKey: string | number | null | undefined): string {
  return `${STORAGE_PREFIX_V2}:${userKey ?? "anon"}`;
}

function workspaceLayoutStorageKeyV1(userKey: string | number | null | undefined): string {
  return `${STORAGE_PREFIX_V1}:${userKey ?? "anon"}`;
}

/**
 * Reset to Calm Layout — removes every persisted layout slot for this user.
 * V1 is cleared too: `loadWorkspaceLayoutPrefs` falls back to it when V2 is
 * missing, so leaving V1 behind would resurrect the old layout on reload.
 */
export function resetWorkspaceLayoutStorage(userKey: string | number | null | undefined): void {
  try {
    localStorage.removeItem(workspaceLayoutStorageKey(userKey));
    localStorage.removeItem(workspaceLayoutStorageKeyV1(userKey));
  } catch { /* storage unavailable */ }
}

/**
 * The saved sizes the workspace should mount with for `mode` — the mode's own
 * entry when present, else the split entry. The panel defaultSize props read
 * this so the first library layout event measures the SAVED geometry; a
 * hardcoded mount default would be captured by `handleOuterPanelLayout` and
 * silently overwrite the saved state (measured: queue came back expanded on
 * every reload, and a reset survived only until the next mount).
 */
export function modeLayoutState(prefs: WorkspaceLayoutPrefs, mode: WorkspaceLayoutMode): ModeLayoutState {
  return prefs.byMode[mode] ?? prefs.byMode.split;
}

/** Phone: the embedded viewer is the point of the screen, and a phone's saved
 *  prefs hold desktop percentages, so viewerFocus pins these two instead. */
export const MOBILE_VIEWER_PCT = 88;
export const MOBILE_REPORT_PCT = 9;
/** Report Focus / Dual Screen: the report takes the whole band. */
export const VIEWER_HIDDEN_REPORT_PCT = 82;

/**
 * The size the viewer panel mounts with — the SAVED one, never a hardcoded
 * default, because the mount is what the library's first layout event writes
 * back through `handleOuterPanelLayout`. A hardcoded number therefore does not
 * just look wrong for a frame: it silently re-persists over the saved layout
 * (measured for split in 169ce381, where the queue came back expanded on every
 * reload and a reset survived exactly one mount).
 *
 * Lives here rather than in the JSX so the rule is testable: both panels are
 * `@ts-nocheck` components whose only affordable pin was a source grep, and a
 * grep for one spelling of a hardcoded default does not survive the next one.
 */
export function mountViewerPct(
  prefs: WorkspaceLayoutPrefs,
  mode: WorkspaceLayoutMode,
  opts: { isMobile: boolean },
): number {
  const saved = modeLayoutState(prefs, mode).viewerPct;
  if (mode === "viewerFocus") return opts.isMobile ? MOBILE_VIEWER_PCT : (saved ?? 65);
  return saved ?? 53;
}

/** The report panel's mount size — same rule, same reason. See mountViewerPct. */
export function mountReportPct(
  prefs: WorkspaceLayoutPrefs,
  mode: WorkspaceLayoutMode,
  opts: { isMobile: boolean; showEmbeddedViewer: boolean },
): number {
  if (!opts.showEmbeddedViewer) return VIEWER_HIDDEN_REPORT_PCT;
  const saved = modeLayoutState(prefs, mode).reportPct;
  if (mode === "viewerFocus") return opts.isMobile ? MOBILE_REPORT_PCT : (saved ?? 32);
  return saved ?? 44;
}

// ── One-click viewer/report ratios ────────────────────────────────────────
/**
 * The three one-click layout options. All three are a *size* on the mode the
 * workspace already has — no fourth mode, no parallel storage:
 *
 *   balanced → split 53/44   images → split 63/34   report → split 39/58
 *
 * UNITS. `viewerPct`/`reportPct` are percentages of the OUTER Queue | Viewer |
 * Report group — which is the workspace column, not the window (the app's own
 * navigation rail owns 208px, so a 1366px laptop gives the group 1158px). A
 * pair therefore sums to 97 rather than 100: the reading queue keeps its 3%
 * collapsed strip (LEFT_COLLAPSED_PCT) and the two dividers take the rest. What
 * the radiologist asks for — "more image", "more report" — is the split of the
 * queue-free band, so that is what the three targets below are chosen against,
 * and each is stated both ways:
 *
 *   balanced  53 / 44 of the group = 54.6 / 45.4 of the band   → 55/45
 *   images    63 / 34 of the group = 65.0 / 35.0 of the band   → 65/35
 *   report    39 / 58 of the group = 40.2 / 59.8 of the band   → 40/60
 *
 * The band is the unit the three numbers are asked in, so it is the unit they
 * are priced in. `images` is therefore 63/34, not the `viewerFocus` mode's own
 * 65/32 default — 65/32 measures 66.7/33.3 once the queue strip is taken out.
 *
 * WHY `images` IS NOT THE viewerFocus MODE. It was, and it did not hold:
 * `enterReportingFocusMode` flips viewerFocus → split on the first keystroke in
 * the editor (useWorkspaceLayout.ts:321, which does not consult the manual
 * override the way the resize paths do), so clicking Image Focus and then
 * writing a report measured 728/393 → 693/576 with the button un-lighting
 * itself, and the ratio was gone from the saved prefs by the next reload. That
 * is the mode's designed behaviour, not a bug in the click — and the mode also
 * switches off the wide-desktop Findings+Impression cockpit on purpose
 * (`shouldUseContinuousPrimarySections` excludes viewerFocus because it starves
 * the report column). A ratio button that reverts while he is using it is worse
 * than no button, so the three of them are sizes on `split`, which the owner
 * ruled on 2026-11-17. `viewerFocus` stays where it was: 65/32,
 * `VIEWER_FOCUS_VIEWER_SHARE` (0.67 of the band), the laptop auto pane-focus
 * rule, and the Viewer+ entry in the overflow menu, collapse-and-hand-back
 * semantics included.
 *
 * Every value sits inside VIEWER_MIN/MAX (22–72) and REPORT_MIN/MAX (28–82), so
 * a preset can never price either pane below its own clinical minimum. Measured
 * in the browser at 1366×768 (1158px group, 35px queue strip), the two panes
 * land at: balanced 613 / 509, images 728 / 393, report 451 / 670.
 *
 * The promise is the BAND, not the pixel width, and the measurement says why:
 * through 30 keystrokes in the Findings editor both panes grow (balanced to
 * 693/576, images to 824/445, report to 510/759) because the live-preview rail
 * folds when the editor takes focus, while the band holds to two ten-thousandths
 * (0.5463 → 0.5461, 0.6494 → 0.6493, 0.4023 → 0.4019). A test that asserted on
 * the widths would fail on a layout that was behaving perfectly.
 */
export type LayoutRatioPreset = "balanced" | "images" | "report";

/** In this order, and that order is load-bearing: `resolveLayoutRatioPreset`
 *  breaks a tie toward the earlier entry, so a dragged 58% reads as Balanced. */
export const LAYOUT_RATIO_PRESETS: readonly LayoutRatioPreset[] = [
  "balanced",
  "images",
  "report",
];

export interface LayoutRatioTarget {
  mode: WorkspaceLayoutMode;
  viewerPct: number;
  reportPct: number;
}

export const LAYOUT_RATIO_TARGETS: Record<LayoutRatioPreset, LayoutRatioTarget> = {
  balanced: { mode: "split", viewerPct: 53, reportPct: 44 },
  images: { mode: "split", viewerPct: 63, reportPct: 34 },
  report: { mode: "split", viewerPct: 39, reportPct: 58 },
};

export function isLayoutRatioPreset(value: unknown): value is LayoutRatioPreset {
  return typeof value === "string" && (LAYOUT_RATIO_PRESETS as readonly string[]).includes(value);
}

/**
 * Which of the three buttons the current layout matches, or null while the
 * viewer is hidden (reportFocus / dualScreen — reached from the layout modes,
 * not from a ratio, and no ratio button claims to be them).
 *
 * Nearest pair wins rather than a fixed threshold, so the highlight follows the
 * targets instead of a second copy of them: 39/53/63 put the boundaries at 46
 * and 58 by themselves, and any width he drags to himself is reported as the
 * preset it is closest to. `viewerFocus` is read as Image Focus because that is
 * what the mode looks like — 65/32 of the group is 66.7/33.3 of the band.
 */
export function resolveLayoutRatioPreset(
  mode: WorkspaceLayoutMode,
  state: ModeLayoutState,
): LayoutRatioPreset | null {
  if (!shouldShowEmbeddedViewer(mode)) return null;
  const { viewerPct } = resolveViewerReportPcts(mode, state);
  let best: LayoutRatioPreset = "balanced";
  let bestGap = Number.POSITIVE_INFINITY;
  for (const preset of LAYOUT_RATIO_PRESETS) {
    const gap = Math.abs(LAYOUT_RATIO_TARGETS[preset].viewerPct - viewerPct);
    if (gap < bestGap) {
      best = preset;
      bestGap = gap;
    }
  }
  return best;
}

/**
 * Next prefs after a preset click: that mode's REMEMBERED sizes set to the
 * preset's pair. Writing the pair into `byMode` is what makes a preset survive a
 * reload — the panels mount from `modeLayoutState()`, so a click that only
 * resized the live panels would be undone on the next mount, and the mount fix
 * means the first layout event no longer overwrites what is saved. A later
 * manual drag wins over the preset the same way it wins over any saved size:
 * `handleOuterPanelLayout` is the last writer.
 */
export function withLayoutRatioPreset(
  prefs: WorkspaceLayoutPrefs,
  rawModality: string | null | undefined,
  preset: LayoutRatioPreset,
): WorkspaceLayoutPrefs {
  const target = LAYOUT_RATIO_TARGETS[preset];
  const withMode = withModalityLayoutMode(prefs, rawModality, target.mode);
  const current = withMode.byMode[target.mode] ?? defaultModeState(target.mode);
  return {
    ...withMode,
    byMode: {
      ...withMode.byMode,
      [target.mode]: {
        ...current,
        viewerPct: clampViewerPct(target.viewerPct),
        reportPct: clampReportPct(target.reportPct),
      },
    },
  };
}

export function loadWorkspaceLayoutPrefs(userKey: string | number | null | undefined): WorkspaceLayoutPrefs {
  try {
    if (typeof localStorage === "undefined") return defaultWorkspaceLayoutPrefs();
    const v2 = localStorage.getItem(workspaceLayoutStorageKey(userKey));
    if (v2) return parseWorkspaceLayoutPrefs(v2);
    // Migrate: read v1 once if v2 missing (upgrade happens on next save).
    const v1 = localStorage.getItem(workspaceLayoutStorageKeyV1(userKey));
    return parseWorkspaceLayoutPrefs(v1);
  } catch {
    return defaultWorkspaceLayoutPrefs();
  }
}

export function saveWorkspaceLayoutPrefs(
  userKey: string | number | null | undefined,
  prefs: WorkspaceLayoutPrefs,
): void {
  try {
    if (typeof localStorage === "undefined") return;
    const normalized: WorkspaceLayoutPrefs = {
      ...prefs,
      byModality: prefs.byModality ?? {},
    };
    localStorage.setItem(workspaceLayoutStorageKey(userKey), JSON.stringify(normalized));
  } catch {
    /* private mode / quota — layout just won't persist, non-fatal */
  }
}
