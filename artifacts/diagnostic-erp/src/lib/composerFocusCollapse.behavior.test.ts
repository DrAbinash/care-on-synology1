import * as React from "react";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ImperativePanelHandle } from "react-resizable-panels";
import { useWorkspaceLayout, type UseWorkspaceLayoutOptions } from "../hooks/radiology-workspace/useWorkspaceLayout";
import { ReportLivePreviewColumn } from "../components/radiology/workspace/ReportLivePreviewColumn";
import { WorkspaceShell } from "../components/radiology/workspace/WorkspaceShell";
import { ReportAccordionSection } from "../components/radiology/zai-workspace/report-section-accordion";
import type { RadiologyWorkspaceVm } from "../components/radiology/workspace/types";
import {
  defaultWorkspaceLayoutPrefs,
  LAYOUT_RATIO_TARGETS,
  WORKSPACE_LAYOUT_MODES,
  workspaceLayoutStorageKey,
  type WorkspaceLayoutMode,
  type LayoutRatioPreset,
} from "./workspaceLayoutPrefs";
import {
  EDITOR_MIN_PX, PREVIEW_OPEN_KEY, PREVIEW_WIDTH_KEY, PREVIEW_STRIP_PCT,
  REPORTING_TOOLS_MAX_PCT, projectedEditorWidthForPreview, shouldStackReportingTools,
} from "./reportPreviewPrefs";
import type { ReportSectionId } from "./reportSectionAccordion";

type PanelProps = {
  children: ReactElement<Record<string, any>>;
  defaultSize: number;
  onCollapse: () => void;
  onExpand: () => void;
};
const panel = vi.hoisted(() => ({
  props: null as PanelProps | null,
  size: Number.NaN,
  collapse: vi.fn(),
  expand: vi.fn(),
  resize: vi.fn(),
  getSize: vi.fn(),
}));
vi.mock("@/components/ui/resizable", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return {
    ResizablePanel: forwardRef((props: PanelProps, ref) => {
      panel.props = props;
      if (Number.isNaN(panel.size)) panel.size = props.defaultSize;
      useImperativeHandle(ref, () => panel, []);
      return null;
    }),
    ResizablePanelGroup: ({ children }: { children: React.ReactNode }) => children,
    ResizableHandle: () => null,
  };
});
vi.mock("../components/radiology/workspace/ReportPreviewSurface", () => ({
  ReportPreviewSurface: () => null,
}));
vi.mock("../components/radiology/workspace/WorkspaceTopBar", () => ({ WorkspaceTopBar: () => null }));
vi.mock("../components/radiology/workspace/WorklistPanel", () => ({ WorklistPanel: () => null }));
vi.mock("../components/radiology/workspace/ViewerColumn", () => ({ ViewerColumn: () => null }));
vi.mock("../components/radiology/workspace/ReportCanvas", () => ({ ReportCanvas: () => null }));
vi.mock("../components/radiology/workspace/ReportingToolsRail", () => ({ ReportingToolsRail: () => null }));
vi.mock("../components/radiology/workspace/WorkspaceFooter", () => ({ WorkspaceFooter: () => null }));

// React and effects run normally; only the host root and panel handles are stubbed.
function hostContainer(): HTMLElement {
  const document = Object.assign(new EventTarget(), {
    nodeType: 9, activeElement: null, documentElement: null,
  });
  const window = Object.assign(new EventTarget(), {
    document,
    HTMLIFrameElement: class {},
    location: { search: "", pathname: "/report", hash: "" },
    history: { replaceState: vi.fn() },
    setTimeout, clearTimeout, setInterval, clearInterval,
  });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return Object.assign(new EventTarget(), {
    nodeType: 1, tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: document,
  }) as unknown as HTMLElement;
}

let root: Root;
let stored: Map<string, string>;
let storage: { getItem: ReturnType<typeof vi.fn>; setItem: ReturnType<typeof vi.fn> };
let frames: FrameRequestCallback[];
let observers: Array<{ callback: () => void; observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  stored = new Map();
  storage = {
    getItem: vi.fn((key: string) => stored.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { stored.set(key, value); }),
  };
  vi.stubGlobal("localStorage", storage);
  frames = [];
  vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => frames.push(callback)));
  observers = [];
  vi.stubGlobal("ResizeObserver", class {
    observe = vi.fn();
    disconnect = vi.fn();
    constructor(public callback: () => void) { observers.push(this); }
  });
  panel.props = null;
  panel.size = Number.NaN;
  panel.getSize.mockImplementation(() => panel.size);
  panel.collapse.mockImplementation(() => {
    panel.size = PREVIEW_STRIP_PCT;
    panel.props!.onCollapse();
  });
  panel.expand.mockImplementation(() => {
    panel.size = 18;
    panel.props!.onExpand();
  });
  panel.resize.mockImplementation((size: number) => { panel.size = size; });
  root = createRoot(hostContainer());
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function flushFrames() {
  await act(async () => {
    while (frames.length) frames.splice(0).forEach((callback) => callback(0));
  });
}

function panelHandle() {
  return { collapse: vi.fn(), expand: vi.fn(), resize: vi.fn(), getSize: vi.fn(() => 26) };
}

async function mountLayout(mode: WorkspaceLayoutMode, viewportWidthPx = 1366, collapsed = false) {
  const prefs = defaultWorkspaceLayoutPrefs();
  prefs.mode = mode;
  prefs.byMode[mode] = { ...prefs.byMode[mode], leftCollapsed: collapsed, rightCollapsed: collapsed };
  stored.set(workspaceLayoutStorageKey(7), JSON.stringify(prefs));
  const handles = {
    leftPanelRef: panelHandle(), rightPanelRef: panelHandle(), templatePanelRef: panelHandle(),
    viewerPanelRef: panelHandle(), reportPanelRef: panelHandle(),
  };
  const options: UseWorkspaceLayoutOptions = {
    myUserId: 7, studyId: 101, modality: "MR", viewportWidthPx,
    enterReportingFocusModeRef: { current: () => {} },
    enterClinicalEditorFocusRef: { current: () => {} },
    exclusiveReportSectionsRef: { current: false },
  };
  let result!: ReturnType<typeof useWorkspaceLayout>;
  function Probe() {
    result = useWorkspaceLayout(options);
    for (const key of Object.keys(handles) as Array<keyof typeof handles>) {
      (result[key] as { current: ImperativePanelHandle | null }).current = handles[key] as unknown as ImperativePanelHandle;
    }
    return null;
  }
  await act(async () => { root.render(createElement(Probe)); });
  await flushFrames();
  function clearCalls() {
    for (const handle of Object.values(handles)) Object.values(handle).forEach((fn) => fn.mockClear());
    storage.setItem.mockClear();
  }
  function expectNoPanelChanges() {
    for (const handle of Object.values(handles)) {
      expect(handle.collapse).not.toHaveBeenCalled();
      expect(handle.expand).not.toHaveBeenCalled();
      expect(handle.resize).not.toHaveBeenCalled();
    }
  }
  clearCalls();
  return { current: () => result, handles, options, clearCalls, expectNoPanelChanges };
}

describe("composer focus preserves explicit panel choices (real hook)", () => {
  const cases = WORKSPACE_LAYOUT_MODES.flatMap((mode) => [1366, 1920].flatMap((width) =>
    [false, true].map((collapsed) => ({ mode, width, collapsed })),
  ));
  it.each(cases)("keeps $mode at $width px with queue/tools collapsed=$collapsed", async ({ mode, width, collapsed }) => {
    const harness = await mountLayout(mode, width, collapsed);
    await act(async () => { harness.current().setViewerColumnExpanded(true); });
    const before = harness.current().layoutPrefs;
    const persisted = stored.get(workspaceLayoutStorageKey(7));
    const focus = [
      () => harness.options.enterReportingFocusModeRef.current(),
      () => harness.options.enterClinicalEditorFocusRef.current(),
      () => harness.current().enterViewerPaneFocus(),
    ];
    for (let pass = 0; pass < 3; pass++) {
      for (const enter of focus) {
        await act(async () => { enter(); });
        await flushFrames();
        harness.expectNoPanelChanges();
        expect(harness.current().layoutMode).toBe(mode);
        expect(harness.current().layoutPrefs).toBe(before);
        expect(harness.current().leftCollapsed).toBe(collapsed);
        expect(harness.current().rightCollapsed).toBe(collapsed);
        expect(harness.current().viewerColumnExpanded).toBe(true);
      }
    }
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(stored.get(workspaceLayoutStorageKey(7))).toBe(persisted);
  });

  it.each(Object.keys(LAYOUT_RATIO_TARGETS) as LayoutRatioPreset[])("still applies and remembers an explicit %s ratio", async (preset) => {
    const harness = await mountLayout("viewerFocus");
    await act(async () => { harness.current().applyLayoutRatioPreset(preset); });
    await flushFrames();
    const target = LAYOUT_RATIO_TARGETS[preset];
    expect(harness.current().layoutMode).toBe(target.mode);
    expect(harness.handles.viewerPanelRef.resize).toHaveBeenLastCalledWith(target.viewerPct);
    expect(harness.handles.reportPanelRef.resize).toHaveBeenLastCalledWith(target.reportPct);
    expect(JSON.parse(stored.get(workspaceLayoutStorageKey(7))!).byMode[target.mode]).toMatchObject({
      viewerPct: target.viewerPct, reportPct: target.reportPct,
    });
    harness.clearCalls();
    await act(async () => { harness.current().enterClinicalEditorFocus(); });
    await flushFrames();
    harness.expectNoPanelChanges();
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it("does not reapply saved Tools width after an outer drag or collapse persistence", async () => {
    const harness = await mountLayout("split");
    harness.handles.rightPanelRef.getSize.mockReturnValue(45);
    await act(async () => { harness.current().handleOuterPanelLayout([18, 42, 40]); });
    await flushFrames();
    for (const collapsed of [true, false]) {
      await act(async () => { harness.current().setRightCollapsed(collapsed); });
      await flushFrames();
    }
    expect(harness.handles.rightPanelRef.resize).not.toHaveBeenCalled();
    expect(harness.handles.rightPanelRef.expand).not.toHaveBeenCalled();
    expect(harness.handles.rightPanelRef.collapse).not.toHaveBeenCalled();
    await act(async () => { harness.current().setLayoutMode("viewerFocus"); });
    await flushFrames();
    expect(harness.handles.rightPanelRef.collapse).toHaveBeenCalledTimes(1);
  });

  it("persists a real outer drag once, ignores unchanged sizes, and keeps them on focus", async () => {
    const harness = await mountLayout("split");
    await act(async () => { harness.current().handleOuterPanelLayout([18, 42, 40]); });
    await flushFrames();
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    expect(harness.current().layoutPrefs.byMode.split).toMatchObject({
      left: 18, leftCollapsed: false, viewerPct: 42, reportPct: 40,
    });
    harness.clearCalls();
    await act(async () => { harness.current().handleOuterPanelLayout([18, 42, 40]); });
    await act(async () => { harness.current().enterReportingFocusMode(); });
    await act(async () => { harness.current().enterViewerPaneFocus(); });
    await flushFrames();
    harness.expectNoPanelChanges();
    expect(storage.setItem).not.toHaveBeenCalled();
  });
});

function findElement(node: React.ReactNode, predicate: (element: ReactElement<any>) => boolean): ReactElement<any> | undefined {
  if (!React.isValidElement<Record<string, any>>(node)) return;
  if (predicate(node)) return node;
  for (const child of React.Children.toArray(node.props.children)) {
    const found = findElement(child, predicate);
    if (found) return found;
  }
}

async function mountResponsiveTools() {
  const group = { clientWidth: 1200 };
  const events: string[] = [];
  const retained: Record<string, object> = {};
  let size = 26;
  let direction: string | undefined;
  let tools!: ReactElement<any>;
  let preview!: ReactElement<any>;
  const handle = {
    isCollapsed: () => size === 3,
    resize: vi.fn((wanted: number) => {
      events.push(`resize:${direction}:${wanted}`);
      size = Math.min(48, Math.max(direction === "vertical" ? 36 : 22, wanted));
      tools.props.onResize(size);
    }),
  };
  const vm = {
    layoutPrefs: defaultWorkspaceLayoutPrefs(), layoutMode: "split",
    rightCollapsed: false, rightPanelRef: { current: handle },
  };
  function RetainedContent({ kind }: { kind: string }) {
    retained[kind] = React.useRef({ scratch: `${kind} draft` }).current;
    return null;
  }
  function Probe() {
    // Execute the real shell hooks and retain its inner group's identity. Simulate
    // the panel library's constraint callback in the layout phase, before restore.
    const tree = WorkspaceShell({ vm: vm as unknown as RadiologyWorkspaceVm });
    const wrapper = findElement(tree, (element) => element.props["data-testid"] === "report-editor-tools")!;
    const inner = wrapper.props.children as ReactElement<any>;
    tools = inner.props.children[1];
    preview = findElement(tree, (element) => element.type === ReportLivePreviewColumn)!;
    React.useLayoutEffect(() => {
      wrapper.props.ref.current = group;
      if (direction !== inner.props.direction) {
        direction = inner.props.direction;
        events.push(`constraints:${direction}`);
        if (size > 3) {
          size = Math.max(direction === "vertical" ? 36 : 22, size);
          tools.props.onResize(size);
        }
      }
    });
    return React.cloneElement(inner, {}, inner.props.children.map((child: ReactElement, index: number) =>
      createElement(RetainedContent, { key: child.key ?? index, kind: index === 0 ? "editor" : "tools" }),
    ));
  }
  await act(async () => { root.render(createElement(Probe)); });
  const resizeGroup = async (width: number) => {
    group.clientWidth = width;
    await act(async () => { observers.at(-1)!.callback(); });
  };
  const drag = async (wanted: number) => {
    await act(async () => { handle.resize(wanted); });
  };
  const setCollapsed = async (collapsed: boolean) => {
    await act(async () => {
      size = collapsed ? 3 : direction === "vertical" ? 36 : 22;
      tools.props.onResize(size);
      vm.rightCollapsed = collapsed;
      root.render(createElement(Probe));
    });
  };
  return {
    size: () => size, direction: () => direction,
    remembered: () => preview.props.toolsSizesRef.current,
    handle, events, retained, resizeGroup, drag, setCollapsed,
  };
}

describe("responsive Tools split memory (real shell effects)", () => {
  it("restores each direction after constraints without remounting content", async () => {
    const harness = await mountResponsiveTools();
    const editor = harness.retained.editor;
    const tools = harness.retained.tools;
    expect(harness.size()).toBe(26);
    harness.events.length = 0;
    await harness.resizeGroup(900);
    expect(harness.events).toEqual(["constraints:vertical", "resize:vertical:36"]);
    expect(harness.remembered().horizontal).toBe(26);
    await harness.drag(43);
    for (let pass = 0; pass < 3; pass++) {
      harness.events.length = 0;
      await harness.resizeGroup(1200);
      expect(harness.events).toEqual(["constraints:horizontal", "resize:horizontal:26"]);
      expect(harness.size()).toBe(26);
      await harness.resizeGroup(900);
      expect(harness.size()).toBe(43);
    }
    expect(harness.retained.editor).toBe(editor);
    expect(harness.retained.tools).toBe(tools);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it("keeps collapsed transitions folded and restores the right size on reopening", async () => {
    const harness = await mountResponsiveTools();
    await harness.drag(40);
    await harness.resizeGroup(900);
    await harness.drag(45);
    await harness.setCollapsed(true);
    harness.handle.resize.mockClear();
    for (const width of [1200, 900, 1200]) {
      await harness.resizeGroup(width);
      expect(harness.size()).toBe(3);
    }
    expect(harness.handle.resize).not.toHaveBeenCalled();
    expect(harness.remembered()).toEqual({ horizontal: 40, stacked: 45 });
    await harness.setCollapsed(false);
    expect(harness.size()).toBe(40);
    await harness.resizeGroup(900);
    expect(harness.size()).toBe(45);
    expect(storage.setItem).not.toHaveBeenCalled();
  });
});

async function mountPreview(
  editorWidth: number, open = false, widthPct = 30,
  tools?: { groupWidth: number; horizontalPct: number; collapsed?: boolean },
) {
  stored.set(PREVIEW_OPEN_KEY, open ? "1" : "0");
  stored.set(PREVIEW_WIDTH_KEY, String(widthPct));
  const section = { scrollIntoView: vi.fn() };
  const editor = { clientWidth: editorWidth, querySelector: vi.fn(() => section) };
  const group = { clientWidth: tools?.groupWidth ?? editorWidth };
  const toolsSizesRef = { current: { horizontal: tools?.horizontalPct ?? 26 } };
  const vm = { setActiveReportSection: vi.fn(), rightCollapsed: tools?.collapsed ?? true };
  await act(async () => {
    root.render(createElement(ReportLivePreviewColumn, {
      vm: vm as unknown as RadiologyWorkspaceVm,
      editorColumnRef: { current: editor as unknown as HTMLDivElement },
      editorGroupRef: { current: group as unknown as HTMLDivElement },
      toolsSizesRef,
    }));
  });
  const resizeEditor = async (width: number) => {
    editor.clientWidth = width;
    if (!tools) group.clientWidth = width;
    await act(async () => { observers.at(-1)!.callback(); });
  };
  const resizeGroup = async (width: number) => {
    group.clientWidth = width;
    await act(async () => { observers.at(-1)!.callback(); });
  };
  const clickExpand = async () => {
    expect(panel.props!.children.type).toBe("button");
    await act(async () => { panel.props!.children.props.onClick(); });
    await flushFrames();
  };
  return { editor, group, toolsSizesRef, section, vm, resizeEditor, resizeGroup, clickExpand };
}

async function pointerUp() {
  await act(async () => { window.dispatchEvent(new Event("pointerup")); });
}

describe("live preview lower fallback and width preference (real component)", () => {
  it("opens at group 1200 / Tools 40% because expansion stacks Tools", async () => {
    const harness = await mountPreview(720, false, 30, { groupWidth: 1200, horizontalPct: 40, collapsed: false });
    expect(projectedEditorWidthForPreview(1200, 3, 30, 40)).toBeCloseTo(866, 0);
    expect(panel.props!.children.props.title).toBe("Show the live report preview");
    await harness.clickExpand();
    expect(panel.resize).toHaveBeenCalledExactlyOnceWith(30);
    expect(harness.vm.setActiveReportSection).not.toHaveBeenCalled();
    // Measured editor width, not the optimistic projection, remains authoritative.
    await harness.resizeGroup(866);
    await harness.resizeEditor(559);
    storage.setItem.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(panel.collapse).toHaveBeenCalledTimes(1);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it("uses group resize notifications even when today's editor width is unchanged", async () => {
    const harness = await mountPreview(720, false, 30, { groupWidth: 1200, horizontalPct: 40, collapsed: false });
    expect(observers.at(-1)!.observe).toHaveBeenCalledWith(harness.group);
    await harness.resizeGroup(775);
    expect(panel.props!.children.props.title).toBe("Show full-width preview below Recommendation");
    await harness.clickExpand();
    expect(harness.vm.setActiveReportSection).toHaveBeenCalledWith("report");
    expect(panel.expand).not.toHaveBeenCalled();
    await harness.resizeGroup(776);
    await harness.clickExpand();
    expect(panel.resize).toHaveBeenCalledExactlyOnceWith(30);
  });

  it("shares the exact stacking threshold and projects remembered horizontal Tools size", () => {
    const threshold = EDITOR_MIN_PX * 100 / (100 - REPORTING_TOOLS_MAX_PCT);
    expect(shouldStackReportingTools(threshold - 0.01)).toBe(true);
    expect(shouldStackReportingTools(threshold)).toBe(false);
    expect(shouldStackReportingTools(threshold + 0.01)).toBe(false);
    const currentGroup = threshold * 97 / 70;
    expect(projectedEditorWidthForPreview(currentGroup, 3, 30, 48)).toBeCloseTo(560);
    expect(projectedEditorWidthForPreview(1800, 3, 30, 26)).toBeCloseTo(1800 * 70 / 97 * 0.74);
    expect(projectedEditorWidthForPreview(1800, 3, 30, 40)).toBeCloseTo(1800 * 70 / 97 * 0.60);
    expect(projectedEditorWidthForPreview(1800, 3, 30, 3)).toBeCloseTo(1260);
    expect(projectedEditorWidthForPreview(900, 45, 18, 40)).toBeCloseTo(900 * 82 / 55 * 0.60);
  });

  it.each([0, 560, 775])("opens and scrolls to the lower report instead of squeezing a %s px editor", async (width) => {
    const harness = await mountPreview(width);
    expect(panel.props!.children.props.title).toBe("Show full-width preview below Recommendation");
    await harness.clickExpand();
    expect(harness.vm.setActiveReportSection).toHaveBeenCalledExactlyOnceWith("report");
    expect(harness.editor.querySelector).toHaveBeenCalledWith('[data-testid="report-section-report"]');
    expect(harness.section.scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "start" });
    expect(panel.expand).not.toHaveBeenCalled();
    expect(panel.resize).not.toHaveBeenCalled();
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it.each([776, 1200])("opens the side preview when a %s px editor can retain its floor", async (width) => {
    const harness = await mountPreview(width);
    expect(panel.props!.children.props.title).toBe("Show the live report preview");
    await harness.clickExpand();
    expect(panel.expand).toHaveBeenCalledTimes(1);
    expect(panel.resize).toHaveBeenCalledExactlyOnceWith(30);
    expect(harness.vm.setActiveReportSection).not.toHaveBeenCalled();
    expect(harness.section.scrollIntoView).not.toHaveBeenCalled();
    expect(stored.get(PREVIEW_OPEN_KEY)).toBe("1");
    expect(storage.setItem).not.toHaveBeenCalledWith(PREVIEW_WIDTH_KEY, expect.anything());
  });

  it("uses the remembered preview width in the projected editor floor", async () => {
    const harness = await mountPreview(900, false, 45);
    await harness.clickExpand();
    expect(harness.vm.setActiveReportSection).toHaveBeenCalledWith("report");
    expect(panel.expand).not.toHaveBeenCalled();
    await harness.resizeEditor(1000);
    await harness.clickExpand();
    expect(panel.resize).toHaveBeenCalledExactlyOnceWith(45);
  });

  it("automatically folds a squeezed preview without persisting it closed", async () => {
    const harness = await mountPreview(EDITOR_MIN_PX - 1, true, 35);
    expect(observers.at(-1)!.observe).toHaveBeenCalledWith(harness.editor);
    await act(async () => { await vi.advanceTimersByTimeAsync(599); });
    expect(panel.collapse).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(panel.collapse).toHaveBeenCalledTimes(1);
    expect(panel.props!.children.type).toBe("button");
    await pointerUp();
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(stored.get(PREVIEW_OPEN_KEY)).toBe("1");
    expect(stored.get(PREVIEW_WIDTH_KEY)).toBe("35");
  });

  it("cancels a transient squeeze once the editor regains its floor", async () => {
    const harness = await mountPreview(EDITOR_MIN_PX - 1, true);
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    await harness.resizeEditor(EDITOR_MIN_PX);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(panel.collapse).not.toHaveBeenCalled();
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it("keeps automatic squeeze protection after a manual roomy expansion", async () => {
    const harness = await mountPreview(1200);
    await harness.clickExpand();
    storage.setItem.mockClear();
    await harness.resizeEditor(EDITOR_MIN_PX - 1);
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(panel.collapse).toHaveBeenCalledTimes(1);
    expect(storage.setItem).not.toHaveBeenCalled();
    await harness.clickExpand();
    expect(harness.vm.setActiveReportSection).toHaveBeenCalledWith("report");
    expect(panel.expand).toHaveBeenCalledTimes(1);
  });

  it("writes only changed expanded widths and remembers an explicit close", async () => {
    await mountPreview(900, true, 34);
    await pointerUp();
    panel.size = 34.4;
    await pointerUp();
    expect(storage.setItem).not.toHaveBeenCalled();
    panel.size = 38.2;
    await pointerUp();
    expect(storage.setItem).toHaveBeenCalledExactlyOnceWith(PREVIEW_WIDTH_KEY, "38");
    await pointerUp();
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    await act(async () => { panel.collapse(); });
    expect(storage.setItem).toHaveBeenLastCalledWith(PREVIEW_OPEN_KEY, "0");
    await pointerUp();
    expect(stored.get(PREVIEW_WIDTH_KEY)).toBe("38");
    expect(storage.setItem).toHaveBeenCalledTimes(2);
  });

  it("disconnects observation and cancels a pending fold on unmount", async () => {
    await mountPreview(500, true);
    const observer = observers.at(-1)!;
    await act(async () => { root.render(null); });
    expect(observer.disconnect).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(panel.collapse).not.toHaveBeenCalled();
  });
});

describe("accordion height and retained warning contract", () => {
  const ids: ReportSectionId[] = ["demography", "refDoctor", "region", "history", "technique", "findings", "impression", "recommendation", "report"];
  it.each(ids)("uses bounded height only for clinical/report sections: %s", (id) => {
    const primary = id === "findings" || id === "impression";
    const child = createElement("textarea", { defaultValue: "Retained clinical text" });
    const warning = createElement("strong", null, "Review the stale impression");
    const props = {
      id, index: ids.indexOf(id) + 1, label: id, accent: "emerald" as const,
      summary: "Clinical summary", status: "attention" as const, active: true,
      emphasis: primary ? "primary" as const : "default" as const,
      onActivate: vi.fn(), collapsedWarning: warning, children: child,
    };
    const active = ReportAccordionSection(props);
    const tokens = active.props.className.split(" ");
    expect(tokens).toContain("shrink-0");
    expect(tokens.includes("h-[min(66dvh,100cqh)]")).toBe(primary || id === "report");
    expect(tokens.some((token: string) => token.startsWith("min-h-["))).toBe(false);
    const body = active.props.children.at(-1);
    expect(body.props.className).toContain("min-h-0 flex-1");
    expect(body.props.className).toContain("overflow-y-auto");
    expect(body.props.children).toBe(child);
    const collapsed = ReportAccordionSection({ ...props, active: false });
    expect(collapsed.props.children.at(-1).props.children).toBe(child);
    expect(collapsed.props.children.at(-1).props.className).toBe("hidden");
    expect(collapsed.props.children[1].props.children).toBe(warning);
    expect(collapsed.props.className).not.toContain("h-[min(66dvh,100cqh)]");
  });
});
