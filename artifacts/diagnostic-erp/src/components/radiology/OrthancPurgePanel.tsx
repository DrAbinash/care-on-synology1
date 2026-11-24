/**
 * Orthanc storage purge + auto-retention controls.
 * Rendered on Settings → Radiology → Advanced (admin-only page).
 */
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { api } from "@/lib/fetchApi";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { HardDrive, AlertTriangle, RefreshCw, Trash2 } from "lucide-react";

const CONFIRM_PHRASE = "DELETE STUDIES";

type PurgePreset =
  | "older_than_1_month"
  | "older_than_2_months"
  | "older_than_3_months"
  | "older_than_6_months"
  | "custom";

type PreviewSample = {
  orthancId: string;
  studyInstanceUID: string;
  accessionNumber: string;
  patientName: string;
  modality: string;
  studyDate: string;
  studyDescription: string | null;
};

type PreviewResult = {
  period: { label: string; dateFrom: string | null; dateTo: string };
  count: number;
  truncated: boolean;
  hardCap: number;
  requiresForceLarge: boolean;
  sample: PreviewSample[];
  note?: string;
};

type PurgeResult = {
  ok: boolean;
  orthancDeleted: number;
  orthancFailed: Array<{ orthancId: string; error: string }>;
  erp: Record<string, number>;
  label: string;
};

type RetentionPlanEntry = {
  studyId: string;
  uid: string;
  lastUpdate: string;
  ageMinutes: number;
  reason: string;
};

type RetentionPreviewResult = {
  keep: number;
  trigger: number;
  minAgeMinutes: number;
  numberSource: "request" | "pacs_settings";
  policy: { enabled: boolean; dryRun: boolean; policyConfigured: boolean };
  inspected: number;
  skipped: number;
  partial: boolean;
  elapsedMs: number;
  caveats: string[];
  plan: {
    count: number;
    armed: boolean;
    needToDelete: number;
    wouldRemain: number;
    reason: string;
    victimsTotal: number;
    deferredTotal: number;
    victimsSample: RetentionPlanEntry[];
    deferredSample: RetentionPlanEntry[];
    arrivalCut: string | null;
    sampleLimit: number;
  };
};

/** Arrival times are Orthanc's own clock; only the shape of the age matters here. */
function formatAge(minutes: number): string {
  if (minutes < 60) return `${Math.round(minutes)} min`;
  const days = minutes / 1440;
  if (days < 60) return `${Math.round(days)} d`;
  return `${Math.round(days / 30.44)} mo`;
}

function formatArrival(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export type OrthancPurgePanelProps = {
  isAdmin: boolean;
  autoRetentionEnabled: boolean;
  onToggleAutoRetention: (enabled: boolean) => void;
  previewOnly: boolean;
  onTogglePreviewOnly: (enabled: boolean) => void;
  keepStudies: string;
  cleanupTrigger: string;
  onSaveRetentionNumbers: (keep: string, trigger: string) => void;
};

export default function OrthancPurgePanel({
  isAdmin,
  autoRetentionEnabled,
  onToggleAutoRetention,
  previewOnly,
  onTogglePreviewOnly,
  keepStudies,
  cleanupTrigger,
  onSaveRetentionNumbers,
}: OrthancPurgePanelProps) {
  const { toast } = useToast();
  // Drafts are held only after someone types: this page reads its settings through
  // a query, so the saved rows are still empty on the first render and a
  // useState(keepStudies) would freeze the field at "" for the whole session.
  // Reading props until touched, and the draft after, keeps the lock honest.
  const [keepDraft, setKeepDraft] = useState("");
  const [triggerDraft, setTriggerDraft] = useState("");
  const [keepTouched, setKeepTouched] = useState(false);
  const [triggerTouched, setTriggerTouched] = useState(false);
  const keepValue = keepTouched ? keepDraft : keepStudies;
  const triggerValue = triggerTouched ? triggerDraft : cleanupTrigger;
  // What the endpoint sees, not what the inputs say: an unfilled policy is the one
  // state that must keep the switch locked.
  const policyConfigured = keepStudies.trim() !== "" && cleanupTrigger.trim() !== "";
  const draftsUsable =
    /^\d+$/.test(keepValue.trim()) && Number(keepValue) > 0 &&
    /^\d+$/.test(triggerValue.trim()) && Number(triggerValue) > Number(keepValue);
  const [preset, setPreset] = useState<PurgePreset>("older_than_2_months");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [confirmPhrase, setConfirmPhrase] = useState("");
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [forceLarge, setForceLarge] = useState(false);
  const [retentionPlan, setRetentionPlan] = useState<RetentionPreviewResult | null>(null);

  const retentionPreviewMutation = useMutation({
    mutationFn: () =>
      api.post<RetentionPreviewResult>("/api/radiology/orthanc/retention-preview", {
        // Send the typed drafts when they are usable so an admin can see the
        // blast radius before saving; otherwise the server previews the numbers
        // it actually holds, which is what the sidecar would act on.
        ...(draftsUsable ? { keepStudies: Number(keepValue), cleanupTrigger: Number(triggerValue) } : {}),
      }),
    onSuccess: (data) => setRetentionPlan(data),
    onError: (err: Error) => {
      setRetentionPlan(null);
      toast({ title: "Retention preview failed", description: err.message, variant: "destructive" });
    },
  });

  const previewMutation = useMutation({
    mutationFn: () =>
      api.post<PreviewResult>("/api/radiology/orthanc/purge/preview", {
        preset,
        ...(preset === "custom" ? { dateFrom, dateTo } : {}),
      }),
    onSuccess: (data) => {
      setPreview(data);
      setForceLarge(false);
      toast({
        title: `${data.count} stud${data.count === 1 ? "y" : "ies"} match`,
        description: data.period.label,
      });
    },
    onError: (err: Error) => {
      setPreview(null);
      toast({ title: "Preview failed", description: err.message, variant: "destructive" });
    },
  });

  const purgeMutation = useMutation({
    mutationFn: () =>
      api.post<PurgeResult>("/api/radiology/orthanc/purge", {
        preset,
        ...(preset === "custom" ? { dateFrom, dateTo } : {}),
        confirm: true,
        confirmPhrase: CONFIRM_PHRASE,
        forceLarge: forceLarge || undefined,
      }),
    onSuccess: (data) => {
      toast({
        title: `Deleted ${data.orthancDeleted} Orthanc studies`,
        description: `ERP scrubbed. Worklists with reports were preserved. Failed: ${data.orthancFailed?.length ?? 0}`,
      });
      setConfirmPhrase("");
      setPreview(null);
    },
    onError: (err: Error) => {
      toast({ title: "Purge failed", description: err.message, variant: "destructive" });
    },
  });

  function runPurge() {
    if (!preview) {
      toast({ title: "Preview first", description: "Run Preview before deleting.", variant: "destructive" });
      return;
    }
    if (confirmPhrase !== CONFIRM_PHRASE) {
      toast({
        title: "Type the confirmation phrase",
        description: `Enter exactly: ${CONFIRM_PHRASE}`,
        variant: "destructive",
      });
      return;
    }
    if (preview.requiresForceLarge && !forceLarge) {
      toast({
        title: "Large purge blocked",
        description: `More than ${preview.hardCap} studies. Narrow the range or enable force.`,
        variant: "destructive",
      });
      return;
    }
    const ok = window.confirm(
      `Permanently delete ${preview.count} Orthanc studies (${preview.period.label}) and scrub matching ERP imaging cache?\n\nBilling, finalized reports, and Form F are preserved.`,
    );
    if (!ok) return;
    purgeMutation.mutate();
  }

  return (
    <div
      className="rounded-xl border border-destructive/30 bg-card p-5 space-y-4"
      data-testid="orthanc-purge-panel"
    >
      <div className="flex items-start gap-3">
        <HardDrive className="h-5 w-5 text-destructive mt-0.5 shrink-0" />
        <div className="space-y-1 min-w-0">
          <h3 className="font-semibold text-sm">Orthanc storage purge</h3>
          <p className="text-xs text-muted-foreground">
            Deletes DICOM studies from the care-orthanc container and scrubs matching ERP
            imaging/worklist cache rows. Billing orders, finalized reports, and Form F are never deleted.
          </p>
        </div>
      </div>

      <div className="space-y-3 rounded-lg border px-3 py-2.5">
        <div className="flex items-center justify-between gap-4">
          <div className="space-y-0.5">
            <Label htmlFor="orthanc-auto-retention" className="text-sm font-medium">
              Auto-retention
            </Label>
            <p className="text-[11px] text-muted-foreground">
              When on, the care-pacs retention sidecar deletes Orthanc studies by ARRIVAL time
              until only the keep count remains, then reconciles ERP cache. Requires the sidecar
              deployed on the NAS. Arrival order is not study date: which studies survive cannot
              be read off this switch, so save the two numbers below first.
            </p>
          </div>
          <Switch
            id="orthanc-auto-retention"
            checked={autoRetentionEnabled}
            disabled={!isAdmin || !policyConfigured}
            onCheckedChange={(v) => onToggleAutoRetention(v)}
            data-testid="orthanc-auto-retention-switch"
          />
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="orthanc-retention-keep" className="text-xs">
              Keep this many newest studies
            </Label>
            <Input
              id="orthanc-retention-keep"
              type="number"
              min={1}
              value={keepValue}
              placeholder="not set"
              disabled={!isAdmin}
              onChange={(e) => { setKeepTouched(true); setKeepDraft(e.target.value); }}
              data-testid="orthanc-retention-keep"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="orthanc-retention-trigger" className="text-xs">
              Start cleaning above this many studies
            </Label>
            <Input
              id="orthanc-retention-trigger"
              type="number"
              min={1}
              value={triggerValue}
              placeholder="not set"
              disabled={!isAdmin}
              onChange={(e) => { setTriggerTouched(true); setTriggerDraft(e.target.value); }}
              data-testid="orthanc-retention-trigger"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!isAdmin || !draftsUsable}
            onClick={() => onSaveRetentionNumbers(keepValue.trim(), triggerValue.trim())}
            data-testid="orthanc-retention-save"
          >
            Save numbers
          </Button>
          {!policyConfigured && (
            <p
              className="text-[11px] text-amber-700 max-w-prose"
              data-testid="orthanc-retention-locked-note"
            >
              The auto-retention switch stays locked until both numbers are saved. Until the rows
              exist the server reports the policy as unarmed and the sidecar deletes nothing,
              because a bare switch would otherwise mean "keep the newest 500" and delete every
              arrival older than that in one pass.
            </p>
          )}
        </div>

        <div className="space-y-2.5 rounded-lg border bg-muted/30 px-3 py-2.5">
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <Label htmlFor="orthanc-retention-preview-only" className="text-sm font-medium">
                Preview only
              </Label>
              <p className="text-[11px] text-muted-foreground">
                While on, the sidecar works the plan out and logs it but deletes nothing, even with
                auto-retention armed. Off is what lets the schedule remove studies — nothing backs up
                this Orthanc volume, so a purge cannot be undone. A store with no row for this setting
                is treated as ON, so arming an existing policy starts with logging, not losing.
              </p>
            </div>
            <Switch
              id="orthanc-retention-preview-only"
              checked={previewOnly}
              disabled={!isAdmin}
              onCheckedChange={(v) => onTogglePreviewOnly(v)}
              data-testid="orthanc-retention-preview-only-switch"
            />
          </div>

          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!isAdmin || retentionPreviewMutation.isPending}
            onClick={() => retentionPreviewMutation.mutate()}
            data-testid="orthanc-retention-preview-run"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 mr-1.5 ${retentionPreviewMutation.isPending ? "animate-spin" : ""}`}
            />
            {retentionPreviewMutation.isPending ? "Reading the archive…" : "Show what arming would delete"}
          </Button>
          <p className="text-[11px] text-muted-foreground">
            Reads every study&apos;s arrival time out of Orthanc — a few seconds on a store this size.
            Deletes nothing, writes nothing, changes no setting.
          </p>

          {retentionPlan && (
            <div
              className="space-y-2.5 rounded-lg border bg-card p-3"
              data-testid="orthanc-retention-preview-result"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 text-amber-600 mt-0.5 shrink-0" />
                <div className="space-y-0.5 min-w-0">
                  <p className="text-sm font-medium" data-testid="orthanc-retention-preview-headline">
                    {retentionPlan.plan.armed
                      ? `${retentionPlan.plan.victimsTotal.toLocaleString()} of ${retentionPlan.plan.count.toLocaleString()} studies would be deleted`
                      : "Arming this would delete nothing today"}
                  </p>
                  <p className="text-[11px] text-muted-foreground">{retentionPlan.plan.reason}</p>
                  <p className="text-[11px] text-muted-foreground">
                    keep={retentionPlan.keep.toLocaleString()} trigger={retentionPlan.trigger.toLocaleString()}{" "}
                    protected={retentionPlan.minAgeMinutes}min ·{" "}
                    {retentionPlan.numberSource === "request"
                      ? "from the numbers typed above, not yet saved"
                      : "from the saved settings"}
                    {retentionPlan.policy.dryRun ? " · preview-only is ON" : " · preview-only is OFF"}
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-4">
                <div>
                  <p className="text-muted-foreground">In Orthanc now</p>
                  <p className="font-medium">{retentionPlan.plan.count.toLocaleString()}</p>
                </div>
                <div>
                  <p className="text-muted-foreground">Would remain</p>
                  <p className="font-medium">{retentionPlan.plan.wouldRemain.toLocaleString()}</p>
                </div>
                <div>
                  <p className="text-muted-foreground">Deferred as too recent</p>
                  <p className="font-medium">{retentionPlan.plan.deferredTotal.toLocaleString()}</p>
                </div>
                <div>
                  <p className="text-muted-foreground">Newest arrival that goes</p>
                  <p className="font-medium" data-testid="orthanc-retention-preview-arrival-cut">
                    {formatArrival(retentionPlan.plan.arrivalCut)}
                  </p>
                </div>
              </div>

              {retentionPlan.plan.victimsSample.length > 0 && (
                <div className="overflow-x-auto max-h-48 overflow-y-auto">
                  <table className="min-w-full text-[11px]">
                    <thead>
                      <tr className="text-left text-muted-foreground border-b">
                        <th className="py-1 pr-2">Arrived</th>
                        <th className="py-1 pr-2">Age</th>
                        <th className="py-1 pr-2">Study UID</th>
                      </tr>
                    </thead>
                    <tbody>
                      {retentionPlan.plan.victimsSample.map((row) => (
                        <tr key={row.studyId} className="border-b border-border/50">
                          <td className="py-1 pr-2 whitespace-nowrap">{formatArrival(row.lastUpdate)}</td>
                          <td className="py-1 pr-2 whitespace-nowrap">{formatAge(row.ageMinutes)}</td>
                          <td className="py-1 pr-2 font-mono break-all">{row.uid || "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {retentionPlan.plan.victimsTotal > retentionPlan.plan.victimsSample.length && (
                    <p className="text-[11px] text-muted-foreground mt-1">
                      First {retentionPlan.plan.sampleLimit} of {retentionPlan.plan.victimsTotal.toLocaleString()}{" "}
                      by arrival time. The full list is in the sidecar&apos;s own dry-run log.
                    </p>
                  )}
                </div>
              )}

              <ul className="space-y-1">
                {retentionPlan.caveats.map((text) => (
                  <li key={text} className="text-[11px] text-amber-700">
                    {text}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label className="text-xs">Period</Label>
          <Select
            value={preset}
            onValueChange={(v) => {
              setPreset(v as PurgePreset);
              setPreview(null);
            }}
            disabled={!isAdmin}
          >
            <SelectTrigger data-testid="orthanc-purge-preset">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="older_than_1_month">Older than 1 month</SelectItem>
              <SelectItem value="older_than_2_months">Older than 2 months</SelectItem>
              <SelectItem value="older_than_3_months">Older than 3 months</SelectItem>
              <SelectItem value="older_than_6_months">Older than 6 months</SelectItem>
              <SelectItem value="custom">Custom from–to dates</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {preset === "custom" && (
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1.5">
              <Label className="text-xs">From</Label>
              <Input
                type="date"
                value={dateFrom}
                onChange={(e) => { setDateFrom(e.target.value); setPreview(null); }}
                disabled={!isAdmin}
                data-testid="orthanc-purge-from"
              />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">To</Label>
              <Input
                type="date"
                value={dateTo}
                onChange={(e) => { setDateTo(e.target.value); setPreview(null); }}
                disabled={!isAdmin}
                data-testid="orthanc-purge-to"
              />
            </div>
          </div>
        )}
      </div>

      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!isAdmin || previewMutation.isPending}
          onClick={() => previewMutation.mutate()}
          data-testid="orthanc-purge-preview"
        >
          <RefreshCw className={`h-3.5 w-3.5 mr-1.5 ${previewMutation.isPending ? "animate-spin" : ""}`} />
          Preview
        </Button>
      </div>

      {preview && (
        <div className="space-y-3 rounded-lg border bg-muted/30 p-3" data-testid="orthanc-purge-preview-result">
          <div className="flex items-start gap-2 text-sm">
            <AlertTriangle className="h-4 w-4 text-amber-600 mt-0.5 shrink-0" />
            <div>
              <p className="font-medium">{preview.count} studies match</p>
              <p className="text-xs text-muted-foreground">{preview.period.label}</p>
              {preview.note && <p className="text-xs text-amber-700 mt-1">{preview.note}</p>}
            </div>
          </div>

          {preview.sample.length > 0 && (
            <div className="overflow-x-auto max-h-48 overflow-y-auto">
              <table className="min-w-full text-[11px]">
                <thead>
                  <tr className="text-left text-muted-foreground border-b">
                    <th className="py-1 pr-2">Date</th>
                    <th className="py-1 pr-2">Patient</th>
                    <th className="py-1 pr-2">Acc</th>
                    <th className="py-1 pr-2">Mod</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.sample.map((row) => (
                    <tr key={row.orthancId} className="border-b border-border/50">
                      <td className="py-1 pr-2 whitespace-nowrap">{row.studyDate || "—"}</td>
                      <td className="py-1 pr-2">{row.patientName || "—"}</td>
                      <td className="py-1 pr-2">{row.accessionNumber || "—"}</td>
                      <td className="py-1 pr-2">{row.modality || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {preview.requiresForceLarge && (
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={forceLarge}
                onChange={(e) => setForceLarge(e.target.checked)}
                disabled={!isAdmin}
              />
              Allow deleting more than {preview.hardCap} studies (forceLarge)
            </label>
          )}

          <div className="space-y-1.5">
            <Label className="text-xs">
              Type <span className="font-mono font-semibold">{CONFIRM_PHRASE}</span> to enable delete
            </Label>
            <Input
              value={confirmPhrase}
              onChange={(e) => setConfirmPhrase(e.target.value)}
              placeholder={CONFIRM_PHRASE}
              disabled={!isAdmin || purgeMutation.isPending}
              className="font-mono text-sm max-w-xs"
              data-testid="orthanc-purge-confirm-phrase"
            />
          </div>

          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={!isAdmin || purgeMutation.isPending || confirmPhrase !== CONFIRM_PHRASE}
            onClick={runPurge}
            data-testid="orthanc-purge-execute"
          >
            <Trash2 className="h-3.5 w-3.5 mr-1.5" />
            {purgeMutation.isPending ? "Deleting…" : "Delete matching studies"}
          </Button>
        </div>
      )}
    </div>
  );
}
