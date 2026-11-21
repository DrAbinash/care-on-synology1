import * as React from "react";
import { act, createElement, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChocolateBoxMacros, ChocolateBoxSettingsPanel } from "../components/radiology/zai-workspace/chocolate-box-macros";
import { useWorkspace } from "./zai-workspace/store";
import { api } from "./fetchApi";
import {
  chocolateTileEditorDraft, defaultsForKey, loadChocolateTiles, resetAllChocolateBoxes,
  saveChocolateTiles, type ChocolateTile,
} from "./findingsMacros";
import {
  chocolateTileReuseRestriction, mergeChocolateTilesWithServer, upsertChocolateTileOnServer,
  type ServerChocolateFinding,
} from "./chocolateMacrosApi";

// Match the repository's node-only React harness: real state/effects, a stub host
// root, and capture only the Dialog's presentation boundary (no browser fixtures).
const dialog = vi.hoisted(() => ({ content: null as any, props: null as any }));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: (props: any) => { dialog.props = props; return props.children; },
  DialogContent: (props: any) => { dialog.content = props; return null; },
  DialogHeader: () => null, DialogTitle: () => null,
  DialogDescription: () => null, DialogFooter: () => null,
}));
vi.mock("@/lib/fetchApi", () => ({ api: { get: vi.fn(), patch: vi.fn(), post: vi.fn(), delete: vi.fn() } }));

const get = vi.mocked(api.get);
const patch = vi.mocked(api.patch);
const post = vi.mocked(api.post);
const originalStore = useWorkspace.getState();
const original: ChocolateTile = {
  id: "custom-macro", serverId: 77, custom: true, label: "Original label", text: "Original finding.",
  impressionText: "Original impression.", concept: "disc_height", anatomicalSection: "lumbar disc",
  conflictGroup: "disc_height", baselineReplaces: "Disc heights are normal.", supportsLaterality: true,
  sectionsOwned: ["findings", "impression", "recommendation", "technique"], legacyAppend: false,
  isCritical: true, sortOrder: 12,
};
let root: Root;
let tree: ReactElement<any>;
let props: React.ComponentProps<typeof ChocolateBoxMacros>;
let storage: Map<string, string>;

function row(overrides: Partial<ServerChocolateFinding> = {}): ServerChocolateFinding {
  return {
    id: 77, modality: "MR", bodyPart: "Brain", groupName: "brain", shortName: original.label,
    findingText: original.text, impressionText: original.impressionText!, isCritical: true, sortOrder: 12,
    clientKey: original.id, anatomicalSection: original.anatomicalSection!, conflictGroup: original.conflictGroup!,
    baselineReplaces: original.baselineReplaces!, supportsLaterality: true,
    sectionsOwned: original.sectionsOwned!.join(","), ...overrides,
  };
}

function elements(node: ReactNode): ReactElement<any>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!React.isValidElement<any>(node)) return [];
  return [node, ...elements(node.props.children)];
}
function find(predicate: (element: ReactElement<any>) => boolean, node: ReactNode = dialog.content?.children) {
  const found = elements(node).find(predicate);
  if (!found) throw new Error("Expected editor control not found");
  return found;
}
function control(id: string) { return find((element) => element.props["data-testid"] === id).props; }
function editorElement() { return find((element) => "state" in element.props && "onClose" in element.props, tree); }
function editorOpen() { return editorElement().props.state !== null; }
function Harness({ settings = false }: { settings?: boolean }) {
  // Execute the parent with real React hooks, then mount only its editor child.
  // Tile DOM is irrelevant here; its actual handlers are kept in `tree`.
  tree = settings ? ChocolateBoxSettingsPanel() : ChocolateBoxMacros(props);
  return editorElement();
}
function mount(settings = false) { act(() => root.render(createElement(Harness, { settings }))); }
function open(id = original.id) {
  act(() => find((element) => element.props["data-testid"] === `chocolate-box-edit-${id}`, tree)
    .props.onClick({ stopPropagation() {} }));
}
function change(id: string, value: string) { act(() => control(id).onChange({ target: { value } })); }
async function click(id: string) { await act(async () => { control(id).onClick(); }); }
function cacheSnapshot() { return JSON.stringify(loadChocolateTiles(props.setKey)); }
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const document = Object.assign(new EventTarget(), { nodeType: 9, activeElement: null });
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { document, HTMLIFrameElement: class {} }));
  storage = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  resetAllChocolateBoxes();
  saveChocolateTiles("brain", [structuredClone(original)]);
  useWorkspace.setState({ ...originalStore, activeStudyId: "study-a", activeStudyInstanceUID: "uid-a", isFinalized: false, isFinalizing: false }, true);
  props = { setKey: "brain", label: "Brain", onInsert: vi.fn() };
  dialog.content = null;
  dialog.props = null;
  get.mockResolvedValue([]);
  patch.mockImplementation(async (_url, payload) => row(payload as Partial<ServerChocolateFinding>));
  post.mockImplementation(async (_url, payload) => row({ ...(payload as Partial<ServerChocolateFinding>), id: 88 }));
  root = createRoot(Object.assign(new EventTarget(), {
    nodeType: 1, tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: document,
  }) as unknown as HTMLElement);
});

afterEach(() => {
  act(() => root.unmount());
  resetAllChocolateBoxes();
  useWorkspace.setState(originalStore, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("macro editor save for reuse", () => {
  it("awaits update success, preserves identity/metadata, and blocks repeat actions/dismissal while pending", async () => {
    const request = deferred<ServerChocolateFinding>();
    patch.mockReturnValue(request.promise);
    mount(); open();
    change("chocolate-box-label", "Updated label");
    change("chocolate-box-text", "Updated finding.");
    const before = cacheSnapshot();
    const save = control("chocolate-box-save").onClick;
    await act(async () => { save(); save(); });
    expect(patch).toHaveBeenCalledTimes(1);
    expect(cacheSnapshot()).toBe(before);
    expect(editorOpen()).toBe(true);
    expect(dialog.content["aria-busy"]).toBe(true);
    expect(find((element) => element.type === "fieldset").props.disabled).toBe(true);
    for (const id of ["chocolate-box-save", "chocolate-box-save-new", "chocolate-box-apply", "chocolate-box-delete"]) {
      expect(control(id).disabled).toBe(true);
    }
    act(() => dialog.props.onOpenChange(false));
    const escape = { preventDefault: vi.fn() };
    dialog.content.onEscapeKeyDown(escape);
    dialog.content.onInteractOutside(escape);
    expect(escape.preventDefault).toHaveBeenCalledTimes(2);
    expect(editorOpen()).toBe(true);
    const payload = patch.mock.calls[0][1] as Partial<ServerChocolateFinding>;
    expect(payload).toMatchObject({ clientKey: original.id, shortName: "Updated label", findingText: "Updated finding.", isCritical: true, sortOrder: 12 });
    expect(new Set(payload.sectionsOwned!.split(","))).toEqual(new Set(original.sectionsOwned));
    await act(async () => request.resolve(row(payload)));
    expect(editorOpen()).toBe(false);
    expect(loadChocolateTiles("brain")).toHaveLength(1);
    expect(loadChocolateTiles("brain")[0]).toMatchObject({ ...original, label: "Updated label", text: "Updated finding.", sectionsOwned: expect.arrayContaining(original.sectionsOwned!) });
    expect(props.onInsert).not.toHaveBeenCalled();
  });

  it("creates a real copy with fresh identity, all metadata, and no inherited serverId", async () => {
    mount(); open();
    change("chocolate-box-label", "New copy");
    await click("chocolate-box-save-new");
    expect(patch).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
    const tiles = loadChocolateTiles("brain");
    expect(tiles).toHaveLength(2);
    expect(tiles[0]).toEqual(original);
    expect(tiles[1].id).not.toBe(original.id);
    expect(tiles[1].serverId).toBe(88);
    expect(tiles[1]).toMatchObject({ ...original, id: expect.any(String), serverId: 88, label: "New copy", sectionsOwned: expect.arrayContaining(original.sectionsOwned!) });
    expect(post.mock.calls[0][1]).toMatchObject({ clientKey: tiles[1].id, isCritical: true, sortOrder: 12 });
    expect(post.mock.calls[0][1]).not.toHaveProperty("serverId");
    expect(props.onInsert).not.toHaveBeenCalled();
  });

  it.each(["lookup", "update", "create"])("%s failure retains typed draft and selected state without cache writes", async (failure) => {
    const selected = [{ id: "selected-patch", observation: { bundleId: "choco-custom-macro-selected" } }] as typeof originalStore.appliedPathologyPatches;
    useWorkspace.setState({ appliedPathologyPatches: selected });
    mount(); open();
    change("chocolate-box-text", "Keep this typed draft.");
    const before = cacheSnapshot();
    const storageBefore = [...storage.entries()];
    if (failure === "lookup") get.mockRejectedValue(new Error("Offline"));
    if (failure === "update") patch.mockRejectedValue(new Error("Forbidden"));
    if (failure === "create") post.mockRejectedValue(new Error("Server failure"));
    await click(failure === "update" ? "chocolate-box-save" : "chocolate-box-save-new");
    expect(editorOpen()).toBe(true);
    expect(control("chocolate-box-text").value).toBe("Keep this typed draft.");
    expect(control("chocolate-box-error").children).toContain("Could not save for reuse");
    expect(control("chocolate-box-save").disabled).toBe(false);
    expect(cacheSnapshot()).toBe(before);
    expect([...storage.entries()]).toEqual(storageBefore);
    expect(useWorkspace.getState().appliedPathologyPatches).toBe(selected);
    expect(props.onInsert).not.toHaveBeenCalled();
  });

  it("retries a failed copy with the same clientKey, deduping a server-accepted/lost response", async () => {
    post.mockRejectedValueOnce(new Error("Response lost"));
    mount(); open();
    await click("chocolate-box-save-new");
    const payload = post.mock.calls[0][1] as Partial<ServerChocolateFinding>;
    get.mockResolvedValue([row({ ...payload, id: 88 })]);
    await click("chocolate-box-save-new");
    expect(post).toHaveBeenCalledTimes(1);
    expect(patch).toHaveBeenCalledWith("/api/radiology/chocolate-findings/88", expect.objectContaining({ clientKey: payload.clientKey }));
    expect(loadChocolateTiles("brain")).toHaveLength(2);
  });

  it("adds an ordinary blank macro through the server before populating cache", async () => {
    mount();
    act(() => find((element) => element.props["data-testid"] === "chocolate-box-add", tree).props.onClick());
    expect(control("chocolate-box-save-new").disabled).toBe(true);
    change("chocolate-box-label", "New text macro");
    change("chocolate-box-text", "New reusable text.");
    await click("chocolate-box-save-new");
    expect(loadChocolateTiles("brain")[1]).toMatchObject({ label: "New text macro", text: "New reusable text.", serverId: 88, custom: true });
    expect(editorOpen()).toBe(false);
  });

  it("does not reset criticality/sort metadata when updating an older cache", async () => {
    const oldCache = { ...original, isCritical: undefined, sortOrder: undefined };
    await upsertChocolateTileOnServer("brain", oldCache);
    expect(patch.mock.calls[0][1]).not.toHaveProperty("isCritical");
    expect(patch.mock.calls[0][1]).not.toHaveProperty("sortOrder");
  });
});

describe("macro editor report-only action", () => {
  it("applies the edited tile through onInsert without any library request/cache write", async () => {
    mount(); open();
    change("chocolate-box-text", "Report-specific finding.");
    const before = cacheSnapshot();
    await click("chocolate-box-apply");
    expect(props.onInsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...original, text: "Report-specific finding.", sectionsOwned: expect.arrayContaining(original.sectionsOwned!) }));
    expect(cacheSnapshot()).toBe(before);
    expect(get).not.toHaveBeenCalled(); expect(patch).not.toHaveBeenCalled(); expect(post).not.toHaveBeenCalled();
    expect(editorOpen()).toBe(false);
  });

  it("applies a new unsaved text draft without adding it to the reusable library", async () => {
    mount();
    act(() => find((element) => element.props["data-testid"] === "chocolate-box-add", tree).props.onClick());
    change("chocolate-box-label", "Report-only macro");
    change("chocolate-box-text", "Report-only text.");
    const before = cacheSnapshot();
    await click("chocolate-box-apply");
    expect(props.onInsert).toHaveBeenCalledWith(expect.objectContaining({ label: "Report-only macro", text: "Report-only text." }));
    expect(cacheSnapshot()).toBe(before);
    expect(get).not.toHaveBeenCalled(); expect(patch).not.toHaveBeenCalled(); expect(post).not.toHaveBeenCalled();
  });

  it("rechecks the store synchronously before React can rerender a stale action", () => {
    mount(); open();
    const staleApply = control("chocolate-box-apply").onClick;
    act(() => {
      useWorkspace.setState({ activeStudyId: "study-b" });
      staleApply();
    });
    expect(props.onInsert).not.toHaveBeenCalled();
    expect(editorOpen()).toBe(true);
  });

  it("allows library updates on a locked report without touching the report", async () => {
    props = { ...props, disabled: true };
    useWorkspace.setState({ isFinalized: true });
    mount(); open();
    expect(control("chocolate-box-apply").disabled).toBe(true);
    change("chocolate-box-text", "Reusable wording only.");
    const before = useWorkspace.getState();
    await click("chocolate-box-save");
    expect(loadChocolateTiles("brain")[0].text).toBe("Reusable wording only.");
    expect(useWorkspace.getState()).toBe(before);
    expect(props.onInsert).not.toHaveBeenCalled();
  });

  it.each(["disabled", "signed", "finalizing", "study", "uid", "set"])("refuses %s changes after opening, including a previously captured callback", async (reason) => {
    mount(); open();
    const staleApply = control("chocolate-box-apply").onClick;
    act(() => {
      if (reason === "disabled") { props = { ...props, disabled: true }; root.render(createElement(Harness)); }
      if (reason === "signed") useWorkspace.setState({ isFinalized: true });
      if (reason === "finalizing") useWorkspace.setState({ isFinalizing: true });
      if (reason === "study") useWorkspace.setState({ activeStudyId: "study-b" });
      if (reason === "uid") useWorkspace.setState({ activeStudyInstanceUID: "uid-b" });
      if (reason === "set") { props = { ...props, setKey: "lumbar" }; root.render(createElement(Harness)); }
    });
    expect(control("chocolate-box-apply").disabled).toBe(true);
    await act(async () => staleApply());
    expect(props.onInsert).not.toHaveBeenCalled();
    expect(editorOpen()).toBe(true);
    expect(get).not.toHaveBeenCalled(); expect(patch).not.toHaveBeenCalled(); expect(post).not.toHaveBeenCalled();
    expect(control("chocolate-box-save").disabled).toBe(false);
  });

  it("latches a study switch even if the user returns to the original study", async () => {
    mount(); open();
    act(() => {
      useWorkspace.setState({ activeStudyId: "study-b" });
      useWorkspace.setState({ activeStudyId: "study-a" });
    });
    expect(control("chocolate-box-apply").disabled).toBe(true);
    await click("chocolate-box-apply");
    expect(props.onInsert).not.toHaveBeenCalled();
  });

  it("never exposes a report action in Settings", () => {
    mount(true);
    act(() => find((element) => element.type === "button" && elements(element.props.children).length > 0
      && React.Children.toArray(element.props.children).includes(original.label), tree).props.onClick());
    expect(editorOpen()).toBe(true);
    expect(elements(dialog.content.children).some((element) => element.props["data-testid"] === "chocolate-box-apply")).toBe(false);
  });
});

describe("linked macro bundle safeguards", () => {
  function bundle() { return defaultsForKey("lumbar").find((tile) => tile.observations?.length)!; }
  function openBundle() {
    props = { ...props, setKey: "lumbar", label: "Lumbar" };
    mount(); open(bundle().id);
  }

  it("keeps components/summary read-only, rejects copy, and applies original observations", async () => {
    const source = bundle();
    openBundle();
    expect(control("chocolate-box-text").readOnly).toBe(true);
    expect(control("chocolate-box-save-new").disabled).toBe(true);
    change("chocolate-box-text", "This must not pretend to change components.");
    expect(control("chocolate-box-text").value).toBe(source.text);
    await click("chocolate-box-save-new");
    expect(post).not.toHaveBeenCalled(); expect(get).not.toHaveBeenCalled();
    await click("chocolate-box-apply");
    expect(props.onInsert).toHaveBeenCalledWith(expect.objectContaining({ observations: source.observations, text: source.text }));
  });

  it("updates built-in label metadata while retaining the full bundle locally and on a fresh-device merge", async () => {
    const source = bundle();
    openBundle();
    change("chocolate-box-label", "Renamed linked bundle");
    await click("chocolate-box-save");
    const saved = loadChocolateTiles("lumbar").find((tile) => tile.id === source.id)!;
    expect(saved.label).toBe("Renamed linked bundle");
    expect(saved.observations).toEqual(source.observations);
    const payload = post.mock.calls[0][1] as Partial<ServerChocolateFinding>;
    expect(payload).not.toHaveProperty("observations");
    expect(mergeChocolateTilesWithServer([], [row(payload)], "lumbar")[0].observations).toEqual(source.observations);
  });

  it("leaves a bundle and its drafted label untouched when the metadata save fails", async () => {
    post.mockRejectedValueOnce(new Error("Offline"));
    openBundle();
    change("chocolate-box-label", "Keep this bundle label draft");
    const before = cacheSnapshot();
    await click("chocolate-box-save");
    expect(cacheSnapshot()).toBe(before);
    expect(control("chocolate-box-label").value).toBe("Keep this bundle label draft");
    expect(control("chocolate-box-error").children).toContain("Could not save for reuse");
    expect(loadChocolateTiles("lumbar").find((tile) => tile.id === bundle().id)!.observations).toEqual(bundle().observations);
    expect(editorOpen()).toBe(true);
  });

  it("retains every component in a copy draft but rejects unsafe server serialization before any request", async () => {
    const source = bundle();
    const copy = chocolateTileEditorDraft(source, { label: "Copy", text: "Misleading summary" }, "copy");
    expect(copy.id).not.toBe(source.id);
    expect(copy.serverId).toBeUndefined();
    expect(copy.observations).toEqual(source.observations);
    expect(copy.text).toBe(source.text);
    expect(chocolateTileReuseRestriction("lumbar", copy)).toContain("cannot store linked observations");
    await expect(upsertChocolateTileOnServer("lumbar", copy)).rejects.toThrow("cannot store linked observations");
    expect(get).not.toHaveBeenCalled(); expect(patch).not.toHaveBeenCalled(); expect(post).not.toHaveBeenCalled();
  });

  it("blocks reuse of custom bundles that cannot be reconstructed without this cache", () => {
    saveChocolateTiles("brain", [{ ...bundle(), id: original.id, serverId: 77, custom: true }]);
    mount(); open();
    expect(control("chocolate-box-save").disabled).toBe(true);
    expect(control("chocolate-box-save-new").disabled).toBe(true);
    expect(control("chocolate-box-apply").disabled).toBe(false);
  });
});
