/**
 * "Apply to this report" and "Save for reuse" are now two different presses,
 * and this pins which code path each one is allowed to take.
 *
 * There is no DOM harness in this repo (`environment: "node"` repo-wide), so the
 * wiring is pinned from source, with the two rules that file family learned the
 * hard way: every slice is bounded by the function's own markers rather than a
 * character budget (an empty slice makes every `toMatch` below pass), and every
 * read normalises CRLF first.
 *
 * What each pin buys:
 *  - a library save that fails must NOT close the dialog and must NOT touch the
 *    report — the old `onError` only toasted, so the radiologist could dismiss a
 *    lost draft without noticing;
 *  - a report apply must NOT write the catalogue — no `api.` call is reachable
 *    from `apply`;
 *  - a save must NOT silently move a box to the region open in the workspace;
 *  - the surfaces that have no report open (the new-region dialog) keep exactly
 *    the one action they had before.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(join(HERE, rel), "utf8").replace(/\r\n/g, "\n");
/** Comments out, so a prose mention of a token never counts as code. */
function codeOnly(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
}
const editor = () => codeOnly(read("../components/radiology/WorkspaceQuickFindingEditor.tsx"));
const router = () => codeOnly(read("../hooks/useReportingStudySetup.ts"));

function fnBody(src: string, decl: string, end = "\n  };"): string {
  const start = src.indexOf(decl);
  expect(start, `${decl} must still live in this file`).toBeGreaterThan(-1);
  const stop = src.indexOf(end, start);
  expect(stop, `${decl} must still be closed with ${JSON.stringify(end)}`).toBeGreaterThan(start);
  const body = src.slice(start, stop);
  expect(body.length, `${decl} slice came out empty — the scan is broken`).toBeGreaterThan(80);
  return body;
}
const mutation = (src: string, decl: string) => fnBody(src, decl, "\n  });");

describe("the Quick Select pencil offers the two actions separately", () => {
  it("renders one apply press and one or two library presses", () => {
    const src = editor();
    for (const testid of [
      "workspace-finding-apply-report",
      "workspace-finding-save-new",
      "workspace-finding-save-update",
      "workspace-finding-save-add",
    ]) {
      expect(src, `the editor must still offer ${testid}`).toContain(`data-testid="${testid}"`);
    }
  });

  it("apply goes through the host's one box writer and nowhere near the API", () => {
    const apply = fnBody(editor(), "const apply = () => {");
    expect(apply).toMatch(/onApply\(quickFindingReportDraft\(box, saved\)\)/);
    expect(apply).not.toMatch(/\bapi\./);
    expect(apply).not.toMatch(/invalidateQueries/);
  });

  it("a refused apply keeps the dialog open and says why", () => {
    const apply = fnBody(editor(), "const apply = () => {");
    const refusal = apply.indexOf('if (outcome === "refused")');
    expect(refusal).toBeGreaterThan(-1);
    expect(apply.slice(refusal)).toMatch(/setError\(/);
    // …and returns before closing, so the words typed are not lost.
    expect(apply.slice(refusal, apply.indexOf("onClose();", refusal))).toMatch(/return;/);
  });

  it("apply respects the guards the ordinary tile click respects", () => {
    const apply = fnBody(editor(), "const apply = () => {");
    expect(apply).toMatch(/if \(busy \|\| reportUnavailable \|\| state\.activeStudyId !== openedStudyId\.current \|\| state\.isFinalized \|\| !onApply\) return;/);
    const guard = editor();
    expect(guard).toMatch(/const reportUnavailable = reportDisabled \|\| finalized \|\| !activeStudyId/);
  });

  it("a failed library save keeps the draft instead of closing", () => {
    const save = mutation(editor(), "const save = useMutation({");
    // Closing is a success-side effect only: everything after `onError` belongs
    // to a failed save, and none of it may dismiss the dialog.
    expect(save.slice(save.indexOf("onError"))).not.toMatch(/onClose\(\)/);
    expect(save.slice(save.indexOf("onError"))).toMatch(/setError\(err\.message\)/);
    expect(save.slice(0, save.indexOf("onError"))).toMatch(/onSuccess[\s\S]*onClose\(\)/);
  });

  it("update PATCHes the row and new/copy POSTs a fresh identity", () => {
    const save = mutation(editor(), "const save = useMutation({");
    expect(save).toContain('if (mode === "update" && draft.id) return api.patch(`/api/radiology/quick-select/findings/${draft.id}`, payload);');
    expect(save).toContain('return api.post("/api/radiology/quick-select/findings", payload);');
    // The copy asks the payload builder to give it its own name and its own row.
    expect(save).toMatch(/body\(mode === "new" && isEdit\)/);
    expect(save).not.toMatch(/factoryKey|factoryDefinition|customizedAt/);
  });

  it("does not pretend a radiologist without catalog rights can save", () => {
    const src = editor();
    expect(src).toMatch(/const canSave = \["admin", "super_admin", "doctor"\]\.includes\(normalizeRole\(readStaffSession\(\)\?\.user\.role \?\? ""\)\)/);
    expect(src).toMatch(/disabled=\{busy \|\| !canSave\}/);
  });

  it("cannot be dismissed mid-save, and cannot be double-saved", () => {
    const src = editor();
    expect(src).toMatch(/const requestClose = \(\) => \{ if \(!busy\) onClose\(\); \}/);
    expect(src).toMatch(/if \(e\.target === e\.currentTarget\) requestClose\(\)/);
    expect(src).toMatch(/const busy = save\.isPending \|\| restoreDefaults\.isPending/);
  });
});

describe("the surfaces that mount the editor", () => {
  const COMP = join(HERE, "..", "components");
  function walk(dir: string, acc: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p, acc);
      else if (name.endsWith(".tsx")) acc.push(p);
    }
    return acc;
  }
  const mounts: { file: string; el: string }[] = [];
  for (const file of walk(COMP)) {
    const src = codeOnly(readFileSync(file, "utf8").replace(/\r\n/g, "\n"));
    let at = src.indexOf("<WorkspaceQuickFindingEditor");
    while (at !== -1) {
      const close = src.indexOf("/>", at);
      expect(close, `${file}: editor element must still be closed`).toBeGreaterThan(at);
      mounts.push({ file, el: src.slice(at, close) });
      at = src.indexOf("<WorkspaceQuickFindingEditor", close + 2);
    }
  }

  it("finds every mount (positive control)", () => {
    expect(mounts.length, "no <WorkspaceQuickFindingEditor> mount found — the scan is broken").toBe(3);
  });

  it("the two in-report surfaces can apply to the current report", () => {
    const inReport = mounts.filter((m) => /QuickFindingsPanel|quick-select-strip/.test(m.file));
    expect(inReport).toHaveLength(2);
    for (const { file, el } of inReport) {
      expect(el, `${file}: the editor must be given the host's box writer`).toMatch(/onApply=\{\((?:f|finding|box)\) =>/);
      expect(el, `${file}: a signed report must dim Apply`).toMatch(/reportDisabled=\{disabled\}/);
    }
  });

  it("the panel applies with insert semantics, never the click that would withdraw the box", () => {
    const el = mounts.find((m) => /QuickFindingsPanel/.test(m.file))!.el;
    expect(el).toMatch(/onToggle\(f, true\)/);
    expect(el).not.toMatch(/onToggle\(f, !isFindingActive\(f\)\)/);
    expect(el).toMatch(/onFindingClick\(f\)/);
  });

  it("the strip routes an edited parameterised box through the same dialog as a tile click", () => {
    const el = mounts.find((m) => /quick-select-strip/.test(m.file))!.el;
    expect(el).toMatch(/onApply=\{\(box\) =>\s*\{/);
    expect(el).toMatch(/return pick\(\{ \.\.\.box,/);
    // The favourite flag and use count are the strip's own per-radiologist facts,
    // so they must be re-read from `boxes` by id — the editor's draft is wording.
    expect(el).toMatch(/boxes\.find\(\(b\) => b\.id === box\.id\)/);
    expect(el).toMatch(/favorite: chrome\?\.favorite \?\? false/);
    expect(el).toMatch(/usageCount: chrome\?\.usageCount \?\? 0/);
  });

  it("a surface with no report open offers no report action", () => {
    const el = mounts.find((m) => /AddStudyRegionDialog/.test(m.file))!.el;
    expect(el).not.toMatch(/onApply/);
  });
});

describe("an edited structured box is not overwritten by its own saved snapshot", () => {
  it("a caller that supplies the edited snapshot wins", () => {
    const body = fnBody(router(), "const handleFindingClick = useCallback(", "\n  },");
    expect(body).toMatch(/const saved = f\.structuredInput \|\| !editing/);
    // Ordinary tile clicks keep the behaviour the authority tests pinned: the
    // row's own saved template is restored when the caller supplied nothing.
    expect(body).toMatch(/\.\.\.saved\.templates/);
    expect(body).toContain("questionsJson: JSON.stringify(saved.questions)");
  });
});
