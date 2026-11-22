/**
 * worklistFewClicks.test.ts — source contracts for the second few-clicks pass,
 * worklist half (owner's order: radiologists use FEW CLICKS, easy quick reports).
 *
 * WHY SOURCE CONTRACTS: this package has no DOM harness (vitest runs in the
 * node environment), so the row affordances cannot be clicked here. What CAN be
 * pinned mechanically is the wiring: the row opens the study, inner controls
 * opt out, the keyboard path exists, and the queue's date default is the
 * last-two-IST-days window the Reporting Workspace documents. Pure behavior of
 * the default window itself lives in dateRangePresets.studyDate.test.ts.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const src = readFileSync(
  resolve(__dirname, "../pages/RadiologyWorklist.tsx"),
  "utf8",
).replace(/\r\n/g, "\n");

describe("worklist row opens the study (few-clicks pass 2)", () => {
  it("the row itself is focusable and labeled", () => {
    expect(src).toContain("tabIndex={entry.id === -1 ? -1 : 0}");
    expect(src).toContain('data-testid={`worklist-row-${entry.id}`}');
    expect(src).toContain("cursor-pointer");
  });

  it("clicking anywhere on the row (except its own controls) opens the study", () => {
    const rowOpen = src.indexOf('onClick={entry.id === -1 ? undefined : (e) => {');
    expect(rowOpen).toBeGreaterThan(0);
    const guard = src.indexOf(
      'closest("button, a, input, select, textarea, label, [role=\'button\']")',
      rowOpen,
    );
    const nav = src.indexOf("navigate(reportingWorkspacePath(entry.id))", rowOpen);
    expect(guard).toBeGreaterThan(rowOpen);
    expect(nav).toBeGreaterThan(guard);
  });

  it("Enter and Space on the focused row open the study, guarded the same way", () => {
    const keyOpen = src.indexOf('onKeyDown={entry.id === -1 ? undefined : (e) => {');
    expect(keyOpen).toBeGreaterThan(0);
    const enterPin = src.indexOf('if (e.key !== "Enter" && e.key !== " ") return;', keyOpen);
    const guardPin = src.indexOf("closest(", keyOpen);
    const preventDefault = src.indexOf("e.preventDefault();", keyOpen);
    const navPin = src.indexOf("navigate(reportingWorkspacePath(entry.id))", keyOpen);
    expect(enterPin).toBeGreaterThan(keyOpen);
    expect(guardPin).toBeGreaterThan(keyOpen);
    expect(preventDefault).toBeGreaterThan(enterPin);
    expect(navPin).toBeGreaterThan(preventDefault);
  });

  it("the sentinel debug row stays inert", () => {
    // Both handlers and the tabIndex gate on entry.id === -1.
    const count = src.match(/entry\.id === -1 \? undefined/g)?.length ?? 0;
    expect(count).toBe(2);
    expect(src).toContain("tabIndex={entry.id === -1 ? -1 : 0}");
  });
});

describe("the queue opens on MRI (owner ruling 2026-11-22)", () => {
  it("a bare visit defaults to MR, while an explicit ?modality= still wins", () => {
    const initIdx = src.indexOf("const [modalityFilter, setModalityFilter] = useState(() => {");
    expect(initIdx).toBeGreaterThan(0);
    const init = src.slice(initIdx, src.indexOf("});", initIdx));
    expect(init).toContain('const param = new URLSearchParams(window.location.search).get("modality");');
    // The no-param branch is the default the page opens with.
    expect(init.indexOf('if (!param) return "MR";')).toBeGreaterThan(-1);
    // Anything the operator asked for by URL is normalised and honoured, and a
    // value this page cannot filter on falls back to the full list, not MRI.
    expect(init).toContain("const normalized = normalizeModality(param);");
    expect(init).toContain('return MODALITY_OPTIONS.includes(normalized) ? normalized : "all";');
    expect(init.indexOf('return MODALITY_OPTIONS.includes(normalized)')).toBeGreaterThan(
      init.indexOf('if (!param) return "MR";'),
    );
  });
});

describe("queue date defaults (few-clicks pass 2)", () => {
  it("the list opens on the last two IST calendar days by default", () => {
    expect(src).toContain("const [dateFrom, setDateFrom] = useState(() => daysAgoISO(1));");
    expect(src).toContain("const [dateTo, setDateTo] = useState(() => todayISO());");
    expect(src).toContain(
      'import { DATE_PRESETS, activeDatePresetLabel, daysAgoISO, quickDatePresets, studyDateInRange, todayISO } from "@/lib/dateRangePresets";',
    );
  });

  it("Today and Yesterday sit outside the popover, without moving the other presets", () => {
    const chipsIdx = src.indexOf('data-testid="worklist-quick-date-presets"');
    expect(chipsIdx).toBeGreaterThan(0);
    const chips = src.slice(chipsIdx, src.indexOf("</div>", chipsIdx));
    // The chips come from the shared preset list, not a hardcoded duplicate of it.
    expect(chips).toContain("quickDatePresets().map((p)");
    expect(chips).toContain("onClick={() => setDatePreset(p.from(), p.to())}");
    // Which window the list is showing is visible on the chip itself.
    expect(chips).toContain("aria-pressed={active}");
    expect(chips).toContain("activeDatePresetLabel(dateFrom, dateTo) === p.label");
    // The popover keeps the whole DATE_PRESETS list, so nothing was removed.
    const popoverPresets = src.indexOf("{DATE_PRESETS.map((p) => (", chipsIdx);
    expect(popoverPresets).toBeGreaterThan(chipsIdx);
  });

  it("Clear remains the explicit all-time override", () => {
    const clearIdx = src.indexOf('onClick={() => { setSearch("");');
    expect(clearIdx).toBeGreaterThan(0);
    expect(src.indexOf('setDateFrom("");', clearIdx)).toBeGreaterThan(clearIdx);
    expect(src.indexOf('setDateTo("");', clearIdx)).toBeGreaterThan(clearIdx);
  });
});

describe("the implicit default window never pays the Orthanc C-FIND (re-audit pass 3)", () => {
  it("the worklist tracks whether the date window was actually chosen", () => {
    // The default two-day window is a session implicit, not an act of
    // browsing back dates — it must not attach the Orthanc archive merge
    // (a live C-FIND against the PACS) to every default load and every
    // 30 s poll. See shouldIncludeOrthanc's windowExplicit contract.
    expect(src).toContain("const [dateWindowExplicit, setDateWindowExplicit] = useState(false);");
  });

  it("only an explicitly chosen window counts as a back-date browse", () => {
    const optsIdx = src.indexOf("shouldIncludeOrthanc({");
    expect(optsIdx).toBeGreaterThan(0);
    const opts = src.slice(optsIdx, src.indexOf("});", optsIdx));
    expect(opts).toContain("windowExplicit: dateWindowExplicit");
  });

  it("presets and manual date picks make the window explicit", () => {
    const presetIdx = src.indexOf("function setDatePreset(from: string, to: string) {");
    expect(presetIdx).toBeGreaterThan(0);
    const presetBody = src.slice(presetIdx, src.indexOf("}", presetIdx));
    expect(presetBody).toContain("setDateWindowExplicit(true);");
    // A manual date pick is just as explicit as a preset.
    expect(src).toContain(
      'onChange={(e) => { setDateFrom(e.target.value); setDateWindowExplicit(true); }}',
    );
    expect(src).toContain(
      'onChange={(e) => { setDateTo(e.target.value); setDateWindowExplicit(true); }}',
    );
  });
});

describe("row-open guard: copy gestures stay copy gestures (re-audit pass 3)", () => {
  it("the click handler consults the row-open predicate with the selection fact", () => {
    expect(src).toContain(
      'import { shouldOpenWorklistRowFromClick, worklistHasTextSelection } from "@/lib/worklistRowOpen";',
    );
    const rowOpen = src.indexOf('onClick={entry.id === -1 ? undefined : (e) => {');
    expect(rowOpen).toBeGreaterThan(0);
    const handler = src.slice(rowOpen, src.indexOf("})}", rowOpen));
    expect(handler).toContain("shouldOpenWorklistRowFromClick({");
    expect(handler).toContain("interactiveTarget:");
    expect(handler).toContain("worklistHasTextSelection()");
    // The predicate sits BEFORE the navigate, so a guarded click never moves.
    expect(handler.indexOf("shouldOpenWorklistRowFromClick({")).toBeLessThan(
      handler.indexOf("navigate(reportingWorkspacePath(entry.id))"),
    );
  });
});
