import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { QueryObserverOptions } from "@tanstack/react-query";
import type { FrozenKeyImage } from "./FrozenKeyImagesRail";

const mocks = vi.hoisted(() => ({ get: vi.fn(), finalize: vi.fn(), query: vi.fn() }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (value: unknown) => [typeof value === "function" ? value() : value, vi.fn()],
  useRef: (current: unknown) => ({ current }),
  useMemo: (factory: () => unknown) => factory(),
  useCallback: (callback: unknown) => callback,
  useEffect: vi.fn(),
}));
vi.mock("@tanstack/react-query", async (original) => ({
  ...await original<typeof import("@tanstack/react-query")>(),
  useQuery: mocks.query,
}));
vi.mock("@/lib/fetchApi", () => ({ api: { get: mocks.get } }));
vi.mock("@/lib/radiologyReportPrintLiveMerge", () => ({ finalizePrintPreviewHtml: mocks.finalize }));
import ReportExportPanel, {
  FormatSizePicker,
  type ReportExportPanelProps,
} from "./ReportExportPanel";

const image = (id: number): FrozenKeyImage => ({
  id, draftId: 77, caption: `Frame ${id}`, captionManual: true,
  imageUrl: `/synthetic/${id}.png`, thumbnailUrl: null, includeInReport: true, sourceType: "ohif",
  sortOrder: id, observationId: null, sopInstanceUid: "1.2.3", frameNumber: id,
  seriesDescription: null, modality: "MR", viewer: "ohif", capturedAt: null,
});
const noop = () => {};
const props = (): ReportExportPanelProps => ({
  draftId: 77, previewHtml: "<p>Loading</p>", reportLayout: "care-premium",
  onLayoutChange: noop, headingCase: "all_caps", onHeadingCaseChange: noop,
  impressionStyle: "numbered", onImpressionStyleChange: noop,
  onExportWord: noop, onExportPdf: noop, frozenKeyImages: [image(1), image(2)],
});
function iframeHtml(node: unknown): string | undefined {
  if (Array.isArray(node)) return node.map(iframeHtml).find(v => v !== undefined);
  if (!node || typeof node !== "object") return undefined;
  const el = node as { type?: string; props?: { srcDoc?: string; children?: unknown } };
  return el.type === "iframe" ? el.props?.srcDoc : iframeHtml(el.props?.children);
}

beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); });

// The panel now mounts two queries: the preview HTML and, beside the Font
// picker, the server's page count. `useQuery` is mocked wholesale here, so the
// mock has to pick the preview's options by key — taking the last call handed
// the observer the page-count query and the iframe never filled.
const PREVIEW_QUERY_KEY = "report-export-server-preview";
const isPreviewQuery = (query: { queryKey?: readonly unknown[] }) =>
  query.queryKey?.[0] === PREVIEW_QUERY_KEY;
const OTHER_QUERY_RESULT = { data: undefined, isFetching: false, error: null, refetch: noop };

describe("premium preview image changes", () => {
  it("refreshes the mounted query and iframe for caption, addition, inclusion, order and deletion", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let options: QueryObserverOptions<string>;
    let observer: QueryObserver<string> | undefined;
    let current = props();
    mocks.query.mockImplementation((next) => {
      if (!isPreviewQuery(next)) return OTHER_QUERY_RESULT;
      options = next;
      return observer?.getCurrentResult() ?? { data: undefined, isFetching: false, refetch: noop };
    });
    mocks.get.mockImplementation(async () => `<p>${current.frozenKeyImages!.filter(i => i.includeInReport).map(i => i.caption).join(" | ")}</p>`);
    mocks.finalize.mockImplementation(async (html: string) => html);
    ReportExportPanel(current);
    observer = new QueryObserver(client, options!);
    const unsubscribe = observer.subscribe(noop);
    try {
      await vi.waitFor(() => expect(observer!.getCurrentResult().data).toBe("<p>Frame 1 | Frame 2</p>"));
      expect(iframeHtml(ReportExportPanel(current))).toBe("<p>Frame 1 | Frame 2</p>");
      const change = async (items: FrozenKeyImage[], expected: string) => {
        const before = mocks.get.mock.calls.length;
        current = { ...current, frozenKeyImages: items };
        ReportExportPanel(current);
        observer!.setOptions(options!);
        await vi.waitFor(() => expect(mocks.get.mock.calls.length).toBeGreaterThan(before));
        await vi.waitFor(() => expect(observer!.getCurrentResult().data).toBe(`<p>${expected}</p>`));
        expect(iframeHtml(ReportExportPanel(current))).toBe(`<p>${expected}</p>`);
      };
      await change([{ ...image(1), caption: "Corrected" }, image(2)], "Corrected | Frame 2");
      await change([...current.frozenKeyImages!, image(3)], "Corrected | Frame 2 | Frame 3");
      await change(current.frozenKeyImages!.map(i => i.id === 1 ? { ...i, includeInReport: false } : i), "Frame 2 | Frame 3");
      expect(mocks.finalize.mock.lastCall?.[1].frozenKeyImageIdentities).toEqual([
        { sopInstanceUid: "1.2.3", frameNumber: 2 }, { sopInstanceUid: "1.2.3", frameNumber: 3 },
      ]);
      await change(current.frozenKeyImages!.map(i => ({ ...i, includeInReport: true, caption: `${i.caption} included` })), "Corrected included | Frame 2 included | Frame 3 included");
      await change([...current.frozenKeyImages!].reverse().map((i, sortOrder) => ({ ...i, sortOrder })), "Frame 3 included | Frame 2 included | Corrected included");
      await change(current.frozenKeyImages!.filter(i => i.id !== 2), "Frame 3 included | Corrected included");
    } finally {
      unsubscribe(); client.clear();
    }
  });

  it("keys live picker captions but ignores mutable frozen rows for signed artifacts", () => {
    let options: QueryObserverOptions<string>;
    mocks.query.mockImplementation((next) => {
      if (!isPreviewQuery(next)) return OTHER_QUERY_RESULT;
      options = next;
      return { data: "", isFetching: false, refetch: noop };
    });
    const current = { ...props(), linkedReportId: 99 };
    ReportExportPanel(current);
    const signedKey = options!.queryKey;
    ReportExportPanel({ ...current, frozenKeyImages: [] });
    expect(options!.queryKey).toEqual(signedKey);
    const ref = { id: "r1", sopInstanceUid: "1.2.3", frameNumber: 1, caption: "Original" };
    ReportExportPanel({ ...props(), imageRefs: [ref as any] });
    const originalKey = options!.queryKey;
    ReportExportPanel({ ...props(), imageRefs: [{ ...ref, caption: "Corrected" } as any] });
    expect(options!.queryKey).not.toEqual(originalKey);
  });
});

describe("the page-count query beside Font", () => {
  it("rides the preview's own identity, stays shut with the drawer, and never retries", () => {
    const byKey: Record<string, QueryObserverOptions<unknown>> = {};
    mocks.query.mockImplementation((next) => {
      byKey[String(next.queryKey[0])] = next;
      return { data: undefined, isFetching: false, error: null, refetch: noop };
    });
    ReportExportPanel(props());
    const preview = byKey["report-export-server-preview"];
    const count = byKey["report-export-page-count"];
    expect(preview, "the preview query stopped mounting").toBeTruthy();
    expect(count, "the panel no longer asks for a page count").toBeTruthy();
    // The count is an answer about the page on the screen, so it must go stale on
    // exactly the preview's terms — its URL plus every debounce/image member.
    expect(String(count!.queryKey[1])).toContain("pageCount=1");
    expect(count!.queryKey.slice(2)).toEqual(preview!.queryKey.slice(2));
    // Each answer costs the server a Chromium render beside the clinic's PACS, so
    // a shut drawer asks nothing and a refusal is reported, not replayed.
    expect(count!.enabled).toBe(false);
    expect(count!.retry).toBe(0);
  });
});

describe("the Word paper switch in the export strip", () => {
  type ElementNode = {
    type?: unknown;
    props?: { "data-testid"?: string; title?: string; children?: unknown; onClick?: () => void };
  };
  function byTestId(node: unknown, id: string): ElementNode | undefined {
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = byTestId(child, id);
        if (found) return found;
      }
      return undefined;
    }
    if (!node || typeof node !== "object") return undefined;
    const el = node as ElementNode;
    if (el.props?.["data-testid"] === id) return el;
    return byTestId(el.props?.children, id);
  }
  function storeWith(initial: Record<string, string> = {}) {
    const store = new Map(Object.entries(initial));
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
        setItem: (key: string, value: string) => void store.set(key, value),
      },
    });
    return store;
  }

  it("shows the pad when this browser has not chosen, and says so on the Word button", () => {
    storeWith();
    const tree = ReportExportPanel(props());
    const toggle = byTestId(tree, "toggle-word-paper");
    expect(toggle, "the export strip carries no Word paper switch").toBeTruthy();
    expect(toggle!.props!.title).toMatch(/pre-printed pad/);
    // The label on the button he clicks must name the sheet, or the switch is a
    // setting he cannot see the effect of.
    expect(byTestId(tree, "export-word")!.props!.title).toMatch(/letter-pad/);
  });

  it("shows plain paper when the stored choice says so", () => {
    storeWith({ "care-report-word-paper": "blank" });
    const tree = ReportExportPanel(props());
    expect(byTestId(tree, "toggle-word-paper")!.props!.title).toMatch(/plain paper/);
    expect(byTestId(tree, "export-word")!.props!.title).toMatch(/plain paper/);
  });

  it("persists the choice it just showed, so the export door reads the same value", () => {
    // The door does not take this from React state — it re-reads the store at the
    // click — so the write is the whole contract between the two.
    const store = storeWith();
    const toggle = byTestId(ReportExportPanel(props()), "toggle-word-paper")!;
    toggle.props!.onClick!();
    expect(store.get("care-report-word-paper")).toBe("blank");
  });
});

describe("the one size pathway — the size picker in the preview toolbar", () => {
  type Node = { type?: unknown; props?: Record<string, any> };
  function selectOf(tree: unknown): Node | undefined {
    if (Array.isArray(tree)) {
      for (const child of tree) {
        const found = selectOf(child);
        if (found) return found;
      }
      return undefined;
    }
    if (!tree || typeof tree !== "object") return undefined;
    const el = tree as Node;
    if (el.type === "select") return el;
    return selectOf(el.props?.children);
  }
  const optionsOf = (select: Node) =>
    (Array.isArray(select.props!.children) ? select.props!.children : []).map((o: Node) => ({
      value: o.props!.value as string,
      label: o.props!.children as string,
      title: o.props!.title as string,
    }));

  it("carries this report's step into the picker and writes it back through the pathway", () => {
    // The row these controls live in is the Layout drawer, which opens closed, so
    // the seam is proven with the drawer forced open in
    // `reportExportPanel.sizePathway.test.ts`. What is asserted HERE is the control
    // itself: it renders, it shows the step it was given, it offers the whole
    // range, and a choice leaves as a number.
    const chosen: number[] = [];
    const tree = FormatSizePicker({
      label: "Font", hint: "h", steps: -2, locked: false,
      onChoose: (value) => chosen.push(value), testId: "report-print-format-font",
    });
    const select = selectOf(tree)!;
    expect(select, "the size control renders no select").toBeTruthy();
    expect(select.props!.value).toBe("-2");
    expect(select.props!.disabled).toBe(false);
    expect(optionsOf(select).map((o) => o.value)).toEqual(["-4", "-3", "-2", "-1", "0", "1", "2", "3", "4"]);
    expect(optionsOf(select).find((o) => o.value === "0")!.label).toBe("Settings");
    select.props!.onChange({ target: { value: "3" } });
    expect(chosen).toEqual([3]);
  });

  it("is closed on a signed report: the size that was signed is the size that prints", () => {
    const onChoose = vi.fn();
    const select = selectOf(FormatSizePicker({
      label: "Font", hint: "h", steps: 1, locked: true, onChoose, testId: "report-print-format-font",
    }))!;
    expect(select.props!.disabled).toBe(true);
    expect(select.props!.value).toBe("1");
  });
});
