/**
 * useReportComposer.intentProvenance.behavior.test.ts — the panel's refusal has to
 * see the same attribution the request carries.
 *
 * THE DEFECT UNDER GUARD
 *   `resolveComposeIntent` was taught that prose the workspace attributes only to a
 *   normal template is not content ("Nothing to compose — so far only the normal
 *   template has written in this report"), and the server-side rule passed its own
 *   request tests. The SCREEN still offered the draft: the `composeIntent` memo that
 *   feeds the panel's label and disables its button handed the resolver prose and
 *   observation rows but no `fieldProvenanceSummary` at all, and a missing map is the
 *   documented fail-open case. So a radiologist on a study the Complete-Normal format
 *   had filled by himself saw "Organise and polish your written findings" over a
 *   report he had not written a word of — exactly the button this rule exists to stop.
 *   Measured in the browser on a synthetic cervical MRI: 2,289 characters of template
 *   Findings, basis `findings_only`, button enabled.
 *
 * The prose is written through the store's own `setField`, not by hand, so the
 * attribution this asserts is the attribution the product produces.
 *
 * Harness: same convention as `useReportComposer.reopen.behavior.test.ts` — real
 * React root, real zustand store, real hook; only the composer API and the toaster
 * are mocked.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useReportComposer } from "./useReportComposer";
import { useWorkspace } from "@/lib/zai-workspace/store";
import { normalizeForDedupe } from "@/lib/reportFieldMerge";

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

vi.mock("@/lib/reportComposer/api", () => ({
  reportComposerApi: {
    latest: async () => ({ ok: true, job: null }),
    getJob: vi.fn(),
    enqueue: vi.fn(),
    cancel: vi.fn(),
    apply: vi.fn(),
    editChange: vi.fn(),
    acceptChange: vi.fn(),
    rejectChange: vi.fn(),
    acceptAll: vi.fn(),
    rejectAll: vi.fn(),
    discard: vi.fn(),
    regenerate: vi.fn(),
  },
  JobKind: undefined,
}));

const WORKLIST_ID = 91301;

/** Sentences in the shape `materializeFormatBaseline` writes for a normal cervical MRI. */
const TEMPLATE_FINDINGS = [
  "Normal cervical lordosis is maintained.",
  "C2-C3: No significant disc bulge or protrusion is seen.",
  "C3-C4: Neural foramina are patent bilaterally.",
].join("\n");
const TEMPLATE_IMPRESSION = "Normal MRI of the cervical spine.";
const MY_FINDING = "There is a C5-C6 disc herniation compressing the right C6 root.";

let root: Root;
let current: ReturnType<typeof useReportComposer>;

function Harness() {
  current = useReportComposer({
    worklistId: WORKLIST_ID,
    studyId: null,
    reportId: null,
    modality: "MR",
    aiMode: "AUTO",
  });
  return null;
}

function render() {
  act(() => root.render(createElement(Harness)));
}

/** Re-render so the memo sees the store writes that happened after the last render. */
function rerender() {
  act(() => root.render(createElement(Harness)));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("No network in hook tests")));
  const document = {
    nodeType: 9, activeElement: null, addEventListener() {}, removeEventListener() {},
  };
  const window = Object.assign(new EventTarget(), { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", window);
  root = createRoot({
    nodeType: 1, tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document, addEventListener() {}, removeEventListener() {},
  } as unknown as HTMLElement);
  act(() => {
    useWorkspace.setState({
      findingsText: "", impressionText: "", recommendationText: "",
      fieldProvenance: {}, appliedPathologyPatches: [], isFinalized: false,
    });
  });
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("useReportComposer one-action intent (prose attribution)", () => {
  it("refuses a report whose prose the normal template wrote, in the panel itself", () => {
    act(() => {
      const s = useWorkspace.getState();
      s.setField("findings", TEMPLATE_FINDINGS, "template");
      s.setField("impression", TEMPLATE_IMPRESSION, "system");
    });
    render();

    // The store really did attribute every sentence, or this test would be proving
    // the fail-open branch instead of the rule.
    const prov = useWorkspace.getState().fieldProvenance;
    expect(Object.keys(prov.findings ?? {}).length).toBe(3);
    expect(prov.findings?.[normalizeForDedupe(TEMPLATE_FINDINGS.split("\n")[1])]).toEqual(["template"]);

    expect(current.composeIntent?.basis).toBe("nothing_to_compose");
    expect(current.composeIntent?.action).toBe("refuse");
    expect(current.composeIntent?.templateProseOnly).toBe(true);
    expect(current.composeIntent?.hasNarrative).toBe(false);
  });

  it("offers the draft the moment one of those sentences is the radiologist's own", () => {
    act(() => {
      const s = useWorkspace.getState();
      s.setField("findings", TEMPLATE_FINDINGS, "template");
      s.setField("impression", TEMPLATE_IMPRESSION, "system");
    });
    render();
    expect(current.composeIntent?.action).toBe("refuse");

    // The way a real edit reaches the store: the editor sends the whole new text
    // with no source, and the store reconciles attribution sentence by sentence.
    act(() => {
      useWorkspace.getState().setField("findings", `${TEMPLATE_FINDINGS}\n${MY_FINDING}`);
    });
    rerender();

    const prov = useWorkspace.getState().fieldProvenance.findings ?? {};
    expect(prov[normalizeForDedupe(MY_FINDING)]).toEqual(["manual"]);
    expect(current.composeIntent?.basis).toBe("findings_only");
    expect(current.composeIntent?.action).toBe("organise_and_polish");
    expect(current.composeIntent?.templateProseOnly).toBe(false);
  });

  it("still composes prose that carries no attribution, because an old draft is not an empty one", () => {
    // The fail-open direction, and the reason the rule reads the map rather than
    // refusing on "everything I can see is template": a hydrated draft can arrive
    // with text and no provenance, and refusing that would silence the composer on
    // findings a radiologist may have typed on another workstation.
    act(() => {
      useWorkspace.setState({ findingsText: TEMPLATE_FINDINGS, fieldProvenance: {} });
    });
    render();

    expect(current.composeIntent?.basis).toBe("findings_only");
    expect(current.composeIntent?.action).toBe("organise_and_polish");
  });

  it("keeps a genuinely empty report refusing with the sentence that says so", () => {
    render();

    expect(current.composeIntent?.basis).toBe("nothing_to_compose");
    expect(current.composeIntent?.action).toBe("refuse");
    // No prose at all: the wording must not blame a template that never appeared.
    expect(current.composeIntent?.templateProseOnly).toBe(false);
  });
});
