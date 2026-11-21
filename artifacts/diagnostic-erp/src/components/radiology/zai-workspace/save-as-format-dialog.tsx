import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useWorkspace, useWorkspaceSelector } from "@/lib/zai-workspace/store";
import { MODALITIES } from "@/lib/zai-workspace/quick-select-library";
import { canUpdateReportFormat, prepareFormatDraft, structuredFormatUpdateUnavailable, type FormatSaveInput } from "@/lib/zai-workspace/reportFormatsApi";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Save } from "lucide-react";
const MODS = ["MR", "CT", "XR", "US", "MG", "DX", "NM", "PT", "DOPPLER", "ECHO", "USG_OB"];
const CLINICAL_FIELDS = [
  ["clinicalHistory", "Clinical History"], ["technique", "Technique"], ["findings", "Findings"],
  ["impression", "Impression"], ["recommendation", "Recommendation"],
] as const;

export function SaveAsFormatDialog() {
  const open = useWorkspaceSelector((s) => s.saveAsFormatDialogOpen);
  const session = useWorkspaceSelector((s) => s.formatEditorSession);
  const close = useWorkspaceSelector((s) => s.closeSaveAsFormatDialog);
  const save = useWorkspaceSelector((s) => s.saveAsFormat);
  const activeStudyId = useWorkspaceSelector((s) => s.activeStudyId);
  const signed = useWorkspaceSelector((s) => s.isFinalized);
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<FormatSaveInput | null>(null);
  const [mode, setMode] = useState<"update" | "create">("create");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const saving = useRef(false);
  useEffect(() => {
    setDraft(session ? structuredClone(session.initial) : null);
    setMode(canUpdateReportFormat(session?.source) ? "update" : "create");
    setError("");
    setBusy(false);
    saving.current = false;
  }, [session]);
  if (!open || !session || !draft || activeStudyId !== session.studyId) return null;
  const source = session.source;
  const bps = MODALITIES[draft.modality] ?? [];
  const has = CLINICAL_FIELDS.some(([field]) => draft[field].trim());
  const prepared = prepareFormatDraft(draft, source);
  const lostOwnership = (source?.baselineManifest?.observations.length ?? 0) - (prepared.baselineManifest?.observations.length ?? 0);
  const updateUnavailable = !canUpdateReportFormat(source)
    ? "This is not a server-backed format. Save as new creates a reusable server copy; the built-in is not updated."
    : source?.structuredTemplateId != null ? structuredFormatUpdateUnavailable(prepared) : null;
  const patch = (changes: Partial<FormatSaveInput>) => setDraft({ ...draft, ...changes });
  const handleSave = async () => {
    if (saving.current || !draft.name.trim() || !has || (mode === "update" && updateUnavailable)) return;
    if (useWorkspace.getState().formatEditorSession !== session) return;
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      await save({ ...prepared, name: draft.name.trim() }, { mode, source });
      if (mode === "update" && source?.structuredTemplateId != null) {
        // The workspace's selected-template effect may still be in manual-apply mode.
        // Changing its query data here would rewrite the current report. The format
        // store is already updated; mark source queries stale for their next load,
        // never refetch/replay a selected template as a side effect of library save.
        for (const key of ["structured-templates", "structured-report-templates"]) {
          void queryClient.invalidateQueries({ queryKey: [key], refetchType: "none" });
        }
      }
    } catch (e) {
      if (useWorkspace.getState().formatEditorSession === session) {
        setError(e instanceof Error ? e.message : "Format could not be saved. Your draft has been kept.");
      }
    } finally {
      if (useWorkspace.getState().formatEditorSession === session) {
        saving.current = false;
        setBusy(false);
      }
    }
  };
  const handleApply = () => {
    const state = useWorkspace.getState();
    if (saving.current || state.formatEditorSession !== session || state.activeStudyId !== session.studyId || state.isFinalized) return;
    if (state.confirmOverwriteOpen || state.mergePreviewOpen || state.pendingNormalReplacement) {
      setError("Answer the existing report confirmation first.");
      return;
    }
    state.applySelectedFormats({ preparedFormat: {
      studyId: session.studyId,
      format: {
        ...prepared, id: source?.id ?? "report-only-draft", name: prepared.name.trim() || "Edited report",
        createdAt: source?.createdAt ?? "", updatedAt: new Date().toISOString(),
      },
    } });
    close();
  };
  return (
    <Dialog open={open} onOpenChange={(o) => !o && close()}>
      <DialogContent className="w-[calc(100vw-1rem)] max-w-2xl max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Save className="h-4 w-4 text-emerald-600" />{source ? "Edit full report format" : "Save as full report format"}</DialogTitle>
          <DialogDescription>
            Edit this draft, then choose where it goes. Apply changes only the open report after any required confirmation.
            Save for reuse changes only the library, never this or historical reports. Patient demographics, header and images are never stored.
          </DialogDescription>
        </DialogHeader>
        <fieldset disabled={busy} className="space-y-3 min-w-0">
          <div>
            <Label htmlFor="rf-name">Library name</Label>
            <Input id="rf-name" value={draft.name} onChange={(e) => patch({ name: e.target.value })} autoFocus data-testid="save-format-name" />
          </div>
          <div>
            <Label htmlFor="rf-title">Printed test heading</Label>
            <Input id="rf-title" value={draft.reportTitle ?? ""} onChange={(e) => patch({ reportTitle: e.target.value })} data-testid="save-format-report-title" />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div>
              <Label htmlFor="rf-mod">Modality</Label>
              <select id="rf-mod" value={draft.modality} onChange={(e) => patch({ modality: e.target.value as FormatSaveInput["modality"] })} className="w-full rounded-md border bg-background px-2 py-1.5 text-sm">
                {MODS.map((m) => <option key={m} value={m}>{m}</option>)}
              </select>
            </div>
            <div>
              <Label htmlFor="rf-bp">Study / body region</Label>
              <select id="rf-bp" value={draft.bodyPart} onChange={(e) => patch({ bodyPart: e.target.value })} className="w-full rounded-md border bg-background px-2 py-1.5 text-sm">
                {bps.map((b) => <option key={b} value={b}>{b}</option>)}
                {!bps.includes(draft.bodyPart) && <option value={draft.bodyPart}>{draft.bodyPart}</option>}
              </select>
            </div>
          </div>
          <div>
            <Label htmlFor="rf-protocol">Protocol / sub-technique (optional)</Label>
            <Input id="rf-protocol" value={draft.protocolScope ?? ""} onChange={(e) => patch({ protocolScope: e.target.value })} data-testid="save-format-protocol-scope" />
          </div>
          <div>
            <Label htmlFor="rf-tags">Diagnosis tags (comma-separated)</Label>
            <Input id="rf-tags" value={draft.diagnosisTags.join(",")} onChange={(e) => patch({ diagnosisTags: e.target.value.split(",") })} />
          </div>
          {CLINICAL_FIELDS.map(([field, label]) => <div key={field}>
            <Label htmlFor={`rf-${field}`}>{label}</Label>
            <textarea id={`rf-${field}`} value={draft[field]} onChange={(e) => patch({ [field]: e.target.value })} rows={field === "findings" ? 6 : 3} className="w-full rounded-md border bg-background px-3 py-2 text-sm" data-testid={`save-format-${field}`} />
          </div>)}
        </fieldset>
        {lostOwnership > 0 && <p role="status" className="text-xs text-amber-800">{lostOwnership} normal ownership claims no longer match this draft and will be removed. Edited sentences remain narrative; unchanged valid ownership is retained.</p>}
        {error && <p role="alert" className="text-sm text-destructive" data-testid="save-format-error">{error}</p>}
        <section className="rounded-md border p-3 space-y-2">
          <h3 className="text-sm font-semibold">Apply to this report</h3>
          <p className="text-xs text-muted-foreground">Does not save or change the reusable format. Manual text and region confirmation rules still apply.</p>
          <Button type="button" variant="outline" onClick={handleApply} disabled={busy || !has || signed} data-testid="apply-edited-format">Apply to this report</Button>
          {signed && <p className="text-xs text-muted-foreground">This report is signed. Withdraw it before applying changes.</p>}
        </section>
        <section className="rounded-md border p-3 space-y-2">
          <h3 className="text-sm font-semibold">Save for reuse</h3>
          {source?.structuredTemplateId != null && <p className="text-xs text-muted-foreground">Update existing saves the actual structured template source (#{source.structuredTemplateId}), including its Technique and Recommendation. Section definitions stay unchanged. Source ownership is regenerated by the existing template adapter; a changed baseline may return as unowned narrative.</p>}
          {updateUnavailable && source && <p className="text-xs text-muted-foreground">{updateUnavailable}</p>}
          <div className="flex flex-wrap gap-4 text-sm">
            <label className="flex gap-2 items-center"><input type="radio" name="format-save-mode" checked={mode === "update"} disabled={busy || !!updateUnavailable} onChange={() => setMode("update")} />Update existing</label>
            <label className="flex gap-2 items-center"><input type="radio" name="format-save-mode" checked={mode === "create"} disabled={busy} onChange={() => setMode("create")} />Save as new</label>
          </div>
          <p className="text-xs text-muted-foreground">Save as new creates a separate server identity. Neither choice applies anything to a report.</p>
          <Button type="button" onClick={handleSave} disabled={busy || !draft.name.trim() || !has || (mode === "update" && !!updateUnavailable)} className="bg-emerald-600 hover:bg-emerald-700" data-testid="save-full-format-confirm">
            {busy ? "Saving…" : mode === "update" ? "Update existing" : "Save as new"}
          </Button>
        </section>
        <DialogFooter><Button variant="ghost" onClick={close}>Cancel</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
