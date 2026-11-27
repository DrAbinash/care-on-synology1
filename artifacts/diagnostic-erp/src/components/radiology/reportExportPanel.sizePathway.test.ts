/**
 * The size row lives inside the Layout drawer, which opens CLOSED — so a render that
 * leaves `useState` alone never reaches it, and a source grep would be the only
 * "proof" the wiring exists. This file forces the drawer open on the first state call
 * and asserts the seam for real: the picker is handed this report's step, a choice
 * leaves through the pathway's absolute write, the gap axis stays on the ± write, and
 * no second size control is in the row any more.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  finalize: vi.fn(),
  query: vi.fn(),
  useStateCalls: 0,
}));

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (value: unknown) => {
    mocks.useStateCalls += 1;
    if (mocks.useStateCalls === 1) return [true, vi.fn()];
    return [typeof value === "function" ? (value as () => unknown)() : value, vi.fn()];
  },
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
import ReportExportPanel, { type ReportExportPanelProps } from "./ReportExportPanel";

const noop = () => {};
type Node = { type?: unknown; props?: Record<string, any> };

/** The picker and the stepper are child components, so the panel's tree carries
 *  THEIR elements (`{ type: FormatSizePicker, props: { testId, … } }`) rather than
 *  the markup inside them. Matching the id they were given finds the seam. */
function byControlTestId(node: unknown, id: string): Node | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = byControlTestId(child, id);
      if (found) return found;
    }
    return undefined;
  }
  if (!node || typeof node !== "object") return undefined;
  const el = node as Node;
  if (el.props?.testId === id) return el;
  return byControlTestId(el.props?.children, id);
}

function panelProps(over: Partial<ReportExportPanelProps> = {}): ReportExportPanelProps {
  return {
    draftId: 77,
    previewHtml: "<p>Synthetic preview</p>",
    reportLayout: "care-premium",
    onLayoutChange: noop,
    headingCase: "all_caps",
    onHeadingCaseChange: noop,
    impressionStyle: "numbered",
    onImpressionStyleChange: noop,
    onExportWord: noop,
    onExportPdf: noop,
    ...over,
  } as ReportExportPanelProps;
}

beforeEach(() => {
  // This build compiles JSX to `React.createElement` against the global, which is
  // what the neighbouring panel test stubs the same way.
  vi.stubGlobal("React", React);
  mocks.useStateCalls = 0;
  mocks.get.mockResolvedValue("<p>Synthetic preview</p>");
  mocks.finalize.mockImplementation(async (html: string) => html);
  mocks.query.mockReturnValue({ data: undefined, isFetching: false, refetch: noop });
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("one size pathway — the drawer's size row", () => {
  it("hands the picker this report's step and writes the choice as an absolute step", () => {
    const set = vi.fn();
    const step = vi.fn();
    const tree = ReportExportPanel(panelProps({
      printFormat: { fontSizeSteps: -1, spacingSteps: 2 },
      onPrintFormatSet: set,
      onPrintFormatStep: step,
    }));
    const picker = byControlTestId(tree, "report-print-format-font");
    expect(picker, "the size row renders no font picker").toBeTruthy();
    expect(picker!.props!.steps).toBe(-1);
    expect(picker!.props!.locked).toBe(false);
    expect(picker!.props!.onStep, "the font axis is a stepper again").toBeUndefined();
    picker!.props!.onChoose(2);
    expect(set).toHaveBeenCalledWith("fontSize", 2);
  });

  it("keeps the gap axis on ± and on the same stored field", () => {
    const step = vi.fn();
    const tree = ReportExportPanel(panelProps({
      printFormat: { fontSizeSteps: 0, spacingSteps: 2 },
      onPrintFormatStep: step,
    }));
    const spacing = byControlTestId(tree, "report-print-format-spacing")!;
    expect(spacing, "the size row lost its spacing control").toBeTruthy();
    expect(spacing.props!.steps).toBe(2);
    spacing.props!.onStep(-1);
    expect(step).toHaveBeenCalledWith("spacing", -1);
  });

  it("offers no second per-report size control", () => {
    // The Spaced/Compact chip used to sit in this row. It wrote a `sectionSpacing`
    // state that only the client fallback preview obeyed — never sent to a print
    // door, never persisted — while the Spacing stepper already owned that job on
    // all four. Two controls for one axis is the defect; this pins it stays closed.
    const tree = ReportExportPanel(panelProps({ printFormat: { fontSizeSteps: 0, spacingSteps: 0 } }));
    const json = JSON.stringify(tree, (_k, v) => (typeof v === "function" ? "fn" : v));
    expect(json).not.toContain("sectionSpacing");
    expect(json).not.toContain('"spaced"');
    expect(json).not.toContain('"compact"');
    expect(json).toContain("report-print-format-font");
  });

  it("stops offering the choice once the report is signed", () => {
    // The picker's own locked state — disabled control, and the caption that says
    // why — is proven in `ReportExportPanel.test.ts`; what matters HERE is that the
    // row hands the signature flag down instead of leaving the size editable.
    const set = vi.fn();
    const tree = ReportExportPanel(panelProps({
      linkedReportId: 99,
      linkedReportSigned: true,
      printFormatLocked: true,
      printFormat: { fontSizeSteps: 2, spacingSteps: 0 },
      onPrintFormatSet: set,
    }));
    const picker = byControlTestId(tree, "report-print-format-font")!;
    expect(picker.props!.locked).toBe(true);
    expect(picker.props!.steps).toBe(2);
    expect(byControlTestId(tree, "report-print-format-spacing")!.props!.locked).toBe(true);
  });
});
