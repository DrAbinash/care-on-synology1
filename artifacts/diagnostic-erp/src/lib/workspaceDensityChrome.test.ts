import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  isStudyDetailsSection,
  shouldCollapseSetupChrome,
  shouldUseCompactAccordion,
  shouldUseExclusiveReportSections,
} from "./reportingPaneFocus";
import { LAYOUT_RATIO_PRESETS } from "./workspaceLayoutPrefs";


function readWorkspaceSrc(): string {
  const base = join(__dirname, "..");
  const chunks = [readFileSync(join(base, "pages/RadiologyReportingWorkspace.tsx"), "utf8")];
  for (const dir of ["hooks/radiology-workspace", "components/radiology/workspace"]) {
    for (const name of readdirSync(join(base, dir))) {
      if (name.endsWith(".ts") || name.endsWith(".tsx")) {
        chunks.push(readFileSync(join(base, dir, name), "utf8"));
      }
    }
  }
  return chunks.join("\n");
}

function readSrc(...parts: string[]): string {
  return readFileSync(join(__dirname, "..", ...parts), "utf8");
}
describe("workspace density chrome policy", () => {
  it("always uses compact + exclusive accordion (ultrawide included)", () => {
    expect(
      shouldUseCompactAccordion({ viewportWidthPx: 1920, layoutMode: "split" }),
    ).toBe(true);
    expect(
      shouldUseExclusiveReportSections({ viewportWidthPx: 1920, layoutMode: "split" }),
    ).toBe(true);
    expect(
      shouldUseCompactAccordion({ viewportWidthPx: 1366, layoutMode: "split" }),
    ).toBe(true);
  });

  it("collapses setup chrome when a clinical section is active", () => {
    expect(shouldCollapseSetupChrome("findings")).toBe(true);
    expect(shouldCollapseSetupChrome("impression")).toBe(true);
    expect(shouldCollapseSetupChrome("technique")).toBe(true);
    expect(shouldCollapseSetupChrome("history")).toBe(true);
    expect(shouldCollapseSetupChrome("demography")).toBe(false);
    expect(shouldCollapseSetupChrome("refDoctor")).toBe(false);
    expect(shouldCollapseSetupChrome("region")).toBe(false);
    expect(shouldCollapseSetupChrome(null)).toBe(false);
  });

  it("recognizes Study details member sections", () => {
    expect(isStudyDetailsSection("demography")).toBe(true);
    expect(isStudyDetailsSection("findings")).toBe(false);
  });

  it("wires AnchorRail only when viewer context exists", () => {
    const page = readWorkspaceSrc();
    expect(page).toMatch(
      /activeAnchor\?\.studyInstanceUID[\s\S]{0,80}<AnchorRail/,
    );
  });

  it("Starting Canvas collapses to a thin row with Quick Normal reachable", () => {
    const page = readWorkspaceSrc();
    expect(page).toMatch(/data-testid="starting-canvas-toggle"/);
    expect(page).toMatch(/data-testid="full-normal-starting-canvas"/);
    expect(page).toMatch(/data-testid="quick-normal-fallback"/);
    expect(page).toMatch(/data-testid="study-details-toggle"/);
    expect(page).toMatch(/startingCanvasExpanded/);
    expect(page).toMatch(/studyDetailsOpen/);
    expect(page).toMatch(/shouldCollapseSetupChrome/);
  });

  it("viewer-focus strip opens patient details instead of a vanishing Show details", () => {
    const page = readWorkspaceSrc();
    expect(page).toMatch(/data-testid="viewer-focus-strip"/);
    expect(page).toMatch(/Show patient details/);
    expect(page).not.toMatch(
      />\s*Show details\s*</,
    );
    expect(page).toMatch(/setStudyDetailsOpen\(true\)/);
    expect(page).toMatch(/activateReportSection\("demography"\)/);
  });
});

/**
 * The three one-click ratio buttons. The pure math — that 53/44, 63/34 and
 * 39/58 are the ratios they claim, and that they sit on modes the workspace
 * already had — is pinned in workspaceLayoutPrefs.test.ts. What is pinned here
 * is the wiring, because every file it runs through is `@ts-nocheck`: a click
 * handler that never reached the vm bag, or a panel that still mounts from a
 * hardcoded default, fails silently in the browser and passes here only if the
 * source says otherwise.
 */
describe("one-click viewer/report ratios — wiring", () => {
  const topBar = readSrc("components", "radiology", "workspace", "WorkspaceTopBar.tsx");

  it("renders the three ratio buttons and routes them to one click handler", () => {
    expect(topBar).toContain('data-testid="layout-ratio-selector"');
    expect(topBar).toContain("data-testid={`layout-preset-${p.preset}`}");
    for (const preset of LAYOUT_RATIO_PRESETS) {
      expect(topBar).toContain(`"${preset}" as LayoutRatioPreset`);
    }
    expect(topBar).toContain("onClick={() => applyLayoutRatioPreset(p.preset)}");
    // Which button is lit is derived from the saved sizes, so a stale local
    // flag cannot leave two of three highlighted after a reload.
    expect(topBar).toContain("aria-pressed={activeRatioPreset === p.preset}");
    expect(topBar).toContain("resolveLayoutRatioPreset(");
  });

  it("keeps all four layout modes reachable, auto-focus re-arm included", () => {
    expect(topBar).toContain("data-testid={`layout-mode-${m.mode}`}");
    for (const mode of ["reportFocus", "split", "viewerFocus", "dualScreen"]) {
      expect(topBar).toContain(`"${mode}" as const`);
    }
    // A mode pick re-arms the laptop auto pane-focus; a ratio click does not.
    expect(topBar).toContain("onClick={() => setLayoutMode(m.mode, { reenableAutoFocus: true })}");
    // The two modes no ratio can express — hide the viewer entirely, and send
    // the images to a second monitor — still name what they do.
    expect(topBar).toContain("Hide the viewer");
    expect(topBar).toContain("Dual screen");
  });

  it("threads the click through the hook and the vm bag", () => {
    const layout = readSrc("hooks", "radiology-workspace", "useWorkspaceLayout.ts");
    const clinical = readSrc("hooks", "radiology-workspace", "useWorkspaceClinicalUi.tsx");
    expect(layout).toContain("const applyLayoutRatioPreset = useCallback(");
    expect(layout).toContain("withLayoutRatioPreset(prev, modality ?? null, preset)");
    expect(layout).toContain("saveWorkspaceLayoutPrefs(myUserId, next)");
    // The statement that makes the width STAY. A preset click that only wrote
    // sizes would be resized back by the automatic pane-focus on the next
    // keystroke, which is the measured 728/393 → 693/576 regression; marking
    // the target mode is what makes `shouldApplyAutomaticPaneFocus` refuse.
    expect(layout).toMatch(
      /markPaneManualOverride\(\s*paneManualOverrideRef\.current,\s*target\.mode,?\s*\)/,
    );
    // Picked by the hook AND returned in the bag: WorkspaceTopBar destructures
    // the vm under @ts-nocheck, so a missing key is an undefined call on click,
    // not a type error.
    expect(clinical.split("applyLayoutRatioPreset").length - 1).toBeGreaterThanOrEqual(2);
  });

  it("mounts both viewer modes from saved prefs so a preset outlives a reload", () => {
    const viewer = readSrc("components", "radiology", "workspace", "ViewerColumn.tsx");
    const shell = readSrc("components", "radiology", "workspace", "WorkspaceShell.tsx");
    // The panels delegate: the mount size is decided by the tested helpers in
    // workspaceLayoutPrefs, whose behaviour is pinned there (a drag in
    // viewerFocus used to mount at 65/32 again, and because the first library
    // layout event persists what it measures, that mount silently re-persisted
    // over both the drag and the Image Focus preset — the split leg's version
    // of this was fixed in 169ce381).
    expect(viewer).toContain("defaultSize={mountViewerPct(layoutPrefs, layoutMode, { isMobile })}");
    expect(shell).toContain("defaultSize={mountReportPct(layoutPrefs, layoutMode, {");
    expect(shell).toContain("showEmbeddedViewer,");
    // The old hardcoded pair must not creep back next to the delegation.
    expect(viewer).not.toContain("isMobile ? 88 : 65");
    expect(shell).not.toContain("isMobile ? 9 : 32");
  });

  it("wraps the header row so the three buttons are on screen, not off it", () => {
    // Measured at 1366×768 before this rule: the header box is 1158px (the app
    // nav owns 208px of the window) while its content is 1584px, and eight
    // controls sit past the right edge — the whole layout cluster, all three
    // ratio buttons, both panel toggles and the ⋯ menu. They stay clickable
    // there, which is worse than being invisible: focusing one scrolls the
    // overflow-hidden shell and pans the entire workspace sideways.
    const header = topBar.match(/<header className="([^"]+)"/)?.[1] ?? "";
    expect(header, "the top bar must wrap instead of clipping its clusters").toMatch(/\bflex-wrap\b/);
    // The clusters are shrink-0, so their widths add up — that is what makes
    // wrapping the only layout rule that can keep them reachable. If a cluster
    // ever gains flex-1 the wrap stops being load-bearing; say so here.
    expect(topBar).toContain('data-testid="layout-controls-cluster"');
    expect(header, "a scrolling header would hide the controls behind a gesture").not.toMatch(/overflow-x/);
    expect(header).not.toMatch(/\bflex-nowrap\b/);
  });
});
