import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/fetchApi";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Zap, Settings2, Star, Ruler, Lightbulb, Search, SlidersHorizontal, Check, Plus, Pencil } from "lucide-react";
import { Link } from "wouter";
import type { Side } from "@/lib/sideSwap";
import { EMPTY_INSTANCE, type AbnormalityInstance } from "@/lib/abnormalityEngine";
import { parseQuestions, type StructuredFindingInput } from "@/lib/structuredFindings";
import { computeChecklistStatus, summarizeChecklist, parseChecklist } from "@/lib/checklistEngine";
import { filterRegionNamesForModality, matchStudyRegion } from "@/lib/studyRegion";
import { contentStudyTypes } from "@/lib/reportingStudyContext";
import { quickFindingsForStudyTab } from "@/lib/pickQuickProtocol";
import { hasHistoryChipContribution } from "@/lib/clinicalHistoryText";
import { isClinicalHistoryBox } from "@/lib/zai-workspace/quickSelectTilePayload";
import { quickSelectBoxSentence, quickSelectBoxWrittenText } from "@/lib/zai-workspace/quickSelectBoxCatalogue";
import {
  QUICK_SELECT_SEVERITIES,
  STANDARD_SPINE_LEVELS,
  quickSelectParametersIn,
} from "@/lib/zai-workspace/quickSelectParameterContract";
import WorkspaceQuickFindingEditor from "./WorkspaceQuickFindingEditor";

/**
 * QuickFindingsPanel — Smart Reporting side panel (Phase 2).
 *
 * Layers, top to bottom:
 *   Search box ("/" to focus)        — filters buttons + measurements live
 *   Side selector (Left/Right/Bilat) — laterality applied at insert time
 *   Study tabs (multi-select, merge) — Ctrl+1..9
 *   ★ Favorites strip                — per-radiologist, always first
 *   Suggested strip                  — related findings for current selection
 *   Finding buttons                  — Alt+1..9 owned by parent workspace strip
 *   Measurements                     — click → type value → inserted
 *
 * Insert/remove safety is owned by the parent (the workspace keeps a map of
 * exactly-inserted text per button, so deselect removes precisely what was
 * inserted even if the side selector changed since). The panel only reports
 * intents upward: onToggle(finding, nowSelected) and onMeasurement(text).
 */

export type QuickFinding = {
  id: number;
  studyType: string;
  studyTabId?: number | null;
  label: string;
  findingText: string;
  impressionText: string;
  techniqueText: string;
  recommendationText: string;
  icdCode: string | null;
  tags: string;
  suggests: string;
  properties: string;
  category: string | null;
  // Phase 6 Smart Findings: structured section this finding maps to, mutual-
  // exclusion group, and optional baseline sentence it supersedes.
  anatomicalSection: string;
  conflictGroup: string;
  baselineReplaces: string;
  /**
   * The clinical concept this box owns, from the concept registry. Empty for a
   * box nobody has assigned one — which is a permanent, legitimate state, not a
   * gap to paper over: the boxes a clinic already had keep working through their
   * text, and no concept is inferred for them behind the radiologist's back.
   */
  concept: string;
  /**
   * The report section this box writes its own sentence into, the mnemonic the
   * chip shows and the modality it is scoped to. All three are `NOT NULL` on
   * `radiology_quick_findings` and `toWireBox` spreads every column, so they are
   * always present on the wire — optional here only because a hand-built fixture
   * in a test is allowed to omit them, and because a reader that could not name
   * them is how a box's own `field` came to be ignored and its sentence offered
   * under the wrong section.
   */
  field?: string | null;
  mnemonic?: string | null;
  scopeModality?: string | null;
  parentId?: number | null;
  sonKind?: string;
  // Phase 6.2 Structured Finding Assistant: JSON question definitions. Non-empty
  // → clicking opens a dialog to collect values before generating the text.
  questionsJson: string;
  structuredInput?: StructuredFindingInput;
  sortOrder: number;
  isActive: boolean;
  // ── Factory provenance (set by the API's toWireBox on every box) ────────────
  /**
   * "built-in": the shipped wording, untouched. "your-version": the clinic
   * edited it — the shipped wording is still one "Restore defaults" press away
   * and (since the seed's RESYNC rule) always the CURRENT revision. "your-box":
   * the clinic wrote it, nothing to restore. Optional here for the same reason
   * the other wire columns are: a hand-built test fixture may omit them.
   */
  provenance?: "built-in" | "your-version" | "your-box" | null;
  /** True when a factory snapshot exists — i.e. Restore defaults is a real action. */
  hasFactoryDefault?: boolean;
};

export type QuickStudyTab = {
  id: number;
  name: string;
  sortOrder: number;
  isActive: boolean;
  techniqueText: string;
  normalText: string;
};

export type QuickMeasurement = {
  id: number;
  studyType: string;
  label: string;
  templateText: string;
  unit: string;
  sortOrder: number;
  isActive: boolean;
};

export type QuickProtocol = {
  id: number;
  name: string;
  studyType: string;
  studyTabId?: number | null;
  modality: string;
  checklistJson: string;
  techniqueText: string;
  normalText: string;
  recommendationText: string;
  requiredMeasurements: string;
  isGoldStandard: boolean;
  isDefault: boolean;
  sortOrder: number;
  isActive: boolean;
};

// Clinical History quick-select chip — short label shown on the chip, longer
// insertedText dropped into the Clinical History field. Authoritative link:
// studyTabId → radiology_study_tabs.id (studyType is denormalized display).
export type QuickClinicalHistoryChip = {
  id: number;
  studyType: string;
  studyTabId?: number | null;
  displayLabel: string;
  insertedText: string;
  sortOrder: number;
  isActive: boolean;
};

export type QuickSelectData = {
  tabs: QuickStudyTab[];
  findings: QuickFinding[];
  measurements: QuickMeasurement[];
  protocols: QuickProtocol[];
  clinicalHistory: QuickClinicalHistoryChip[];
};
type FavoriteRow = { id: number; findingId: number; sortOrder: number };

export { mergeBlock, removeBlock, mergeImpression, removeImpression } from "@/lib/quickFindingsMerge";
import { rankSuggestions, type LearnedPattern } from "@/lib/learningEngine";

interface Props {
  selectedIds: Set<number>;
  /** Ledger patches whose lastRendered is not in findings — chip shows "manual kept". */
  blockedIds?: Set<number>;
  onToggle: (finding: QuickFinding, nowSelected: boolean) => void;
  /** Structured Finding Assistant: a finding with configured questions routes
   *  its click here (to open the compact dialog) instead of toggling directly.
   *  Findings without questions still toggle immediately (fewest clicks). */
  onFindingClick?: (finding: QuickFinding) => void;
  /** Double-click: edit finding/impression text for THIS STUDY only before insert. */
  onEditBeforeInsert?: (finding: QuickFinding) => void;
  onMeasurement?: (templateText: string, value: string) => void;
  /** The side every sided box inserts with. "" is a real state and the common
   *  one on opening: no laterality is assumed, so a box that asks for a side
   *  refuses with a toast naming it until the radiologist presses one below. */
  side: Side | "";
  onSideChange: (side: Side) => void;
  disabled?: boolean;
  initialStudyHint?: string | null;
  isAdmin?: boolean;
  /** Phase 4 engine: per-selected-button structured properties. */
  instances?: Map<number, AbnormalityInstance>;
  onUpdateInstance?: (finding: QuickFinding, patch: Partial<AbnormalityInstance>) => void;
  /** Fired when a selected tab has an auto-technique text configured. */
  onAutoTechnique?: (text: string) => void;
  /** One-click baseline normals for a tab. */
  onInsertNormals?: (text: string) => void;
  /** Phase 5: active protocol (drives checklist + its own technique/normal/
   *  recommendation, which take precedence over the generic tab-level ones
   *  while a protocol is selected). */
  activeProtocolId?: number | null;
  onProtocolChange?: (protocol: QuickProtocol | null) => void;
  onChecklistChange?: (percent: number, remaining: string[]) => void;
  /** Phase 5: called when the radiologist accepts a learned suggestion —
   *  parent decides where the text goes (Recommendation, by convention). */
  onAcceptLearnedSuggestion?: (text: string) => void;
  /** M1.4 — fired once when the quick-select dataset loads, so the parent
   *  can rehydrate persisted selections (needs the finding templates to seed
   *  exact-match removal state). Read-only exposure; no behavior change. */
  onFindingsLoaded?: (findings: QuickFinding[]) => void;
  /** M1.6B2 — voice "search finding <term>": the parent bumps seq with a new
   *  term and the panel adopts it as the search text. Display-only control of
   *  the SAME search state the keyboard uses — no second search path. */
  externalSearch?: { seq: number; term: string } | null;
  /** When set, study tabs are controlled by the parent (multi-region merge). */
  selectedRegions?: string[];
  /** Parent-owned region toggle — merges technique across regions. */
  onRegionToggle?: (regionName: string) => void;
  /**
   * The workspace already owns the region in its Region / Study / Report Format
   * section, so the panel collapses its own region grid to a single
   * "Region — Brain · Change region" line. Every region control is still here,
   * one click behind "Change region".
   */
  compactRegions?: boolean;
  /** Authoritative Study Tab from Section 1 — scopes findings by study_tab_id. */
  selectedStudyTabId?: number | null;
  selectedStudyTabName?: string | null;
  /**
   * The Clinical History section's current text. A box authored for that section
   * writes no ledger row — the section is its own state — so this is how such a
   * box reads as selected. It is the same source the Clinical History chips
   * already read, which is the only reason a box and a chip cannot disagree about
   * what the report says.
   */
  clinicalHistoryText?: string;
}

const SIDES: Array<{ value: Side; label: string }> = [
  { value: "left", label: "Left" },
  { value: "right", label: "Right" },
  { value: "bilateral", label: "Bilateral" },
];

/**
 * The property chips for one box — its severity and its spine level.
 *
 * This row used to be UNREACHABLE: it returned null unless the parent passed
 * `onUpdateInstance`, and no call site in the repository ever did, so no box
 * ever showed a chip. Meanwhile the boundary that applies these boxes refuses
 * the click when a sentence asks for a level or a severity nobody chose
 * (`unresolvedQuickSelectParameters` → `applyPathologyOverlay` → "refused"), and
 * the refusal tells the radiologist to "pick it in the Quick Select bar" — a
 * control this surface did not have. Measured on the live catalogue: 84 active
 * boxes write `{level}` and 17 write `{severity}`.
 *
 * What is asked is read from the box's OWN sentences, with the same function the
 * strip's chips and the store's guard use, rather than from the `properties`
 * column: 18 of those 84 level boxes do not declare "level" in `properties` at
 * all, and that column is free text the editor does not validate. Deriving the
 * chips from one source and the refusal from another is how a box ends up
 * asking for something no chip offers — the defect the strip already documents.
 *
 * `side` is deliberately NOT here. This panel has one laterality control, the
 * study-wide `quick-side-row` above, and every box clicked here is written with
 * it (`handleQuickToggle`'s `{ side: quickSide }`), which is also what
 * `relateralizePatches` moves when that row changes. A second, per-box side
 * answer would put two authorities on one sentence.
 *
 * `{chronicity}` and `{value}` are not here either: this boundary resolves only
 * the three parameters named in `QuickSelectParameterValues`, and those two are
 * filled by the surfaces that already do it — the structured-details dialog,
 * macro variables, measurement insertion. In the live catalogue exactly one
 * active box asks for either, and it is a structured one.
 *
 * Module scope, not inside the panel: see the note above `FindingButton`.
 */
export function PropertyChips({
  f, structured, disabled, inst, onUpdateInstance,
}: {
  f: QuickFinding;
  structured: boolean;
  disabled?: boolean;
  inst: AbnormalityInstance;
  onUpdateInstance: (finding: QuickFinding, patch: Partial<AbnormalityInstance>) => void;
}) {
  // Structured findings collect their values in the dialog, not via these
  // free-standing chips — so the chip row is suppressed for them.
  if (structured) return null;
  const asked = quickSelectParametersIn(quickSelectBoxWrittenText(f));
  const showSeverity = asked.has("severity");
  const showLevel = asked.has("level");
  if (!showSeverity && !showLevel) return null;
  const chip = (active: boolean) =>
    `text-[9px] px-1.5 py-0.5 rounded border transition-colors ${
      active ? "bg-primary text-primary-foreground border-primary" : "bg-background text-muted-foreground hover:bg-muted/50"
    }`;
  return (
    <div className="flex flex-wrap items-center gap-1 pl-4 pb-1" data-testid={`quick-props-${f.id}`}>
      <span className="text-[9px] font-semibold uppercase tracking-wider text-muted-foreground">
        This box needs
      </span>
      {showSeverity && QUICK_SELECT_SEVERITIES.map((s) => (
        <button
          key={s}
          type="button"
          className={chip(inst.severity === s)}
          disabled={disabled}
          data-testid={`quick-severity-${f.id}-${s}`}
          onClick={() => onUpdateInstance(f, { severity: inst.severity === s ? "" : s })}
        >
          {s[0].toUpperCase() + s.slice(1)}
        </button>
      ))}
      {showLevel && (
        <>
          <input
            list={`quick-level-options-${f.id}`}
            value={inst.level}
            disabled={disabled}
            placeholder="Level (e.g. L2-L3)"
            data-testid={`quick-level-${f.id}`}
            aria-label={`Spine level for ${f.label}`}
            onChange={(e) => onUpdateInstance(f, { level: e.target.value })}
            className="h-5 w-24 text-[9px] border rounded px-1 bg-background"
          />
          <datalist id={`quick-level-options-${f.id}`}>
            {STANDARD_SPINE_LEVELS.map((l) => (
              <option key={l} value={l} />
            ))}
          </datalist>
        </>
      )}
    </div>
  );
}

export default function QuickFindingsPanel({
  selectedIds, blockedIds, onToggle, onFindingClick, onEditBeforeInsert, onMeasurement, side, onSideChange, disabled, initialStudyHint, isAdmin,
  instances, onUpdateInstance, onAutoTechnique, onInsertNormals,
  activeProtocolId, onProtocolChange, onChecklistChange, onAcceptLearnedSuggestion,
  onFindingsLoaded, externalSearch, selectedRegions, onRegionToggle, compactRegions = false,
  selectedStudyTabId, selectedStudyTabName, clinicalHistoryText = "",
}: Props) {
  const qc = useQueryClient();
  const searchRef = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState("");
  const clickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [catalogEditor, setCatalogEditor] = useState<QuickFinding | null | "new">(null);
  const [showRegionPicker, setShowRegionPicker] = useState(false);

  /** A finding declaring questions needs details before it renders. */
  const isStructured = (f: QuickFinding) => parseQuestions(f.questionsJson).length > 0;
  /**
   * Whether this box is already on the report.
   *
   * A body box is on the report when its ledger row is there, which is what
   * `selectedIds` carries. A clinical-history box writes no ledger row — the
   * Clinical History section is one free-text field with no per-box record — so
   * it reads from the section's own text, by the same predicate
   * `ClinicalHistoryChipStrip` uses. Without this the box would click, write its
   * indication, and sit there looking unselected forever, inviting a second click
   * that takes it back off.
   */
  const isFindingActive = (f: QuickFinding) => selectedIds.has(f.id)
    || (isClinicalHistoryBox(f)
      && hasHistoryChipContribution(clinicalHistoryText, quickSelectBoxSentence(f, "clinicalHistory")));
  /** Click intent: open the details dialog for structured findings (fewest
   *  clicks — only when needed), otherwise toggle immediately. */
  const activateFinding = (f: QuickFinding) => {
    if (isStructured(f) && onFindingClick) onFindingClick(f);
    else onToggle(f, !isFindingActive(f));
  };

  /** Debounce single-click so double-click can open study-local edit instead. */
  function handleFindingPointer(f: QuickFinding) {
    if (clickTimerRef.current) {
      clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }
    clickTimerRef.current = setTimeout(() => {
      clickTimerRef.current = null;
      activateFinding(f);
    }, 280);
  }

  function handleFindingDoubleClick(f: QuickFinding) {
    if (clickTimerRef.current) {
      clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }
    if (onEditBeforeInsert) onEditBeforeInsert(f);
    else activateFinding(f);
  }

  // M1.6B2 — adopt a voice-driven search term (one adoption per seq bump).
  const externalSearchSeqRef = useRef(0);
  useEffect(() => {
    if (!externalSearch || externalSearch.seq === externalSearchSeqRef.current) return;
    externalSearchSeqRef.current = externalSearch.seq;
    setSearch(externalSearch.term);
  }, [externalSearch]);

  const { data, isLoading } = useQuery<QuickSelectData>({
    queryKey: ["radiology-quick-select"],
    queryFn: () => api.get("/api/radiology/quick-select"),
    staleTime: 5 * 60_000,
  });

  // M1.4 — expose the loaded finding templates once per dataset so the
  // workspace can rehydrate persisted Quick Select selections.
  const findingsLoadedRef = useRef(false);
  useEffect(() => {
    if (findingsLoadedRef.current || !data?.findings?.length || !onFindingsLoaded) return;
    findingsLoadedRef.current = true;
    onFindingsLoaded(data.findings);
  }, [data, onFindingsLoaded]);

  // Per-radiologist favorites — separate, uncached, user-specific endpoint.
  const { data: favoriteRows = [] } = useQuery<FavoriteRow[]>({
    queryKey: ["radiology-quick-favorites"],
    queryFn: () => api.get("/api/radiology/quick-select/favorites"),
    staleTime: 60_000,
  });
  const favoriteIds = useMemo(() => new Set(favoriteRows.map((f) => f.findingId)), [favoriteRows]);

  const toggleFavorite = useMutation({
    mutationFn: ({ findingId, add }: { findingId: number; add: boolean }) =>
      add
        ? api.post(`/api/radiology/quick-select/favorites/${findingId}`, {})
        : api.delete(`/api/radiology/quick-select/favorites/${findingId}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["radiology-quick-favorites"] }),
  });

  const activeTabs = useMemo(() => {
    const tabs = (data?.tabs ?? []).filter((t) => t.isActive);
    // Hint is `${modality} ${studyDescription}` — first token is DICOM modality.
    const modalityToken = (initialStudyHint ?? "").trim().split(/\s+/)[0] ?? "";
    const allowed = new Set(filterRegionNamesForModality(tabs.map((t) => t.name), modalityToken));
    return tabs.filter((t) => allowed.has(t.name));
  }, [data, initialStudyHint]);
  const findingsById = useMemo(
    () => new Map((data?.findings ?? []).map((f) => [f.id, f])),
    [data],
  );
  const findingsByLabel = useMemo(() => {
    const m = new Map<string, QuickFinding[]>();
    for (const f of data?.findings ?? []) {
      const key = f.label.trim().toLowerCase();
      m.set(key, [...(m.get(key) ?? []), f]);
    }
    return m;
  }, [data]);

  // Multi-select tabs (initialized from study description hint once).
  const [selectedTabs, setSelectedTabs] = useState<Set<string> | null>(null);
  const effectiveTabs = useMemo(() => {
    if (selectedRegions && selectedRegions.length > 0) return new Set(selectedRegions);
    if (selectedTabs) return selectedTabs;
    if (!initialStudyHint || activeTabs.length === 0) return new Set<string>();
    // Shared region resolver (also used by the workspace) so the panel's
    // protocol dropdown and the workspace's chips/near-Technique dropdown all
    // pick the same region for a study.
    const match = matchStudyRegion(initialStudyHint, activeTabs.map((t) => t.name));
    return match ? new Set([match]) : new Set<string>();
  }, [selectedRegions, selectedTabs, initialStudyHint, activeTabs]);

  const contentTabs = useMemo(() => new Set(contentStudyTypes([...effectiveTabs])), [effectiveTabs]);

  function toggleTab(name: string) {
    if (onRegionToggle) {
      onRegionToggle(name);
      return;
    }
    const next = new Set(effectiveTabs);
    if (next.has(name)) next.delete(name);
    else {
      next.add(name);
      const tab = activeTabs.find((t) => t.name === name);
      if (tab?.techniqueText) onAutoTechnique?.(tab.techniqueText);
    }
    setSelectedTabs(next);
  }

  // ── Protocol Engine (Phase 5) ──────────────────────────────────────────────
  // Protocols available for the currently selected region(s). Selecting one
  // loads its own technique/normal/recommendation (parent applies these,
  // taking precedence over the tab-level generic ones) and activates its
  // checklist against the currently selected findings.
  const availableProtocols = useMemo(
    () => (data?.protocols ?? []).filter((p) => p.isActive && effectiveTabs.has(p.studyType)),
    [data, effectiveTabs],
  );
  const activeProtocol = useMemo(
    () => availableProtocols.find((p) => p.id === activeProtocolId) ?? null,
    [availableProtocols, activeProtocolId],
  );
  const checklist = useMemo(() => parseChecklist(activeProtocol?.checklistJson), [activeProtocol]);
  const selectedRefs = useMemo(
    () => [...selectedIds].map((id) => findingsById.get(id)).filter((f): f is QuickFinding => !!f).map((f) => ({ label: f.label, tags: f.tags })),
  // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedIds, findingsById],
  );
  const checklistStatus = useMemo(() => computeChecklistStatus(checklist, selectedRefs), [checklist, selectedRefs]);
  const checklistSummary = useMemo(() => summarizeChecklist(checklistStatus), [checklistStatus]);

  useEffect(() => {
    if (activeProtocol) onChecklistChange?.(checklistSummary.percent, checklistSummary.remaining);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeProtocol?.id, checklistSummary.percent, checklistSummary.remaining.join("|")]);

  const searchLower = search.trim().toLowerCase();
  // `quickSelectBoxWrittenText` is the four sentences one click can write, which
  // is the set a radiologist hunting for a box is searching. Testing only
  // `findingText` and `impressionText` made every Technique and Recommendation
  // box unfindable by its own text: they ship those two columns empty, so
  // "128-slice" and "contrast-enhanced" returned nothing while the box that says
  // them was in the list the whole time.
  const matchesSearch = (f: QuickFinding) =>
    !searchLower ||
    f.label.toLowerCase().includes(searchLower) ||
    f.tags.toLowerCase().includes(searchLower) ||
    quickSelectBoxWrittenText(f).toLowerCase().includes(searchLower);

  // When searching, look across ALL findings (universal search); otherwise
  // show the selected tabs' buttons (merged, tab order then sort order).
  const visibleFindings = useMemo(() => {
    if (!data) return [];
    const tabOrder = activeTabs.map((t) => t.name);
    if (searchLower) {
      return data.findings
        .filter((f) => f.isActive && matchesSearch(f))
        .sort((a, b) => {
          const ta = tabOrder.indexOf(a.studyType);
          const tb = tabOrder.indexOf(b.studyType);
          if (ta !== tb) return ta - tb;
          return a.sortOrder - b.sortOrder;
        });
    }
    if (selectedStudyTabId != null || selectedStudyTabName) {
      const regionName = selectedStudyTabName ?? [...effectiveTabs][0] ?? null;
      const { matched } = quickFindingsForStudyTab(data.findings, selectedStudyTabId ?? null, regionName);
      // A Study Tab with no boxes of its own falls through to the inherited pool
      // below rather than showing an empty panel. Dorso-Lumbar depends on this: it is
      // two regions in one booking, and the spine boxes it offered before it had a tab
      // of its own must not vanish when it gets one. Regions with their own rows return
      // above, unchanged.
      if (matched.length) return matched;
    }
    const pool = data.findings.filter((f) => f.isActive && contentTabs.has(f.studyType));
    return pool.sort((a, b) => {
      const ta = tabOrder.indexOf(a.studyType);
      const tb = tabOrder.indexOf(b.studyType);
      if (ta !== tb) return ta - tb;
      return a.sortOrder - b.sortOrder;
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, effectiveTabs, contentTabs, activeTabs, searchLower, selectedStudyTabId, selectedStudyTabName]);

  // Favorites strip: this radiologist's pinned buttons, always shown first.
  const favoriteFindings = useMemo(
    () =>
      favoriteRows
        .map((r) => findingsById.get(r.findingId))
        .filter((f): f is QuickFinding => !!f && f.isActive && matchesSearch(f)),
  // eslint-disable-next-line react-hooks/exhaustive-deps
    [favoriteRows, findingsById, searchLower],
  );
  const favoriteIdSet = useMemo(() => new Set(favoriteFindings.map((f) => f.id)), [favoriteFindings]);
  const mainFindings = visibleFindings.filter((f) => !favoriteIdSet.has(f.id));

  // Suggested strip: union of `suggests` labels across selected findings,
  // resolved same-study first, excluding already-selected buttons.
  const suggestedFindings = useMemo(() => {
    const out: QuickFinding[] = [];
    const seen = new Set<number>();
    for (const id of selectedIds) {
      const f = findingsById.get(id);
      if (!f?.suggests) continue;
      for (const rawLabel of f.suggests.split(",")) {
        const key = rawLabel.trim().toLowerCase();
        if (!key) continue;
        const candidates = findingsByLabel.get(key) ?? [];
        const pick =
          candidates.find((c) => c.studyType === f.studyType && c.isActive) ??
          candidates.find((c) => c.isActive);
        if (pick && !isFindingActive(pick) && !seen.has(pick.id)) {
          seen.add(pick.id);
          out.push(pick);
        }
      }
    }
    return out;
  }, [selectedIds, findingsById, findingsByLabel, clinicalHistoryText]);

  // Measurements for selected tabs (or all matching when searching).
  const visibleMeasurements = useMemo(() => {
    if (!data) return [];
    return data.measurements
      .filter((m) => m.isActive)
      .filter((m) =>
        searchLower
          ? m.label.toLowerCase().includes(searchLower)
          : contentTabs.has(m.studyType),
      )
      .sort((a, b) => a.sortOrder - b.sortOrder);
  }, [data, effectiveTabs, contentTabs, searchLower]);

  // U9 — measurement entry used a blocking native prompt dialog: no units
  // display beyond the label, no validation, no Escape/undo integration. A
  // small dialog with the unit in the title, Enter to confirm and Esc to
  // cancel replaces it; empty input inserts nothing (same as the old null /
  // blank handling).
  const [measuring, setMeasuring] = useState<QuickMeasurement | null>(null);
  const [measureValue, setMeasureValue] = useState("");
  const confirmMeasurement = () => {
    const m = measuring;
    const trimmed = measureValue.trim();
    setMeasuring(null);
    setMeasureValue("");
    if (!m || !trimmed) return;
    onMeasurement?.(m.templateText, trimmed);
  };

  function insertMeasurement(m: QuickMeasurement) {
    setMeasuring(m);
    setMeasureValue("");
  }

  // ── Keyboard workflow ──────────────────────────────────────────────────────
  //   /        focus search (when not typing in a field)
  //   Ctrl+1-9 toggle Nth study tab — ONLY while this panel's drawer is the
  //            visible findings tool. The workspace's own capture listener
  //            binds Ctrl+1–6 to "open Reporting Tools on the Templates tab",
  //            and with both listening one keystroke did two visible things.
  //            The drawer keeps its children mounted while collapsed (CSS
  //            hidden), so visibility is read from the drawer's aria-hidden.
  //   Alt+1-9  owned by the workspace dispatcher (report-section jumps),
  //            everywhere, always — this panel never claims it.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const target = e.target as HTMLElement | null;
      const typing = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);

      if (e.key === "/" && !typing) {
        e.preventDefault();
        searchRef.current?.focus();
        return;
      }
      const n = Number(e.key);
      if (!Number.isInteger(n) || n < 1 || n > 9) return;

      if (e.ctrlKey && !e.altKey) {
        const drawer = searchRef.current?.closest("[data-testid^='findings-drawer-']");
        if (!drawer || drawer.getAttribute("aria-hidden") === "true") return;
        const tab = activeTabs[n - 1];
        if (tab) {
          e.preventDefault();
          toggleTab(tab.name);
        }
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // Learning Engine (Phase 5): fetch this radiologist's learned patterns for
  // each currently selected finding's label; only patterns that have
  // crossed the usage threshold are shown, and only as a click-to-add chip
  // — nothing is ever inserted automatically.
  //
  // M1.4 — these two hooks MUST stay above the early returns below. They
  // previously sat after them, so the panel's very first data render (cold
  // cache: loading render returns early with fewer hooks, then data arrives
  // and renders MORE hooks) violated the Rules of Hooks — React error #310 —
  // and unmounted the entire workspace the first time the Quick tab was
  // opened. Reproduced in the M1.4 real-browser verification.
  const selectedLabels = useMemo(
    () => [...selectedIds].map((id) => findingsById.get(id)?.label).filter((l): l is string => !!l),
  // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedIds, findingsById],
  );
  const { data: learnedPatterns = [] } = useQuery<LearnedPattern[]>({
    queryKey: ["radiology-learned-patterns", selectedLabels.join("|")],
    queryFn: async () => {
      const results = await Promise.all(
        selectedLabels.map((label) =>
          api.get<LearnedPattern[]>(`/api/radiology/quick-select/learned-patterns?trigger=${encodeURIComponent(label)}`),
        ),
      );
      return results.flat();
    },
    enabled: selectedLabels.length > 0 && !!onAcceptLearnedSuggestion,
    staleTime: 30_000,
  });

  // ── Render ─────────────────────────────────────────────────────────────────

  if (isLoading) {
    return <p className="text-xs text-muted-foreground p-3">Loading quick select…</p>;
  }
  if (!data || activeTabs.length === 0) {
    return (
      <div className="p-3 space-y-2">
        <p className="text-xs text-muted-foreground">No quick-select study tabs configured.</p>
        {isAdmin && (
          <Link href="/settings/radiology?tab=quick-select" className="text-xs text-primary underline inline-flex items-center gap-1">
            <Settings2 size={11} /> Configure quick select
          </Link>
        )}
      </div>
    );
  }

  /**
   * The property chips live at module scope (`PropertyChips`, above) rather than
   * here. A component declared inside this render body gets a new function
   * identity on every panel render, and React treats a new type as a new subtree:
   * the level `<input>` would be remounted after the first keystroke, so typing
   * "L2-L3" one character at a time would lose the field between characters.
   */
  function FindingButton({ f, index }: { f: QuickFinding; index?: number }) {
    const selected = isFindingActive(f);
    const blocked = Boolean(selected && blockedIds?.has(f.id));
    const isFav = favoriteIds.has(f.id);
    const structured = isStructured(f);
    return (
      <div className="flex flex-col min-w-0">
      <div className="flex items-stretch gap-1">
        <button
          type="button"
          disabled={disabled}
          onClick={() => handleFindingPointer(f)}
          onDoubleClick={(e) => {
            e.preventDefault();
            handleFindingDoubleClick(f);
          }}
          className={[
            "flex-1 min-w-0 rounded-xl border px-2.5 py-2 text-left transition-all duration-150",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/50",
            selected && !blocked
              ? "border-amber-500 bg-gradient-to-br from-amber-500 to-orange-600 text-white shadow-md shadow-amber-500/30"
              : blocked
                ? "border-amber-400 bg-gradient-to-br from-amber-100 via-orange-50 to-white text-amber-950 shadow-sm"
                : "border-amber-200 bg-gradient-to-br from-white via-amber-50/50 to-orange-50/40 hover:border-amber-400 hover:shadow-sm hover:shadow-amber-200/50 hover:-translate-y-px",
          ].join(" ")}
          title={
            blocked
              ? `${f.label} — manual kept (tile selected but text was not replaced)`
              : onEditBeforeInsert
                ? `${f.label} — click to insert · double-click to edit for this study`
                : structured
                  ? `${f.label} — set details${selected ? " (click to edit)" : ""}`
                  : (f.findingText || f.impressionText || f.label)
          }
          data-testid={`quick-finding-${f.id}`}
          data-chip-state={blocked ? "blocked-manual-kept" : selected ? "selected" : "idle"}
        >
          <div className="flex items-center gap-1.5 min-w-0">
            <span
              className={[
                "flex h-4 w-4 shrink-0 items-center justify-center rounded border",
                blocked
                  ? "border-amber-500 bg-amber-200"
                  : selected
                    ? "border-primary-foreground/70 bg-primary-foreground/15"
                    : "border-muted-foreground/35 bg-background",
              ].join(" ")}
            >
              {blocked ? <span className="h-2 w-2 rounded-full bg-amber-500" title="manual kept" /> : selected ? <Check size={10} strokeWidth={3} /> : <Zap size={10} className="text-muted-foreground" />}
            </span>
            <span className="truncate text-[12px] font-semibold leading-tight">{f.label}</span>
            {structured && (
              <SlidersHorizontal size={11} className={`shrink-0 ${selected ? "opacity-90" : "text-muted-foreground"}`} />
            )}
          </div>
          {(effectiveTabs.size > 1 || searchLower) && (
            <div className={`mt-1 truncate text-[9px] ${selected ? "text-primary-foreground/75" : "text-muted-foreground"}`}>
              {f.studyType}
            </div>
          )}
        </button>
        {isAdmin && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => setCatalogEditor(f)}
            className="shrink-0 self-center rounded-md p-1.5 text-muted-foreground/50 hover:text-primary hover:bg-muted/40"
            title="Edit catalog button (all studies)"
            data-testid={`quick-finding-edit-catalog-${f.id}`}
          >
            <Pencil size={12} />
          </button>
        )}
        <button
          type="button"
          onClick={() => toggleFavorite.mutate({ findingId: f.id, add: !isFav })}
          className={`shrink-0 self-center rounded-md p-1.5 ${isFav ? "text-amber-500" : "text-muted-foreground/40 hover:text-amber-500 hover:bg-muted/40"}`}
          title={isFav ? "Remove from favorites" : "Pin to favorites"}
        >
          <Star size={14} fill={isFav ? "currentColor" : "none"} />
        </button>
      </div>
      {selected && onUpdateInstance && (
        <PropertyChips
          f={f}
          structured={structured}
          disabled={disabled}
          inst={instances?.get(f.id) ?? EMPTY_INSTANCE}
          onUpdateInstance={onUpdateInstance}
        />
      )}
      {selected && onAcceptLearnedSuggestion && rankSuggestions(learnedPatterns, f.label).slice(0, 1).map((p) => (
        <button
          key={p.suggestedText}
          onClick={() => onAcceptLearnedSuggestion(p.suggestedText)}
          className="ml-1 mb-1 text-[9px] text-left px-1.5 py-0.5 rounded border bg-sky-50 dark:bg-sky-950/20 border-sky-200 text-sky-700 dark:text-sky-300 hover:bg-sky-100"
          title={`You've added this ${p.occurrenceCount}× after ${f.label} — click to add it again`}
        >
          💡 You usually add: "{p.suggestedText}" — click to add
        </button>
      ))}
      </div>
    );
  }

  const orderedForHotkeys = [...favoriteFindings, ...mainFindings];

  return (
    <div className="flex flex-col gap-2 p-2 h-full overflow-hidden">
      <div className="shrink-0 flex items-center gap-1.5 rounded-xl border border-amber-300/90 bg-gradient-to-r from-amber-100 via-orange-50 to-rose-50 px-2.5 py-2 shadow-sm shadow-amber-200/40">
        <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-gradient-to-br from-amber-500 to-orange-600 text-white shadow-md shadow-amber-500/30">
          <Zap size={12} />
        </span>
        <div className="min-w-0 flex-1">
          <span className="text-[10px] font-bold uppercase tracking-wide text-amber-950">Quick Add</span>
          <span className="text-[9px] text-amber-800/80 ml-1.5 font-medium">Ctrl+1–9 tabs · / search</span>
          {onEditBeforeInsert && (
            <p className="text-[9px] text-amber-900/60 leading-tight mt-0.5" data-testid="quick-dblclick-hint">
              Double-click a finding to edit text for this study only
            </p>
          )}
        </div>
        <button
          type="button"
          data-testid="quick-add-plus"
          className="shrink-0 rounded-md border border-amber-300 bg-white p-1 text-amber-800 hover:bg-amber-100"
          title={isAdmin ? "Add a catalog button" : "Pick body region"}
          onClick={() => {
            if (isAdmin) setCatalogEditor("new");
            else setShowRegionPicker((v) => !v);
          }}
        >
          <Plus size={12} />
        </button>
      </div>
      {/* Universal search */}
      <div className="relative shrink-0">
        <Search size={12} className="absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground" />
        <Input
          ref={searchRef}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder='Search buttons & measurements…  ( / )'
          className="h-7 pl-7 text-[11px] border-amber-200/60 focus-visible:ring-amber-400/40"
          data-qs-search
        />
      </div>

      {/* Side selector */}
      <div
        className="flex gap-1.5 shrink-0"
        data-testid="quick-side-row"
        data-side={side || "unanswered"}
      >
        {side === "" && (
          // Unanswered is the honest opening state, but three unlit buttons do not
          // read as a question. Say so, in the words the refusal toast uses, so the
          // radiologist answers here instead of clicking a box and being told no.
          <span
            className="self-center text-[9px] font-bold uppercase tracking-wide text-sky-700"
            data-testid="quick-side-unanswered"
          >
            choose side
          </span>
        )}
        {SIDES.map((s) => (
          <button
            key={s.value}
            data-testid={`quick-side-${s.value}`}
            aria-pressed={side === s.value}
            onClick={() => onSideChange(s.value)}
            className={`flex-1 text-[10px] font-bold py-1.5 rounded-lg border transition-all ${
              side === s.value
                ? "bg-gradient-to-br from-sky-500 to-indigo-600 text-white border-sky-600 shadow-sm shadow-sky-400/30"
                : "bg-gradient-to-b from-white to-sky-50/40 text-sky-900 border-sky-200 hover:border-sky-400 hover:bg-sky-50"
            }`}
            title={side === ""
              ? "No side chosen yet — a box that asks for one will not insert until you press one of these"
              : "Laterality applied to inserted text (whole-word left/right/bilateral)"}
          >
            {s.label}
          </button>
        ))}
      </div>

      {/* Region context. With compactRegions the workspace's Region section is
          the single source of truth, so the grid folds into one line until the
          radiologist asks to change/cross regions. */}
      {compactRegions && effectiveTabs.size > 0 && !showRegionPicker ? (
        <div
          className="flex shrink-0 items-center gap-1.5 rounded-lg border border-violet-200 bg-violet-50/50 px-2 py-1"
          data-testid="quick-add-region-compact"
        >
          <span className="text-[9px] font-bold uppercase tracking-wide text-violet-700">Region</span>
          <span className="min-w-0 flex-1 truncate text-[10px] font-semibold text-violet-950">
            {[...effectiveTabs].join(" + ")}
          </span>
          <button
            type="button"
            onClick={() => setShowRegionPicker(true)}
            className="shrink-0 text-[10px] text-violet-700 underline underline-offset-2 hover:text-violet-900"
            data-testid="quick-add-change-region"
            title="Change region or pick findings from another region"
          >
            Change / all regions
          </button>
        </div>
      ) : (
        <>
          {/* Study tabs */}
          <div className="flex flex-wrap gap-1.5 shrink-0">
            {activeTabs.map((tab, i) => {
              const active = effectiveTabs.has(tab.name);
              return (
                <button
                  key={tab.id}
                  onClick={() => toggleTab(tab.name)}
                  title={i < 9 ? `Ctrl+${i + 1}` : undefined}
                  className={`text-[10px] font-bold px-2.5 py-1.5 rounded-lg border transition-all ${
                    active
                      ? "bg-gradient-to-br from-violet-500 to-fuchsia-600 text-white border-violet-600 shadow-sm shadow-violet-400/30"
                      : "bg-gradient-to-b from-white to-violet-50/50 text-violet-900 border-violet-200 hover:border-violet-400 hover:bg-violet-50"
                  }`}
                >
                  {tab.name}
                </button>
              );
            })}
          </div>
          {(effectiveTabs.size === 0 || showRegionPicker) && activeTabs.length > 0 && (
            <div className="flex shrink-0 items-center gap-1.5">
              <select
                data-testid="quick-add-region"
                aria-label="Body region"
                className="h-7 flex-1 text-[11px] border rounded-md px-2 bg-background"
                value=""
                onChange={(e) => {
                  const name = e.target.value;
                  if (name) toggleTab(name);
                  if (!compactRegions) setShowRegionPicker(false);
                }}
              >
                <option value="">Body region…</option>
                {activeTabs.map((t) => (
                  <option key={t.id} value={t.name}>{t.name}</option>
                ))}
              </select>
              {compactRegions && showRegionPicker && (
                <button
                  type="button"
                  onClick={() => setShowRegionPicker(false)}
                  className="shrink-0 text-[10px] text-muted-foreground underline underline-offset-2 hover:text-foreground"
                  data-testid="quick-add-region-done"
                >
                  Done
                </button>
              )}
            </div>
          )}
        </>
      )}

      {/* Protocol Engine: pick an indication-specific preset within the
          selected region(s) — loads its own technique/normal/recommendation
          and activates its checklist below. */}
      {availableProtocols.length > 0 && (
        <select
          value={activeProtocolId ?? ""}
          disabled={disabled}
          onChange={(e) => {
            const id = Number(e.target.value) || null;
            onProtocolChange?.(availableProtocols.find((p) => p.id === id) ?? null);
          }}
          className="h-7 text-[11px] border rounded-md px-2 bg-background shrink-0"
        >
          <option value="">No protocol (generic)</option>
          {availableProtocols.map((p) => (
            <option key={p.id} value={p.id}>{p.isGoldStandard ? "★ " : ""}{p.name}{p.isDefault ? " — default" : ""}</option>
          ))}
        </select>
      )}

      {/* Live protocol checklist — the radiologist confirms coverage by
          selecting findings; nothing here is manually ticked. */}
      {activeProtocol && checklist.length > 0 && (
        <div className="rounded-md border bg-muted/20 p-1.5 shrink-0">
          <p className="text-[9px] font-semibold text-muted-foreground mb-1">
            Checklist — {checklistSummary.addressed}/{checklistSummary.total} ({checklistSummary.percent}%)
          </p>
          <div className="flex flex-wrap gap-1">
            {checklistStatus.map((item) => (
              <span
                key={item.label}
                title={item.addressed ? `Addressed by: ${item.matchedBy.join(", ")}` : "Not yet addressed"}
                className={`text-[9px] px-1.5 py-0.5 rounded border ${
                  item.addressed
                    ? "bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 text-emerald-700 dark:text-emerald-300"
                    : "bg-background border-muted-foreground/20 text-muted-foreground"
                }`}
              >
                {item.addressed ? "✓ " : ""}{item.label}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* One-click baseline normals for the selected tab(s) */}
      {onInsertNormals && [...effectiveTabs].some((n) => activeTabs.find((t) => t.name === n)?.normalText) && (
        <div className="flex flex-wrap gap-1.5 shrink-0 rounded-xl border border-emerald-200/80 bg-gradient-to-r from-emerald-50 via-teal-50/80 to-cyan-50/60 p-1.5">
          {[...effectiveTabs].map((name) => {
            const tab = activeTabs.find((t) => t.name === name);
            if (!tab?.normalText) return null;
            return (
              <button
                key={name}
                disabled={disabled}
                onClick={() => onInsertNormals(tab.normalText)}
                className="text-[10px] font-bold px-2.5 py-1 rounded-lg border border-emerald-300 bg-gradient-to-br from-emerald-500 to-teal-600 text-white shadow-sm shadow-emerald-400/30 hover:from-emerald-400 hover:to-teal-500 disabled:opacity-50"
                title={tab.normalText}
              >
                + {name} normals
              </button>
            );
          })}
        </div>
      )}

      <div className="flex-1 overflow-y-auto flex flex-col gap-2 min-h-0">
        {/* Favorites strip */}
        {favoriteFindings.length > 0 && (
          <div className="flex flex-col gap-1">
            <p className="text-[9px] font-semibold uppercase text-amber-600 flex items-center gap-1">
              <Star size={9} fill="currentColor" /> My Favorites
            </p>
            {favoriteFindings.map((f, i) => <FindingButton key={f.id} f={f} index={i} />)}
          </div>
        )}

        {/* Suggested strip */}
        {suggestedFindings.length > 0 && (
          <div className="flex flex-col gap-1">
            <p className="text-[9px] font-semibold uppercase text-sky-600 flex items-center gap-1">
              <Lightbulb size={9} /> Suggested
            </p>
            {suggestedFindings.map((f) => <FindingButton key={f.id} f={f} />)}
          </div>
        )}

        {/* Main buttons */}
        {effectiveTabs.size === 0 && !searchLower ? (
          <p className="text-[11px] text-muted-foreground px-1">Select one or more study tabs above (Ctrl+1…), or search ( / ).</p>
        ) : (
          <div className="flex flex-col gap-1">
            {favoriteFindings.length > 0 && mainFindings.length > 0 && (
              <p className="text-[9px] font-semibold uppercase text-muted-foreground">All buttons</p>
            )}
            {mainFindings.map((f) => (
              <FindingButton key={f.id} f={f} index={orderedForHotkeys.indexOf(f)} />
            ))}
            {mainFindings.length === 0 && favoriteFindings.length === 0 && (
              <p className="text-[11px] text-muted-foreground px-1">
                {searchLower ? "No buttons match your search." : "No active findings for the selected tab(s)."}
              </p>
            )}
          </div>
        )}

        {/* Measurements */}
        {visibleMeasurements.length > 0 && (
          <div className="flex flex-col gap-1">
            <p className="text-[9px] font-semibold uppercase text-emerald-600 flex items-center gap-1">
              <Ruler size={9} /> Measurements
            </p>
            {visibleMeasurements.map((m) => (
              <Button
                key={m.id}
                size="sm"
                variant="outline"
                disabled={disabled}
                onClick={() => insertMeasurement(m)}
                className="h-7 justify-start text-[11px] font-normal"
                title={m.templateText}
              >
                <Ruler size={10} className="text-muted-foreground" />
                <span className="truncate">{m.label}</span>
                <span className="ml-auto text-[9px] text-muted-foreground">{m.unit}</span>
              </Button>
            ))}
          </div>
        )}
      </div>

      {isAdmin && (
        <div className="shrink-0 flex items-center gap-2 px-1">
          <button
            type="button"
            disabled={disabled}
            onClick={() => setCatalogEditor("new")}
            className="text-[10px] text-primary hover:underline inline-flex items-center gap-1"
            data-testid="quick-finding-add"
          >
            <Plus size={10} /> Add button
          </button>
          <Link href="/settings/radiology?tab=quick-select" className="text-[10px] text-muted-foreground hover:text-primary underline inline-flex items-center gap-1">
            <Settings2 size={10} /> Full settings
          </Link>
        </div>
      )}

      {catalogEditor !== null && (
        <WorkspaceQuickFindingEditor
          finding={catalogEditor === "new" ? null : catalogEditor}
          tabs={activeTabs}
          defaultStudyType={[...effectiveTabs][0] ?? activeTabs[0]?.name ?? ""}
          selectedStudyTabId={selectedStudyTabId}
          onApply={(f) => {
            // Apply semantics, not click semantics: an already-on-report box must
            // be updated in place, never withdrawn.
            if (isStructured(f) && onFindingClick) onFindingClick(f);
            else onToggle(f, true);
          }}
          reportDisabled={disabled}
          onClose={() => setCatalogEditor(null)}
        />
      )}

      {/* U9 — measurement entry dialog (replaces the blocking native prompt). */}
      <Dialog open={measuring !== null} onOpenChange={(o) => { if (!o) { setMeasuring(null); setMeasureValue(""); } }}>
        <DialogContent className="max-w-xs" data-testid="quick-measurement-dialog">
          <DialogHeader>
            <DialogTitle>{measuring ? `${measuring.label} (${measuring.unit})` : "Measurement"}</DialogTitle>
            <DialogDescription>
              Type the measured value — it is inserted into the report as {measuring ? "«" + measuring.templateText.replace(/\{value\}/g, "…") + "»" : "text"}.
            </DialogDescription>
          </DialogHeader>
          <Input
            autoFocus
            value={measureValue}
            onChange={(e) => setMeasureValue(e.target.value)}
            placeholder={`value in ${measuring?.unit ?? ""}`}
            className="h-8 text-sm"
            data-testid="quick-measurement-input"
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                confirmMeasurement();
              }
            }}
          />
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" onClick={() => { setMeasuring(null); setMeasureValue(""); }}>
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!measureValue.trim()}
              onClick={confirmMeasurement}
              data-testid="quick-measurement-confirm"
            >
              Insert
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
