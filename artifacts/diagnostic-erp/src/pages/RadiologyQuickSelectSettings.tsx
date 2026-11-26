import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/fetchApi";
import PageHeader from "@/components/PageHeader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { ChevronDown, ChevronRight, Plus, Trash2, Pencil, X, Save, Maximize2, Minimize2, Heading, Bold, Underline } from "lucide-react";
import { wrapInlineEmphasis, type InlineEmphasisKind } from "@workspace/report-quality";
import type { QuickFinding, QuickStudyTab, QuickMeasurement, QuickProtocol, QuickClinicalHistoryChip } from "@/components/radiology/QuickFindingsPanel";
import StructuredQuestionsEditor from "@/components/radiology/StructuredQuestionsEditor";
import { MacroBoxEditor, type ChocolateEditorState } from "@/components/radiology/zai-workspace/chocolate-box-macros";
import QuickSelectWallView, { type WallActions, type WallMacroSet } from "@/components/radiology/QuickSelectWall";
import { buildQuickSelectWall, type WallSection } from "@/lib/quickSelectWall";
import {
  CHOCOLATE_BOX_CHANGED, chocolateBoxSetFor, loadChocolateTiles, resetChocolateTiles,
} from "@/lib/findingsMacros";
import { buildReportingStudyContext } from "@/lib/reportingStudyContext";
import type { Modality } from "@/lib/zai-workspace/types";
import {
  boxCapPx,
  insertSubTitleAt,
  protocolTextPreviewHtml,
  PROTOCOL_BOX_SIZES,
  type ProtocolBoxField,
} from "@/lib/protocolAuthoring";
import { headingsInFindings } from "@/lib/reportSubHeadings";
import {
  conflictGroupWordsMissingFromText,
  resolvedOwnershipMode,
} from "@/lib/ownershipFieldValidation";

/**
 * Radiology Quick Select — admin configuration page.
 * Manages the study tabs and one-click finding buttons shown in the
 * Reporting Workspace "Quick" panel. Admin/super_admin only (mutations are
 * enforced server-side via requireAdminRole; non-admins get a readable
 * 403 toast rather than a blank page).
 *
 * The page is one wall, not four lists. Everything the clinic has authored —
 * buttons, protocols, clinical-history chips, measurements — is filed under the
 * study that owns it, and inside that study the sections come in the order the
 * report is read. The arrangement used to be four tables in database order, each
 * with its own study filter, which meant the whole catalogue had to be found by
 * reading.
 */

type QuickSelectData = { tabs: QuickStudyTab[]; findings: QuickFinding[]; measurements: QuickMeasurement[]; protocols: QuickProtocol[]; clinicalHistory: QuickClinicalHistoryChip[] };


const EMPTY_FINDING = {
  studyType: "", label: "", findingText: "", impressionText: "",
  techniqueText: "", recommendationText: "", icdCode: "", tags: "", suggests: "", properties: "",
  category: "", anatomicalSection: "", conflictGroup: "", baselineReplaces: "",
  questionsJson: "[]", field: "findings", concept: "", scopeModality: "",
  sortOrder: 0, isActive: true,
};

const EMPTY_MEASUREMENT = {
  studyType: "", label: "", templateText: "", unit: "mm", sortOrder: 0, isActive: true,
};

const EMPTY_PROTOCOL = {
  name: "", studyType: "", modality: "", checklistJson: "[]", techniqueText: "",
  normalText: "", recommendationText: "", requiredMeasurements: "",
  isGoldStandard: false, isDefault: false, sortOrder: 0, isActive: true,
};

const EMPTY_CHIP = {
  studyType: "", displayLabel: "", insertedText: "", sortOrder: 0, isActive: true,
};

/**
 * A protocol/authoring box that shows the whole text it holds.
 *
 * These boxes used to be fixed 40–80 px slits, so a complete study's normals —
 * twelve lines for a brain — were readable only by scrolling inside a two-line
 * window while writing them. The box grows with its content up to a cap (a card
 * that never stops growing pushes the rest of the catalogue off the page) and
 * Expand drops the cap so the whole finding is on screen at once.
 */
function AuthoringBox(props: {
  field: ProtocolBoxField;
  value: string;
  onChange: (value: string) => void;
  expanded: boolean;
  areaRef?: RefObject<HTMLTextAreaElement | null>;
  placeholder?: string;
  /** The protocol card and the study-tab card both hold a `normalText` box and can
   *  be open at the same time, so the field name alone is not a unique id. Defaults
   *  to the protocol card's own, which every existing assertion reads. */
  testIdPrefix?: string;
}) {
  const { field, value, onChange, expanded, placeholder, testIdPrefix = "protocol-box" } = props;
  const own = useRef<HTMLTextAreaElement | null>(null);
  const ref = props.areaRef ?? own;
  const { minPx } = PROTOCOL_BOX_SIZES[field];
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    const cap = boxCapPx(field, expanded, window.innerHeight);
    // +2 for the border, which `height` includes under Tailwind's border-box.
    el.style.height = `${Math.max(minPx, Math.min(el.scrollHeight + 2, cap))}px`;
  }, [ref, field, value, minPx, expanded]);
  return (
    <Textarea
      ref={ref}
      value={value}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
      className="text-sm leading-6 resize-none"
      style={{ minHeight: minPx, overflowY: "auto" }}
      data-testid={`${testIdPrefix}-${field}`}
    />
  );
}

/** One press: grow this box to the viewport, or fit it back to its content. */
function ExpandToggle({ field, expanded, onToggle, testIdPrefix = "expand" }: {
  field: ProtocolBoxField;
  expanded: boolean;
  onToggle: (field: ProtocolBoxField) => void;
  testIdPrefix?: string;
}) {
  return (
    <Button
      size="sm"
      variant="ghost"
      data-testid={`${testIdPrefix}-${field}`}
      className="h-6 gap-1 px-2 text-[10px] text-muted-foreground hover:text-foreground"
      onClick={() => onToggle(field)}
      title={expanded ? "Fit this box back to the page" : "Use the whole screen to write"}
    >
      {expanded ? <Minimize2 size={11} /> : <Maximize2 size={11} />}
      {expanded ? "Collapse" : "Expand"}
    </Button>
  );
}

/**
 * Bold / underline for the word under the caret.
 *
 * A radiologist does not remember that `__word__` means underline and `**word**`
 * means bold — and typing the wrong pair puts the characters on a signed document,
 * because the marks are only formatting if the renderer recognises them. So the two
 * marks are offered as keys, and `wrapInlineEmphasis` is the rule behind them: press
 * once to mark the selection, press again on the same selection to take it off, and
 * pressing the other key converts the mark instead of nesting it. Every character
 * the author typed is kept in all three cases.
 */
function EmphasisButtons({ areaRef, value, onChange, testIdPrefix = "emphasis" }: {
  areaRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (value: string) => void;
  testIdPrefix?: string;
}) {
  const press = (kind: InlineEmphasisKind) => {
    const el = areaRef.current;
    // No focused box (a press before the caret was ever placed) marks the end of
    // the text rather than guessing at a word.
    const from = el ? el.selectionStart : value.length;
    const to = el ? el.selectionEnd : value.length;
    const next = wrapInlineEmphasis(value, from, to, kind);
    onChange(next.text);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(next.selectionStart, next.selectionEnd);
    });
  };
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        className="h-6 px-1.5"
        aria-label="Bold the selected word"
        title="Bold the selected word — prints bold on the page, the PDF and in Word"
        data-testid={`${testIdPrefix}-bold`}
        onClick={() => press("bold")}
      >
        <Bold size={11} />
      </Button>
      <Button
        size="sm"
        variant="outline"
        className="h-6 px-1.5"
        aria-label="Underline the selected word"
        title="Underline the selected word — prints underlined on the page, the PDF and in Word"
        data-testid={`${testIdPrefix}-underline`}
        onClick={() => press("underline")}
      >
        <Underline size={11} />
      </Button>
    </>
  );
}

/** The checklist is stored as JSON but authored as one item per line. */
function checklistTextOf(p: { checklistText?: string; checklistJson: string }): string {
  if (p.checklistText !== undefined) return p.checklistText;
  try { return (JSON.parse(p.checklistJson) as string[]).join("\n"); } catch { return ""; }
}

/**
 * The three columns the write API already accepts but this page never showed: which report section a
 * box writes, the clinical concept it owns, and the modality it is offered under. `concept` is what
 * decides impression-worthiness and which scaffold normals a box may retire, so a converted or
 * authored box could only ever be re-curated with SQL while every other field of the same row was
 * editable here. Typed against the client's own vocabularies so a rename on either side fails here.
 */
const FIELD_CHOICES: string[] = ["findings", "impression", "recommendation", "technique", "clinicalHistory"];
const MODALITY_CHOICES: Array<Modality | ""> = ["", "MR", "CT", "US", "XR", "MG", "DX", "NM", "PT", "DOPPLER", "ECHO", "USG_OB"];

export default function RadiologyQuickSelectSettings() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [newTabName, setNewTabName] = useState("");
  const [showHiddenTabs, setShowHiddenTabs] = useState(false);
  const [editingFinding, setEditingFinding] = useState<(typeof EMPTY_FINDING & { id?: number }) | null>(null);
  const [editingMeasurement, setEditingMeasurement] = useState<(typeof EMPTY_MEASUREMENT & { id?: number }) | null>(null);
  const [editingTab, setEditingTab] = useState<{ id: number; name: string; techniqueText: string; normalText: string } | null>(null);
  const [editingProtocol, setEditingProtocol] = useState<(typeof EMPTY_PROTOCOL & { id?: number; checklistText?: string }) | null>(null);
  const [editingChip, setEditingChip] = useState<(typeof EMPTY_CHIP & { id?: number }) | null>(null);
  const [macroEditor, setMacroEditor] = useState<ChocolateEditorState | null>(null);
  const [macroTick, setMacroTick] = useState(0);
  const trayRef = useRef<HTMLDivElement | null>(null);
  const [expandedBox, setExpandedBox] = useState<Record<ProtocolBoxField, boolean>>({
    checklist: false, techniqueText: false, normalText: false, recommendationText: false,
  });
  /** The study-tab card holds the same two kinds of box as a protocol, and is a
   *  different editor that can be open at the same time — so it gets its own
   *  per-field expanded state rather than sharing the protocol's. */
  const [expandedTabBox, setExpandedTabBox] = useState<Record<ProtocolBoxField, boolean>>({
    checklist: false, techniqueText: false, normalText: false, recommendationText: false,
  });
  const normalAreaRef = useRef<HTMLTextAreaElement | null>(null);
  const tabNormalAreaRef = useRef<HTMLTextAreaElement | null>(null);

  const toggleBox = (field: ProtocolBoxField) =>
    setExpandedBox((p) => ({ ...p, [field]: !p[field] }));
  const toggleTabBox = (field: ProtocolBoxField) =>
    setExpandedTabBox((p) => ({ ...p, [field]: !p[field] }));

  /**
   * Sub-title at the caret. The button is a shortcut for the convention, not a
   * new format: an own-line `Label:` is what `findingsDocument.ts` already parses
   * on all four output surfaces, and it saves with the protocol row.
   */
  function insertSubTitleInto(
    areaRef: RefObject<HTMLTextAreaElement | null>,
    value: string,
    apply: (next: string) => void,
  ) {
    const el = areaRef.current;
    const caret = el ? el.selectionStart : value.length;
    const next = insertSubTitleAt(value, caret);
    apply(next.text);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(next.caret, next.caret);
    });
  }

  function insertProtocolSubTitle() {
    if (!editingProtocol) return;
    insertSubTitleInto(normalAreaRef, editingProtocol.normalText, (v) =>
      setEditingProtocol((p) => (p ? { ...p, normalText: v } : p)));
  }

  function insertTabSubTitle() {
    if (!editingTab) return;
    insertSubTitleInto(tabNormalAreaRef, editingTab.normalText, (v) =>
      setEditingTab((t) => (t ? { ...t, normalText: v } : t)));
  }

  const { data, isLoading } = useQuery<QuickSelectData>({
    queryKey: ["radiology-quick-select"],
    queryFn: () => api.get("/api/radiology/quick-select"),
  });

  const invalidate = () => qc.invalidateQueries({ queryKey: ["radiology-quick-select"] });
  const onErr = (err: unknown) =>
    toast({ title: "Failed", description: err instanceof Error ? err.message : "Error", variant: "destructive" });

  // ── Tab mutations ──────────────────────────────────────────────────────────
  const createTab = useMutation({
    mutationFn: (name: string) => api.post("/api/radiology/quick-select/tabs", { name }),
    onSuccess: () => { invalidate(); setNewTabName(""); toast({ title: "Study tab added" }); },
    onError: onErr,
  });
  const updateTab = useMutation({
    mutationFn: ({ id, ...body }: { id: number; isActive?: boolean; sortOrder?: number; techniqueText?: string; normalText?: string }) =>
      api.patch(`/api/radiology/quick-select/tabs/${id}`, body),
    onSettled: () => setEditingTab(null),
    onSuccess: invalidate,
    onError: onErr,
  });
  const deleteTab = useMutation({
    mutationFn: (id: number) => api.delete(`/api/radiology/quick-select/tabs/${id}`),
    onSuccess: () => { invalidate(); toast({ title: "Study tab deleted" }); },
    onError: onErr,
  });

  // ── Finding mutations ─────────────────────────────────────────────────────
  const saveFinding = useMutation({
    mutationFn: (f: typeof EMPTY_FINDING & { id?: number }) =>
      f.id
        ? api.patch(`/api/radiology/quick-select/findings/${f.id}`, f)
        : api.post("/api/radiology/quick-select/findings", f),
    onSuccess: () => { invalidate(); setEditingFinding(null); toast({ title: "Quick finding saved" }); },
    onError: onErr,
  });
  const deleteFinding = useMutation({
    mutationFn: (id: number) => api.delete(`/api/radiology/quick-select/findings/${id}`),
    onSuccess: () => { invalidate(); toast({ title: "Quick finding deleted" }); },
    onError: onErr,
  });
  // Per-button "Restore defaults": one press puts the CURRENT shipped wording
  // back (the seed's RESYNC rule keeps the stored snapshot converged to the
  // newest revision, so this never resurrects stale factory text). isActive and
  // sort order are the clinic's own decisions and stay untouched — the same
  // contract the server route enforces.
  const restoreFindingDefaults = useMutation({
    mutationFn: (id: number) => api.post(`/api/radiology/quick-select/findings/${id}/restore-defaults`, {}),
    onSuccess: () => { invalidate(); toast({ title: "Shipped wording restored" }); },
    onError: onErr,
  });
  const toggleFinding = useMutation({
    mutationFn: ({ id, isActive }: { id: number; isActive: boolean }) =>
      api.patch(`/api/radiology/quick-select/findings/${id}`, { isActive }),
    onSuccess: invalidate,
    onError: onErr,
  });

  // ── Measurement mutations ─────────────────────────────────────────────────
  const saveMeasurement = useMutation({
    mutationFn: (m: typeof EMPTY_MEASUREMENT & { id?: number }) =>
      m.id
        ? api.patch(`/api/radiology/quick-select/measurements/${m.id}`, m)
        : api.post("/api/radiology/quick-select/measurements", m),
    onSuccess: () => { invalidate(); setEditingMeasurement(null); toast({ title: "Measurement saved" }); },
    onError: onErr,
  });
  const deleteMeasurement = useMutation({
    mutationFn: (id: number) => api.delete(`/api/radiology/quick-select/measurements/${id}`),
    onSuccess: () => { invalidate(); toast({ title: "Measurement deleted" }); },
    onError: onErr,
  });

  // ── Protocol mutations (Phase 5) ──────────────────────────────────────────
  const saveProtocol = useMutation({
    mutationFn: (p: typeof EMPTY_PROTOCOL & { id?: number }) =>
      p.id
        ? api.patch(`/api/radiology/quick-select/protocols/${p.id}`, p)
        : api.post("/api/radiology/quick-select/protocols", p),
    onSuccess: () => { invalidate(); setEditingProtocol(null); toast({ title: "Protocol saved" }); },
    onError: onErr,
  });
  const deleteProtocol = useMutation({
    mutationFn: (id: number) => api.delete(`/api/radiology/quick-select/protocols/${id}`),
    onSuccess: () => { invalidate(); toast({ title: "Protocol deleted" }); },
    onError: onErr,
  });
  const toggleProtocol = useMutation({
    mutationFn: ({ id, isActive }: { id: number; isActive: boolean }) =>
      api.patch(`/api/radiology/quick-select/protocols/${id}`, { isActive }),
    onSuccess: invalidate,
    onError: onErr,
  });
  const setDefaultProtocol = useMutation({
    mutationFn: ({ id, isDefault }: { id: number; isDefault: boolean }) =>
      api.patch(`/api/radiology/quick-select/protocols/${id}`, { isDefault }),
    onSuccess: invalidate,
    onError: onErr,
  });
  const duplicateProtocol = useMutation({
    mutationFn: (id: number) => api.post(`/api/radiology/quick-select/protocols/${id}/duplicate`, {}),
    onSuccess: () => { invalidate(); toast({ title: "Protocol duplicated" }); },
    onError: onErr,
  });
  const restoreProtocolDefaults = useMutation({
    mutationFn: (studyType?: string) => api.post("/api/radiology/quick-select/protocols/restore-defaults", studyType ? { studyType } : {}),
    onSuccess: () => { invalidate(); toast({ title: "System default protocols restored" }); },
    onError: onErr,
  });

  // ── Clinical History chip mutations ─────────────────────────────────────────
  const saveChip = useMutation({
    mutationFn: (c: typeof EMPTY_CHIP & { id?: number }) =>
      c.id
        ? api.patch(`/api/radiology/quick-select/clinical-history/${c.id}`, c)
        : api.post("/api/radiology/quick-select/clinical-history", c),
    onSuccess: () => { invalidate(); setEditingChip(null); toast({ title: "Clinical history chip saved" }); },
    onError: onErr,
  });
  const deleteChip = useMutation({
    mutationFn: (id: number) => api.delete(`/api/radiology/quick-select/clinical-history/${id}`),
    onSuccess: () => { invalidate(); toast({ title: "Chip deleted" }); },
    onError: onErr,
  });
  const toggleChip = useMutation({
    mutationFn: ({ id, isActive }: { id: number; isActive: boolean }) =>
      api.patch(`/api/radiology/quick-select/clinical-history/${id}`, { isActive }),
    onSuccess: invalidate,
    onError: onErr,
  });
  const restoreChipDefaults = useMutation({
    mutationFn: (studyType?: string) => api.post("/api/radiology/quick-select/clinical-history/restore-defaults", studyType ? { studyType } : {}),
    onSuccess: () => { invalidate(); toast({ title: "Default clinical-history chips restored" }); },
    onError: onErr,
  });

  // Move an item up or down within one study. The wall already split the list by
  // study, so this renumbers that list to a clean 10,20,30… in the new order and
  // PATCHes only the rows whose number actually changed. It replaces the old
  // flat-list version, which bounded a contiguous same-`studyType` run first:
  // rows written before a tab rename still carry the old name, so that test
  // disabled the arrows for exactly the boxes that need reordering.
  function moveWithin<T extends { id: number; sortOrder: number }>(
    list: T[],
    index: number,
    dir: -1 | 1,
    patch: (id: number, sortOrder: number) => Promise<unknown>,
  ) {
    const j = index + dir;
    if (j < 0 || j >= list.length) return;
    const next = [...list];
    [next[index], next[j]] = [next[j], next[index]];
    const writes = next
      .map((item, i) => ({ id: item.id, sortOrder: (i + 1) * 10, prev: item.sortOrder }))
      .filter((w) => w.sortOrder !== w.prev);
    if (writes.length === 0) return;
    Promise.all(writes.map((w) => patch(w.id, w.sortOrder))).then(invalidate).catch(onErr);
  }
  const patchProtocolOrder = (id: number, sortOrder: number) => api.patch(`/api/radiology/quick-select/protocols/${id}`, { sortOrder });
  const patchChipOrder = (id: number, sortOrder: number) => api.patch(`/api/radiology/quick-select/clinical-history/${id}`, { sortOrder });

  const tabs = data?.tabs ?? [];

  const wall = useMemo(() => buildQuickSelectWall({
    tabs,
    findings: data?.findings ?? [],
    protocols: data?.protocols ?? [],
    chips: data?.clinicalHistory ?? [],
    measurements: data?.measurements ?? [],
  }), [tabs, data]);

  // An editor opens from a row that can be far down the wall, so the tray it
  // appears in is scrolled into view — otherwise the press looks like it did
  // nothing and the admin starts the search again.
  const editorOpen = !!(editingFinding || editingMeasurement || editingTab || editingProtocol || editingChip || macroEditor);
  useEffect(() => {
    if (editorOpen) trayRef.current?.scrollIntoView({ block: "start", behavior: "smooth" });
  }, [editingFinding, editingMeasurement, editingTab, editingProtocol, editingChip, macroEditor]);

  // The macro boxes are the workspace's own library, which lives in this
  // browser and announces every change on `care:chocolate-box-changed`, so the
  // wall re-reads it rather than going stale under the editor.
  useEffect(() => {
    const sync = () => setMacroTick((n) => n + 1);
    window.addEventListener(CHOCOLATE_BOX_CHANGED, sync);
    return () => window.removeEventListener(CHOCOLATE_BOX_CHANGED, sync);
  }, []);

  // Which macro set each study card shows is resolved the same way the reporting
  // workspace resolves it, so the wall cannot list a box the workspace will not
  // offer — the mistake the separate panel made by listing every set at once.
  const macros = useMemo(() => {
    const byGroup: Record<string, WallMacroSet> = {};
    for (const group of wall.groups) {
      if (group.status !== "active" && group.status !== "shared") continue;
      const set = chocolateBoxSetFor(buildReportingStudyContext({ regions: [group.name], source: "override" }));
      if (!set) continue;
      byGroup[group.key] = {
        key: set.key,
        label: set.label,
        tiles: loadChocolateTiles(set.key).map((t) => ({
          id: t.id,
          label: t.label,
          text: t.text,
          custom: t.custom,
          bundle: (t.observations?.length ?? 0) > 0,
        })),
      };
    }
    return byGroup;
  }, [wall, macroTick]);

  const openFinding = (studyType: string, section?: WallSection) => setEditingFinding({
    ...EMPTY_FINDING,
    studyType,
    field: section ?? "findings",
  });

  const actions: WallActions = {
    newFinding: openFinding,
    editFinding: (f) => setEditingFinding({
      ...f,
      category: f.category ?? "", icdCode: f.icdCode ?? "", techniqueText: f.techniqueText ?? "",
      recommendationText: f.recommendationText ?? "", tags: f.tags ?? "", suggests: f.suggests ?? "",
      properties: f.properties ?? "", anatomicalSection: f.anatomicalSection ?? "",
      conflictGroup: f.conflictGroup ?? "", baselineReplaces: f.baselineReplaces ?? "",
      questionsJson: f.questionsJson ?? "[]", field: f.field || "findings", concept: f.concept ?? "",
      scopeModality: f.scopeModality ?? "",
    }),
    deleteFinding: (f) => deleteFinding.mutate(f.id),
    toggleFinding: (f, isActive) => toggleFinding.mutate({ id: f.id, isActive }),
    restoreFinding: (f) => restoreFindingDefaults.mutate(f.id),
    newProtocol: (studyType) => setEditingProtocol({ ...EMPTY_PROTOCOL, studyType, checklistText: "" }),
    editProtocol: (p) => setEditingProtocol({ ...p, checklistText: undefined }),
    deleteProtocol: (p) => deleteProtocol.mutate(p.id),
    toggleProtocol: (p, isActive) => toggleProtocol.mutate({ id: p.id, isActive }),
    duplicateProtocol: (p) => duplicateProtocol.mutate(p.id),
    setDefaultProtocol: (p) => setDefaultProtocol.mutate({ id: p.id, isDefault: !p.isDefault }),
    moveProtocol: (list, index, dir) => moveWithin(list, index, dir, patchProtocolOrder),
    restoreProtocolDefaults: (studyType) => {
      if (window.confirm(`Restore system default protocols for ${studyType}? This re-adds and refreshes the factory protocols; your custom protocols are left untouched.`)) {
        restoreProtocolDefaults.mutate(studyType);
      }
    },
    newChip: (studyType) => setEditingChip({ ...EMPTY_CHIP, studyType }),
    editChip: (c) => setEditingChip({ ...c }),
    deleteChip: (c) => deleteChip.mutate(c.id),
    toggleChip: (c, isActive) => toggleChip.mutate({ id: c.id, isActive }),
    moveChip: (list, index, dir) => moveWithin(list, index, dir, patchChipOrder),
    restoreChipDefaults: (studyType) => {
      if (window.confirm(`Restore the default clinical-history chips for ${studyType}? This re-adds and refreshes the factory chips; custom chips are left untouched.`)) {
        restoreChipDefaults.mutate(studyType);
      }
    },
    newMeasurement: (studyType) => setEditingMeasurement({ ...EMPTY_MEASUREMENT, studyType }),
    editMeasurement: (m) => setEditingMeasurement({ ...m }),
    deleteMeasurement: (m) => deleteMeasurement.mutate(m.id),
    editTab: (t) => setEditingTab({
      id: t.id, name: t.name,
      techniqueText: t.techniqueText ?? "", normalText: t.normalText ?? "",
    }),
    toggleTab: (t, isActive) => updateTab.mutate({ id: t.id, isActive }),
    // Filing a stray box is a re-parent, nothing more: the route re-resolves the
    // tab from the id and keeps both columns in step, and no wording column is
    // sent at all, so the patch cannot rewrite a sentence.
    fileBoxes: (boxes, tab) => {
      if (boxes.length === 0) return;
      Promise.all(boxes.map((box) => api.patch(
        `/api/radiology/quick-select/findings/${box.id}`,
        { studyTabId: tab.id, studyType: tab.name },
      )))
        .then(() => {
          invalidate();
          toast({
            title: `Filed ${boxes.length} ${boxes.length === 1 ? "button" : "buttons"} under ${tab.name}`,
            description: "No wording changed — they now reach reports opened for that study.",
          });
        })
        .catch(onErr);
    },
    newMacro: (setKey) => setMacroEditor({ key: setKey, tile: null }),
    // The wall shows a summary of each box; the editor needs the real tile, with
    // its linked observations and server id, so it is re-read from the library.
    editMacro: (tile, setKey) => {
      const full = loadChocolateTiles(setKey).find((t) => t.id === tile.id);
      if (full) setMacroEditor({ key: setKey, tile: full });
    },
    resetMacros: (setKey, studyName) => {
      if (!window.confirm(`Discard this workstation's edits to the ${studyName} macro boxes and show the built-in ones again?`)) return;
      resetChocolateTiles(setKey);
      toast({
        title: `Built-in macro boxes restored for ${studyName}`,
        description: "They were saved in this browser, so only this workstation changes.",
      });
    },
  };

  const activeTabs = tabs.filter((t) => t.isActive);
  const inactiveTabs = tabs.filter((t) => !t.isActive);
  const hiddenTabBoxes = wall.groups.filter((g) => g.status === "hidden").reduce((n, g) => n + g.boxCount, 0);

  return (
    <div className="p-4 md:p-6 space-y-6">
      <PageHeader
        title="Radiology Quick Select"
        subtitle="Every one-click button, protocol, chip and measurement, filed under the study it belongs to"
      />

      <div ref={trayRef} className="space-y-2">
      {/* ── Edit/create a quick finding button ───────────────────────────── */}
      {editingFinding && (
        <div className="rounded-xl border bg-card p-4 space-y-2 shadow">
          <p className="text-xs font-semibold">
            {editingFinding.id ? `Editing “${editingFinding.label}”` : "New quick finding button"}
          </p>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
            <div>
              <Label className="text-[11px]">Study type</Label>
              <select
                value={editingFinding.studyType}
                onChange={(e) => setEditingFinding({ ...editingFinding, studyType: e.target.value })}
                className="h-8 w-full text-sm border rounded-md px-2 bg-background"
              >
                <option value="">Select…</option>
                {tabs.map((t) => <option key={t.id} value={t.name}>{t.name}</option>)}
              </select>
            </div>
            <div>
              <Label className="text-[11px]">Button label</Label>
              <Input value={editingFinding.label} onChange={(e) => setEditingFinding({ ...editingFinding, label: e.target.value })} className="h-8 text-sm" />
            </div>
            <div>
              <Label className="text-[11px]">Category (optional)</Label>
              <Input value={editingFinding.category} onChange={(e) => setEditingFinding({ ...editingFinding, category: e.target.value })} className="h-8 text-sm" />
            </div>
            <div>
              <Label className="text-[11px]">Sort order</Label>
              <Input type="number" value={editingFinding.sortOrder} onChange={(e) => setEditingFinding({ ...editingFinding, sortOrder: Number(e.target.value) || 0 })} className="h-8 text-sm" />
            </div>
          </div>
          <div>
            <Label className="text-[11px]">Finding text (inserted into Findings)</Label>
            <Textarea value={editingFinding.findingText} onChange={(e) => setEditingFinding({ ...editingFinding, findingText: e.target.value })} className="text-sm min-h-[60px]" />
          </div>
          <div>
            <Label className="text-[11px]">Impression text (inserted into Impression)</Label>
            <Textarea value={editingFinding.impressionText} onChange={(e) => setEditingFinding({ ...editingFinding, impressionText: e.target.value })} className="text-sm min-h-[44px]" />
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            <div>
              <Label className="text-[11px]">Technique text (optional — inserted into Technique)</Label>
              <Textarea value={editingFinding.techniqueText} onChange={(e) => setEditingFinding({ ...editingFinding, techniqueText: e.target.value })} className="text-sm min-h-[40px]" />
            </div>
            <div>
              <Label className="text-[11px]">Recommendation text (optional)</Label>
              <Textarea value={editingFinding.recommendationText} onChange={(e) => setEditingFinding({ ...editingFinding, recommendationText: e.target.value })} className="text-sm min-h-[40px]" />
            </div>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
            <div>
              <Label className="text-[11px]">ICD / diagnosis code (optional)</Label>
              <Input value={editingFinding.icdCode} onChange={(e) => setEditingFinding({ ...editingFinding, icdCode: e.target.value })} className="h-8 text-sm" />
            </div>
            <div>
              <Label className="text-[11px]">Tags (comma-separated, for search)</Label>
              <Input value={editingFinding.tags} onChange={(e) => setEditingFinding({ ...editingFinding, tags: e.target.value })} className="h-8 text-sm" placeholder="ischemia, white matter" />
            </div>
            <div>
              <Label className="text-[11px]">Suggests (comma-separated button labels)</Label>
              <Input value={editingFinding.suggests} onChange={(e) => setEditingFinding({ ...editingFinding, suggests: e.target.value })} className="h-8 text-sm" placeholder="DWI restriction, MRA advised" />
            </div>
          </div>
          <div>
            <Label className="text-[11px]">Property chips (comma list of: side, severity, chronicity, level, measurement)</Label>
            <Input value={editingFinding.properties} onChange={(e) => setEditingFinding({ ...editingFinding, properties: e.target.value })} className="h-8 text-sm" placeholder="severity, level" />
          </div>
          {/* ── Smart Findings engine fields ────────────────────────────── */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2 rounded-md border border-dashed p-2 bg-muted/10">
            <div>
              <Label className="text-[11px]">Anatomical section (structured template section it flips)</Label>
              <Input value={editingFinding.anatomicalSection} onChange={(e) => setEditingFinding({ ...editingFinding, anatomicalSection: e.target.value })} className="h-8 text-sm" placeholder="L4-L5 / White Matter / Spinal Cord" />
            </div>
            <div>
              <Label className="text-[11px]">Conflict group (same group = mutually exclusive)</Label>
              <Input value={editingFinding.conflictGroup} onChange={(e) => setEditingFinding({ ...editingFinding, conflictGroup: e.target.value })} className="h-8 text-sm" placeholder="fazekas" />
            </div>
            <div>
              <Label className="text-[11px]">Baseline sentence replaced (free-text mode)</Label>
              <Input value={editingFinding.baselineReplaces} onChange={(e) => setEditingFinding({ ...editingFinding, baselineReplaces: e.target.value })} className="h-8 text-sm" placeholder="No disc bulge." />
            </div>
            <div>
              <Label className="text-[11px]">Report section this box writes</Label>
              <select
                value={editingFinding.field}
                onChange={(e) => setEditingFinding({ ...editingFinding, field: e.target.value })}
                className="h-8 text-sm border rounded-md px-2 bg-background w-full"
                data-testid="qs-editor-field"
              >
                {FIELD_CHOICES.map((f) => <option key={f} value={f}>{f}</option>)}
              </select>
            </div>
            <div>
              <Label className="text-[11px]">Clinical concept (decides impression-worthiness + which normals it may retire)</Label>
              <Input value={editingFinding.concept} onChange={(e) => setEditingFinding({ ...editingFinding, concept: e.target.value })} className="h-8 text-sm" placeholder="infarct, hemorrhage, ventricles" data-testid="qs-editor-concept" />
            </div>
            <div>
              <Label className="text-[11px]">Modality scope (blank = offered to any)</Label>
              <select
                value={editingFinding.scopeModality}
                onChange={(e) => setEditingFinding({ ...editingFinding, scopeModality: e.target.value })}
                className="h-8 text-sm border rounded-md px-2 bg-background w-full"
                data-testid="qs-editor-scope-modality"
              >
                {MODALITY_CHOICES.map((m) => <option key={m} value={m}>{m === "" ? "Any modality" : m}</option>)}
              </select>
            </div>
            <p className="md:col-span-3 text-[10px] text-muted-foreground">
              In structured mode, selecting this finding replaces the matching template section&rsquo;s normal text with the finding text (anatomical order + conflict resolution are automatic). Leave the section blank to append to free-text findings instead. Use <span className="font-mono">{"{key}"}</span> to pull in a question&rsquo;s value, and <span className="font-mono">[ &hellip; {"{key}"} &hellip; ]</span> for a clause that drops when the value is Normal/None. Set the Anatomical section to <span className="font-mono">{"{level}"}</span> to map one finding to the chosen level&rsquo;s section.
            </p>
            {editingFinding.conflictGroup.trim() && editingFinding.findingText && (
              <OwnershipLiveHints
                conflictGroup={editingFinding.conflictGroup}
                findingText={editingFinding.findingText}
                anatomicalSection={editingFinding.anatomicalSection}
                baselineReplaces={editingFinding.baselineReplaces}
                label={editingFinding.label}
                studyType={editingFinding.studyType}
              />
            )}
          </div>
          {/* ── Structured Finding Assistant — configurable questions ─────── */}
          <StructuredQuestionsEditor
            key={editingFinding.id ?? "new-finding"}
            initial={editingFinding.questionsJson}
            referenceText={`${editingFinding.findingText} ${editingFinding.impressionText} ${editingFinding.anatomicalSection}`}
            onChange={(json) => setEditingFinding((prev) => (prev ? { ...prev, questionsJson: json } : prev))}
          />
          <div className="flex gap-2 justify-end">
            <Button size="sm" variant="outline" className="h-7" onClick={() => setEditingFinding(null)}>
              <X size={12} /> Cancel
            </Button>
            <Button size="sm" className="h-7"
              disabled={!editingFinding.studyType || !editingFinding.label.trim() || saveFinding.isPending}
              onClick={() => saveFinding.mutate(editingFinding)}>
              <Save size={12} /> Save
            </Button>
          </div>
        </div>
      )}

      {/* ── Edit/create a measurement ────────────────────────────────────── */}
      {editingMeasurement && (
        <div className="rounded-xl border bg-card p-4 space-y-2 shadow">
          <p className="text-xs font-semibold">
            {editingMeasurement.id ? `Editing measurement` : "New measurement"} — use <code className="bg-muted px-1 rounded">{"{value}"}</code> and the radiologist types the number at insert time.
          </p>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
            <div>
              <Label className="text-[11px]">Study type</Label>
              <select
                value={editingMeasurement.studyType}
                onChange={(e) => setEditingMeasurement({ ...editingMeasurement, studyType: e.target.value })}
                className="h-8 w-full text-sm border rounded-md px-2 bg-background"
              >
                <option value="">Select…</option>
                {tabs.map((t) => <option key={t.id} value={t.name}>{t.name}</option>)}
              </select>
            </div>
            <div>
              <Label className="text-[11px]">Label</Label>
              <Input value={editingMeasurement.label} onChange={(e) => setEditingMeasurement({ ...editingMeasurement, label: e.target.value })} className="h-8 text-sm" />
            </div>
            <div>
              <Label className="text-[11px]">Unit</Label>
              <Input value={editingMeasurement.unit} onChange={(e) => setEditingMeasurement({ ...editingMeasurement, unit: e.target.value })} className="h-8 text-sm" />
            </div>
            <div>
              <Label className="text-[11px]">Sort order</Label>
              <Input type="number" value={editingMeasurement.sortOrder} onChange={(e) => setEditingMeasurement({ ...editingMeasurement, sortOrder: Number(e.target.value) || 0 })} className="h-8 text-sm" />
            </div>
          </div>
          <div>
            <Label className="text-[11px]">Template text (use {"{value}"})</Label>
            <Textarea value={editingMeasurement.templateText} onChange={(e) => setEditingMeasurement({ ...editingMeasurement, templateText: e.target.value })} className="text-sm min-h-[40px]" placeholder="Common bile duct measures {value} mm." />
          </div>
          <div className="flex gap-2 justify-end">
            <Button size="sm" variant="outline" className="h-7" onClick={() => setEditingMeasurement(null)}>
              <X size={12} /> Cancel
            </Button>
            <Button size="sm" className="h-7"
              disabled={!editingMeasurement.studyType || !editingMeasurement.label.trim() || !editingMeasurement.templateText.trim() || saveMeasurement.isPending}
              onClick={() => saveMeasurement.mutate(editingMeasurement)}>
              <Save size={12} /> Save
            </Button>
          </div>
        </div>
      )}

      {/* ── Edit/create a protocol ───────────────────────────────────────── */}
      {editingProtocol && (
        <div className="rounded-xl border bg-card p-4 space-y-2 shadow">
          <p className="text-xs font-semibold">{editingProtocol.id ? "Edit protocol" : "New protocol"}</p>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
            <div>
              <Label className="text-[11px]">Protocol name</Label>
              <Input value={editingProtocol.name} onChange={(e) => setEditingProtocol({ ...editingProtocol, name: e.target.value })} className="h-8 text-sm" placeholder="MRI Brain Trauma" />
            </div>
            <div>
              <Label className="text-[11px]">Region (study tab)</Label>
              <select
                value={editingProtocol.studyType}
                onChange={(e) => setEditingProtocol({ ...editingProtocol, studyType: e.target.value })}
                className="h-8 w-full text-sm border rounded-md px-2 bg-background"
              >
                <option value="">Select…</option>
                {tabs.map((t) => <option key={t.id} value={t.name}>{t.name}</option>)}
              </select>
            </div>
            <div>
              <Label className="text-[11px]">Modality</Label>
              <Input value={editingProtocol.modality} onChange={(e) => setEditingProtocol({ ...editingProtocol, modality: e.target.value })} className="h-8 text-sm" placeholder="MRI / CT / USG / XR" />
            </div>
            <div className="flex flex-col justify-end gap-1 pb-1">
              <div className="flex items-center gap-2">
                <Switch checked={editingProtocol.isGoldStandard} onCheckedChange={(v) => setEditingProtocol({ ...editingProtocol, isGoldStandard: v })} />
                <Label className="text-[11px]">★ Gold Standard</Label>
              </div>
              <div className="flex items-center gap-2">
                <Switch checked={editingProtocol.isDefault} onCheckedChange={(v) => setEditingProtocol({ ...editingProtocol, isDefault: v })} />
                <Label className="text-[11px]">◉ Default for this study</Label>
              </div>
            </div>
          </div>
          {editingProtocol.isDefault && (
            <p className="text-[10px] text-amber-600">Only one protocol can be the default per study — saving this will clear the default flag on any other protocol in {editingProtocol.studyType || "this study"}.</p>
          )}
          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <Label className="text-[11px]">Checklist items (one per line — the radiologist confirms each by selecting a matching finding)</Label>
              <ExpandToggle field="checklist" expanded={expandedBox.checklist} onToggle={toggleBox} />
            </div>
            <AuthoringBox
              field="checklist"
              value={checklistTextOf(editingProtocol)}
              expanded={expandedBox.checklist}
              onChange={(v) => setEditingProtocol({
                ...editingProtocol,
                checklistText: v,
                checklistJson: JSON.stringify(v.split("\n").map((l) => l.trim()).filter(Boolean)),
              })}
              placeholder={"Skull\nExtra-axial hemorrhage\nSubdural\nEpidural\nSAH"}
            />
          </div>
          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <Label className="text-[11px]">Technique (auto-fills Technique if empty)</Label>
              <ExpandToggle field="techniqueText" expanded={expandedBox.techniqueText} onToggle={toggleBox} />
            </div>
            <AuthoringBox
              field="techniqueText"
              value={editingProtocol.techniqueText}
              expanded={expandedBox.techniqueText}
              onChange={(v) => setEditingProtocol({ ...editingProtocol, techniqueText: v })}
            />
            <p className="mt-1 text-[10px] text-muted-foreground">
              Technique prints as one paragraph — a <code className="rounded bg-muted px-1">Label:</code> line
              here stays plain text. Sub-titles work in the normal paragraph below.
            </p>
          </div>
          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <Label className="text-[11px]">Normal paragraph ("+ normals" one-click button text)</Label>
              <div className="flex items-center gap-1">
                <EmphasisButtons
                  areaRef={normalAreaRef}
                  value={editingProtocol.normalText}
                  onChange={(v) => setEditingProtocol((p) => (p ? { ...p, normalText: v } : p))}
                />
                <Button
                  size="sm"
                  variant="outline"
                  className="h-6 gap-1 px-2 text-[10px]"
                  data-testid="insert-subtitle-normalText"
                  onClick={insertProtocolSubTitle}
                  title="Start a sub-title at the caret. Type your heading in place of SUB-TITLE — it prints bold and underlined, and saves with the protocol."
                >
                  <Heading size={11} /> Sub-title
                </Button>
                <ExpandToggle field="normalText" expanded={expandedBox.normalText} onToggle={toggleBox} />
              </div>
            </div>
            <AuthoringBox
              field="normalText"
              areaRef={normalAreaRef}
              value={editingProtocol.normalText}
              expanded={expandedBox.normalText}
              onChange={(v) => setEditingProtocol({ ...editingProtocol, normalText: v })}
              placeholder={"Brain:\nNormal grey-white differentiation.\n\nPosterior fossa:\nNormal."}
            />
            <p className="mt-1 text-[10px] text-muted-foreground">
              A line that is only <code className="rounded bg-muted px-1">Brain:</code> is a sub-title — the
              report prints it bold and underlined, and the text under it becomes that section. Nothing else
              about this box changes: it still saves as one paragraph.
            </p>
            {headingsInFindings(editingProtocol.normalText).length > 0 && (
              <div className="mt-1 rounded-md border bg-white p-2" data-testid="protocol-normal-preview">
                <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                  How it prints
                </p>
                <div
                  className="text-[13px] leading-6 text-foreground"
                  dangerouslySetInnerHTML={{ __html: protocolTextPreviewHtml(editingProtocol.normalText) }}
                />
                <p className="mt-1 text-[10px] text-muted-foreground">
                  Headings shown upper-cased; the report’s own heading-case setting decides that.
                </p>
              </div>
            )}
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            <div>
              <div className="mb-1 flex items-center justify-between gap-2">
                <Label className="text-[11px]">Recommendation (auto-merged into Recommendation)</Label>
                <ExpandToggle field="recommendationText" expanded={expandedBox.recommendationText} onToggle={toggleBox} />
              </div>
              <AuthoringBox
                field="recommendationText"
                value={editingProtocol.recommendationText}
                expanded={expandedBox.recommendationText}
                onChange={(v) => setEditingProtocol({ ...editingProtocol, recommendationText: v })}
              />
            </div>
            <div>
              <Label className="text-[11px]">Required measurements (comma list, checked against Findings text)</Label>
              <Input value={editingProtocol.requiredMeasurements} onChange={(e) => setEditingProtocol({ ...editingProtocol, requiredMeasurements: e.target.value })} className="h-8 text-sm" placeholder="Canal diameter, Disc height" />
            </div>
          </div>
          <div className="flex gap-2 justify-end">
            <Button size="sm" variant="outline" className="h-7" onClick={() => setEditingProtocol(null)}>
              <X size={12} /> Cancel
            </Button>
            <Button size="sm" className="h-7"
              disabled={!editingProtocol.name.trim() || !editingProtocol.studyType || saveProtocol.isPending}
              onClick={() => { const { checklistText: _drop, ...rest } = editingProtocol; void _drop; saveProtocol.mutate(rest); }}>
              <Save size={12} /> Save
            </Button>
          </div>
        </div>
      )}

      {/* ── Edit/create a clinical-history chip ──────────────────────────── */}
      {editingChip && (
        <div className="rounded-xl border bg-card p-4 space-y-2 shadow">
          <p className="text-xs font-semibold">{editingChip.id ? "Edit clinical-history chip" : "New clinical-history chip"}</p>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-2">
            <div>
              <Label className="text-[11px]">Study / region</Label>
              <select
                value={editingChip.studyType}
                onChange={(e) => setEditingChip({ ...editingChip, studyType: e.target.value })}
                className="h-8 w-full text-sm border rounded-md px-2 bg-background"
              >
                <option value="">Select…</option>
                {tabs.map((t) => <option key={t.id} value={t.name}>{t.name}</option>)}
              </select>
            </div>
            <div>
              <Label className="text-[11px]">Display label (chip)</Label>
              <Input value={editingChip.displayLabel} onChange={(e) => setEditingChip({ ...editingChip, displayLabel: e.target.value })} className="h-8 text-sm" placeholder="Headache" />
            </div>
            <div>
              <Label className="text-[11px]">Sort order</Label>
              <Input type="number" value={editingChip.sortOrder} onChange={(e) => setEditingChip({ ...editingChip, sortOrder: Number(e.target.value) || 0 })} className="h-8 text-sm" />
            </div>
            <div className="flex items-end gap-2 pb-1.5">
              <Switch checked={editingChip.isActive} onCheckedChange={(v) => setEditingChip({ ...editingChip, isActive: v })} />
              <Label className="text-[11px]">Active</Label>
            </div>
          </div>
          <div>
            <Label className="text-[11px]">Inserted text (full phrase added to Clinical History)</Label>
            <Textarea value={editingChip.insertedText} onChange={(e) => setEditingChip({ ...editingChip, insertedText: e.target.value })} className="text-sm min-h-[40px]" placeholder="Sudden onset weakness with suspected cerebrovascular event." />
          </div>
          <div className="flex gap-2 justify-end">
            <Button size="sm" variant="outline" className="h-7" onClick={() => setEditingChip(null)}>
              <X size={12} /> Cancel
            </Button>
            <Button size="sm" className="h-7"
              disabled={!editingChip.studyType || !editingChip.displayLabel.trim() || saveChip.isPending}
              onClick={() => saveChip.mutate(editingChip)}>
              <Save size={12} /> Save
            </Button>
          </div>
        </div>
      )}

      {/* ── Edit a study's auto-technique and baseline normals ───────────── */}
      {editingTab && (
        <div className="rounded-xl border bg-card p-4 space-y-2 shadow">
          <p className="text-xs font-semibold">Edit &ldquo;{editingTab.name}&rdquo; — Abnormality Engine texts</p>
          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <Label className="text-[11px]">Auto technique (fills Technique when this tab is selected and Technique is empty)</Label>
              <ExpandToggle field="techniqueText" expanded={expandedTabBox.techniqueText} onToggle={toggleTabBox} testIdPrefix="tab-expand" />
            </div>
            <AuthoringBox
              field="techniqueText"
              value={editingTab.techniqueText}
              expanded={expandedTabBox.techniqueText}
              testIdPrefix="tab-box"
              onChange={(v) => setEditingTab((t) => (t ? { ...t, techniqueText: v } : t))}
            />
          </div>
          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <Label className="text-[11px]">Baseline normals (one-click &ldquo;+ baseline normals&rdquo; button text)</Label>
              <div className="flex items-center gap-1">
                <EmphasisButtons
                  areaRef={tabNormalAreaRef}
                  value={editingTab.normalText}
                  testIdPrefix="tab-emphasis"
                  onChange={(v) => setEditingTab((t) => (t ? { ...t, normalText: v } : t))}
                />
                <Button
                  size="sm"
                  variant="outline"
                  className="h-6 gap-1 px-2 text-[10px]"
                  data-testid="insert-subtitle-tab-normalText"
                  onClick={insertTabSubTitle}
                  title="Start a sub-title at the caret. Type your heading in place of SUB-TITLE — it prints bold and underlined, and saves with the study."
                >
                  <Heading size={11} /> Sub-title
                </Button>
                <ExpandToggle field="normalText" expanded={expandedTabBox.normalText} onToggle={toggleTabBox} testIdPrefix="tab-expand" />
              </div>
            </div>
            <AuthoringBox
              field="normalText"
              areaRef={tabNormalAreaRef}
              value={editingTab.normalText}
              expanded={expandedTabBox.normalText}
              testIdPrefix="tab-box"
              onChange={(v) => setEditingTab((t) => (t ? { ...t, normalText: v } : t))}
              placeholder={"Brain:\nNormal grey-white differentiation.\n\nPosterior fossa:\nNormal."}
            />
            <p className="mt-1 text-[10px] text-muted-foreground">
              A line that is only <code className="rounded bg-muted px-1">Brain:</code> is a sub-title, and a
              word the two keys mark prints <strong>bold</strong> or <u>underlined</u>. Both are what the
              report already honours; nothing else about this box changes.
            </p>
            {headingsInFindings(editingTab.normalText).length > 0 && (
              <div className="mt-1 rounded-md border bg-white p-2" data-testid="tab-normal-preview">
                <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                  How it prints
                </p>
                <div
                  className="text-[13px] leading-6 text-foreground"
                  dangerouslySetInnerHTML={{ __html: protocolTextPreviewHtml(editingTab.normalText) }}
                />
              </div>
            )}
          </div>
          <div className="flex gap-2 justify-end">
            <Button size="sm" variant="outline" className="h-7" onClick={() => setEditingTab(null)}>
              <X size={12} /> Cancel
            </Button>
            <Button size="sm" className="h-7" disabled={updateTab.isPending}
              onClick={() => updateTab.mutate({ id: editingTab.id, techniqueText: editingTab.techniqueText, normalText: editingTab.normalText })}>
              <Save size={12} /> Save
            </Button>
          </div>
        </div>
      )}
      </div>

      {/* ── Studies in use ────────────────────────────────────────────────── */}
      <div className="rounded-xl border bg-card shadow-sm p-4 space-y-3">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <h3 className="text-sm font-semibold">Studies in use <span className="text-[11px] font-normal text-muted-foreground">({activeTabs.length})</span></h3>
          <div className="flex gap-2 max-w-sm">
            <Input
              placeholder="New study tab (e.g. Shoulder)"
              value={newTabName}
              onChange={(e) => setNewTabName(e.target.value)}
              className="h-8 text-sm"
            />
            <Button size="sm" className="h-8" disabled={!newTabName.trim() || createTab.isPending}
              onClick={() => createTab.mutate(newTabName.trim())}>
              <Plus size={13} /> Add
            </Button>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {activeTabs.map((t) => (
            <div key={t.id} className="flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs">
              <span className="font-medium">{t.name}</span>
              <Switch
                checked={t.isActive}
                onCheckedChange={(v) => updateTab.mutate({ id: t.id, isActive: v })}
                className="scale-75"
                title="Switch off to hide this region from every report — its buttons stop reaching anyone"
              />
              <button onClick={() => actions.editTab(t)} className="text-muted-foreground hover:text-primary" title="Edit auto-technique and baseline normals">
                <Pencil size={12} />
              </button>
              <button
                onClick={() => { if (window.confirm(`Delete study tab "${t.name}"? Its buttons stay in the wall below but won't show until reassigned.`)) deleteTab.mutate(t.id); }}
                className="text-muted-foreground hover:text-destructive"
                title="Delete"
              >
                <Trash2 size={12} />
              </button>
            </div>
          ))}
          {activeTabs.length === 0 && !isLoading && <p className="text-xs text-muted-foreground">No study tab is switched on, so no report shows any region.</p>}
        </div>
        {inactiveTabs.length > 0 && (
          <div className="rounded-lg border border-dashed bg-muted/20 p-2.5 space-y-2">
            <button
              className="flex items-center gap-2 text-xs font-semibold"
              onClick={() => setShowHiddenTabs((v) => !v)}
              aria-expanded={showHiddenTabs}
              data-testid="qs-hidden-tabs-toggle"
            >
              {showHiddenTabs ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              {inactiveTabs.length} switched-off studies
              <span className="font-normal text-muted-foreground">
                ({hiddenTabBoxes} buttons filed under them, unreachable until switched on)
              </span>
            </button>
            {showHiddenTabs && (
              <div className="flex flex-wrap gap-2">
                {inactiveTabs.map((t) => (
                  <div key={t.id} className="flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs opacity-70">
                    <span className="font-medium">{t.name}</span>
                    <Switch checked={false} onCheckedChange={() => updateTab.mutate({ id: t.id, isActive: true })} className="scale-75" title="Switch on" />
                    <button onClick={() => actions.editTab(t)} className="text-muted-foreground hover:text-primary" title="Edit auto-technique and baseline normals">
                      <Pencil size={12} />
                    </button>
                    <button
                      onClick={() => { if (window.confirm(`Delete study tab "${t.name}"? Its buttons stay in the wall below but won't show until reassigned.`)) deleteTab.mutate(t.id); }}
                      className="text-muted-foreground hover:text-destructive"
                      title="Delete"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        <p className="text-[10px] text-muted-foreground">
          Badges: <span className="border border-muted-foreground/30 rounded-full px-1">Built-in</span> shipped wording, untouched ·
          {" "}<span className="border border-amber-500/50 text-amber-700 bg-amber-500/10 rounded-full px-1">Your version</span> this clinic edited it — the restore button (↺) brings the current shipped wording back ·
          {" "}<span className="border border-primary/40 text-primary rounded-full px-1">Your box</span> written here, nothing to restore. A deploy never overwrites an edit; position and active state are never touched by a restore.
        </p>
      </div>

      {/* ── The wall ─────────────────────────────────────────────────────── */}
      {isLoading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : (
        <QuickSelectWallView wall={wall} tabs={tabs} actions={actions} macros={macros} />
      )}

      {/* The macro boxes have no panel of their own any more: they are listed
          inside the study that resolves to them, and this is their editor. */}
      <MacroBoxEditor state={macroEditor} onClose={() => setMacroEditor(null)} />
    </div>
  );
}

function OwnershipLiveHints(props: {
  conflictGroup: string;
  findingText: string;
  anatomicalSection: string;
  baselineReplaces: string;
  label: string;
  studyType: string;
}) {
  const missing = conflictGroupWordsMissingFromText(props.conflictGroup, props.findingText);
  const resolved = resolvedOwnershipMode({
    conflictGroup: props.conflictGroup,
    anatomicalSection: props.anatomicalSection,
    baselineReplaces: props.baselineReplaces,
    label: props.label,
    findingsText: props.findingText,
    region: props.studyType,
  });
  return (
    <div className="md:col-span-3 space-y-1" data-testid="ownership-live-hints">
      <p className="text-[10px]" data-testid="ownership-resolved-mode">Resolved: {resolved.label}</p>
      {missing.length > 0 && (
        <p className="text-[10px] text-amber-800" data-testid="ownership-r1-warning">
          conflictGroup words missing from finding text: {missing.join(", ")}
        </p>
      )}
    </div>
  );
}
