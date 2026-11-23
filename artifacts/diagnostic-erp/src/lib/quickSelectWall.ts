/**
 * The Quick Select wall as one study-first read model.
 *
 * The settings page used to render four flat lists — every button, every
 * protocol, every chip, every measurement — in table order, filtered only by an
 * exact `studyType` string. Nothing in that arrangement answered the question
 * the radiologist actually asks ("what can I click for a Thyroid ultrasound?"),
 * and a box that writes Findings *and* an Impression appeared once, under
 * whichever row the database happened to sort first.
 *
 * This module answers that question instead: it groups every authored thing by
 * the study that owns it, then lists each box under every report section whose
 * text it actually writes, in the order the report is read — Technique,
 * Findings, Impression, Recommendation.
 *
 * The grouping is by `study_tab_id` with the tab's *name* as the fallback,
 * because that is exactly how the reporting workspace resolves a study:
 * `useReportingStudySetup` builds its region list from active tabs only, so a
 * box whose tab is switched off cannot be reached from any study — the wall has
 * to say so rather than hide it. A blank `studyType` is not "unassigned": the
 * factory writes `study_type = ''` as the sentinel for "every region"
 * (`quickSelectBoxCatalogue.ts` maps it to an unscored tile, which survives for
 * all of them), so those rows form their own honest group.
 */
import type {
  QuickClinicalHistoryChip,
  QuickFinding,
  QuickMeasurement,
  QuickProtocol,
  QuickStudyTab,
} from "@/components/radiology/QuickFindingsPanel";
import { quickSelectBoxField } from "@/lib/zai-workspace/quickSelectBoxCatalogue";
import { matchStudyRegion } from "./studyRegion";

/** The report sections the wall lists boxes under, in the order the report reads. */
export const WALL_SECTION_ORDER = ["technique", "findings", "impression", "recommendation"] as const;
export type WallSection = (typeof WALL_SECTION_ORDER)[number];

/** How each section is titled on screen — the words the report itself uses. */
export const WALL_SECTION_LABEL: Record<WallSection, string> = {
  technique: "Technique",
  findings: "Findings",
  impression: "Impression",
  recommendation: "Recommendation",
};

/**
 * Where a group's boxes actually reach a radiologist.
 *
 * `active` — its tab is switched on, so a study that resolves to this region
 * offers the wall. `hidden` — the tab exists but is switched off: every box
 * under it is authored content nobody can click. `shared` — no region, so it is
 * offered under every region. `unfiled` — the row names a study no tab has.
 */
export type WallGroupStatus = "active" | "hidden" | "shared" | "unfiled";

export interface WallBoxEntry {
  box: QuickFinding;
  /** The section this row is listed under. */
  section: WallSection;
  /**
   * False for a box that writes this section but is offered in the strip under a
   * different one — the row says which, because `field`, not the text, decides
   * which section's strip renders it.
   */
  offeredHere: boolean;
  /** A box with no sentence in any section: it exists, it writes nothing. */
  writesNothing: boolean;
  /**
   * The label of the box this one hangs under (`parent_id`), or null. Structured
   * children — a grade, an include-list — write no text of their own, so this is
   * the only thing that explains why a row sits in the wall with nothing to
   * insert.
   */
  childOf: string | null;
}

export interface WallGroup<T = QuickFinding> {
  key: string;
  name: string;
  tabId: number | null;
  status: WallGroupStatus;
  sortOrder: number;
  sections: Record<WallSection, WallBoxEntry[]>;
  protocols: QuickProtocol[];
  chips: QuickClinicalHistoryChip[];
  measurements: QuickMeasurement[];
  /** The distinct boxes in this group, in the same order the sections list them. */
  boxes: QuickFinding[];
  /** Distinct boxes in this group, across all four sections. */
  boxCount: number;
}

export interface QuickSelectWall {
  groups: WallGroup[];
  /** Groups a study can reach today: switched-on tabs plus the shared boxes. */
  reachable: WallGroup[];
  /** Switched-off tabs and rows that name no study tab — collapsed by default. */
  collapsed: WallGroup[];
  /** Boxes the wall could not place under a switched-on tab. */
  unreachableBoxCount: number;
  totalBoxCount: number;
}

export interface WallInput {
  tabs: QuickStudyTab[];
  findings: QuickFinding[];
  protocols: QuickProtocol[];
  chips: QuickClinicalHistoryChip[];
  measurements: QuickMeasurement[];
}

const SHARED_KEY = "shared";
const SHARED_NAME = "Every study";

/** The column each section's own sentence lives in. */
const SECTION_TEXT: Record<WallSection, keyof QuickFinding> = {
  technique: "techniqueText",
  findings: "findingText",
  impression: "impressionText",
  recommendation: "recommendationText",
};

const text = (v: unknown): string => String(v ?? "").trim();

/** Case-insensitive, whitespace-normalised name equality — the tab's own key. */
const normalise = (v: unknown): string => text(v).toLowerCase().replace(/\s+/g, " ");

/**
 * Which of the four sections this box writes sentences into.
 *
 * Driven by the text, not by `field`. The factory content packs themselves
 * insert a row with both `finding_text` and `impression_text` while never
 * naming the column, so `field` falls to its schema default of `findings`
 * (`migrations/zzz_add_usg_gold_standard_content.sql:181`,
 * `lib/db/src/schema/radiologyQuickFindings.ts:93`). Grouping by `field` would
 * therefore file a box that concludes the report under Findings and leave the
 * Impression list looking empty.
 * A box with no text anywhere keeps a row under Findings rather than vanishing:
 * it is authored content, and a wall that hides it cannot be curated.
 */
export function wallSectionsFor(box: QuickFinding): WallSection[] {
  const sections = WALL_SECTION_ORDER.filter((section) => text(box[SECTION_TEXT[section]]).length > 0);
  return sections.length > 0 ? sections : ["findings"];
}

/** The sentence a box writes into one section — what its row under that heading shows. */
export function wallSectionText(box: QuickFinding, section: WallSection): string {
  return text(box[SECTION_TEXT[section]]);
}

/**
 * The group one authored row belongs to.
 *
 * `study_tab_id` is authoritative — the schema says so and it is what a tab
 * rename rewrites (`resolveStudyTab.syncChildStudyTypeForTabRename`). The name
 * is the fallback for rows the seed wrote with a region but no id, so a rename
 * cannot strand a box twice over.
 */
function groupRefFor(
  row: { studyType: string; studyTabId?: number | null },
  tabsById: Map<number, QuickStudyTab>,
  tabsByName: Map<string, QuickStudyTab>,
): { key: string; tab: QuickStudyTab | null; unfiledName: string } {
  const byId = row.studyTabId == null ? undefined : tabsById.get(row.studyTabId);
  if (byId) return { key: `tab:${byId.id}`, tab: byId, unfiledName: "" };
  const name = text(row.studyType);
  if (!name) return { key: SHARED_KEY, tab: null, unfiledName: "" };
  const byName = tabsByName.get(normalise(name));
  if (byName) return { key: `tab:${byName.id}`, tab: byName, unfiledName: "" };
  return { key: `unfiled:${normalise(name)}`, tab: null, unfiledName: name };
}

const emptySections = (): Record<WallSection, WallBoxEntry[]> => ({
  technique: [],
  findings: [],
  impression: [],
  recommendation: [],
});

const byOrderThenLabel = (
  a: { sortOrder: number; label?: string; name?: string; displayLabel?: string },
  b: { sortOrder: number; label?: string; name?: string; displayLabel?: string },
): number => a.sortOrder - b.sortOrder
  || text(a.label ?? a.name ?? a.displayLabel).localeCompare(text(b.label ?? b.name ?? b.displayLabel));

/**
 * The wall the settings page renders.
 *
 * Groups come out in reading order: switched-on tabs in the workspace's own
 * order (sortOrder, then name — the order `availableStudyTabs` builds the
 * region picker from), then the boxes offered to every study, then the rows
 * that name no study, then the switched-off tabs by name. Hidden groups are
 * returned rather than dropped: their boxes are the clinic's authored wording,
 * and dropping them hid them from the one person who can switch the study back on.
 */
export function buildQuickSelectWall(input: WallInput): QuickSelectWall {
  const tabs = input.tabs ?? [];
  const tabsById = new Map(tabs.map((tab) => [tab.id, tab]));
  const tabsByName = new Map(tabs.map((tab) => [normalise(tab.name), tab]));
  const findings = input.findings ?? [];
  // A structured child names its parent by id only, and the parent can live in a
  // different group, so the label has to come from the whole catalogue.
  const labelsById = new Map(findings.map((box) => [box.id, box.label]));

  const groups = new Map<string, WallGroup>();
  const groupFor = (ref: { key: string; tab: QuickStudyTab | null; unfiledName: string }): WallGroup => {
    const existing = groups.get(ref.key);
    if (existing) return existing;
    const created: WallGroup = {
      key: ref.key,
      name: ref.tab?.name ?? (ref.key === SHARED_KEY ? SHARED_NAME : ref.unfiledName),
      tabId: ref.tab?.id ?? null,
      status: ref.key === SHARED_KEY
        ? "shared"
        : ref.tab
          ? ref.tab.isActive ? "active" : "hidden"
          : "unfiled",
      sortOrder: ref.tab?.sortOrder ?? 0,
      sections: emptySections(),
      protocols: [],
      chips: [],
      measurements: [],
      boxes: [],
      boxCount: 0,
    };
    groups.set(ref.key, created);
    return created;
  };

  for (const box of findings) {
    const group = groupFor(groupRefFor(box, tabsById, tabsByName));
    const sections = wallSectionsFor(box);
    // One box, listed once per section it writes — so the box that has nothing
    // to write is still a row, under Findings, marked as such.
    const writesNothing = WALL_SECTION_ORDER.every((s) => text(box[SECTION_TEXT[s]]).length === 0);
    const childOf = box.parentId != null ? labelsById.get(box.parentId) ?? null : null;
    for (const section of sections) {
      group.sections[section].push({
        box,
        section,
        offeredHere: quickSelectBoxField(box) === section,
        writesNothing,
        childOf,
      });
    }
    group.boxes.push(box);
    group.boxCount += 1;
  }

  for (const protocol of input.protocols ?? []) {
    groupFor(groupRefFor(protocol, tabsById, tabsByName)).protocols.push(protocol);
  }
  for (const chip of input.chips ?? []) {
    groupFor(groupRefFor(chip, tabsById, tabsByName)).chips.push(chip);
  }
  // Measurements have no study_tab_id column at all, so they key off the name.
  for (const measurement of input.measurements ?? []) {
    groupFor(groupRefFor({ studyType: measurement.studyType, studyTabId: null }, tabsById, tabsByName))
      .measurements.push(measurement);
  }

  const ordered = [...groups.values()].sort((a, b) => {
    const rank = (g: WallGroup): number => (g.status === "active" ? 0 : g.status === "shared" ? 1 : g.status === "unfiled" ? 2 : 3);
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    if (a.status === "active") return a.sortOrder - b.sortOrder || a.name.localeCompare(b.name);
    return a.name.localeCompare(b.name);
  });
  for (const group of ordered) {
    for (const section of WALL_SECTION_ORDER) group.sections[section].sort((x, y) => byOrderThenLabel(x.box, y.box));
    group.boxes.sort(byOrderThenLabel);
    group.protocols.sort(byOrderThenLabel);
    group.chips.sort(byOrderThenLabel);
    group.measurements.sort(byOrderThenLabel);
  }

  return {
    groups: ordered,
    reachable: ordered.filter((g) => g.status === "active" || g.status === "shared"),
    collapsed: ordered.filter((g) => g.status === "hidden" || g.status === "unfiled"),
    unreachableBoxCount: ordered
      .filter((g) => g.status !== "active" && g.status !== "shared")
      .reduce((total, g) => total + g.boxCount, 0),
    totalBoxCount: (input.findings ?? []).length,
  };
}

/**
 * The wall narrowed to a search, with the search's reach.
 *
 * A query searches every group, including the switched-off and unfiled ones, and
 * a box that matches is shown under every section it writes — the complaint this
 * answers is that a button exists somewhere and nobody can find it. When the
 * query names a study, that whole study is shown; when it names wording, only
 * the matching boxes survive, so the result list reads as matches rather than as
 * a second copy of the wall.
 */
export function filterQuickSelectWall(wall: QuickSelectWall, query: string): QuickSelectWall {
  const q = normalise(query);
  if (!q) return wall;
  const hits = (box: QuickFinding): boolean =>
    normalise(box.label).includes(q)
    || normalise(box.mnemonic).includes(q)
    || normalise(box.findingText).includes(q)
    || normalise(box.impressionText).includes(q)
    || normalise(box.techniqueText).includes(q)
    || normalise(box.recommendationText).includes(q);

  const groups = wall.groups.flatMap((group) => {
    const named = normalise(group.name).includes(q);
    const next: WallGroup = {
      ...group,
      sections: emptySections(),
      protocols: named ? group.protocols : [],
      chips: named ? group.chips : [],
      measurements: named ? group.measurements : [],
      // A search that matched three of a study's ten boxes must not let the
      // filing action write all ten.
      boxes: named ? group.boxes : group.boxes.filter(hits),
      boxCount: 0,
    };
    const distinct = new Set<number>();
    for (const section of WALL_SECTION_ORDER) {
      next.sections[section] = named
        ? group.sections[section]
        : group.sections[section].filter((entry) => hits(entry.box));
      for (const entry of next.sections[section]) distinct.add(entry.box.id);
    }
    next.boxCount = distinct.size;
    const rows = WALL_SECTION_ORDER.reduce((n, s) => n + next.sections[s].length, 0);
    if (rows === 0 && !named && next.protocols.length + next.chips.length + next.measurements.length === 0) return [];
    return [next];
  });
  return {
    ...wall,
    groups,
    reachable: groups.filter((g) => g.status === "active" || g.status === "shared"),
    collapsed: groups.filter((g) => g.status === "hidden" || g.status === "unfiled"),
  };
}

/**
 * The tab a box with no `study_tab_id` should be filed under, or null.
 *
 * `matchStudyRegion` is the product's own examination-name matcher — the one the
 * workspace uses to decide which region a booked study is. Reusing it is the
 * whole point: it refuses a hint that names several studies at once — "Chest"
 * against two switched-on chest films — instead of guessing, so
 * filing a box can never put Pneumothorax wording under the PA view on a
 * probability. Where it does answer, the answer is a switched-on tab,
 * because filing a box under a hidden tab leaves it exactly as unreachable as it
 * was. A blank `studyType` is never a candidate: it means "every study".
 */
export function proposeStudyTabForBox(
  box: { studyType: string; studyTabId?: number | null },
  tabs: QuickStudyTab[],
): QuickStudyTab | null {
  if (box.studyTabId != null) return null;
  const name = text(box.studyType);
  if (!name) return null;
  const activeNames = tabs.filter((tab) => tab.isActive).map((tab) => tab.name);
  const match = matchStudyRegion(name, activeNames);
  if (!match) return null;
  return tabs.find((tab) => tab.name === match) ?? null;
}

/**
 * What the decision panel shows for one unfiled study name.
 *
 * A switched-on tab is a choice when one of the two names contains the other as
 * a phrase — `X-Ray Knee AP/Lat` and `X-Ray Knee` one way, `Chest` and
 * `X-Ray Chest PA` the other. Both directions matter: containment in one
 * direction alone would strand the views-only name (its tab is the shorter
 * string) or the abbreviation (the tab is the longer one), and the whole point
 * is to offer the two or three studies that name rather than every study the
 * clinic has.
 *
 * `matchAllStudyRegions` is NOT used here even though it is the product's
 * coverage reader: measured against these fixtures it answers "Chest" with only
 * `X-Ray Chest PA`, because it still picks ONE region per clause. Using it as a
 * shortlist would have made the panel preselect the PA film for wording that
 * belongs to both, which is the mistake this function exists to avoid.
 *
 * `proposal` is the row selected in the dropdown before anyone touches it: the
 * matcher's single unambiguous answer, or the only study in the shortlist. When
 * the shortlist holds several studies and the matcher refused, nothing is
 * preselected — the clinic decides, not a probability.
 */
export function filingChoicesForName(
  name: string,
  tabs: QuickStudyTab[],
): { proposal: QuickStudyTab | null; candidates: QuickStudyTab[] } {
  const active = tabs.filter((tab) => tab.isActive)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
  const hint = text(name);
  if (!hint) return { proposal: null, candidates: [] };
  const candidates = active.filter((tab) =>
    matchStudyRegion(hint, [tab.name]) !== null || matchStudyRegion(tab.name, [hint]) !== null);
  const strict = proposeStudyTabForBox({ studyType: hint }, tabs);
  return {
    proposal: strict ?? (candidates.length === 1 ? candidates[0]! : null),
    candidates: candidates.length > 0 ? candidates : active,
  };
}
