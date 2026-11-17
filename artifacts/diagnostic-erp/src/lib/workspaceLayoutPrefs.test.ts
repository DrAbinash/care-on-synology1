import { describe, it, expect, afterEach, vi } from "vitest";
import {
  clampLeftPct,
  clampRightPct,
  clampViewerPct,
  clampReportPct,
  defaultModeState,
  defaultWorkspaceLayoutPrefs,
  DEFAULT_LAYOUT_MODE,
  fallbackModeWhenPopupBlocked,
  isLayoutRatioPreset,
  isWorkspaceLayoutMode,
  LAYOUT_RATIO_PRESETS,
  LAYOUT_RATIO_TARGETS,
  layoutModalityBucket,
  LEFT_COLLAPSED_PCT,
  LEFT_MAX_PCT,
  LEFT_MIN_PCT,
  loadWorkspaceLayoutPrefs,
  modeLayoutState,
  MOBILE_REPORT_PCT,
  MOBILE_VIEWER_PCT,
  mountReportPct,
  mountViewerPct,
  parseWorkspaceLayoutPrefs,
  REPORT_MAX_PCT,
  REPORT_MIN_PCT,
  resolveLayoutModeForModality,
  resolveLayoutRatioPreset,
  resolveViewerReportPcts,
  RIGHT_COLLAPSED_PCT,
  RIGHT_MAX_PCT,
  RIGHT_MIN_PCT,
  saveWorkspaceLayoutPrefs,
  shouldShowEmbeddedViewer,
  VIEWER_HIDDEN_REPORT_PCT,
  VIEWER_MAX_PCT,
  VIEWER_MIN_PCT,
  WORKSPACE_LAYOUT_MODES,
  withLayoutRatioPreset,
  withModalityLayoutMode,
  workspaceLayoutStorageKey,
  type ModeLayoutState,
  type WorkspaceLayoutMode,
} from "./workspaceLayoutPrefs";

// Runs under vitest's node environment (no jsdom, no `window`) — this repo
// has no React testing-library set up, so these pure functions carry the
// actual layout-persistence logic (mirrors radiologyDraftId.test.ts /
// billPrintSettings.test.ts). The component only wires them to useState.

function stubLocalStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  });
  return store;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("shouldShowEmbeddedViewer — Phase 2 mode contract", () => {
  it("shows the viewer only in split and viewerFocus", () => {
    expect(shouldShowEmbeddedViewer("split")).toBe(true);
    expect(shouldShowEmbeddedViewer("viewerFocus")).toBe(true);
  });

  it("hides the viewer in reportFocus and dualScreen", () => {
    expect(shouldShowEmbeddedViewer("reportFocus")).toBe(false);
    expect(shouldShowEmbeddedViewer("dualScreen")).toBe(false);
  });
});

describe("fallbackModeWhenPopupBlocked — dual-screen graceful fallback", () => {
  it("falls back to split view when the popup is blocked", () => {
    expect(fallbackModeWhenPopupBlocked("dualScreen")).toBe("split");
  });

  it("leaves every other mode unchanged", () => {
    expect(fallbackModeWhenPopupBlocked("reportFocus")).toBe("reportFocus");
    expect(fallbackModeWhenPopupBlocked("split")).toBe("split");
    expect(fallbackModeWhenPopupBlocked("viewerFocus")).toBe("viewerFocus");
  });
});

describe("clampLeftPct / clampRightPct — the report editor never gets crushed", () => {
  it("clamps below the minimum up to the floor", () => {
    expect(clampLeftPct(0)).toBe(LEFT_MIN_PCT);
    expect(clampRightPct(-5)).toBe(RIGHT_MIN_PCT);
  });

  it("clamps above the maximum down to the ceiling", () => {
    expect(clampLeftPct(99)).toBe(LEFT_MAX_PCT);
    expect(clampRightPct(99)).toBe(RIGHT_MAX_PCT);
  });

  it("passes through in-range values unchanged", () => {
    expect(clampLeftPct(18)).toBe(18);
    expect(clampRightPct(25)).toBe(25);
  });

  it("non-finite input falls back to the minimum rather than NaN leaking into layout math", () => {
    expect(clampLeftPct(NaN)).toBe(LEFT_MIN_PCT);
    expect(clampRightPct(Infinity)).toBe(RIGHT_MIN_PCT);
  });
});

describe("isWorkspaceLayoutMode", () => {
  it("accepts the four defined modes", () => {
    expect(isWorkspaceLayoutMode("reportFocus")).toBe(true);
    expect(isWorkspaceLayoutMode("split")).toBe(true);
    expect(isWorkspaceLayoutMode("viewerFocus")).toBe(true);
    expect(isWorkspaceLayoutMode("dualScreen")).toBe(true);
  });

  it("rejects anything else, including legacy/garbage values", () => {
    expect(isWorkspaceLayoutMode("fullscreen")).toBe(false);
    expect(isWorkspaceLayoutMode(null)).toBe(false);
    expect(isWorkspaceLayoutMode(42)).toBe(false);
    expect(isWorkspaceLayoutMode(undefined)).toBe(false);
  });
});

describe("defaultWorkspaceLayoutPrefs", () => {
  it("defaults to split so the embedded OHIF viewer is visible on first visit", () => {
    expect(DEFAULT_LAYOUT_MODE).toBe("split");
    expect(defaultWorkspaceLayoutPrefs().mode).toBe("split");
  });
});

describe("defaultModeState — live Queue | Viewer | Report targets", () => {
  it("Report Focus starts with queue collapsed and report-dominant width", () => {
    expect(LEFT_COLLAPSED_PCT).toBeLessThan(LEFT_MIN_PCT);
    const s = defaultModeState("reportFocus");
    expect(s.leftCollapsed).toBe(true);
    expect(s.rightCollapsed).toBe(true);
    expect(s.reportPct).toBeGreaterThanOrEqual(70);
  });

  it("Dual Screen also starts with queue collapsed (viewer lives in the second window)", () => {
    const s = defaultModeState("dualScreen");
    expect(s.leftCollapsed).toBe(true);
    expect(s.rightCollapsed).toBe(true);
  });

  it("Split defaults are the calm 55/45 band of the queue-free strip, queue collapsed", () => {
    const s = defaultModeState("split");
    expect(s.leftCollapsed).toBe(true);
    expect(s.viewerPct).toBeGreaterThanOrEqual(50);
    expect(s.viewerPct).toBeLessThanOrEqual(56);
    expect(s.reportPct).toBeGreaterThanOrEqual(41);
    expect(s.reportPct).toBeLessThanOrEqual(47);
    expect(s.viewerPct!).toBeGreaterThan(s.reportPct!);
  });

  it("Viewer Focus gives the OHIF column more width than Split", () => {
    expect(defaultModeState("viewerFocus").viewerPct!).toBeGreaterThan(
      defaultModeState("split").viewerPct!,
    );
  });

  it("every mode's stored expanded widths already fall inside the clamped range", () => {
    for (const mode of ["reportFocus", "split", "viewerFocus", "dualScreen"] as const) {
      const s = defaultModeState(mode);
      expect(s.left).toBe(clampLeftPct(s.left));
      expect(s.right).toBe(clampRightPct(s.right));
    }
  });

  it("returns a fresh object each call — callers can't mutate the shared default", () => {
    const a = defaultModeState("split");
    a.left = 999;
    expect(defaultModeState("split").left).not.toBe(999);
  });
});

describe("collapsed vs. expanded width invariant", () => {
  it("collapsing a panel must actually free width — the collapsed snap size is strictly below the expanded minimum", () => {
    expect(LEFT_COLLAPSED_PCT).toBeLessThan(LEFT_MIN_PCT);
    expect(RIGHT_COLLAPSED_PCT).toBeLessThan(RIGHT_MIN_PCT);
  });
});

describe("parseWorkspaceLayoutPrefs — corrupt/missing input never breaks the workspace", () => {
  it("null/undefined/empty degrade to full defaults", () => {
    expect(parseWorkspaceLayoutPrefs(null)).toEqual(defaultWorkspaceLayoutPrefs());
    expect(parseWorkspaceLayoutPrefs(undefined)).toEqual(defaultWorkspaceLayoutPrefs());
    expect(parseWorkspaceLayoutPrefs("")).toEqual(defaultWorkspaceLayoutPrefs());
  });

  it("malformed JSON degrades to full defaults", () => {
    expect(parseWorkspaceLayoutPrefs("{not json")).toEqual(defaultWorkspaceLayoutPrefs());
  });

  it("non-object JSON degrades to full defaults", () => {
    expect(parseWorkspaceLayoutPrefs("[1,2,3]")).toEqual(defaultWorkspaceLayoutPrefs());
    expect(parseWorkspaceLayoutPrefs("42")).toEqual(defaultWorkspaceLayoutPrefs());
  });

  it("an unknown/garbage mode string falls back to the default mode", () => {
    const parsed = parseWorkspaceLayoutPrefs(JSON.stringify({ mode: "theaterMode", byMode: {} }));
    expect(parsed.mode).toBe(defaultWorkspaceLayoutPrefs().mode);
  });

  it("a valid mode + partial byMode round-trips the known fields and fills in the rest", () => {
    const parsed = parseWorkspaceLayoutPrefs(JSON.stringify({
      mode: "viewerFocus",
      byMode: { viewerFocus: { left: 22, right: 30, leftCollapsed: false, rightCollapsed: false } },
    }));
    expect(parsed.mode).toBe("viewerFocus");
    expect(parsed.byMode.viewerFocus.left).toBe(22);
    expect(parsed.byMode.viewerFocus.right).toBe(30);
    expect(parsed.byMode.viewerFocus.leftCollapsed).toBe(false);
    // Older blobs without viewerPct/reportPct pick up mode defaults.
    expect(parsed.byMode.viewerFocus.viewerPct).toBe(defaultModeState("viewerFocus").viewerPct);
    expect(parsed.byMode.viewerFocus.reportPct).toBe(defaultModeState("viewerFocus").reportPct);
    expect(parsed.byMode.reportFocus).toEqual(defaultModeState("reportFocus"));
  });

  it("persists and restores viewerPct/reportPct for focus memory", () => {
    const parsed = parseWorkspaceLayoutPrefs(JSON.stringify({
      mode: "split",
      byMode: {
        split: {
          left: 18,
          right: 20,
          leftCollapsed: true,
          rightCollapsed: true,
          viewerPct: 34,
          reportPct: 63,
        },
      },
    }));
    expect(parsed.byMode.split.viewerPct).toBe(34);
    expect(parsed.byMode.split.reportPct).toBe(63);
    const resolved = resolveViewerReportPcts("split", parsed.byMode.split);
    expect(resolved.viewerPct).toBe(34);
    expect(resolved.reportPct).toBe(63);
    expect(clampViewerPct(10)).toBeGreaterThanOrEqual(22);
    expect(clampReportPct(99)).toBeLessThanOrEqual(82);
  });

  it("out-of-range stored widths are clamped back into the usable range", () => {
    const parsed = parseWorkspaceLayoutPrefs(JSON.stringify({
      mode: "split",
      byMode: { split: { left: 5, right: 95, leftCollapsed: false, rightCollapsed: false } },
    }));
    expect(parsed.byMode.split.left).toBe(LEFT_MIN_PCT);
    expect(parsed.byMode.split.right).toBe(RIGHT_MAX_PCT);
  });
});

describe("workspaceLayoutStorageKey — per-radiologist isolation", () => {
  it("scopes the key to the given user id", () => {
    expect(workspaceLayoutStorageKey(7)).not.toBe(workspaceLayoutStorageKey(8));
    expect(workspaceLayoutStorageKey(7)).toBe(workspaceLayoutStorageKey(7));
  });

  it("falls back to a shared anon slot when no user id is known yet", () => {
    expect(workspaceLayoutStorageKey(null)).toBe(workspaceLayoutStorageKey(undefined));
  });
});

describe("layoutModalityBucket / resolveLayoutModeForModality / withModalityLayoutMode", () => {
  it("buckets MR/CT/XR/US/MG correctly", () => {
    expect(layoutModalityBucket("MR")).toBe("MR");
    expect(layoutModalityBucket("MRI")).toBe("MR");
    expect(layoutModalityBucket("CT")).toBe("CT");
    expect(layoutModalityBucket("CTA")).toBe("CT");
    expect(layoutModalityBucket("XR")).toBe("XR");
    expect(layoutModalityBucket("CR")).toBe("XR");
    expect(layoutModalityBucket("DX")).toBe("XR");
    expect(layoutModalityBucket("USG")).toBe("US");
    expect(layoutModalityBucket("US")).toBe("US");
    expect(layoutModalityBucket("MG")).toBe("MG");
    expect(layoutModalityBucket("OT")).toBe("OTHER");
    expect(layoutModalityBucket("")).toBe("OTHER");
  });

  it("MR preference restores; XR preference does not affect MR", () => {
    let prefs = defaultWorkspaceLayoutPrefs();
    prefs = withModalityLayoutMode(prefs, "MR", "viewerFocus");
    prefs = withModalityLayoutMode(prefs, "XR", "reportFocus");
    expect(resolveLayoutModeForModality(prefs, "MRI")).toBe("viewerFocus");
    expect(resolveLayoutModeForModality(prefs, "CR")).toBe("reportFocus");
    expect(resolveLayoutModeForModality(prefs, "CT")).toBe(prefs.mode); // unknown bucket uses current mode after XR write
  });

  it("unknown modality uses default mode when no byModality entry", () => {
    const prefs = defaultWorkspaceLayoutPrefs();
    expect(resolveLayoutModeForModality(prefs, "NM")).toBe(DEFAULT_LAYOUT_MODE);
  });

  it("manual layout change updates saved preference for that modality", () => {
    stubLocalStorage();
    let prefs = defaultWorkspaceLayoutPrefs();
    prefs = withModalityLayoutMode(prefs, "USG", "reportFocus");
    saveWorkspaceLayoutPrefs(3, prefs);
    const loaded = loadWorkspaceLayoutPrefs(3);
    expect(resolveLayoutModeForModality(loaded, "US")).toBe("reportFocus");
  });

  it("missing/corrupt preference fails safely", () => {
    expect(parseWorkspaceLayoutPrefs("{bad")).toEqual(defaultWorkspaceLayoutPrefs());
    const partial = parseWorkspaceLayoutPrefs(JSON.stringify({ mode: "split", byMode: {}, byModality: { MR: "nope" } }));
    expect(partial.byModality.MR).toBeUndefined();
    expect(resolveLayoutModeForModality(partial, "MR")).toBe("split");
  });

  it("v1 blob without byModality still loads", () => {
    stubLocalStorage({
      "radiology_workspace_layout_v1:9": JSON.stringify({ mode: "viewerFocus", byMode: {} }),
    });
    const loaded = loadWorkspaceLayoutPrefs(9);
    expect(loaded.mode).toBe("viewerFocus");
    expect(loaded.byModality).toEqual({});
  });
});

describe("loadWorkspaceLayoutPrefs / saveWorkspaceLayoutPrefs — persistence round-trip", () => {
  it("loads defaults when nothing has ever been saved for this user", () => {
    stubLocalStorage();
    expect(loadWorkspaceLayoutPrefs(11)).toEqual(defaultWorkspaceLayoutPrefs());
  });

  it("save then load returns exactly what was saved, for that user only", () => {
    stubLocalStorage();
    const prefs = { ...defaultWorkspaceLayoutPrefs(), mode: "viewerFocus" as const };
    saveWorkspaceLayoutPrefs(11, prefs);
    expect(loadWorkspaceLayoutPrefs(11)).toEqual(prefs);
    // A different radiologist's browser profile is unaffected.
    expect(loadWorkspaceLayoutPrefs(12)).toEqual(defaultWorkspaceLayoutPrefs());
  });

  it("never throws when localStorage is unavailable (private browsing / SSR)", () => {
    vi.stubGlobal("localStorage", undefined);
    expect(() => saveWorkspaceLayoutPrefs(11, defaultWorkspaceLayoutPrefs())).not.toThrow();
    expect(loadWorkspaceLayoutPrefs(11)).toEqual(defaultWorkspaceLayoutPrefs());
  });

  it("never throws when localStorage.getItem itself throws (quota/security errors)", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => { throw new Error("SecurityError"); },
      setItem: () => { throw new Error("QuotaExceededError"); },
    });
    expect(() => saveWorkspaceLayoutPrefs(11, defaultWorkspaceLayoutPrefs())).not.toThrow();
    expect(loadWorkspaceLayoutPrefs(11)).toEqual(defaultWorkspaceLayoutPrefs());
  });
});

// ── One-click viewer/report ratios ────────────────────────────────────────
// The three top-bar buttons are ratios, not modes: they are allowed to exist
// only because they resolve onto the modes and the remembered per-mode sizes
// the workspace already had. These tests are what keeps that true — a fifth
// mode, a preset that prices a pane under its minimum, or a click that lives
// only in live panel state (and so dies on reload) all fail here.

/** Viewer share of the queue-free band — what "65% images" means to a
 *  radiologist, since the collapsed queue is a strip, not a column. */
function bandViewerShare(preset: (typeof LAYOUT_RATIO_PRESETS)[number]): number {
  const t = LAYOUT_RATIO_TARGETS[preset];
  return t.viewerPct / (t.viewerPct + t.reportPct);
}

describe("LAYOUT_RATIO_TARGETS — three ratios on the modes that already exist", () => {
  it("maps each preset onto an existing mode that shows the embedded viewer", () => {
    for (const preset of LAYOUT_RATIO_PRESETS) {
      const target = LAYOUT_RATIO_TARGETS[preset];
      expect(WORKSPACE_LAYOUT_MODES).toContain(target.mode);
      expect(shouldShowEmbeddedViewer(target.mode)).toBe(true);
    }
    // All three are widths on `split`, which is the mode whose size survives
    // typing, switching studies and reloading. `viewerFocus` is deliberately
    // not one of them — see "no preset rides a mode that hands the width back".
    expect(LAYOUT_RATIO_TARGETS.balanced.mode).toBe("split");
    expect(LAYOUT_RATIO_TARGETS.images.mode).toBe("split");
    expect(LAYOUT_RATIO_TARGETS.report.mode).toBe("split");
  });

  it("no preset rides a mode that hands the width back on the first keystroke", () => {
    // The defect this pins: `enterReportingFocusMode` flips viewerFocus → split
    // when the editor is focused (useWorkspaceLayout.ts:321), without consulting
    // the manual-override flag every resize path does. Image Focus rode that mode
    // and measured 728/393 → 693/576 on the first keystroke, so a radiologist
    // clicking it before writing a report got the layout he clicked away from.
    for (const preset of LAYOUT_RATIO_PRESETS) {
      expect(LAYOUT_RATIO_TARGETS[preset].mode).not.toBe("viewerFocus");
    }
    // And the ratio is what holds, not the mode: 63/34 of the group is 65/35 of
    // the band, which is what the button promises, at the same viewer width.
    expect(bandViewerShare("images")).toBeCloseTo(0.65, 2);
  });

  it("prices the band, not the window — the queue strip is not a column", () => {
    expect(LAYOUT_RATIO_TARGETS.images.viewerPct).toBe(63);
    expect(LAYOUT_RATIO_TARGETS.images.reportPct).toBe(34);
    // The viewerFocus mode's own defaults (65/32) are 66.7/33.3 of the band, so
    // a button labelled "65% images" cannot just reuse them; 63/34 measures 65.
    const vf = defaultModeState("viewerFocus");
    expect(vf.viewerPct).toBe(65);
    expect(vf.reportPct).toBe(32);
    expect(bandViewerShare("images")).toBeLessThan(
      vf.viewerPct / (vf.viewerPct + vf.reportPct),
    );
  });

  it("sums to the 97% that is left once the collapsed queue owns its strip", () => {
    for (const preset of LAYOUT_RATIO_PRESETS) {
      const target = LAYOUT_RATIO_TARGETS[preset];
      expect(target.viewerPct + target.reportPct).toBe(100 - LEFT_COLLAPSED_PCT);
    }
  });

  it("hits the asked-for 55/45, 65/35 and 40/60 inside the viewer+report band", () => {
    expect(bandViewerShare("balanced")).toBeCloseTo(0.55, 2);
    expect(bandViewerShare("images")).toBeCloseTo(0.65, 2);
    expect(bandViewerShare("report")).toBeCloseTo(0.4, 2);
    // And in the direction each button promises.
    expect(bandViewerShare("images")).toBeGreaterThan(bandViewerShare("balanced"));
    expect(bandViewerShare("balanced")).toBeGreaterThan(bandViewerShare("report"));
  });

  it("never prices a pane outside its own clinical minimum", () => {
    for (const preset of LAYOUT_RATIO_PRESETS) {
      const target = LAYOUT_RATIO_TARGETS[preset];
      expect(target.viewerPct).toBeGreaterThanOrEqual(VIEWER_MIN_PCT);
      expect(target.viewerPct).toBeLessThanOrEqual(VIEWER_MAX_PCT);
      expect(target.reportPct).toBeGreaterThanOrEqual(REPORT_MIN_PCT);
      expect(target.reportPct).toBeLessThanOrEqual(REPORT_MAX_PCT);
      // The targets are already legal, so the clamps cannot silently redraw one.
      expect(clampViewerPct(target.viewerPct)).toBe(target.viewerPct);
      expect(clampReportPct(target.reportPct)).toBe(target.reportPct);
    }
  });

  it("leaves both panes usable at the clinic's narrowest laptop (1366px)", () => {
    // The percentages are of the workspace column, not the window: the app's
    // navigation rail owns 208px, so a 1366px laptop gives the Queue | Viewer |
    // Report group 1158px. The floors below sit just under what the browser
    // actually renders at 1366×768 — so a preset that quietly priced a pane
    // under its usable width fails here before it fails in front of a
    // radiologist. Re-measure the rendered pane widths in a browser at
    // 1366×768 if a target moves; these floors are derived from that, not from
    // arithmetic.
    const px = (pct: number) => Math.round(((1366 - 208) * pct) / 100);
    // Image Focus is the preset with the least report width; Report Focus the
    // one with the least viewer width. Neither may fall under what the next
    // pane's own minimum allows.
    expect(px(LAYOUT_RATIO_TARGETS.images.reportPct)).toBeGreaterThanOrEqual(380);
    expect(px(LAYOUT_RATIO_TARGETS.report.viewerPct)).toBeGreaterThanOrEqual(440);
    expect(px(LAYOUT_RATIO_TARGETS.balanced.viewerPct)).toBeGreaterThanOrEqual(600);
    // A clamped pair is still what mounts: the library re-normalizes against
    // the mode's minSize, so an illegal preset would show up as a silently
    // different width rather than a failed click.
    const resolved = resolveViewerReportPcts(
      LAYOUT_RATIO_TARGETS.images.mode,
      modeLayoutState(withLayoutRatioPreset(defaultWorkspaceLayoutPrefs(), "MR", "images"), "split"),
    );
    expect(resolved).toEqual({
      viewerPct: LAYOUT_RATIO_TARGETS.images.viewerPct,
      reportPct: LAYOUT_RATIO_TARGETS.images.reportPct,
    });
  });
});

describe("withLayoutRatioPreset — one click writes mode plus remembered sizes", () => {
  it("sets the target mode and that mode's viewer/report pair", () => {
    const next = withLayoutRatioPreset(defaultWorkspaceLayoutPrefs(), "MR", "report");
    expect(next.mode).toBe("split");
    expect(next.byMode.split.viewerPct).toBe(39);
    expect(next.byMode.split.reportPct).toBe(58);
  });

  it("touches nothing else — other modes, both rails, other buckets", () => {
    const before = defaultWorkspaceLayoutPrefs();
    const next = withLayoutRatioPreset(before, "MR", "balanced");
    expect(next.byMode.viewerFocus).toEqual(before.byMode.viewerFocus);
    expect(next.byMode.reportFocus).toEqual(before.byMode.reportFocus);
    expect(next.byMode.dualScreen).toEqual(before.byMode.dualScreen);
    const split = next.byMode.split;
    expect(split.left).toBe(before.byMode.split.left);
    expect(split.leftCollapsed).toBe(before.byMode.split.leftCollapsed);
    expect(split.right).toBe(before.byMode.split.right);
    expect(split.rightCollapsed).toBe(before.byMode.split.rightCollapsed);
    expect(next.byModality).toEqual({ MR: "split" });
  });

  it("is idempotent, so a double click cannot drift the layout", () => {
    const once = withLayoutRatioPreset(defaultWorkspaceLayoutPrefs(), "CT", "images");
    const twice = withLayoutRatioPreset(once, "CT", "images");
    expect(JSON.stringify(twice)).toBe(JSON.stringify(once));
  });

  it("survives the save/load round-trip — a preset outlives a reload", () => {
    const store = stubLocalStorage();
    const prefs = withLayoutRatioPreset(defaultWorkspaceLayoutPrefs(), "MR", "report");
    saveWorkspaceLayoutPrefs(11, prefs);
    const loaded = loadWorkspaceLayoutPrefs(11);
    expect(loaded).toEqual(prefs);
    expect(resolveLayoutRatioPreset(loaded.mode, modeLayoutState(loaded, loaded.mode))).toBe("report");
    // This is the number the panels mount from. A hardcoded mount default
    // (the 169ce381 defect) is captured by the first library layout event and
    // re-persists over the click, so one reload hides it and no unit test of
    // the click alone can.
    expect(modeLayoutState(loaded, "split").viewerPct).toBe(39);
    expect(store.get(workspaceLayoutStorageKey(11))).toBeTruthy();
  });
});

describe("resolveLayoutRatioPreset — which of the three buttons is lit", () => {
  it("lights nothing while the embedded viewer is hidden", () => {
    expect(resolveLayoutRatioPreset("reportFocus", defaultModeState("reportFocus"))).toBeNull();
    expect(resolveLayoutRatioPreset("dualScreen", defaultModeState("dualScreen"))).toBeNull();
  });

  it("lights Image Focus for the viewerFocus mode too, from its 65/32 default", () => {
    // Viewer+ lives in the overflow menu now and is not a ratio, but it looks
    // like Image Focus (66.7/33.3 of the band) and the highlight must not go
    // dark while a radiologist is in it — the button is read off the geometry.
    expect(resolveLayoutRatioPreset("viewerFocus", defaultModeState("viewerFocus"))).toBe("images");
  });

  it("follows a dragged width to the nearest preset, with the tie going earlier", () => {
    const s = defaultModeState("split");
    // Exact targets invert their own clicks.
    expect(resolveLayoutRatioPreset("split", { ...s, viewerPct: 53 })).toBe("balanced");
    expect(resolveLayoutRatioPreset("split", { ...s, viewerPct: 63 })).toBe("images");
    expect(resolveLayoutRatioPreset("split", { ...s, viewerPct: 39 })).toBe("report");
    // 39/53/63 put the boundaries at 46 and 58 with no second copy of the
    // numbers, and LAYOUT_RATIO_PRESETS order decides each tie: a dragged 46%
    // or 58% reads as Balanced, one either side of it changes the lit button.
    expect(resolveLayoutRatioPreset("split", { ...s, viewerPct: 46 })).toBe("balanced");
    expect(resolveLayoutRatioPreset("split", { ...s, viewerPct: 45 })).toBe("report");
    expect(resolveLayoutRatioPreset("split", { ...s, viewerPct: 58 })).toBe("balanced");
    expect(resolveLayoutRatioPreset("split", { ...s, viewerPct: 59 })).toBe("images");
    // Even pinned at either clinical extreme the nearest button lights, so a
    // manual drag can never leave the three of them all unlit.
    expect(resolveLayoutRatioPreset("split", { ...s, viewerPct: VIEWER_MIN_PCT })).toBe("report");
    expect(resolveLayoutRatioPreset("split", { ...s, viewerPct: VIEWER_MAX_PCT })).toBe("images");
  });

  it("is the exact inverse of a preset click for all three", () => {
    for (const preset of LAYOUT_RATIO_PRESETS) {
      const prefs = withLayoutRatioPreset(defaultWorkspaceLayoutPrefs(), "MR", preset);
      expect(resolveLayoutRatioPreset(prefs.mode, modeLayoutState(prefs, prefs.mode))).toBe(preset);
    }
  });

  it("isLayoutRatioPreset accepts only the three names", () => {
    expect(isLayoutRatioPreset("balanced")).toBe(true);
    expect(isLayoutRatioPreset("images")).toBe(true);
    expect(isLayoutRatioPreset("report")).toBe(true);
    // A mode is not a preset — reportFocus hides the viewer, which no ratio says.
    expect(isLayoutRatioPreset("reportFocus")).toBe(false);
    expect(isLayoutRatioPreset("split")).toBe(false);
    expect(isLayoutRatioPreset(undefined)).toBe(false);
  });
});

// ── Mount sizes: what the panels size themselves to on the next render ────
// The library's first layout event feeds `handleOuterPanelLayout`, so a panel's
// mount size is also the size that gets written back. A panel that mounts from
// a literal therefore does not merely look wrong for a frame — it persists the
// literal over the saved layout, which is how a remembered width survived one
// reload and then came back as something else.

/** Defaults with one mode's remembered widths replaced, the way a drag or a
 *  preset click leaves them on disk. */
function prefsWithModeState(mode: WorkspaceLayoutMode, patch: Partial<ModeLayoutState>) {
  const prefs = defaultWorkspaceLayoutPrefs();
  prefs.byMode[mode] = { ...prefs.byMode[mode], ...patch };
  return prefs;
}

describe("mountViewerPct / mountReportPct — the sizes the panels mount at", () => {
  it("mounts viewerFocus at the remembered pair, not at a hardcoded 65/32", () => {
    const prefs = prefsWithModeState("viewerFocus", { viewerPct: 60, reportPct: 37 });
    expect(mountViewerPct(prefs, "viewerFocus", { isMobile: false })).toBe(60);
    expect(
      mountReportPct(prefs, "viewerFocus", { isMobile: false, showEmbeddedViewer: true }),
    ).toBe(37);
  });

  it("mounts split at the remembered pair too", () => {
    const prefs = prefsWithModeState("split", { viewerPct: 47, reportPct: 50 });
    expect(mountViewerPct(prefs, "split", { isMobile: false })).toBe(47);
    expect(
      mountReportPct(prefs, "split", { isMobile: false, showEmbeddedViewer: true }),
    ).toBe(50);
  });

  it("falls back to the calm defaults when a mode has no remembered widths", () => {
    const bareSplit = prefsWithModeState("split", { viewerPct: undefined, reportPct: undefined });
    expect(mountViewerPct(bareSplit, "split", { isMobile: false })).toBe(53);
    expect(
      mountReportPct(bareSplit, "split", { isMobile: false, showEmbeddedViewer: true }),
    ).toBe(44);
    // A v1 blob predates viewerPct/reportPct entirely — same fallback path.
    const bareViewerFocus = prefsWithModeState("viewerFocus", {
      viewerPct: undefined,
      reportPct: undefined,
    });
    expect(mountViewerPct(bareViewerFocus, "viewerFocus", { isMobile: false })).toBe(65);
    expect(
      mountReportPct(bareViewerFocus, "viewerFocus", {
        isMobile: false,
        showEmbeddedViewer: true,
      }),
    ).toBe(32);
  });

  it("hands the whole band to the report when the embedded viewer is hidden", () => {
    for (const mode of ["reportFocus", "dualScreen"] as const) {
      expect(
        mountReportPct(defaultWorkspaceLayoutPrefs(), mode, {
          isMobile: false,
          showEmbeddedViewer: false,
        }),
      ).toBe(VIEWER_HIDDEN_REPORT_PCT);
    }
  });

  it("keeps a phone's viewerFocus pinned, because its prefs hold desktop numbers", () => {
    const prefs = prefsWithModeState("viewerFocus", { viewerPct: 60, reportPct: 37 });
    expect(mountViewerPct(prefs, "viewerFocus", { isMobile: true })).toBe(MOBILE_VIEWER_PCT);
    expect(
      mountReportPct(prefs, "viewerFocus", { isMobile: true, showEmbeddedViewer: true }),
    ).toBe(MOBILE_REPORT_PCT);
    // Split on a phone has always honoured what was saved, which is why the
    // phone special case is scoped to viewerFocus rather than to isMobile.
    const splitPrefs = prefsWithModeState("split", { viewerPct: 47, reportPct: 50 });
    expect(mountViewerPct(splitPrefs, "split", { isMobile: true })).toBe(47);
  });

  it("mounts each preset at the ratio its button claims, after a save and reload", () => {
    stubLocalStorage();
    for (const preset of LAYOUT_RATIO_PRESETS) {
      const target = LAYOUT_RATIO_TARGETS[preset];
      saveWorkspaceLayoutPrefs(
        11,
        withLayoutRatioPreset(defaultWorkspaceLayoutPrefs(), "MR", preset),
      );
      const loaded = loadWorkspaceLayoutPrefs(11);
      expect(mountViewerPct(loaded, loaded.mode, { isMobile: false })).toBe(target.viewerPct);
      expect(
        mountReportPct(loaded, loaded.mode, { isMobile: false, showEmbeddedViewer: true }),
      ).toBe(target.reportPct);
      // The button lit after a reload is the one the geometry actually matches.
      expect(
        resolveLayoutRatioPreset(loaded.mode, modeLayoutState(loaded, loaded.mode)),
      ).toBe(preset);
    }
  });
});
