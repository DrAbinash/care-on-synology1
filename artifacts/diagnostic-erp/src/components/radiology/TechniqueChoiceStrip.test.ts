import * as React from "react";
import { act, createElement, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import TechniqueChoiceStrip from "./TechniqueChoiceStrip";
import type { QuickProtocol } from "./QuickFindingsPanel";

const mocks = vi.hoisted(() => ({ patch: vi.fn(), post: vi.fn(), toast: vi.fn() }));
vi.mock("@/lib/fetchApi", () => ({
  api: { patch: mocks.patch, post: mocks.post },
  isHttpError: (error: unknown) => error instanceof Error && "status" in error,
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: mocks.toast }) }));

const original: QuickProtocol = {
  id: 91001, studyTabId: 701, studyType: "Synthetic Region", name: "Synthetic technique",
  techniqueText: "Catalogue technique.", modality: "MR",
  checklistJson: '[{"key":"synthetic-check","required":true}]',
  normalText: "Synthetic baseline.", recommendationText: "Synthetic recommendation.",
  requiredMeasurements: '["synthetic-measurement"]', isGoldStandard: true,
  isDefault: true, isActive: true, sortOrder: 17,
};

type Props = ComponentProps<typeof TechniqueChoiceStrip>;
// Run real React hooks/effects and query context, but retain the returned element
// tree instead of mounting DOM controls. No browser, network or added dependency.
type Element = { props: Record<string, any> };
let root: Root;
let client: QueryClient;
let props: Props;
let tree: ReactNode;
let invalidate: ReturnType<typeof vi.spyOn>;
function Harness() { tree = TechniqueChoiceStrip(props); return null; }
function render(next: Partial<Props> = {}) {
  props = { ...props, ...next };
  act(() => root.render(createElement(QueryClientProvider, { client }, createElement(Harness))));
}
function find(testId: string, node: ReactNode = tree): Element | undefined {
  if (Array.isArray(node)) return node.map((child) => find(testId, child ?? null)).find(Boolean);
  if (!React.isValidElement(node)) return undefined;
  const element = node as unknown as Element;
  return element.props["data-testid"] === testId ? element : find(testId, element.props.children ?? null);
}
function click(testId: string) {
  const element = find(testId);
  expect(element, testId).toBeDefined();
  act(() => element!.props.onClick());
}
function change(testId: string, value: string) {
  act(() => find(testId)!.props.onChange({ target: { value } }));
}
function deferred<T = QuickProtocol>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const saveSuccess = async (request: ReturnType<typeof deferred<QuickProtocol>>, row = original) => {
  await act(async () => { request.resolve(row); await request.promise; });
};

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("No network in synthetic tests")));
  const document = { nodeType: 9, activeElement: null, addEventListener() {}, removeEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { document, HTMLIFrameElement: class {} }));
  root = createRoot({
    nodeType: 1, tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document, addEventListener() {}, removeEventListener() {},
  } as unknown as HTMLElement);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  invalidate = vi.spyOn(client, "invalidateQueries").mockResolvedValue(undefined);
  props = {
    protocols: [structuredClone(original)], studyTabs: [{ id: 701, name: "Synthetic Region" }],
    selectedStudyTabId: 701, selectedStudyTabName: "Synthetic Region", activeProtocolId: original.id,
    activeStudyId: "synthetic-study-A", currentTechniqueText: "Report-local technique.",
    onApplyTechnique: vi.fn(), onSelectProtocol: vi.fn(), onLoadCurrentDefault: vi.fn(),
    isOwner: true, disabled: false,
  };
  render();
});
afterEach(() => {
  act(() => root.unmount());
  client.clear();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("Technique editor destinations", () => {
  it("opens the catalogue original; report seeding is explicit and report-only apply has no API effects", () => {
    click("technique-edit");
    expect(find("technique-editor-text")!.props.value).toBe(original.techniqueText);
    click("technique-use-report-text");
    expect(find("technique-editor-text")!.props.value).toBe(props.currentTechniqueText);
    change("technique-editor-text", "Edited report-only technique.");
    click("technique-editor-apply");
    expect(props.onApplyTechnique).toHaveBeenCalledExactlyOnceWith("Edited report-only technique.");
    expect(props.onSelectProtocol).not.toHaveBeenCalled();
    expect(mocks.patch).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(props.protocols[0]).toEqual(original);
  });

  it("seeds report text from the live reader, not the debounced shell mirror", () => {
    render({ readCurrentTechniqueText: () => "Typed one keystroke ago." });
    click("technique-edit");
    click("technique-use-report-text");
    expect(find("technique-editor-text")!.props.value).toBe("Typed one keystroke ago.");
  });

  it("updates with all metadata intact, waits for success/invalidation, and never applies a protocol", async () => {
    const request = deferred();
    const refresh = deferred<void>();
    mocks.patch.mockReturnValue(request.promise);
    invalidate.mockReturnValue(refresh.promise);
    click("technique-edit");
    change("technique-editor-text", "New library technique.");
    click("technique-editor-save");
    const { id: _id, ...metadata } = original;
    expect(mocks.patch).toHaveBeenCalledExactlyOnceWith(`/api/radiology/quick-select/protocols/${original.id}`, {
      ...metadata, techniqueText: "New library technique.",
    });
    expect(invalidate).not.toHaveBeenCalled();
    expect(find("technique-editor")).toBeDefined();
    expect(find("technique-editor")!.props["aria-busy"]).toBe(true);
    await saveSuccess(request);
    expect(invalidate).toHaveBeenCalledExactlyOnceWith({ queryKey: ["radiology-quick-select"] });
    expect(find("technique-editor")).toBeDefined();
    await act(async () => { refresh.resolve(); await refresh.promise; });
    expect(find("technique-editor")).toBeUndefined();
    expect(props.onApplyTechnique).not.toHaveBeenCalled();
    expect(props.onSelectProtocol).not.toHaveBeenCalled();
    expect(props.protocols[0]).toEqual(original);
  });

  it("creates a fresh non-default copy, retaining metadata and explicit current report text", async () => {
    const request = deferred();
    mocks.post.mockReturnValue(request.promise);
    click("technique-edit");
    click("technique-use-report-text");
    change("technique-editor-name", "Synthetic copy");
    click("technique-editor-save-new");
    const { id: _id, ...metadata } = original;
    expect(mocks.post).toHaveBeenCalledExactlyOnceWith("/api/radiology/quick-select/protocols", {
      ...metadata, name: "Synthetic copy", techniqueText: props.currentTechniqueText, isDefault: false,
    });
    expect(mocks.post.mock.calls[0][1]).not.toHaveProperty("id");
    await saveSuccess(request, { ...original, id: 91002, isDefault: false });
    expect(mocks.patch).not.toHaveBeenCalled();
    expect(props.onApplyTechnique).not.toHaveBeenCalled();
    expect(props.onSelectProtocol).not.toHaveBeenCalled();
  });

  it("can add the first technique without silently creating a default", async () => {
    render({ protocols: [], activeProtocolId: null });
    const request = deferred();
    mocks.post.mockReturnValue(request.promise);
    click("technique-add");
    expect(find("technique-editor-save")).toBeUndefined();
    expect(find("technique-editor-save-new")!.props.disabled).toBe(true);
    change("technique-editor-name", "First technique");
    click("technique-use-report-text");
    click("technique-editor-save-new");
    expect(mocks.post.mock.calls[0][1]).toMatchObject({ isDefault: false, studyTabId: 701 });
    await saveSuccess(request);
  });

  it("offers report-only editing to writers but no library save controls", () => {
    render({ isOwner: false });
    click("technique-edit");
    expect(find("technique-editor-save")).toBeUndefined();
    expect(find("technique-editor-save-new")).toBeUndefined();
    expect(find("technique-add")).toBeUndefined();
    change("technique-editor-text", "Writer technique.");
    click("technique-editor-apply");
    expect(props.onApplyTechnique).toHaveBeenCalledExactlyOnceWith("Writer technique.");
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.patch).not.toHaveBeenCalled();
  });

  it("guards retained save handlers after administrator permissions are removed", () => {
    click("technique-edit");
    const staleSave = find("technique-editor-save")!.props.onClick;
    render({ isOwner: false });
    act(staleSave);
    expect(mocks.patch).not.toHaveBeenCalled();
  });

  it("does not silently re-seed an open draft when report or catalogue text changes", () => {
    click("technique-edit");
    change("technique-editor-text", "Keep this local editor draft.");
    render({
      currentTechniqueText: "New report text.",
      protocols: [{ ...original, techniqueText: "Refetched catalogue text." }],
    });
    expect(find("technique-editor-text")!.props.value).toBe("Keep this local editor draft.");
    click("technique-use-report-text");
    expect(find("technique-editor-text")!.props.value).toBe("New report text.");
  });
});

describe("Technique pending, failure and scope boundaries", () => {
  it("blocks duplicate saves, editing, apply, selectors and close while pending", async () => {
    const request = deferred();
    mocks.patch.mockReturnValue(request.promise);
    click("technique-edit");
    const oldTree = tree;
    const staleSave = find("technique-editor-save")!.props.onClick;
    act(() => { staleSave(); staleSave(); });
    for (const id of ["technique-edit", "technique-add", "technique-choice-select", "technique-editor-name", "technique-editor-text", "technique-use-report-text", "technique-editor-apply", "technique-editor-save", "technique-editor-save-new"]) {
      expect(find(id)!.props.disabled, id).toBe(true);
    }
    // Invoke pre-render event handlers directly to exercise the synchronous ref
    // guard, rather than relying only on disabled browser controls.
    act(() => {
      find("technique-editor-text", oldTree)!.props.onChange({ target: { value: "Must not replace pending draft" } });
      find("technique-editor-apply", oldTree)!.props.onClick();
      find("technique-edit", oldTree)!.props.onClick();
      find("technique-editor-save-new", oldTree)!.props.onClick();
    });
    const children = find("technique-editor", oldTree)!.props.children;
    const close = children[0].props.children[1];
    act(() => close.props.onClick());
    expect(find("technique-editor-text")!.props.value).toBe(original.techniqueText);
    expect(mocks.patch).toHaveBeenCalledTimes(1);
    expect(mocks.post).not.toHaveBeenCalled();
    expect(props.onApplyTechnique).not.toHaveBeenCalled();
    await saveSuccess(request);
  });

  it.each([403, 500])("retains edits and shows a visible error on HTTP %s, then allows retry", async (status) => {
    const request = deferred();
    mocks.patch.mockReturnValue(request.promise);
    click("technique-edit");
    change("technique-editor-text", "Retain this draft.");
    click("technique-editor-save");
    await act(async () => { request.reject(Object.assign(new Error("Synthetic save refusal"), { status })); });
    expect(find("technique-save-error")!.props.role).toBe("alert");
    expect(find("technique-editor-text")!.props.value).toBe("Retain this draft.");
    expect(find("technique-editor-save")!.props.disabled).toBe(false);
    expect(invalidate).not.toHaveBeenCalled();
    expect(props.onApplyTechnique).not.toHaveBeenCalled();
    const retry = deferred();
    mocks.patch.mockReturnValue(retry.promise);
    click("technique-editor-save");
    await saveSuccess(retry);
    expect(mocks.patch).toHaveBeenCalledTimes(2);
  });

  it("keeps scoped duplicate handling and makes a variant without losing metadata", async () => {
    const request = deferred();
    mocks.post.mockReturnValue(request.promise);
    click("technique-edit");
    change("technique-editor-text", "Variant text.");
    click("technique-editor-save-new");
    await act(async () => {
      request.reject(Object.assign(new Error("Duplicate"), {
        status: 409, details: { code: "DUPLICATE_PROTOCOL_NAME", existingId: original.id },
      }));
    });
    expect(find("technique-duplicate-error")).toBeDefined();
    expect(find("technique-editor-text")!.props.value).toBe("Variant text.");
    click("technique-duplicate-edit");
    expect(find("technique-editor-text")!.props.value).toBe(original.techniqueText);
    const second = deferred();
    mocks.post.mockReturnValue(second.promise);
    click("technique-editor-save-new");
    await act(async () => {
      second.reject(Object.assign(new Error("Duplicate"), {
        status: 409, details: { code: "DUPLICATE_PROTOCOL_NAME", existingId: original.id },
      }));
    });
    click("technique-duplicate-variant");
    expect(find("technique-editor-name")!.props.value).toBe(`${original.name} (variant)`);
    expect(find("technique-editor-save")).toBeUndefined();
    const third = deferred();
    mocks.post.mockReturnValue(third.promise);
    click("technique-editor-save-new");
    expect(mocks.post.mock.lastCall?.[1]).toMatchObject({
      checklistJson: original.checklistJson, normalText: original.normalText,
      isGoldStandard: original.isGoldStandard, isDefault: false,
    });
    await saveSuccess(third);
  });

  it.each([
    { activeStudyId: "synthetic-study-B" },
    { selectedStudyTabId: 702, selectedStudyTabName: "Other synthetic region" },
    { disabled: true },
  ])("invalidates retained editor handlers after scope/lock change: %j", (next) => {
    click("technique-edit");
    const apply = find("technique-editor-apply")!.props.onClick;
    const save = find("technique-editor-save")!.props.onClick;
    render(next);
    expect(find("technique-editor")).toBeUndefined();
    act(() => { apply(); save(); });
    expect(props.onApplyTechnique).not.toHaveBeenCalled();
    expect(mocks.patch).not.toHaveBeenCalled();
    // Returning to the old study/region must not revive the stale editor.
    render({ activeStudyId: "synthetic-study-A", selectedStudyTabId: 701, selectedStudyTabName: "Synthetic Region", disabled: false });
    act(() => { apply(); save(); });
    expect(find("technique-editor")).toBeUndefined();
    expect(props.onApplyTechnique).not.toHaveBeenCalled();
    expect(mocks.patch).not.toHaveBeenCalled();
  });

  it("does not apply or surface an old completion after switching studies while saving", async () => {
    const request = deferred();
    mocks.patch.mockReturnValue(request.promise);
    click("technique-edit");
    click("technique-editor-save");
    render({ activeStudyId: "synthetic-study-B" });
    expect(find("technique-editor")).toBeUndefined();
    expect(find("technique-edit")!.props.disabled).toBe(true);
    await saveSuccess(request);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(props.onApplyTechnique).not.toHaveBeenCalled();
    expect(props.onSelectProtocol).not.toHaveBeenCalled();
    expect(mocks.toast).not.toHaveBeenCalled();
    click("technique-edit");
    expect(find("technique-editor-text")!.props.value).toBe(original.techniqueText);
  });

  it("does not present a catalogue refresh failure as a failed library write", async () => {
    const request = deferred();
    mocks.post.mockReturnValue(request.promise);
    invalidate.mockRejectedValueOnce(new Error("Synthetic refresh failure"));
    click("technique-edit");
    change("technique-editor-name", "Synthetic saved copy");
    click("technique-editor-save-new");
    await saveSuccess(request);
    expect(find("technique-editor")).toBeUndefined();
    expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Technique saved for reuse" }));
    expect(mocks.post).toHaveBeenCalledTimes(1);
    expect(props.onApplyTechnique).not.toHaveBeenCalled();
  });

  it("ignores late errors after switching regions and guards callbacks after unmount", async () => {
    const request = deferred();
    mocks.patch.mockReturnValue(request.promise);
    click("technique-edit");
    click("technique-editor-save");
    render({ selectedStudyTabId: 702, selectedStudyTabName: "Other synthetic region" });
    await act(async () => { request.reject(new Error("Old save failed")); });
    expect(find("technique-save-error")).toBeUndefined();
    click("technique-edit");
    const apply = find("technique-editor-apply")!.props.onClick;
    act(() => root.render(null));
    act(apply);
    expect(props.onApplyTechnique).not.toHaveBeenCalled();
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("invalidates a successful in-flight library save after unmount without applying it", async () => {
    const request = deferred();
    mocks.patch.mockReturnValue(request.promise);
    click("technique-edit");
    click("technique-editor-save");
    act(() => root.render(null));
    await saveSuccess(request);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(props.onSelectProtocol).not.toHaveBeenCalled();
    expect(props.onApplyTechnique).not.toHaveBeenCalled();
  });

  it("preserves default recovery and the existing protocol dropdown path", () => {
    render({ techniqueEmpty: true, activeProtocolId: null });
    expect(find("technique-empty-load-default")).toBeDefined();
    render({ techniqueMismatch: { originStudyTabName: "Old region", currentStudyTabName: "Synthetic Region" } });
    click("technique-load-current-default");
    expect(props.onLoadCurrentDefault).toHaveBeenCalledTimes(1);
    change("technique-choice-select", String(original.id));
    expect(props.onSelectProtocol).toHaveBeenCalledExactlyOnceWith(original);
    expect(props.onApplyTechnique).not.toHaveBeenCalled();
  });

  it("wires report-only apply to canonical Technique setField with active-study and signed guards", () => {
    const canvas = readFileSync(fileURLToPath(new URL("./workspace/ReportCanvas.tsx", import.meta.url)), "utf8");
    const mount = canvas.slice(canvas.indexOf("<TechniqueChoiceStrip"), canvas.indexOf("techniqueEmpty=", canvas.indexOf("<TechniqueChoiceStrip")));
    expect(mount).toContain("activeStudyId={activeStudyId}");
    expect(mount).toContain("currentTechniqueText={techniqueText}");
    const apply = mount.slice(mount.indexOf("onApplyTechnique="), mount.indexOf("onSelectProtocol="));
    expect(apply).toContain('store.setField("technique", text)');
    expect(apply).toContain("store.activeStudyId !== activeStudyId");
    expect(apply).toContain("contentLocked || store.isFinalized");
    expect(apply).not.toContain("requestProtocolChange");
    expect(apply).not.toMatch(/setField\("(?:findings|impression|recommendation)"/);
  });
});
