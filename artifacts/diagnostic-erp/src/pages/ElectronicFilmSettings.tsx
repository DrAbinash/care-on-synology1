import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/fetchApi";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Loader2, PlayCircle, RefreshCw } from "lucide-react";

type Settings = {
  integrationEnabled: boolean;
  autoImport: boolean;
  autoSendHope: boolean;
  importEnabledAt: string | null;
  pollIntervalSeconds: number;
  bridgeUrl: string;
  bridgeSecretConfigured: boolean;
  orthancImportEnabled: boolean;
  orthancLookbackDays: number;
  orthancPageMaxSidePx: number;
};

type SweepResult = { discovered: number; imported: number; matchRequired: number; skipped: number; errors: number };

type SelfTestStage = { stage: string; status: string; detail?: string; ms?: number };

export default function ElectronicFilmSettingsPage() {
  const qc = useQueryClient();
  const [testResult, setTestResult] = useState<{ stages: SelfTestStage[]; summary: Record<string, number> } | null>(null);

  const { data, isLoading } = useQuery({
    queryKey: ["electronic-film-settings"],
    queryFn: () => api.get<{ settings: Settings }>("/electronic-film/settings"),
  });

  const save = useMutation({
    mutationFn: (patch: Partial<Settings> & { activateCutoverNow?: boolean }) =>
      api.put("/electronic-film/settings", patch),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["electronic-film-settings"] }),
  });

  const poll = useMutation({
    mutationFn: () => api.post("/electronic-film/poll", {}),
  });

  const [sweep, setSweep] = useState<SweepResult | null>(null);
  const sweepOrthanc = useMutation({
    mutationFn: async () => {
      const r = await api.post<{ ok: boolean; result: SweepResult }>("/electronic-film/poll-orthanc", {});
      setSweep(r.result);
      qc.invalidateQueries({ queryKey: ["electronic-film-match-required"] });
      return r;
    },
  });

  const selfTest = useMutation({
    mutationFn: async () => {
      const r = await api.post<{ stages: SelfTestStage[]; summary: Record<string, number> }>("/electronic-film/self-test", {});
      setTestResult(r);
      return r;
    },
  });

  const s = data?.settings;
  if (isLoading || !s) return <div className="p-6 text-sm text-muted-foreground">Loading electronic film settings…</div>;

  return (
    <div className="mx-auto max-w-3xl space-y-4 p-6">
      <h1 className="text-lg font-semibold">Electronic Film Integration</h1>
      <Card>
        <CardHeader>
          <CardTitle className="text-sm">Rollout controls</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-center justify-between">
            <Label>Integration ON</Label>
            <Switch checked={s.integrationEnabled} onCheckedChange={(v) => save.mutate({ integrationEnabled: v })} />
          </div>
          <div className="flex items-center justify-between">
            <Label>Auto Import from the print bridge (DicomToWindows)</Label>
            <Switch checked={s.autoImport} onCheckedChange={(v) => save.mutate({ autoImport: v })} />
          </div>
          <div className="flex items-center justify-between">
            <Label>Auto Send to HOPE</Label>
            <Switch checked={s.autoSendHope} onCheckedChange={(v) => save.mutate({ autoSendHope: v })} />
          </div>
          <p className="text-xs text-muted-foreground">
            Cutover: {s.importEnabledAt ?? "not set — jobs before activation are ignored"}
          </p>
          <Button size="sm" variant="outline" onClick={() => save.mutate({ activateCutoverNow: true })}>
            Set cutover to now
          </Button>
          <p className="text-xs text-muted-foreground">Bridge: {s.bridgeUrl || "unset"} {s.bridgeSecretConfigured ? "✓ secret" : "✗ no secret"}</p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-sm">Films from the MRI console (Orthanc)</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-center justify-between">
            <Label>Import Electronic film series</Label>
            <Switch checked={s.orthancImportEnabled} onCheckedChange={(v) => save.mutate({ orthancImportEnabled: v })} />
          </div>
          <div className="flex items-center justify-between gap-4">
            <div>
              <Label className="text-xs">Look back (days)</Label>
              <p className="text-[11px] text-muted-foreground">Reconstruction finishes after the images arrive.</p>
            </div>
            <Input
              type="number"
              min={0}
              max={14}
              className="w-24"
              defaultValue={s.orthancLookbackDays}
              onBlur={(e) => save.mutate({ orthancLookbackDays: Number(e.target.value) })}
            />
          </div>
          <div className="flex items-center justify-between gap-4">
            <div>
              <Label className="text-xs">Film page size (px)</Label>
              <p className="text-[11px] text-muted-foreground">A film sheet is ~4199×5099; this is the longest side stored.</p>
            </div>
            <Input
              type="number"
              min={512}
              max={4096}
              step={256}
              className="w-24"
              defaultValue={s.orthancPageMaxSidePx}
              onBlur={(e) => save.mutate({ orthancPageMaxSidePx: Number(e.target.value) })}
            />
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="outline" onClick={() => sweepOrthanc.mutate()} disabled={sweepOrthanc.isPending}>
              {sweepOrthanc.isPending ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-1 h-4 w-4" />}
              Sweep Orthanc now
            </Button>
            {sweep && (
              <span className="text-xs text-muted-foreground">
                found {sweep.discovered} · stored {sweep.imported} · need linking {sweep.matchRequired} · skipped {sweep.skipped} · errors {sweep.errors}
              </span>
            )}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-sm">Operations</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={() => poll.mutate()} disabled={poll.isPending}>
            {poll.isPending ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-1 h-4 w-4" />}
            Retry CARE Import
          </Button>
          <Button size="sm" onClick={() => selfTest.mutate()} disabled={selfTest.isPending}>
            {selfTest.isPending ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <PlayCircle className="mr-1 h-4 w-4" />}
            Run Electronic Film Pipeline Test
          </Button>
        </CardContent>
      </Card>

      {testResult && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Pipeline self-test</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            {testResult.stages.map((st) => (
              <div key={st.stage} className="flex items-center gap-2 text-xs">
                <Badge variant={st.status === "PASS" ? "default" : st.status === "FAIL" ? "destructive" : "secondary"}>
                  {st.status}
                </Badge>
                <span>{st.stage}</span>
                {st.detail && <span className="text-muted-foreground">{st.detail}</span>}
              </div>
            ))}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
