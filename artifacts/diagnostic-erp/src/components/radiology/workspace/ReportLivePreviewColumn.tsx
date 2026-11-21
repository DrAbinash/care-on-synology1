import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { ResizablePanel } from "@/components/ui/resizable";
import type { ImperativePanelHandle } from "react-resizable-panels";
import { Eye } from "lucide-react";
import { ReportPreviewSurface } from "./ReportPreviewSurface";
import {
  MIN_PREVIEW_PANE_PCT,
  MAX_PREVIEW_PANE_PCT,
  PREVIEW_OPEN_KEY,
  PREVIEW_STRIP_PCT,
  PREVIEW_WIDTH_KEY,
  clampPreviewPaneWidthPct,
  editorHasRoomForPreview,
  projectedEditorWidthForPreview,
  readPreviewPrefs,
  writePreviewPref,
} from "@/lib/reportPreviewPrefs";
import type { RadiologyWorkspaceVm } from "./types";

const SETTLE_MS = 600;

export function ReportLivePreviewColumn({
  vm,
  editorColumnRef,
  editorGroupRef,
  toolsSizesRef,
}: {
  vm: RadiologyWorkspaceVm;
  editorColumnRef: RefObject<HTMLDivElement | null>;
  editorGroupRef: RefObject<HTMLDivElement | null>;
  toolsSizesRef: RefObject<{ horizontal: number }>;
}) {
  const [widthPct, setWidthPct] = useState(() => readPreviewPrefs().widthPct);
  const [collapsed, setCollapsed] = useState(() => !readPreviewPrefs().open);
  const [canExpand, setCanExpand] = useState(false);
  const panelRef = useRef<ImperativePanelHandle>(null);
  const autoFoldRef = useRef(false);

  const hasRoomToExpand = useCallback(() => {
    const groupWidth = editorGroupRef.current?.clientWidth ?? 0;
    if (groupWidth <= 0) return false;
    const currentPct = panelRef.current?.getSize() ?? PREVIEW_STRIP_PCT;
    return editorHasRoomForPreview(projectedEditorWidthForPreview(
      groupWidth, currentPct, widthPct,
      vm.rightCollapsed ? 3 : toolsSizesRef.current.horizontal,
    ));
  }, [editorGroupRef, toolsSizesRef, vm.rightCollapsed, widthPct]);

  useEffect(() => {
    const editor = editorColumnRef.current;
    if (!editor) return;
    let settle: number | undefined;
    const evaluate = () => {
      setCanExpand(hasRoomToExpand());
      if (collapsed || editorHasRoomForPreview(editor.clientWidth)) {
        if (settle !== undefined) window.clearTimeout(settle);
        settle = undefined;
        return;
      }
      if (settle !== undefined) return;
      settle = window.setTimeout(() => {
        settle = undefined;
        if (!editorHasRoomForPreview(editor.clientWidth)) {
          autoFoldRef.current = true;
          panelRef.current?.collapse();
        }
      }, SETTLE_MS);
    };
    evaluate();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(evaluate);
    observer.observe(editor);
    if (editorGroupRef.current) observer.observe(editorGroupRef.current);
    return () => {
      observer.disconnect();
      if (settle !== undefined) window.clearTimeout(settle);
    };
  }, [editorColumnRef, editorGroupRef, collapsed, hasRoomToExpand]);

  const expand = () => {
    // A narrow screen has a full-width preview below Recommendation, not a dead toggle.
    if (!hasRoomToExpand()) {
      vm.setActiveReportSection("report");
      requestAnimationFrame(() => {
        editorColumnRef.current?.querySelector('[data-testid="report-section-report"]')
          ?.scrollIntoView({ block: "start" });
      });
      return;
    }
    autoFoldRef.current = false;
    panelRef.current?.expand();
    requestAnimationFrame(() => panelRef.current?.resize(widthPct));
  };

  const persistWidth = useCallback(() => {
    if (collapsed) return;
    const next = panelRef.current?.getSize();
    if (typeof next !== "number" || !Number.isFinite(next)) return;
    const rounded = clampPreviewPaneWidthPct(next);
    if (rounded === widthPct) return;
    setWidthPct(rounded);
    writePreviewPref(PREVIEW_WIDTH_KEY, String(rounded));
  }, [collapsed, widthPct]);

  useEffect(() => {
    window.addEventListener("pointerup", persistWidth);
    return () => window.removeEventListener("pointerup", persistWidth);
  }, [persistWidth]);

  return (
    <ResizablePanel
      id="workspace-live-preview"
      defaultSize={collapsed ? PREVIEW_STRIP_PCT : widthPct}
      minSize={MIN_PREVIEW_PANE_PCT}
      maxSize={MAX_PREVIEW_PANE_PCT}
      collapsible
      collapsedSize={PREVIEW_STRIP_PCT}
      onCollapse={() => {
        setCollapsed(true);
        if (autoFoldRef.current) return;
        writePreviewPref(PREVIEW_OPEN_KEY, "0");
      }}
      onExpand={() => {
        autoFoldRef.current = false;
        setCollapsed(false);
        writePreviewPref(PREVIEW_OPEN_KEY, "1");
      }}
      ref={panelRef}
    >
      {collapsed ? (
        <button
          type="button"
          className="flex h-full w-full flex-col items-center justify-center gap-2 py-3 text-emerald-600 hover:bg-emerald-50 transition-colors"
          onClick={expand}
          title={canExpand ? "Show the live report preview" : "Show full-width preview below Recommendation"}
          data-testid="live-preview-expand"
        >
          <Eye className="h-4 w-4" />
          <span
            className="text-[9px] font-semibold tracking-wider uppercase text-emerald-700"
            style={{ writingMode: "vertical-rl" }}
          >
            {canExpand ? "Live preview" : "Preview below"}
          </span>
        </button>
      ) : (
        <div className="h-full min-h-0 flex flex-col" data-testid="live-preview-column">
          <ReportPreviewSurface vm={vm} onCollapseColumn={() => panelRef.current?.collapse()} />
        </div>
      )}
    </ResizablePanel>
  );
}
