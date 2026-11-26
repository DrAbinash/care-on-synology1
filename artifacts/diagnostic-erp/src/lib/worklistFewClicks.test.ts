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

describe("a typed search is not vetoed by the window the page chose for itself", () => {
  // 2026-11-26, from the operator's screen: searching a patient name on the MRI
  // queue returned 0 rows while the same name without the date window returned 5.
  // The page had set yesterday+today for itself and the newest MRI was 4 days old.
  it("only the implicit window is suppressed", () => {
    const derive = src.indexOf("const windowSuppressedBySearch =");
    expect(derive).toBeGreaterThan(0);
    const block = src.slice(derive, src.indexOf("const [lastRefresh", derive));
    expect(block).toContain('search.trim() !== "" && !dateWindowExplicit');
    expect(block).toContain('const effectiveDateFrom = windowSuppressedBySearch ? "" : dateFrom;');
    expect(block).toContain('const effectiveDateTo = windowSuppressedBySearch ? "" : dateTo;');
  });

  it("the request to /pacs-worklist carries the effective window", () => {
    const paramsIdx = src.indexOf("const worklistFetchParams = {");
    expect(paramsIdx).toBeGreaterThan(0);
    const params = src.slice(paramsIdx, src.indexOf("};", paramsIdx));
    expect(params).toContain("dateFrom: effectiveDateFrom,");
    expect(params).toContain("dateTo: effectiveDateTo,");
    const urlIdx = src.indexOf("buildPacsWorklistUrl({", paramsIdx);
    const url = src.slice(urlIdx, src.indexOf("});", urlIdx));
    expect(url).toContain("dateFrom: effectiveDateFrom || undefined,");
    expect(url).toContain("dateTo: effectiveDateTo || undefined,");
    expect(src.slice(src.indexOf("shouldIncludeOrthanc({"), src.indexOf("});", src.indexOf("shouldIncludeOrthanc({"))))
      .toContain("dateFrom: effectiveDateFrom,");
  });

  it("the client-side pass filters on the same effective window", () => {
    const guard = src.indexOf("if (effectiveDateFrom || effectiveDateTo) {");
    expect(guard).toBeGreaterThan(0);
    expect(
      src.indexOf(
        "studyDateInRange(e.studyDate, e.createdAt, effectiveDateFrom, effectiveDateTo)",
        guard,
      ),
    ).toBeGreaterThan(guard);
    // The raw state must not survive as a predicate — it is what quietly
    // emptied the list under a name search.
    expect(src).not.toContain("studyDateInRange(e.studyDate, e.createdAt, dateFrom, dateTo)");
  });

  it("a paused window is not displayed as still pressed", () => {
    const chipsIdx = src.indexOf('data-testid="worklist-quick-date-presets"');
    const chips = src.slice(chipsIdx, src.indexOf("</div>", chipsIdx));
    expect(chips).toContain("!windowSuppressedBySearch &&");
    expect(chips).toContain("activeDatePresetLabel(dateFrom, dateTo) === p.label");
    const trigger = src.indexOf('? "All dates"', chipsIdx);
    expect(trigger).toBeGreaterThan(chipsIdx);
    expect(src.indexOf("</Button>", trigger)).toBeGreaterThan(trigger);
  });

  it("Clear drops the window and the fact that it was chosen", () => {
    expect(src).toContain("setDateTo(\"\");\n                    setDateWindowExplicit(false);");
    expect(src).toContain(
      'setDateFrom(""); setDateTo(""); setDateWindowExplicit(false); }}',
    );
  });
});

describe("the date window sits where it can actually be seen", () => {
  // It was the last item in a flex-nowrap toolbar, so on the operator's laptop
  // the control that decides which days exist was pushed off the right edge.
  it("the chips and the Dates popover follow the search box, ahead of the selects", () => {
    const searchBox = src.indexOf('placeholder="Search patient, accession..."');
    const chipsIdx = src.indexOf('data-testid="worklist-quick-date-presets"');
    const statusSelect = src.indexOf("<Select value={statusFilter}");
    expect(searchBox).toBeGreaterThan(0);
    expect(chipsIdx).toBeGreaterThan(searchBox);
    expect(chipsIdx).toBeLessThan(statusSelect);
    const popoverIdx = src.indexOf("<Popover>", chipsIdx);
    expect(popoverIdx).toBeGreaterThan(chipsIdx);
    expect(popoverIdx).toBeLessThan(statusSelect);
  });

  it("the toolbar row scrolls instead of clipping, and the date group carries no ml-auto", () => {
    expect(
      src.indexOf('<div className="flex flex-nowrap items-center gap-1 overflow-x-auto pb-0.5">'),
    ).toBeGreaterThan(0);
    expect(
      src.indexOf('<div className="flex items-center gap-1 shrink-0" data-testid="worklist-quick-date-presets">'),
    ).toBeGreaterThan(0);
  });
});

describe("an empty list names what filtered, not whose token is missing", () => {
  // A 401 has its own red panel. The old sentence blamed "auth token / filters"
  // for every zero, which is how a two-day window read as a broken search.
  it("the misleading sentence is gone", () => {
    expect(src).not.toContain("Check auth token / filters above.");
    expect(src).not.toContain("Try clearing search, widening dates, or enabling Orthanc archive.");
  });

  it("the reason states the modality and the window that produced the zero", () => {
    const derive = src.indexOf("const activeWindowLabel =");
    expect(derive).toBeGreaterThan(0);
    const block = src.slice(derive, src.indexOf("widen the dates or modality", derive));
    expect(block).toContain('"all dates (the default window pauses while you search)"');
    expect(block).toContain("No study matches");
    expect(block).toContain("studies exist in the database, so nothing failed");
    const emptyIdx = src.indexOf("trulyEmpty && !showSentinel");
    expect(src.indexOf("{emptyStateReason}", emptyIdx)).toBeGreaterThan(emptyIdx);
  });
});
