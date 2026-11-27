/**
 * The wiring of the one-press attach-a-patient lane.
 *
 * WHY THIS FILE EXISTS. The lane's decisions are pinned in `lib/attachPatient.test.ts`
 * and its real HTTP behaviour — the ranking, the gate, the audit, what a 409 leaves
 * unwritten — in `api-server/src/routes/attachPatient.request.test.ts` over a real
 * Postgres. Neither of those can see a button. This package has no render harness
 * (`@testing-library/react` is not installed), so nothing here is a screenshot: what
 * is proven is that the press the doctor is told about is actually in the tree, opens
 * the dialog that posts, is handed the worklist row's own id, and that the state and
 * the query it depends on are declared rather than assumed. A component that renders
 * the dialog with `undefined` for its setter, or a hook that grows a `useState`
 * nobody returns, passes every pure test in the repo and shows the radiologist a
 * control that does nothing.
 *
 * What it cannot prove is stated in the PR: the dialog has never been rendered.
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { identityRefusalRecovery } from "@/lib/finalizeOutcomeMessage";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "../../../.."); // artifacts/diagnostic-erp
const read = (abs: string) => readFileSync(abs, "utf8").replace(/\r\n/g, "\n");

const TOPBAR = resolve(here, "WorkspaceTopBar.tsx");
const OVERLAYS = resolve(here, "WorkspaceOverlays.tsx");
const DIALOG = resolve(pkgRoot, "src/components/radiology/AttachPatientDialog.tsx");
const VM = resolve(pkgRoot, "src/hooks/radiology-workspace/useWorkspaceClinicalUi.tsx");
const FINALIZE = resolve(pkgRoot, "src/hooks/radiology-workspace/useStudyFinalize.ts");
const MESSAGE = resolve(pkgRoot, "src/lib/finalizeOutcomeMessage.ts");

const BUTTON_TESTID = 'data-testid="attach-patient-button"';

/** Every occurrence of `needle` in `src`, not just the first a `toContain` would accept. */
function count(src: string, needle: string): number {
  let n = 0;
  let i = src.indexOf(needle);
  while (i !== -1) {
    n++;
    i = src.indexOf(needle, i + needle.length);
  }
  return n;
}

/**
 * The `<AttachPatientDialog … />` element alone, not the 900 characters after it.
 * Sliced by delimiter rather than a budget, so a neighbouring overlay's own props
 * cannot satisfy — or falsify — an assertion about this mount.
 */
function dialogElement(src: string): string {
  const start = src.indexOf("<AttachPatientDialog");
  if (start === -1) return "";
  const end = src.indexOf("/>", start);
  expect(start, "the dialog is mounted").toBeGreaterThan(-1);
  const el = src.slice(start, end === -1 ? src.length : end + 2);
  // Positive control: the real mount carries the props below, so a slice that
  // stopped early would make several of these tests vacuously true.
  expect(el.length, "the AttachPatientDialog element is implausibly small").toBeGreaterThan(300);
  return el;
}

/** The source of the element carrying `testid`, up to the end of its open tag. */
function openTag(src: string, testid: string): string {
  const at = src.indexOf(testid);
  if (at === -1) return "";
  const start = src.lastIndexOf("<", at);
  const end = src.indexOf(">", at);
  return src.slice(start, end === -1 ? src.length : end + 1);
}

/** Every non-test file under src that mentions `needle`, as package-relative paths. */
function filesMentioning(needle: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const abs = join(dir, entry);
      if (statSync(abs).isDirectory()) walk(abs);
      else if (/\.(ts|tsx)$/.test(entry) && !/\.(test|spec)\./.test(entry)) {
        if (read(abs).includes(needle)) out.push(abs.slice(pkgRoot.length + 1).replace(/\\/g, "/"));
      }
    }
  };
  walk(resolve(pkgRoot, "src"));
  return out.sort();
}

describe("the press the radiologist is sent to", () => {
  const topbar = read(TOPBAR);

  it("exists exactly once in the whole package, so there is one door to find", () => {
    expect(filesMentioning(BUTTON_TESTID)).toEqual(["src/components/radiology/workspace/WorkspaceTopBar.tsx"]);
  });

  it("opens the attach dialog and nothing else", () => {
    const item = topbar.slice(topbar.indexOf(BUTTON_TESTID));
    expect(item.slice(0, 700)).toContain("onClick={() => setAttachPatientOpen(true)}");
    expect(item.slice(0, 700)).toContain("Attach Patient");
    // The only press that opens it: a second writer would mean a second,
    // undocumented route into a control that changes a report's patient.
    expect(count(topbar, "setAttachPatientOpen(true)")).toBe(1);
  });

  it("is offered to the roles whose press the server accepts, and only over an open row", () => {
    // Visibility only — the route re-checks the session role on every press. The
    // `!studyId` gate is the load-bearing half: without a row open the dialog has
    // no worklist id to post against.
    expect(topbar).toContain("canAttachPatientRole(role)");
    expect(topbar.slice(topbar.indexOf(BUTTON_TESTID), topbar.indexOf(BUTTON_TESTID) + 260))
      .toContain("disabled={!studyId}");
  });

  it("sits next to Link Study, because they are the two halves of one decision", () => {
    const link = topbar.indexOf('data-testid="link-study-button"');
    const attach = topbar.indexOf(BUTTON_TESTID);
    expect(link).toBeGreaterThan(-1);
    expect(attach).toBeGreaterThan(link);
    expect(topbar.slice(link, attach).length, "the two doors drifted apart in the menu")
      .toBeLessThan(1_200);
  });
});

describe("the state behind that press", () => {
  const vm = read(VM);

  it("is declared once as real hook state", () => {
    expect(count(vm, "const [attachPatientOpen, setAttachPatientOpen] = useState(false);")).toBe(1);
  });

  it("is returned to the view-model, which is what the menu and the overlay destructure", () => {
    // A `useState` nobody returns leaves both destructures `undefined`: the item
    // renders, the click throws nothing, and the dialog never appears. Pinned as
    // object-property lines, so the declaration's `setAttachPatientOpen]` cannot
    // stand in for the return's `setAttachPatientOpen,`.
    expect(vm).toMatch(/\n    attachPatientOpen,\n/);
    expect(vm).toMatch(/\n    setAttachPatientOpen,\n/);
  });
});

describe("the dialog is mounted with the row it acts on", () => {
  const overlays = read(OVERLAYS);
  const mount = () => dialogElement(overlays);

  it("is mounted once, driven by the view-model state", () => {
    expect(filesMentioning("<AttachPatientDialog")).toEqual([
      "src/components/radiology/workspace/WorkspaceOverlays.tsx",
    ]);
    expect(mount()).toContain("open={attachPatientOpen}");
    expect(mount()).toContain("onOpenChange={setAttachPatientOpen}");
  });

  it("is handed the worklist row's id, which is the id the route is keyed on", () => {
    // In this workspace `studyId` IS `radiology_worklist.id` (the detail query
    // reads /pacs-worklist/${studyId}), and the endpoint is
    // /pacs-worklist/:id/attach-patient. A bill id here would attach the wrong
    // row and no test but this one would notice.
    expect(mount()).toContain("worklistId={studyId ?? null}");
  });

  it("re-reads the row after the press, so the screen stops saying no patient", () => {
    expect(mount()).toContain("void worklistDetailQ.refetch()");
    expect(mount()).toContain("_commandDispatcher?.refresh?.()");
  });

  it("claims nothing but the attach, and calls nothing that could sign", () => {
    const el = mount();
    expect(el).toContain("Nothing was signed, sent or");
    expect(el).toContain("your draft is unchanged");
    for (const forbidden of ["finalize", "/sign", "print(", "submitReport"]) {
      expect(el, `the attach mount must not reach ${forbidden}`).not.toContain(forbidden);
    }
  });
});

describe("nothing attaches without a click", () => {
  const dialog = read(DIALOG);

  it("posts the attach from one place, and that place is a button handler", () => {
    expect(count(dialog, "void attach(")).toBe(1);
    const call = dialog.indexOf("void attach(");
    expect(dialog.slice(call - 420, call)).toContain("onClick={() => {");
    // The same leg that reaches the server must reach it through the URL builder,
    // so `lib/attachPatient.test.ts`'s pins on that path are load-bearing.
    expect(dialog).toContain("attachUrl(worklistId)");
    expect(dialog).toContain("candidatesUrl(worklistId, debounced)");
  });

  it("refuses to attach an already-named row without the reason the server wants", () => {
    // The two-step press: the first click on such a row only opens the reason box,
    // and the button is disabled while the box is open, so the confirm is a second,
    // deliberate press with the reason typed.
    const item = dialog.slice(dialog.indexOf("data-testid={`attach-patient-row-${row.patientId}`}"));
    expect(item.slice(0, 420)).toContain("if (needsReason && !reasoning)");
    expect(item.slice(0, 420)).toContain("setReasonForRow(row.patientId)");
    expect(dialog).toContain("disabled={busy || reasoning}");
  });

  it("prints the server's evidence on the row instead of filtering it", () => {
    expect(dialog).toContain("Check first:");
    expect(dialog).toContain("Matches:");
    expect(dialog).toContain("attach-patient-arrival");
    // No filtering of the candidate list by flag: the row that contradicts the
    // demographics is often the right patient, and dropping it removes the
    // evidence the press needs. `\.filter\(` on candidates would be that bug.
    expect(dialog).not.toMatch(/candidates\??\.filter/);
    expect(dialog).not.toMatch(/rows\.filter/);
  });

  it("says so when it has no row to act on, rather than searching nothing", () => {
    // Three legs and three guards: the candidate fetch, the attach POST, and the
    // body that prints the "no study open" line instead of an empty list.
    expect(dialog).toContain("attach-patient-no-study");
    expect(count(dialog, "worklistId == null")).toBe(3);
  });
});

describe("the refusal sentence names a control this tree actually carries", () => {
  const topbar = read(TOPBAR);
  const recovery = identityRefusalRecovery("PATIENT_UNMATCHED");

  it("points at the menu trigger by the title the trigger really has", () => {
    // Derived, not hardcoded: renaming the ⋯ button in the bar changes this
    // assertion instead of leaving a sentence that sends him looking for a menu
    // that no longer exists under that name.
    const title = openTag(topbar, 'data-testid="topbar-more-actions"').match(/title="([^"]+)"/)?.[1];
    expect(title).toBeTruthy();
    expect(recovery).toContain(`(${title})`);
  });

  it("names the label the menu item prints", () => {
    expect(recovery).toContain("Attach Patient");
    expect(openTag(topbar, BUTTON_TESTID)).toBeTruthy();
    expect(topbar.slice(topbar.indexOf(BUTTON_TESTID), topbar.indexOf(BUTTON_TESTID) + 700))
      .toMatch(/Attach Patient\s*<\/DropdownMenuItem>/);
  });

  it("is the only place that sentence is written, and the finalize leg calls it", () => {
    const finalize = read(FINALIZE);
    const message = read(MESSAGE);
    expect(count(finalize, "identityRefusalRecovery(finalizeResult.reportCreationCode)")).toBe(1);
    // The old wording was one fixed Match Center string inline in the hook. It now
    // lives in the pure module only, so the two doors cannot disagree about a
    // refusal while both still compile — and both arms still promise the same
    // draft is reused rather than a second report.
    expect(count(message, "the same draft is reused")).toBe(2);
    expect(finalize).not.toContain("the same draft is reused");
    expect(finalize).not.toContain("Resolve that in Match Center and finalize again");
  });
});
