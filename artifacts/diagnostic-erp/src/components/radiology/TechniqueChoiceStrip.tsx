/**
 * Section 3 — Technique choices backed by radiology_protocols (Study Tab ID).
 * One dropdown + Edit/+ Add; fills the single Technique report field.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Pencil, Plus, Save, X } from "lucide-react";
import { api, isHttpError } from "@/lib/fetchApi";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import type { QuickProtocol } from "@/components/radiology/QuickFindingsPanel";
import { protocolsForStudyTabDetailed } from "@/lib/pickQuickProtocol";
import type { TechniqueRegionMismatch } from "@/hooks/useReportingStudySetup";

type DuplicateProtocolError = {
  code?: string;
  error?: string;
  existingId?: number;
  name?: string;
  studyType?: string;
};

type TechniqueDraft = Omit<QuickProtocol, "id"> & { id?: number };
type SaveMode = "update" | "copy";

export default function TechniqueChoiceStrip({
  protocols,
  selectedStudyTabId,
  selectedStudyTabName,
  activeProtocolId,
  activeStudyId,
  currentTechniqueText,
  readCurrentTechniqueText,
  onApplyTechnique,
  onSelectProtocol,
  techniqueMismatch,
  onLoadCurrentDefault,
  techniqueEmpty,
  isOwner,
  disabled,
}: {
  protocols: QuickProtocol[];
  selectedStudyTabId: number | null;
  selectedStudyTabName: string | null;
  activeProtocolId: number | null;
  activeStudyId: string | null;
  currentTechniqueText: string;
  /** Live report Technique at click time. The prop above is a debounced shell
   * mirror; a catalogue write taken from it can be up to one debounce behind
   * what the radiologist just typed. */
  readCurrentTechniqueText?: () => string;
  /** Report-only edit: the caller writes just the canonical Technique field. */
  onApplyTechnique: (text: string) => void;
  onSelectProtocol: (protocol: QuickProtocol | null) => void;
  techniqueMismatch?: TechniqueRegionMismatch | null;
  onLoadCurrentDefault?: () => void;
  /** Few-clicks — true when the Technique editor is empty, so the strip can
   * offer the region default as a one-click recovery for the pass where the
   * auto-seeder found nothing to seed (no protocol matched the identity). */
  techniqueEmpty?: boolean;
  isOwner: boolean;
  disabled?: boolean;
}) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [editing, setEditing] = useState<TechniqueDraft | null>(null);
  const [duplicateError, setDuplicateError] = useState<DuplicateProtocolError | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [isPending, setIsPending] = useState(false);
  const pendingRef = useRef(false);
  const mounted = useRef(true);
  // New identity even for A -> B -> A. Retained handlers/completions must not
  // reach a different study/region, or an editor reopened after signing.
  const scopeKey = JSON.stringify([activeStudyId, selectedStudyTabId, selectedStudyTabName, !!disabled]);
  const scopeRef = useRef({ key: scopeKey });
  if (scopeRef.current.key !== scopeKey) scopeRef.current = { key: scopeKey };
  const scope = scopeRef.current;
  const latest = useRef({ disabled, isOwner });
  latest.current = { disabled, isOwner };
  const editorScope = useRef(scope);
  const editingCurrent = editing && editorScope.current === scope && !disabled;
  const canAct = () => mounted.current && !pendingRef.current
    && !latest.current.disabled && activeStudyId != null && scopeRef.current === scope;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    setEditing(null);
    setDuplicateError(null);
    setSaveError(null);
  }, [scope]);

  const { matched: choices, unresolvedLegacy } = useMemo(
    () =>
      protocolsForStudyTabDetailed(protocols, selectedStudyTabId, selectedStudyTabName),
    [protocols, selectedStudyTabId, selectedStudyTabName],
  );

  const sortedChoices = useMemo(
    () => choices.slice().sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)),
    [choices],
  );

  const saveForReuse = async (mode: SaveMode) => {
    if (!canAct() || !latest.current.isOwner || !editingCurrent || !editing.name.trim()) return;
    if (mode === "update" && !editing.id) return;
    // Snapshot every writable protocol field, never a server identity. A copy
    // preserves the clinical metadata but cannot replace the region's default.
    const body = {
      name: editing.name.trim(),
      studyTabId: editing.studyTabId,
      studyType: editing.studyType,
      modality: editing.modality,
      checklistJson: editing.checklistJson,
      techniqueText: editing.techniqueText,
      normalText: editing.normalText,
      recommendationText: editing.recommendationText,
      requiredMeasurements: editing.requiredMeasurements,
      isGoldStandard: editing.isGoldStandard,
      isDefault: mode === "update" ? editing.isDefault : false,
      isActive: editing.isActive,
      sortOrder: editing.sortOrder,
    };
    pendingRef.current = true;
    setIsPending(true);
    setDuplicateError(null);
    setSaveError(null);
    try {
      if (mode === "update") {
        await api.patch<QuickProtocol>(`/api/radiology/quick-select/protocols/${editing.id}`, body);
      } else {
        await api.post<QuickProtocol>("/api/radiology/quick-select/protocols", body);
      }
      // A catalogue refresh failure is not a failed write: never invite a
      // second create after the server has already accepted the first one.
      let refreshFailed = false;
      try {
        await qc.invalidateQueries({ queryKey: ["radiology-quick-select"] });
      } catch {
        refreshFailed = true;
      }
      if (!mounted.current || scopeRef.current !== scope) return;
      setEditing(null);
      toast({
        title: "Technique saved for reuse",
        description: refreshFailed
          ? "This report was not changed. Reload the catalogue to see the saved technique."
          : "This report was not changed.",
      });
    } catch (err: unknown) {
      if (!mounted.current || scopeRef.current !== scope) return;
      if (isHttpError(err) && err.status === 409) {
        const details = err.details as DuplicateProtocolError | undefined;
        if (details?.code === "DUPLICATE_PROTOCOL_NAME") {
          setDuplicateError(details);
          return;
        }
      }
      setSaveError(err instanceof Error ? err.message : "Could not save Technique. Admin permission may be required.");
    } finally {
      pendingRef.current = false;
      if (mounted.current) setIsPending(false);
    }
  };

  const beginEditing = (draft: TechniqueDraft) => {
    if (!canAct()) return;
    editorScope.current = scope;
    setEditing(draft);
    setDuplicateError(null);
    setSaveError(null);
  };

  const openNew = () => {
    if (!canAct()) return;
    if (selectedStudyTabId == null || !selectedStudyTabName) {
      toast({ title: "Select a Study / Region first", variant: "destructive" });
      return;
    }
    beginEditing({
      name: "",
      studyTabId: selectedStudyTabId,
      studyType: selectedStudyTabName,
      techniqueText: "",
      modality: "",
      checklistJson: "[]",
      normalText: "",
      recommendationText: "",
      requiredMeasurements: "",
      isGoldStandard: false,
      // The region's first technique is its default, exactly as before this
      // editor grew a second save button. A copy never claims the slot.
      isDefault: sortedChoices.length === 0,
      isActive: true,
      sortOrder: 0,
    });
  };

  const openEdit = (protocol?: QuickProtocol) => {
    if (!canAct()) return;
    const current = protocol
      ?? sortedChoices.find((p) => p.id === activeProtocolId)
      ?? sortedChoices.find((p) => p.isDefault)
      ?? sortedChoices[0];
    if (!current) {
      openNew();
      return;
    }
    // Start with the catalogue original. Using report text is an explicit action.
    beginEditing({ ...current });
  };

  const openDuplicateExisting = () => {
    if (!canAct() || !latest.current.isOwner || !duplicateError?.existingId) return;
    const existing = sortedChoices.find((p) => p.id === duplicateError.existingId)
      ?? protocols.find((p) => p.id === duplicateError.existingId);
    if (existing) openEdit(existing);
  };

  const saveAsVariant = () => {
    if (!canAct() || !latest.current.isOwner || !editingCurrent) return;
    setEditing({
      ...editing,
      id: undefined,
      isDefault: false,
      name: `${editing.name.trim()} (variant)`,
    });
    setDuplicateError(null);
    setSaveError(null);
  };

  const closeEditor = () => {
    if (!canAct()) return;
    setEditing(null);
    setDuplicateError(null);
    setSaveError(null);
  };

  const applyToReport = () => {
    if (!canAct() || !editingCurrent) return;
    onApplyTechnique(editing.techniqueText);
    closeEditor();
  };

  return (
    <div className="space-y-1.5" data-testid="technique-choice-strip">
      <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
        <label className="inline-flex min-w-0 max-w-full items-center gap-1 text-muted-foreground">
          <span className="font-semibold uppercase tracking-wider">Technique</span>
          <select
            className="h-7 min-w-0 w-full max-w-[22rem] rounded border bg-background px-1.5 text-[11px] font-medium text-foreground"
            value={activeProtocolId ?? ""}
            disabled={disabled || isPending || sortedChoices.length === 0}
            onChange={(e) => {
              if (!canAct()) return;
              const id = Number(e.target.value);
              const p = sortedChoices.find((x) => x.id === id) ?? null;
              onSelectProtocol(p);
            }}
            data-testid="technique-choice-select"
            title={!selectedStudyTabId ? "Select a Study / Region first" : "Technique for this Study Tab"}
          >
            <option value="">
              {!selectedStudyTabId
                ? "Select Study / Region first…"
                : sortedChoices.length === 0
                  ? "No techniques — Add one"
                  : "Select technique…"}
            </option>
            {sortedChoices.map((p) => (
              <option key={p.id} value={p.id} data-study-tab-id={p.studyTabId ?? undefined} data-legacy={!p.studyTabId ? "true" : "false"}>
                {p.name}{p.isDefault ? " ★" : ""}{!p.studyTabId ? " · legacy" : ""}
              </option>
            ))}
          </select>
        </label>
        {unresolvedLegacy.length > 0 ? (
          <span className="text-[9px] text-amber-700" data-testid="technique-legacy-count">
            {unresolvedLegacy.length} legacy
          </span>
        ) : null}
        {!disabled && activeStudyId != null ? (
          <>
            <button
              type="button"
              className="inline-flex h-7 items-center gap-0.5 rounded border border-dashed px-1.5 text-[10px] text-muted-foreground hover:border-teal-400 hover:text-teal-800 disabled:opacity-50"
              data-testid="technique-edit"
              disabled={isPending}
              onClick={() => openEdit()}
              title="Edit Technique for this report or save for reuse"
            >
              <Pencil size={10} /> Edit
            </button>
            {isOwner ? (
              <button
                type="button"
                className="inline-flex h-7 items-center gap-0.5 rounded border border-dashed border-teal-300/80 px-1.5 text-[10px] font-semibold text-teal-800 hover:bg-teal-50 disabled:opacity-50"
                data-testid="technique-add"
                disabled={isPending}
                onClick={openNew}
                title="Add Technique for this Study Tab"
              >
                <Plus size={10} /> Add
              </button>
            ) : null}
          </>
        ) : null}
      </div>

      {techniqueMismatch && !disabled ? (
        <div
          className="flex flex-wrap items-center gap-2 rounded border border-amber-300/80 bg-amber-50/80 px-2 py-1 text-[10px] text-amber-950"
          data-testid="technique-region-mismatch"
        >
          <span>
            Technique belongs to <strong>{techniqueMismatch.originStudyTabName}</strong>
          </span>
          {onLoadCurrentDefault ? (
            <button
              type="button"
              className="rounded border border-amber-400 bg-white px-1.5 py-0.5 font-semibold hover:bg-amber-100"
              data-testid="technique-load-current-default"
              disabled={isPending}
              onClick={() => { if (canAct()) onLoadCurrentDefault(); }}
            >
              Load {techniqueMismatch.currentStudyTabName} default
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Few-clicks — when the auto-seeder found nothing to pick (identity
          resolvable but no protocol matched, or the one-shot raced the detail
          read), recovery used to be a 2-click dropdown trip or hand-typing.
          One click now, offered exactly when there is nothing to lose:
          Technique empty, no protocol active, a default known to exist. */}
      {!techniqueMismatch
        && techniqueEmpty
        && !activeProtocolId
        && !disabled
        && sortedChoices.length > 0
        && selectedStudyTabName
        && onLoadCurrentDefault ? (
        <div
          className="flex flex-wrap items-center gap-2 rounded border border-teal-300/70 bg-teal-50/70 px-2 py-1 text-[10px] text-teal-950"
          data-testid="technique-empty-load-default"
        >
          <span>
            No Technique yet for <strong>{selectedStudyTabName}</strong>
          </span>
          <button
            type="button"
            className="rounded border border-teal-500 bg-white px-1.5 py-0.5 font-semibold hover:bg-teal-100"
            disabled={isPending}
            onClick={() => { if (canAct()) onLoadCurrentDefault(); }}
          >
            Load {selectedStudyTabName} default
          </button>
        </div>
      ) : null}

      {editingCurrent && (
        <div className="w-full min-w-0 max-w-3xl max-h-[65vh] overflow-y-auto rounded-md border bg-card p-2 space-y-2 shadow-sm" data-testid="technique-editor" aria-busy={isPending}>
          <div className="flex items-center justify-between gap-2">
            <p className="text-[10px] text-muted-foreground">
              Technique for Study Tab <strong className="text-foreground">{editing.studyType}</strong>
            </p>
            <button type="button" className="p-1 text-muted-foreground disabled:opacity-50" disabled={isPending} onClick={closeEditor} aria-label="Close Technique editor">
              <X size={12} />
            </button>
          </div>
          {isOwner ? (
            <div>
              <Label htmlFor="technique-library-name" className="text-[10px]">Name for reuse</Label>
              <Input
                id="technique-library-name"
                className="h-7 text-xs mt-0.5"
                value={editing.name}
                disabled={isPending}
                onChange={(e) => {
                  if (!canAct()) return;
                  setEditing({ ...editing, name: e.target.value });
                  setDuplicateError(null);
                  setSaveError(null);
                }}
                placeholder="Standard MRI Cervical Spine"
                data-testid="technique-editor-name"
              />
            </div>
          ) : null}
          <div>
            <div className="flex flex-wrap items-center justify-between gap-1">
              <Label htmlFor="technique-draft-text" className="text-[10px]">Technique text</Label>
              <button
                type="button"
                className="text-[10px] underline disabled:opacity-50"
                data-testid="technique-use-report-text"
                disabled={isPending}
                onClick={() => {
                  if (!canAct()) return;
                  setEditing({ ...editing, techniqueText: readCurrentTechniqueText?.() ?? currentTechniqueText });
                  setSaveError(null);
                }}
              >
                Use current report technique
              </button>
            </div>
            <Textarea
              id="technique-draft-text"
              className="min-h-[80px] max-h-[30vh] resize-y text-xs mt-0.5"
              value={editing.techniqueText}
              disabled={isPending}
              onChange={(e) => {
                if (!canAct()) return;
                setEditing({ ...editing, techniqueText: e.target.value });
                setSaveError(null);
              }}
              placeholder="MRI examination of the cervical spine was performed…"
              data-testid="technique-editor-text"
            />
          </div>
          {saveError ? (
            <p role="alert" className="text-xs text-destructive" data-testid="technique-save-error">{saveError} Your edits are retained.</p>
          ) : null}
          {duplicateError ? (
            <div role="alert" className="rounded border border-destructive/40 bg-destructive/5 px-2 py-1.5 text-[10px] text-destructive" data-testid="technique-duplicate-error">
              <p>{duplicateError.error ?? "A Technique with that name already exists for this Study Tab."}</p>
              <div className="mt-1 flex flex-wrap gap-2">
                {duplicateError.existingId ? (
                  <button type="button" className="underline font-semibold" disabled={isPending} data-testid="technique-duplicate-edit" onClick={openDuplicateExisting}>
                    Edit existing
                  </button>
                ) : null}
                <button type="button" className="underline font-semibold" disabled={isPending} data-testid="technique-duplicate-variant" onClick={saveAsVariant}>
                  Save as variant
                </button>
              </div>
            </div>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2">
            <div className="flex flex-wrap gap-1">
              <Button type="button" size="sm" variant="ghost" className="h-7 text-[10px]" disabled={isPending} onClick={closeEditor}>
                Cancel
              </Button>
              <Button type="button" size="sm" className="h-7 text-[10px]" disabled={isPending} data-testid="technique-editor-apply" onClick={applyToReport}>
                Apply to this report
              </Button>
            </div>
            {isOwner ? (
              <div className="space-y-1">
                <p className="text-[10px] font-semibold">Save for reuse <span className="font-normal text-muted-foreground">— does not change this report</span></p>
                {editing.id ? (
                  <label className="flex items-center gap-1.5 text-[10px]">
                    <input
                      type="checkbox"
                      checked={editing.isDefault}
                      disabled={isPending}
                      data-testid="technique-editor-default"
                      onChange={(e) => {
                        if (!canAct() || !latest.current.isOwner) return;
                        setEditing({ ...editing, isDefault: e.target.checked });
                      }}
                    />
                    Default for this Study Tab (Update existing only)
                  </label>
                ) : null}
                <div className="flex flex-wrap gap-1">
                  {editing.id ? (
                    <Button type="button" size="sm" variant="outline" className="h-7 text-[10px]" disabled={isPending || !editing.name.trim()} data-testid="technique-editor-save" onClick={() => void saveForReuse("update")}>
                      <Save size={12} className="mr-1" /> Update existing
                    </Button>
                  ) : null}
                  <Button type="button" size="sm" variant="outline" className="h-7 text-[10px]" disabled={isPending || !editing.name.trim()} data-testid="technique-editor-save-new" onClick={() => void saveForReuse("copy")}>
                    <Plus size={12} className="mr-1" /> Save as new
                  </Button>
                </div>
                <p className="text-[10px] text-muted-foreground">Use a unique name for a new copy. New copies are not defaults.</p>
              </div>
            ) : <p className="text-[10px] text-muted-foreground">Saving for reuse requires an administrator.</p>}
          </div>
          {isPending ? <p role="status" className="text-xs text-muted-foreground">Saving Technique…</p> : null}
        </div>
      )}
    </div>
  );
}
