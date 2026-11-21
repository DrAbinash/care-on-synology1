/**
 * Compact Structured Finding Composer — progressive controls from the
 * Quick Findings catalog + region-aware dimensions. Commits only via
 * applyComposerFinding → applyPathologyOverlay (same-slot engine).
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { QuickFinding } from "@/components/radiology/QuickFindingsPanel";
import {
  additionalComposerQuestions,
  buildComposerCatalog,
  emptyComposerDraft,
  findCatalogEntry,
  lateralityOptionsForEntry,
  levelOptionsForEntry,
  missingComposerAnswers,
  pendingFromComposerDraft,
  renderComposerPhrase,
  severityOptionsForEntry,
  visibleComposerControls,
  type FindingComposerDraft,
} from "@/lib/findingComposerModel";
import { useWorkspace } from "@/lib/zai-workspace/store";

export type FindingComposerProps = {
  region: string;
  quickFindings: QuickFinding[];
  draft: FindingComposerDraft;
  onDraftChange: (d: FindingComposerDraft) => void;
  disabled?: boolean;
  /** Optional banner (e.g. "From dictation — review before adding"). */
  banner?: string | null;
  onApplied?: (status: "applied" | "pending" | "blocked" | "refused") => void;
};

export default function FindingComposer({
  region,
  quickFindings,
  draft,
  onDraftChange,
  disabled = false,
  banner = null,
  onApplied,
}: FindingComposerProps) {
  const catalog = useMemo(() => {
    const current = buildComposerCatalog(quickFindings, region || draft.region);
    return draft.entrySnapshot
      ? [draft.entrySnapshot, ...current.filter((e) => e.key !== draft.entrySnapshot!.key)]
      : current;
  }, [quickFindings, region, draft.region, draft.entrySnapshot]);
  const previous = useWorkspace((s) => s.appliedPathologyPatches.find((p) => p.id === draft.editingId));
  const entry = findCatalogEntry(catalog, draft.catalogKey);
  const controls = visibleComposerControls(entry, region || draft.region);
  const levels = levelOptionsForEntry(entry, region || draft.region);
  const severities = severityOptionsForEntry(entry);
  const lateralities = lateralityOptionsForEntry(entry);

  const phrase = useMemo(
    () => (entry ? renderComposerPhrase(draft, entry) : null),
    [draft, entry],
  );

  // Keep region in sync with study context.
  useEffect(() => {
    if (region && draft.region !== region) {
      onDraftChange({ ...draft, region });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only sync region
  }, [region]);

  const set = (patch: Partial<FindingComposerDraft>) => onDraftChange({ ...draft, ...patch });

  const onFindingChange = (key: string) => {
    const next = findCatalogEntry(catalog, key);
    const vis = visibleComposerControls(next, region || draft.region);
    // F-09 (audit): severity, level and laterality are CLINICAL CLAIMS the
    // radiologist must choose. Switching a finding used to auto-select the
    // first severity ('mild') and the first level, and silently pre-check
    // 'Include in Impression' whenever the entry carried impression text —
    // so one click on 'Disc bulge' plus 'Add Finding' committed 'mild diffuse
    // disc bulge' with claims that were never reviewed. Keep only what the
    // radiologist explicitly picked for the previous finding AND that the new
    // entry still offers; everything else resets to the placeholder, and Add
    // Finding stays disabled until the required picks are made (see canSubmit).
    // (A-8 is preserved: the kept level must be one the NEW entry offers.)
    const nextLevels = levelOptionsForEntry(next, region || draft.region);
    const nextSeverities = severityOptionsForEntry(next);
    const keepLevel = vis.level && !!draft.level && nextLevels.includes(draft.level);
    const keepSeverity = (vis.severity || vis.grade) && !!draft.severity && nextSeverities.includes(draft.severity);
    set({
      catalogKey: key,
      level: keepLevel ? draft.level : "",
      severity: keepSeverity ? draft.severity : "",
      laterality: vis.laterality && lateralityOptionsForEntry(next).includes(draft.laterality) ? draft.laterality : "",
      includeInImpression: draft.includeInImpression,
      answers: {},
      findingsOverride: undefined,
      impressionOverride: undefined,
    });
  };

  // F-09 (audit): Add Finding is blocked until every clinical claim the entry
  // asks for has been explicitly picked — severity is a diagnosis, not an
  // implication. Mirrors the Quick Select strip's refusal of un-lateralized
  // picks: no surface may answer a clinical question on the radiologist's
  // behalf.
  const missingPicks: string[] = [];
  if (controls.level && !draft.level) missingPicks.push("level");
  if ((controls.severity || controls.grade) && !draft.severity) {
    missingPicks.push(controls.grade ? "grade" : "severity");
  }
  if (controls.laterality && !draft.laterality) missingPicks.push("laterality");
  if (entry) {
    for (const label of missingComposerAnswers(draft, entry)) {
      if (!missingPicks.some((pick) => pick.toLowerCase() === label.toLowerCase())) missingPicks.push(label);
    }
  }

  const submit = () => {
    if (disabled || !entry || !phrase?.findings.trim() || missingPicks.length > 0) return;
    const pending = pendingFromComposerDraft(draft, entry, phrase);
    const status = useWorkspace.getState().applyComposerFinding({
      ...pending,
      editingId: draft.editingId,
    });
    onApplied?.(status);
    if (status === "applied") {
      onDraftChange({
        ...emptyComposerDraft(region || draft.region),
        includeInImpression: false,
      });
    }
  };

  const editing = Boolean(draft.editingId);
  const editedTextProtected = Boolean(previous?.protected || previous?.stale || previous?.narrativeOrphan);
  const canSubmit =
    Boolean(entry && phrase?.findings.trim()) && !disabled && missingPicks.length === 0;

  return (
    <div
      className="rounded-lg border border-slate-200 bg-slate-50/80 p-2 space-y-1.5"
      data-testid="finding-composer"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="text-[10px] font-bold uppercase tracking-wider text-slate-700">
          {editing ? "Edit Finding" : "Finding Composer"}
        </div>
        {editing ? (
          <button
            type="button"
            className="text-[9px] text-slate-500 underline"
            data-testid="finding-composer-clear-edit"
            onClick={() => onDraftChange(emptyComposerDraft(region || draft.region))}
          >
            New
          </button>
        ) : null}
      </div>
      {banner ? (
        <p className="rounded border border-amber-200 bg-amber-50 px-1.5 py-1 text-[10px] text-amber-900" data-testid="finding-composer-banner">
          {banner}
        </p>
      ) : null}

      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
        <label className="flex flex-col gap-0.5 text-[9px] font-semibold text-slate-600">
          Finding
          <select
            className="h-7 rounded border border-slate-200 bg-white px-1 text-[11px]"
            data-testid="composer-finding"
            disabled={disabled}
            value={draft.catalogKey}
            onChange={(e) => onFindingChange(e.target.value)}
          >
            <option value="">Select…</option>
            {catalog.map((e) => (
              <option key={e.key} value={e.key}>{e.label}</option>
            ))}
          </select>
        </label>

        {controls.level ? (
          <label className="flex flex-col gap-0.5 text-[9px] font-semibold text-slate-600">
            Level
            <select
              className="h-7 rounded border border-slate-200 bg-white px-1 text-[11px]"
              data-testid="composer-level"
              disabled={disabled}
              value={draft.level}
              onChange={(e) => set({ level: e.target.value })}
            >
              <option value="">Select…</option>
              {levels.map((l) => (
                <option key={l} value={l}>{l}</option>
              ))}
            </select>
          </label>
        ) : null}

        {controls.severity || controls.grade ? (
          <label className="flex flex-col gap-0.5 text-[9px] font-semibold text-slate-600">
            {controls.grade ? "Grade" : "Severity"}
            <select
              className="h-7 rounded border border-slate-200 bg-white px-1 text-[11px]"
              data-testid="composer-severity"
              disabled={disabled}
              value={draft.severity}
              onChange={(e) => set({ severity: e.target.value })}
            >
              <option value="">Select…</option>
              {severities.map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
          </label>
        ) : null}

        {controls.laterality ? (
          <label className="flex flex-col gap-0.5 text-[9px] font-semibold text-slate-600">
            Laterality
            <select
              className="h-7 rounded border border-slate-200 bg-white px-1 text-[11px]"
              data-testid="composer-laterality"
              disabled={disabled}
              value={draft.laterality}
              onChange={(e) => set({ laterality: e.target.value })}
            >
              <option value="">—</option>
              {lateralities.map((l) => (
                <option key={l} value={l}>{l}</option>
              ))}
            </select>
          </label>
        ) : null}
      </div>

      {entry && additionalComposerQuestions(entry).length > 0 ? (
        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2" data-testid="composer-questions">
          {additionalComposerQuestions(entry).map((q) => (
            <label key={q.key} className="flex min-w-0 flex-col gap-0.5 text-[10px] font-semibold text-slate-600">
              {q.label}{q.required ? " *" : ""}
              {q.type === "select" ? (
                <select
                  className="h-8 min-w-0 rounded border border-slate-200 bg-white px-1 text-[11px]"
                  data-testid={`composer-answer-${q.key}`}
                  disabled={disabled}
                  value={draft.answers?.[q.key] ?? ""}
                  onChange={(e) => set({ answers: { ...draft.answers, [q.key]: e.target.value } })}
                >
                  <option value="">Select…</option>
                  {q.options.map((option) => <option key={option} value={option}>{option}</option>)}
                </select>
              ) : (
                <input
                  className="h-8 min-w-0 rounded border border-slate-200 bg-white px-1 text-[11px]"
                  data-testid={`composer-answer-${q.key}`}
                  disabled={disabled}
                  value={draft.answers?.[q.key] ?? ""}
                  onChange={(e) => set({ answers: { ...draft.answers, [q.key]: e.target.value } })}
                />
              )}
            </label>
          ))}
        </div>
      ) : null}

      {editing && !draft.entrySnapshot ? (
        <p className="text-[10px] text-amber-900" data-testid="composer-legacy-edit-warning">
          This observation has no saved form. Review all answers and proposed text before updating.
        </p>
      ) : null}

      <label className="flex items-center gap-1.5 text-[10px] text-slate-700">
        <input
          type="checkbox"
          data-testid="composer-include-impression"
          disabled={disabled}
          checked={draft.includeInImpression}
          onChange={(e) => set({ includeInImpression: e.target.checked })}
        />
        Include in Impression
      </label>

      {phrase ? (
        <div className="space-y-1 rounded border border-slate-200 bg-white px-1.5 py-1 text-[10px] text-slate-800">
          <p className="font-semibold">Proposed report text — apply after review</p>
          {(["findings", "impression", "technique", "recommendation"] as const).map((field) => {
            const before = previous?.lastRendered[field]?.trim() ?? "";
            const after = phrase[field].trim();
            if (!before && !after) return null;
            return (
              <div key={field} data-testid={`composer-proposed-${field}`}>
                <span className="font-semibold capitalize">{field}</span>
                {before && before !== after ? <p className="text-slate-500">Previously generated: {before}</p> : null}
                <p data-testid={field === "findings" ? "composer-preview" : `composer-preview-${field}`}>
                  {after || "No contribution; manually edited text is kept."}
                </p>
              </div>
            );
          })}
        </div>
      ) : null}

      {entry && missingPicks.length > 0 ? (
        <p
          className="rounded border border-amber-200 bg-amber-50 px-1.5 py-1 text-[10px] text-amber-900"
          data-testid="composer-missing-picks"
        >
          Complete {missingPicks.join(", ")} — clinical answers and measurements are never assumed.
        </p>
      ) : null}

      {editedTextProtected ? (
        <p className="text-[10px] text-amber-900" data-testid="composer-protected-edit">
          This observation no longer matches its generated text. Edit the report text directly; updating the form would risk overwriting your changes.
        </p>
      ) : null}

      <div className="flex justify-end">
        <Button
          size="sm"
          className="h-7 text-[10px]"
          data-testid="composer-submit"
          disabled={!canSubmit || editedTextProtected}
          onClick={submit}
        >
          {editing ? "Update Finding" : "Add Finding"}
        </Button>
      </div>
    </div>
  );
}

/** Hook-friendly local draft state for the workspace page. */
export function useFindingComposerDraft(region: string) {
  const [draft, setDraft] = useState(() => emptyComposerDraft(region));
  const activeStudyId = useWorkspace((s) => s.activeStudyId);
  const lastStudyId = useRef(activeStudyId);
  useEffect(() => {
    // A study switch is not a region change. `/radiology/report/:studyId` renders
    // one workspace instance and only swaps the `studyId` prop, so this hook is
    // never remounted when the next examination opens and the half-typed finding
    // — text, level, laterality and the `editingId` of the row it was editing —
    // would otherwise be sitting in the box for a different patient. The store
    // refuses a stale `editingId`, but the box must not keep showing patient A's
    // sentence under patient B's name either.
    if (lastStudyId.current !== activeStudyId) {
      lastStudyId.current = activeStudyId;
      setDraft(emptyComposerDraft(region));
      return;
    }
    setDraft((d) => (d.region === region ? d : { ...d, region }));
  }, [region, activeStudyId]);
  return [draft, setDraft] as const;
}
