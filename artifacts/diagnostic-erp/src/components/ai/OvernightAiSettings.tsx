/**
 * AiDraftAutomationSettings — Settings → Radiology → AI → Draft automation.
 *
 * Timing is selectable:
 *   - on_arrival: draft as soon as DICOM is stable (intake)
 *   - scheduled: only inside the configured night window
 * Multi-select modalities. Saves via /api/ai/draft-automation (enables master flag).
 */
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { aiClient } from "@/lib/aiClient";
import { api } from "@/lib/fetchApi";
import { Moon, Play, RefreshCw, Save, Bot, Zap, Clock } from "lucide-react";

const MODALITY_OPTIONS: Array<{ code: string; label: string; hint: string }> = [
  { code: "MR", label: "MRI", hint: "MR / MRI studies" },
  { code: "CT", label: "CT", hint: "CT / HRCT" },
  { code: "CR", label: "X-Ray", hint: "CR / DX / XR" },
  { code: "US", label: "USG", hint: "Ultrasound" },
  { code: "MG", label: "Mammography", hint: "MG" },
  { code: "Doppler", label: "Doppler", hint: "Vascular Doppler" },
];

type DraftTiming = "on_arrival" | "scheduled";

/** `draftYield` from GET /api/ai/overnight-diagnostics (api-server `DraftYield`). */
type DraftYieldView = {
  drafts: number;
  attested: number;
  validated: number;
  skippedValidation: number;
  noUsableText: number;
  inconsistent: number;
  verdict: string;
  verdictLabel: string;
};

/**
 * `modelProvenance` from the same payload (api-server `ModelProvenance`). The two
 * packages are not linked in CI, so the shape is mirrored rather than imported —
 * same as `DraftYieldView` above.
 */
type ModelProvenanceView = {
  tag: string;
  drafts: number;
  rowsWithDigest: number;
  distinctDigests: number;
  verdict: string;
  verdictLabel: string;
};

const STUDY_AGE_OPTIONS: Array<{ id: string; label: string; hint: string }> = [
  { id: "all", label: "All eligible studies", hint: "No date filter (previous default)" },
  { id: "today", label: "Today / current day", hint: "IST calendar day — not the same as last 24 hours" },
  { id: "last_24h", label: "Last 24 hours", hint: "Rolling 24 hours from now" },
  { id: "last_48h", label: "Last 48 hours", hint: "Rolling 48 hours from now" },
  { id: "last_3d", label: "Last 3 days", hint: "Rolling 72 hours from now" },
  { id: "last_7d", label: "Last 7 days", hint: "Rolling 7 days from now" },
  { id: "custom", label: "Custom date/time range", hint: "Inclusive from / to" },
];

export default function OvernightAiSettings() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const { data: policies = [], isLoading: loadingPolicies } = useQuery({
    queryKey: ["ai-modality-policies"],
    queryFn: () => aiClient.getModalityPolicies(),
  });
  const { data: scheduler, isLoading: loadingSched } = useQuery({
    queryKey: ["ai-scheduler-config"],
    queryFn: () => aiClient.getSchedulerConfig(),
  });
  const { data: queue } = useQuery({
    queryKey: ["ai-queue"],
    queryFn: () => aiClient.getQueue(),
    refetchInterval: 30_000,
  });
  const { data: preview, refetch: refetchPreview } = useQuery({
    queryKey: ["ai-night-batch-preview"],
    queryFn: () => aiClient.previewNightBatch(),
    refetchInterval: 30_000,
  });
  const { data: diagnostics } = useQuery({
    queryKey: ["ai-overnight-diagnostics"],
    queryFn: () => aiClient.getOvernightDiagnostics(),
    refetchInterval: 20_000,
  });
  const { data: masterFlagOn } = useQuery({
    queryKey: ["feature-flags", "ff_radiology_ai"],
    queryFn: async () => {
      const rows = await api.get<Array<{ key: string; enabled: boolean }>>("/api/feature-flags");
      return rows.find((r) => r.key === "ff_radiology_ai")?.enabled ?? false;
    },
  });

  const [timing, setTiming] = useState<DraftTiming>("on_arrival");
  const [selected, setSelected] = useState<string[]>([]);
  const [nightStart, setNightStart] = useState("17:00");
  const [nightEnd, setNightEnd] = useState("10:00");
  const [quietStart, setQuietStart] = useState("10:00");
  const [quietEnd, setQuietEnd] = useState("17:00");
  const [enableAi, setEnableAi] = useState(true);
  const [studyAgeWindow, setStudyAgeWindow] = useState("all");
  const [studyAgeCustomFrom, setStudyAgeCustomFrom] = useState("");
  const [studyAgeCustomTo, setStudyAgeCustomTo] = useState("");

  useEffect(() => {
    if (masterFlagOn !== undefined) setEnableAi(masterFlagOn);
  }, [masterFlagOn]);

  useEffect(() => {
    const active = policies
      .filter((p) => p.mode === "night_batch" || p.mode === "immediate")
      .map((p) => p.modality);
    setSelected(active);
  }, [policies]);

  useEffect(() => {
    if (!scheduler) return;
    setTiming((scheduler.draftTiming as DraftTiming) === "scheduled" ? "scheduled" : "on_arrival");
    setNightStart(String(scheduler.nightStart ?? "23:00"));
    setNightEnd(String(scheduler.nightEnd ?? "06:00"));
    setQuietStart(String(scheduler.quietStart ?? "08:00"));
    setQuietEnd(String(scheduler.quietEnd ?? "20:00"));
    setStudyAgeWindow(String(scheduler.studyAgeWindow ?? "all"));
    const from = scheduler.studyAgeCustomFrom;
    const to = scheduler.studyAgeCustomTo;
    setStudyAgeCustomFrom(typeof from === "string" ? from.slice(0, 16) : "");
    setStudyAgeCustomTo(typeof to === "string" ? to.slice(0, 16) : "");
  }, [scheduler]);

  const selectedLabel = useMemo(
    () => (selected.length === 0 ? "None — AI drafting will not run" : selected.join(", ")),
    [selected],
  );

  const saveMutation = useMutation({
    mutationFn: () =>
      aiClient.saveDraftAutomation({
        draftTiming: timing,
        modalities: selected,
        nightStart,
        nightEnd,
        quietStart,
        quietEnd,
        studyAgeWindow,
        studyAgeCustomFrom: studyAgeWindow === "custom" && studyAgeCustomFrom ? new Date(studyAgeCustomFrom).toISOString() : null,
        studyAgeCustomTo: studyAgeWindow === "custom" && studyAgeCustomTo ? new Date(studyAgeCustomTo).toISOString() : null,
        enableAi,
      }),
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: ["ai-modality-policies"] });
      void qc.invalidateQueries({ queryKey: ["ai-scheduler-config"] });
      void qc.invalidateQueries({ queryKey: ["feature-flags"] });
      void qc.invalidateQueries({ queryKey: ["ai-reporting-settings"] });
      void qc.invalidateQueries({ queryKey: ["ai-night-batch-preview"] });
      void qc.invalidateQueries({ queryKey: ["ai-overnight-diagnostics"] });
      window.dispatchEvent(new Event("featureFlagsChanged"));
      toast({
        title: "AI draft automation saved",
        description: `${timing === "on_arrival" ? "On DICOM arrival" : `Scheduled ${nightStart}–${nightEnd}`}: ${selectedLabel}. Master AI ${res.masterEnabled ? "ON" : "OFF"}.`,
      });
    },
    onError: (e: Error) => toast({ title: "Save failed", description: e.message, variant: "destructive" }),
  });

  const runMutation = useMutation({
    mutationFn: () => aiClient.runNightBatch(true, true),
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: ["ai-queue"] });
      void qc.invalidateQueries({ queryKey: ["ai-night-batch-preview"] });
      void qc.invalidateQueries({ queryKey: ["ai-overnight-diagnostics"] });
      void refetchPreview();
      toast({
        title: "Eligible drafts queued",
        description: `Enqueued ${res.enqueued ?? 0} new studies (skipped READY / already queued).`,
      });
    },
    onError: (e: Error) => toast({ title: "Run failed", description: e.message, variant: "destructive" }),
  });

  const toggle = (code: string) => {
    setSelected((prev) => (prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code]));
  };

  const draftYield = (diagnostics?.draftYield ?? null) as DraftYieldView | null;
  const modelProvenance = (diagnostics?.modelProvenance ?? null) as ModelProvenanceView | null;

  if (loadingPolicies || loadingSched) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground p-4">
        <RefreshCw className="h-4 w-4 animate-spin" /> Loading AI draft settings…
      </div>
    );
  }

  return (
    <div className="space-y-5" data-testid="ai-draft-automation-settings">
      <div className="rounded-xl border border-indigo-200 bg-gradient-to-r from-indigo-50 to-sky-50 dark:from-indigo-950/30 dark:to-sky-950/20 p-4">
        <div className="flex items-start gap-3">
          <Bot className="h-5 w-5 text-indigo-700 mt-0.5 shrink-0" />
          <div className="space-y-1 text-sm">
            <p className="font-semibold text-indigo-900 dark:text-indigo-100">DICOM → Ollama draft automation</p>
            <p className="text-muted-foreground text-xs leading-relaxed">
              Choose when selected modalities are drafted: as soon as DICOM arrives, or only inside a time window.
              Drafts are saved on the worklist (AI READY) and seeded into the patient report draft for morning edit/sign.
              Print and PACS archive stay on the normal finalize path.
            </p>
          </div>
        </div>
      </div>

      <div className="space-y-2">
        <Label className="text-sm font-semibold">When to draft</Label>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <button
            type="button"
            aria-pressed={timing === "on_arrival"}
            onClick={() => setTiming("on_arrival")}
            className={`rounded-md border px-3 py-3 text-left transition ${
              timing === "on_arrival"
                ? "border-emerald-500 bg-emerald-600 text-white"
                : "border-border bg-background text-muted-foreground hover:bg-muted"
            }`}
          >
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Zap className="h-4 w-4" /> On DICOM arrival
            </div>
            <p className={`text-[10px] mt-1 ${timing === "on_arrival" ? "text-emerald-100" : "text-muted-foreground"}`}>
              Stable study intake triggers Ollama draft immediately for selected modalities.
            </p>
          </button>
          <button
            type="button"
            aria-pressed={timing === "scheduled"}
            onClick={() => setTiming("scheduled")}
            className={`rounded-md border px-3 py-3 text-left transition ${
              timing === "scheduled"
                ? "border-indigo-500 bg-indigo-600 text-white"
                : "border-border bg-background text-muted-foreground hover:bg-muted"
            }`}
          >
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Clock className="h-4 w-4" /> At scheduled time
            </div>
            <p className={`text-[10px] mt-1 ${timing === "scheduled" ? "text-indigo-100" : "text-muted-foreground"}`}>
              Batch runs only inside the night window below (default 17:00–10:00 IST). Cron polls every 15 min; the window check is server-side.
            </p>
          </button>
        </div>
      </div>

      <div className="space-y-2">
        <Label className="text-sm font-semibold">Modalities (multi-select)</Label>
        <p className="text-[11px] text-muted-foreground">
          Only checked modalities are drafted. Example: MRI alone → CT / X-Ray / USG are skipped.
        </p>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {MODALITY_OPTIONS.map((opt) => {
            const on = selected.includes(opt.code);
            return (
              <button
                key={opt.code}
                type="button"
                aria-pressed={on}
                onClick={() => toggle(opt.code)}
                className={`rounded-md border px-3 py-2 text-left transition ${
                  on
                    ? "border-indigo-500 bg-indigo-600 text-white"
                    : "border-border bg-background text-muted-foreground hover:bg-muted"
                }`}
              >
                <div className="text-sm font-semibold">{opt.label}</div>
                <div className={`text-[10px] ${on ? "text-indigo-100" : "text-muted-foreground"}`}>{opt.hint}</div>
              </button>
            );
          })}
        </div>
        <p className="text-[11px] font-medium text-foreground">Active: {selectedLabel}</p>
      </div>

      {timing === "scheduled" && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div>
            <Label className="text-[11px]">Window start</Label>
            <Input type="time" value={nightStart} onChange={(e) => setNightStart(e.target.value)} className="h-8" />
          </div>
          <div>
            <Label className="text-[11px]">Window end</Label>
            <Input type="time" value={nightEnd} onChange={(e) => setNightEnd(e.target.value)} className="h-8" />
          </div>
          <div>
            <Label className="text-[11px]">Quiet start</Label>
            <Input type="time" value={quietStart} onChange={(e) => setQuietStart(e.target.value)} className="h-8" />
          </div>
          <div>
            <Label className="text-[11px]">Quiet end</Label>
            <Input type="time" value={quietEnd} onChange={(e) => setQuietEnd(e.target.value)} className="h-8" />
          </div>
        </div>
      )}
      {timing === "scheduled" && (
        <p className="text-[10px] text-muted-foreground flex items-center gap-1">
          <Moon className="h-3 w-3" /> Quiet hours only apply if a modality is still on daytime immediate elsewhere. STAT always runs now.
        </p>
      )}

      <div className="space-y-2" data-testid="overnight-study-age-window">
        <Label className="text-sm font-semibold">Study selection</Label>
        <p className="text-[11px] text-muted-foreground">
          Limits which studies the overnight batch enqueues. <strong>Today</strong> is the IST calendar day;
          <strong> Last 24 hours</strong> is a rolling window — they are not the same.
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
          {STUDY_AGE_OPTIONS.map((opt) => (
            <label
              key={opt.id}
              className={`flex items-start gap-2 rounded-md border px-3 py-2 cursor-pointer ${
                studyAgeWindow === opt.id ? "border-indigo-500 bg-indigo-50 dark:bg-indigo-950/40" : "border-border"
              }`}
            >
              <input
                type="radio"
                name="study-age-window"
                className="mt-1"
                checked={studyAgeWindow === opt.id}
                onChange={() => setStudyAgeWindow(opt.id)}
              />
              <span>
                <span className="text-sm font-medium">{opt.label}</span>
                <span className="block text-[10px] text-muted-foreground">{opt.hint}</span>
              </span>
            </label>
          ))}
        </div>
        {studyAgeWindow === "custom" && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
            <div>
              <Label className="text-[11px]">From</Label>
              <Input type="datetime-local" value={studyAgeCustomFrom} onChange={(e) => setStudyAgeCustomFrom(e.target.value)} className="h-8" />
            </div>
            <div>
              <Label className="text-[11px]">To</Label>
              <Input type="datetime-local" value={studyAgeCustomTo} onChange={(e) => setStudyAgeCustomTo(e.target.value)} className="h-8" />
            </div>
          </div>
        )}
      </div>

      <OvernightVisionOpsPanel />

      {diagnostics && (
        <div className="rounded-md border bg-muted/30 p-3 text-[11px] space-y-1" data-testid="overnight-ai-diagnostics">
          <div className="font-semibold">Overnight AI diagnostics</div>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-3 gap-y-0.5 text-muted-foreground">
            <span>Worker: <strong className={
              String(diagnostics.worker) === "HEALTHY" || String(diagnostics.worker) === "HELD_LEGACY" || String(diagnostics.worker) === "OUT_OF_WINDOW" ? "text-foreground"
                : String(diagnostics.worker) === "PEAK_HOLD" || String(diagnostics.worker) === "PAUSED" ? "text-amber-700"
                : "text-red-700"
            }>{String(diagnostics.worker ?? "—")}</strong></span>
            <span>Night window: <strong className="text-foreground">{String(diagnostics.nightWindow ?? "—")}</strong></span>
            <span>Peak: <strong className="text-foreground">{String(diagnostics.clinicPeak ?? "—")}</strong></span>
            <span>TZ: <strong className="text-foreground">{String(diagnostics.timezone ?? "Asia/Kolkata")}</strong></span>
            <span>Local AI: <strong className="text-foreground">{String(diagnostics.localAi ?? "—")}</strong></span>
            <span>Model: <strong className="text-foreground">{String(diagnostics.model ?? "qwen3-vl:8b")}</strong></span>
            <span className="col-span-2 sm:col-span-3">Canonical clinic endpoint: <strong className="text-foreground font-mono">{String(diagnostics.canonicalClinicEndpoint ?? "—")}</strong></span>
            <span className="col-span-2 sm:col-span-3">Provider mirror endpoint: <strong className="text-foreground font-mono">{String(diagnostics.providerMirrorEndpoint ?? "—")}</strong>
              {String(diagnostics.providerMirrorStatus ?? "") === "STALE MIRROR — ignored" ? (
                <span className="ml-2 text-amber-700 font-semibold">STALE MIRROR — ignored</span>
              ) : null}
            </span>
            <span className="col-span-2 sm:col-span-3">Effective inference endpoint: <strong className="text-foreground font-mono">{String(diagnostics.effectiveInferenceEndpoint ?? "—")}</strong></span>
            <span>Queue depth: <strong className="text-foreground">{String(diagnostics.queueDepth ?? 0)}</strong></span>
            <span>Due now (eligible): <strong className="text-foreground">{String(diagnostics.dueNow ?? "—")}</strong></span>
            <span>Held legacy P/R: <strong className="text-foreground">{String(diagnostics.heldLegacyPending ?? 0)}/{String(diagnostics.heldLegacyRetrying ?? 0)}</strong></span>
            <span>Eligible P/R: <strong className="text-foreground">{String(diagnostics.eligiblePending ?? 0)}/{String(diagnostics.eligibleRetrying ?? 0)}</strong></span>
            <span data-testid="diagnostics-out-of-window">Out of window P/R: <strong className="text-foreground">{String(diagnostics.outOfWindowPending ?? 0)}/{String(diagnostics.outOfWindowRetrying ?? 0)}</strong></span>
            <span>Running: <strong className="text-foreground">{String(diagnostics.running ?? 0)}</strong></span>
            <span>Abandoned: <strong className="text-foreground">{String(diagnostics.abandoned ?? "—")}</strong></span>
            <span>Last poll: <strong className="text-foreground">{diagnostics.lastPoll ? String(diagnostics.lastPoll) : "never"}</strong></span>
            <span>Last claim: <strong className="text-foreground">{diagnostics.lastClaimedJob != null ? `#${String(diagnostics.lastClaimedJob)}` : "none"}</strong></span>
            <span>Last success: <strong className="text-foreground">{diagnostics.lastSuccessfulDraftAt ? String(diagnostics.lastSuccessfulDraftAt) : "—"}</strong></span>
            <span data-testid="diagnostics-draft-yield">Drafts validated (24 h): <strong className={
              !draftYield || draftYield.drafts === 0 ? "text-muted-foreground"
                : draftYield.validated > 0 && draftYield.validated === draftYield.drafts ? "text-foreground"
                : draftYield.validated > 0 ? "text-amber-700"
                : "text-red-700"
            }>{draftYield ? `${draftYield.validated}/${draftYield.drafts}` : "—"}</strong></span>
            <span data-testid="diagnostics-model-provenance">Drafts naming a model binary (24 h): <strong className={
              !modelProvenance || modelProvenance.drafts === 0 ? "text-muted-foreground"
                : modelProvenance.verdict === "UNCHANGED" ? "text-foreground"
                : modelProvenance.verdict === "CHANGED" || modelProvenance.verdict === "DIGEST_LOST" || modelProvenance.verdict === "NOTHING_ESTABLISHED" ? "text-red-700"
                : "text-amber-700"
            }>{modelProvenance ? `${modelProvenance.rowsWithDigest}/${modelProvenance.drafts}` : "—"}</strong></span>
            <span>Current job: <strong className="text-foreground">{diagnostics.currentJob != null ? `#${String(diagnostics.currentJob)}` : "none"}</strong></span>
            <span>Oldest queued: <strong className="text-foreground">{diagnostics.oldestQueuedAt ? String(diagnostics.oldestQueuedAt) : "—"}</strong></span>
          </div>
          {diagnostics.lastError ? (
            <p className="text-red-700 truncate">Last error: {String(diagnostics.lastError)}</p>
          ) : null}
          {draftYield?.verdictLabel ? (
            <p
              data-testid="diagnostics-draft-yield-detail"
              className={draftYield.verdict === "NOT_VALIDATING" || draftYield.verdict === "NOT_ATTESTED"
                ? "text-[10px] text-red-700"
                : "text-[10px] text-muted-foreground"}
            >{String(draftYield.verdictLabel)}</p>
          ) : null}
          {modelProvenance?.verdictLabel ? (
            <p
              data-testid="diagnostics-model-provenance-detail"
              className={modelProvenance.verdict === "CHANGED" || modelProvenance.verdict === "DIGEST_LOST"
                ? "text-[10px] text-red-700"
                : "text-[10px] text-muted-foreground"}
            >{String(modelProvenance.verdictLabel)}</p>
          ) : null}
          {diagnostics.workerDetail ? (
            <p className="text-[10px] text-muted-foreground">{String(diagnostics.workerDetail)}</p>
          ) : null}
          {Array.isArray(diagnostics.topAbandonedReasons) && diagnostics.topAbandonedReasons.length > 0 ? (
            <p className="text-[10px] text-muted-foreground truncate">
              Abandoned reasons: {(diagnostics.topAbandonedReasons as Array<{ reason?: string; count?: number }>)
                .slice(0, 3)
                .map((r) => `${r.count ?? "?"}× ${(r.reason ?? "").slice(0, 80)}`)
                .join(" · ")}
            </p>
          ) : null}
          <p className="text-[10px] text-muted-foreground">
            Queue depth is all `ai_shadow_pipeline` pending/retrying rows. Worklist Overnight AI Drafts (Queued 20) is the last-24h MRI chip — a different population. Do not bulk-retry abandoned jobs.
          </p>
          <p className="text-[10px] text-muted-foreground">Concurrency stays at 1 — Ollama processes one MRI draft at a time.</p>
        </div>
      )}

      {preview && (
        <div className="rounded-md border border-indigo-200 bg-indigo-50/50 dark:bg-indigo-950/20 p-3 text-[11px] space-y-1" data-testid="overnight-batch-preview">
          <div className="font-semibold text-indigo-900 dark:text-indigo-100">Batch preview</div>
          <p>Eligible MRI studies: <strong>{Number(preview.eligible ?? 0)}</strong></p>
          <p>Already READY: <strong>{Number(preview.alreadyReady ?? 0)}</strong></p>
          <p>Already QUEUED/RUNNING: <strong>{Number(preview.alreadyQueuedOrRunning ?? 0)}</strong></p>
          <p>Previously ERROR: <strong>{Number(preview.previouslyError ?? 0)}</strong></p>
          <p>New eligible studies: <strong>{Number(preview.newEligible ?? 0)}</strong></p>
        </div>
      )}

      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={enableAi}
          onChange={(e) => setEnableAi(e.target.checked)}
          className="rounded border"
        />
        Enable radiology AI master flag + pilot visibility when saving
      </label>

      <div className="flex flex-wrap gap-2">
        <Button type="button" className="gap-1.5" disabled={saveMutation.isPending} onClick={() => saveMutation.mutate()}>
          {saveMutation.isPending ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
          Save draft automation
        </Button>
        <Button
          type="button"
          variant="outline"
          className="gap-1.5"
          disabled={runMutation.isPending || Number(preview?.newEligible ?? 0) === 0}
          onClick={() => {
            const n = Number(preview?.newEligible ?? 0);
            if (!window.confirm(`Queue ${n} new eligible studies now? READY and already queued/running studies will be skipped.`)) return;
            runMutation.mutate();
          }}
        >
          {runMutation.isPending ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
          Run eligible {Number(preview?.newEligible ?? 0)}
        </Button>
      </div>

      <div className="rounded-md border bg-muted/30 p-3 text-[11px] space-y-1">
        <div className="flex items-center gap-1.5 font-semibold">
          <Bot className="h-3.5 w-3.5" /> Radiologist workflow
        </div>
        <ol className="list-decimal pl-4 space-y-0.5 text-muted-foreground">
          <li>Selected modalities are drafted via on-prem Ollama (images + study metadata).</li>
          <li>Worklist shows AI READY; patient report draft is seeded with findings.</li>
          <li>Open Reporting Workspace → AI Draft panel → Accept / edit → Finalize (sign).</li>
          <li>Print / PDF and PACS Encapsulated PDF archive run from finalize.</li>
        </ol>
        {queue && (
          <p className="pt-1 text-muted-foreground">
            Queue: {JSON.stringify((queue as { backlog?: unknown }).backlog ?? queue).slice(0, 180)}
          </p>
        )}
      </div>
    </div>
  );
}

/** One row of the server's `nightVisionModelOptions` for the selected mode. */
type NightModelOption = { model: string; displayName: string; isDefault: boolean };

/**
 * The cloud vision MODEL the night arm will name in its request. Presentational and
 * exported so the render test can mount every branch of the helper sentence without
 * a browser (this package renders proof with `renderToStaticMarkup`, which never
 * runs effects — state hydrated from the wire cannot be reached any other way).
 */
export function NightVisionModelSelect(props: {
  options: NightModelOption[];
  stored: string;
  onChange: (model: string) => void;
}) {
  // The send normalizes case at the storage boundary, so the listing check must
  // not be stricter than the send: a padded or mis-cased id the server would
  // honour must not be shown to the operator as off-list.
  const stored = props.stored.trim().toLowerCase();
  const offList = stored !== "" && !props.options.some((o) => o.model === stored);
  return (
    <div data-testid="night-vision-model">
      <Label className="text-[11px]">Cloud vision model</Label>
      <select
        className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-xs"
        value={props.stored}
        onChange={(e) => props.onChange(e.target.value)}
      >
        <option value="">
          Default ({props.options.find((o) => o.isDefault)?.model ?? "provider default"})
        </option>
        {offList ? (
          <option value={stored}>{stored} (not vision-listed)</option>
        ) : null}
        {props.options.map((o) => (
          <option key={o.model} value={o.model}>
            {o.displayName}
          </option>
        ))}
      </select>
      <p className="text-[10px] text-muted-foreground">
        {stored === ""
          ? "On Default, the vendor model CARE picks for itself — for Qwen that is its text model, not the vision one. Choose the vision model explicitly for an image trial."
          : offList
            ? "Stored model is no longer listed as vision-capable. The night lane will refuse to send to it, so no patient image leaves until a listed model is chosen."
            : `Patient images go to ${stored}. A model listed here is the only way this send is allowed.`}
      </p>
    </div>
  );
}

function OvernightVisionOpsPanel() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const { data } = useQuery({
    queryKey: ["ai-overnight-ops"],
    queryFn: () => aiClient.getOvernightOps(),
    refetchInterval: 15_000,
  });
  const ops = (data?.ops ?? {}) as {
    paused?: boolean;
    pauseReason?: string | null;
    imageCap?: string;
    visionCtx?: string;
    safeMode?: boolean;
    resourceFailStreak?: number;
    lastResourceFailCode?: string | null;
    legacyBacklogHold?: boolean;
    legacyHoldBefore?: string | null;
    legacyHoldExplicitlyReleased?: boolean;
  };
  const policy = (data?.effectivePolicy ?? {}) as Record<string, unknown>;
  const legacy = (data?.legacyBacklog ?? {}) as {
    held?: boolean;
    holdBefore?: string | null;
    heldPending?: number;
    heldRetrying?: number;
    newEligible?: number;
    releasedAllowlistSize?: number;
    outOfWindowPending?: number;
    outOfWindowRetrying?: number;
    studyAgeWindow?: string;
    ageFrom?: string | null;
  };

  const [paused, setPaused] = useState(false);
  const [imageCap, setImageCap] = useState("auto");
  const [visionCtx, setVisionCtx] = useState("current");
  const [safeMode, setSafeMode] = useState(false);
  const [nightVisionProvider, setNightVisionProvider] = useState<"local" | "deepseek" | "qwen" | "openai" | "ab">("local");
  const [nightVisionModel, setNightVisionModel] = useState("");
  const [deepseekCloudVisionAllowed, setDeepseekCloudVisionAllowed] = useState(false);
  const [selectedJobIds, setSelectedJobIds] = useState("");

  useEffect(() => {
    if (!data?.ops) return;
    setPaused(Boolean(ops.paused));
    setImageCap(String(ops.imageCap ?? "auto"));
    setVisionCtx(String(ops.visionCtx ?? "current"));
    setSafeMode(Boolean(ops.safeMode));
    const nvp = String((ops as { nightVisionProvider?: string }).nightVisionProvider ?? "local");
    setNightVisionProvider(
      nvp === "deepseek" || nvp === "qwen" || nvp === "openai" || nvp === "ab" ? nvp : "local",
    );
    setDeepseekCloudVisionAllowed(Boolean((ops as { deepseekCloudVisionAllowed?: boolean }).deepseekCloudVisionAllowed));
    setNightVisionModel(String((ops as { nightVisionModel?: string | null }).nightVisionModel ?? ""));
  }, [data, ops.paused, ops.imageCap, ops.visionCtx, ops.safeMode]);

  const parseJobIds = (): number[] =>
    selectedJobIds
      .split(/[,\s]+/)
      .map((s) => Math.floor(Number(s.trim())))
      .filter((n) => Number.isFinite(n) && n > 0);

  const saveOps = useMutation({
    mutationFn: () =>
      aiClient.saveOvernightOps({
        paused,
        imageCap: imageCap as "auto" | "1" | "2" | "3" | "4" | "6",
        visionCtx: visionCtx as "current" | "4096" | "8192" | "16384",
        safeMode,
        nightVisionProvider,
        nightVisionModel: nightVisionModel.trim() || null,
        deepseekCloudVisionAllowed,
        clearResourceStreak: !paused,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["ai-overnight-ops"] });
      qc.invalidateQueries({ queryKey: ["ai-overnight-diagnostics"] });
      toast({ title: "Overnight vision controls saved" });
    },
    onError: (e: Error) => toast({ title: "Save failed", description: e.message, variant: "destructive" }),
  });

  const legacyAction = useMutation({
    mutationFn: (body: Parameters<typeof aiClient.legacyBacklogAction>[0]) =>
      aiClient.legacyBacklogAction(body),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["ai-overnight-ops"] });
      qc.invalidateQueries({ queryKey: ["ai-overnight-diagnostics"] });
      toast({
        title: `Legacy backlog: ${r.action}`,
        description: r.deleted === 0 ? "No rows deleted." : undefined,
      });
    },
    onError: (e: Error) => toast({ title: "Legacy backlog action failed", description: e.message, variant: "destructive" }),
  });

  const recycle = useMutation({
    mutationFn: () => aiClient.recycleOllamaRunner(),
    onSuccess: (r) => {
      toast({
        title: r.ok ? "Qwen runner recycled" : "Recycle incomplete",
        description: `${String(r.before ?? "")} → ${String(r.after ?? "")}`,
      });
    },
    onError: (e: Error) => toast({ title: "Recycle failed", description: e.message, variant: "destructive" }),
  });

  // The models the server's own capability table credits with sight, for the mode
  // selected here (the A/B arm resolves to its telemetry vendor, so it gets that
  // vendor's rows). Nothing is typed: a model CARE would refuse to send patient
  // images to must not be choosable on the screen that authorizes sending them.
  const nightModelOptions = (
    (data?.nightVisionModelOptions ?? {}) as Record<string, NightModelOption[]>
  )[nightVisionProvider] ?? [];

  return (
    <div className="rounded-md border border-amber-200 bg-amber-50/40 dark:bg-amber-950/20 p-3 space-y-3" data-testid="overnight-vision-ops">
      <div className="font-semibold text-sm">Overnight vision controls (no redeploy)</div>
      {ops.paused ? (
        <p className="text-[11px] text-amber-900 font-medium">
          OVERNIGHT AI PAUSED — RESOURCE FAILURE{ops.pauseReason ? `: ${ops.pauseReason}` : ""}
        </p>
      ) : null}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-[11px]">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={paused} onChange={(e) => setPaused(e.target.checked)} />
          <span>Overnight AI Paused</span>
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={safeMode} onChange={(e) => setSafeMode(e.target.checked)} />
          <span>AI Vision Safe Mode (1 image)</span>
        </label>
        <div>
          <Label className="text-[11px]">Representative image cap</Label>
          <select
            className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-xs"
            value={imageCap}
            onChange={(e) => setImageCap(e.target.value)}
          >
            {["auto", "1", "2", "3", "4", "6"].map((v) => (
              <option key={v} value={v}>{v === "auto" ? "Auto (context budget)" : v}</option>
            ))}
          </select>
        </div>
        <div>
          <Label className="text-[11px]">Vision context</Label>
          <select
            className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-xs"
            value={visionCtx}
            onChange={(e) => setVisionCtx(e.target.value)}
          >
            <option value="current">Current (env / runtime — unchanged)</option>
            <option value="4096">4096</option>
            <option value="8192">8192</option>
            <option value="16384">16384</option>
          </select>
        </div>
      </div>
      <div className="rounded-md border border-violet-200 bg-violet-50/50 p-3 space-y-2 text-[11px]" data-testid="night-vision-provider">
        <p className="font-semibold">Night Vision Provider (experimental)</p>
        <p className="text-[10px] text-muted-foreground" data-testid="night-vision-lane-local-only">
          Default remains LOCAL ONLY — and for the overnight lane that is now absolute, in
          either security mode: a scheduled night has no clinician attestation to give, so it
          sends no patient frames to any cloud model. What is chosen here names the vendor an
          ATTESTED cloud draft is asked — one request, for a study picked by hand from the
          reporting workspace — and that one switch below covers every cloud provider, not
          just DeepSeek.
        </p>
        <select
          className="h-8 w-full rounded-md border bg-background px-2 text-xs"
          value={nightVisionProvider}
          onChange={(e) => setNightVisionProvider(e.target.value as "local" | "deepseek" | "qwen" | "openai" | "ab")}
        >
          <option value="local">LOCAL ONLY (default)</option>
          <option value="deepseek">DEEPSEEK TRIAL</option>
          <option value="qwen">QWEN TRIAL</option>
          <option value="openai">OPENAI TRIAL</option>
          <option value="ab">A/B LOCAL + CLOUD TELEMETRY</option>
        </select>
        {nightModelOptions.length > 0 ? (
          <NightVisionModelSelect
            options={nightModelOptions}
            stored={nightVisionModel}
            onChange={setNightVisionModel}
          />
        ) : null}
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={deepseekCloudVisionAllowed}
            onChange={(e) => setDeepseekCloudVisionAllowed(e.target.checked)}
          />
          {/*
            The stored key is `deepseekCloudVisionAllowed`, but the server reads it as
            `cloudVisionAllowed` for every cloud vendor (routes/reportComposer.ts,
            routes/aiReporting.ts, lib/ai/gatewayInferenceProvider.ts). The label says what
            it does; the key is not renamed, because renaming a persisted settings column
            would trade a misleading word for a migration.
          */}
          <span data-testid="cloud-vision-optin-label">
            Allow cloud vision for ALL cloud providers — DeepSeek, Qwen and OpenAI (explicit opt-in)
          </span>
        </label>
        {/*
          The owner's own sentence, word for word, beside the switch that opens the
          door. It replaces the earlier paraphrase rather than sitting next to it: two
          warnings about the same transfer read as boilerplate, and the second would
          have been the one a doctor skimmed. The paragraph below it is kept because it
          says something different — that pixels are sent as stored and nothing in CARE
          inspects the raster — and neither warning substitutes for the other.
        */}
        <p className="text-[10px] text-amber-900" data-testid="cloud-vision-egress-warning">
          Cloud AI may receive selected medical images and associated information. Enable only
          when the intended transfer is authorized and appropriate for the patient and provider.
        </p>
        <p className="text-[10px] text-amber-900" data-testid="cloud-vision-optin-warning">
          Images are sent exactly as stored. Nothing in CARE inspects pixels, so a name burned
          into the image by the scanner goes with it; report text still passes the PHI gate first.
        </p>
      </div>
      {safeMode ? (
        <p className="text-[10px] text-amber-900">
          Safe Mode uses limited image representation and does not represent review of the complete MRI examination.
        </p>
      ) : null}
      <p className="text-[10px] text-muted-foreground">
        Effective now: model={String(policy.model ?? "—")} · num_ctx={String(policy.numCtx ?? "—")} ({String(policy.numCtxSource ?? "")}) ·
        maxImages={String(policy.maxImages ?? "—")} · streak={String(ops.resourceFailStreak ?? 0)}
        {ops.lastResourceFailCode ? ` (${ops.lastResourceFailCode})` : ""}
      </p>
      <p className="text-[10px] text-muted-foreground">{String(data?.backlogNote ?? "")}</p>

      <div className="rounded-md border border-slate-300/80 bg-background/60 p-2.5 space-y-2" data-testid="legacy-backlog-hold">
        <div className="font-semibold text-[11px]">
          Legacy backlog: {legacy.held || ops.legacyBacklogHold ? "HELD" : "RELEASED"}
          {ops.legacyHoldExplicitlyReleased ? " (explicit release_all)" : ""}
        </div>
        <p className="text-[10px] text-muted-foreground">
          Cutover: {String(legacy.holdBefore ?? ops.legacyHoldBefore ?? "—")} · allowlist={String(legacy.releasedAllowlistSize ?? 0)}
          {ops.legacyHoldExplicitlyReleased === false && ops.legacyHoldBefore
            ? " · fail-safe: cutover without explicit release ⇒ HELD"
            : ""}
        </p>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[10px]">
          <div>Held pending: <strong>{String(legacy.heldPending ?? 0)}</strong></div>
          <div>Held retrying: <strong>{String(legacy.heldRetrying ?? 0)}</strong></div>
          <div>New eligible: <strong>{String(legacy.newEligible ?? 0)}</strong></div>
          <div data-testid="out-of-window-count">
            Out of window: <strong>{String(legacy.outOfWindowPending ?? 0)}/{String(legacy.outOfWindowRetrying ?? 0)}</strong>
          </div>
        </div>
        {Number(legacy.outOfWindowPending ?? 0) + Number(legacy.outOfWindowRetrying ?? 0) > 0 ? (
          <p className="text-[10px] text-amber-900" data-testid="out-of-window-note">
            {String(Number(legacy.outOfWindowPending ?? 0) + Number(legacy.outOfWindowRetrying ?? 0))} due
            job(s) sit outside the Study age window ({String(legacy.studyAgeWindow ?? "all")}) and will NOT
            be drafted — not by the nightly drain, and not by “Release all legacy backlog”, which clears the
            cutover hold only. Widen the window above, or release specific job ids.
          </p>
        ) : null}
        <div>
          <Label className="text-[11px]">Selected job ids (comma-separated)</Label>
          <input
            className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-xs"
            value={selectedJobIds}
            onChange={(e) => setSelectedJobIds(e.target.value)}
            placeholder="e.g. 12041, 12055"
          />
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            className="gap-1.5"
            disabled={legacyAction.isPending}
            onClick={() => {
              const jobIds = parseJobIds();
              if (jobIds.length === 0) {
                toast({ title: "Enter at least one job id", variant: "destructive" });
                return;
              }
              legacyAction.mutate({ action: "retry_selected", jobIds });
            }}
          >
            Retry selected
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="gap-1.5"
            disabled={legacyAction.isPending}
            onClick={() => legacyAction.mutate({ action: "release_recent", limit: 5 })}
          >
            Release recent eligible
          </Button>
          <Button
            size="sm"
            variant="destructive"
            className="gap-1.5"
            disabled={legacyAction.isPending}
            onClick={() => {
              const excluded = Number(legacy.outOfWindowPending ?? 0)
                + Number(legacy.outOfWindowRetrying ?? 0);
              if (
                !window.confirm(
                  `Release ALL legacy backlog? Pre-cutover pending/retrying jobs become claimable by the overnight drain — at most one job per 60-second tick, and only those inside the Study age window (${String(legacy.studyAgeWindow ?? "all")}); ${String(excluded)} due job(s) sit outside that window and stay unreleased. Nothing is deleted and abandoned jobs stay abandoned.`,
                )
              ) {
                return;
              }
              legacyAction.mutate({ action: "release_all", confirm: true });
            }}
          >
            Release all legacy backlog
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        <Button size="sm" className="gap-1.5" disabled={saveOps.isPending} onClick={() => saveOps.mutate()}>
          <Save className="h-3.5 w-3.5" /> Save vision controls
        </Button>
        {!paused && ops.paused === true ? null : null}
        <Button
          size="sm"
          variant="outline"
          className="gap-1.5"
          disabled={saveOps.isPending}
          onClick={() => {
            aiClient
              .saveOvernightOps({
                paused: false,
                imageCap: imageCap as "auto" | "1" | "2" | "3" | "4" | "6",
                visionCtx: visionCtx as "current" | "4096" | "8192" | "16384",
                safeMode,
                clearResourceStreak: true,
              })
              .then(() => {
                setPaused(false);
                qc.invalidateQueries({ queryKey: ["ai-overnight-ops"] });
                toast({ title: "Overnight AI resumed" });
              })
              .catch((e: Error) => toast({ title: "Resume failed", description: e.message, variant: "destructive" }));
          }}
        >
          Resume
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="gap-1.5"
          disabled={recycle.isPending}
          onClick={() => recycle.mutate()}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${recycle.isPending ? "animate-spin" : ""}`} />
          Recycle qwen runner
        </Button>
        <Button
          size="sm"
          variant="secondary"
          className="gap-1.5"
          onClick={() => {
            window.location.hash = "#ai-pipeline-self-test";
            toast({ title: "Open AI Pipeline Self-Test from Local AI / Verify panels" });
          }}
        >
          <Zap className="h-3.5 w-3.5" /> Run Self-Test
        </Button>
      </div>
    </div>
  );
}

