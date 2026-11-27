// Diagnostic Integration admin — HOPE ↔ CARE connection, sync health, permissions.
// Doctor-friendly: one-click Hope setup, toggle WhatsApp permission, copy API key once.
import { Fragment, useMemo, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { RefreshCw, Send, RotateCw, AlertTriangle, Plug, FlaskConical, CheckCircle2, MessageCircle, Copy, KeyRound } from "lucide-react";
import { api } from "@/lib/fetchApi";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";

interface ErrorHelp {
  kind: string; meaning: string; fix: string; reachedHope: boolean;
}
interface OutboxEvent {
  id: number; eventType: string; eventVersion: string; correlationId: string | null;
  status: string; attempts: number; maxAttempts: number; lastError: string | null;
  nextAttemptAt: string; sentAt: string | null; createdAt: string;
  /** Derived server-side from `lastError` — what happened and what fixes it. */
  errorHelp: ErrorHelp | null;
}
interface Partner {
  id: number; code: string; name: string; isActive: boolean;
  keyPrefix: string | null; lastUsedAt: string | null; permissions: unknown;
  callbackUrl: string | null;
}
interface Mapping {
  id: number; sourceName: string; sourceCode: string | null;
  mappingStatus: string; careTestId: number | null; carePackageId: number | null;
}
interface CatalogueTest { id: number; name: string; code: string | null; department: string | null }
interface CataloguePackage { id: number; name: string; code: string | null; testCount: number }
interface UnmappedItem {
  sourceTestName: string; sourceTestCode: string | null; sourceModality: string | null;
  itemCount: number; referralCount: number;
  hasUrgent: boolean; firstSeen: string | null; lastSeen: string | null;
  activeMappings: Array<{ id: number; careTestId: number | null; carePackageId: number | null; careDisplayName: string | null }>;
  draftMappings: Array<{ id: number; careTestId: number | null; carePackageId: number | null; careDisplayName: string | null }>;
}
interface Attempt {
  id: number; attemptNo: number; status: string; httpStatus: number | null;
  error: string | null; responseBody: string | null; createdAt: string; errorHelp: ErrorHelp | null;
}
interface CallbackProbe {
  attempted: boolean; partnerCode: string; host: string | null; reachable: boolean;
  httpStatus: number | null; durationMs: number; token: string; help: ErrorHelp | null; summary: string;
}
interface PermMeta { id: string; label: string; hint: string }

const statusBadge = (s: string) => {
  if (s === "dead") return "bg-red-100 text-red-800";
  if (s === "failed" || s === "sending") return "bg-amber-100 text-amber-800";
  if (s === "sent") return "bg-green-100 text-green-800";
  return "bg-slate-100 text-slate-700";
};

function parsePerms(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((p): p is string => typeof p === "string");
  if (typeof raw === "string") {
    try {
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr.filter((p): p is string => typeof p === "string") : [];
    } catch { return []; }
  }
  return [];
}

export default function IntegrationAdmin() {
  const qc = useQueryClient();
  const [statusFilter, setStatusFilter] = useState("dead,sending,failed,pending");
  const [banner, setBanner] = useState<{ kind: "ok" | "err"; msg: string } | null>(null);
  const [expanded, setExpanded] = useState<number | null>(null);
  const [newApiKey, setNewApiKey] = useState<string | null>(null);
  const [probeResult, setProbeResult] = useState<CallbackProbe | null>(null);
  const [mapFor, setMapFor] = useState<UnmappedItem | null>(null);
  const [mapQuery, setMapQuery] = useState("");

  const outbox = useQuery<{ events: OutboxEvent[] }>({
    queryKey: ["intg-outbox", statusFilter],
    queryFn: () => api.get(`/api/integration/admin/outbox?status=${encodeURIComponent(statusFilter)}`),
  });
  const partners = useQuery<{ partners: Partner[] }>({
    queryKey: ["intg-partners"],
    queryFn: () => api.get("/api/integration/admin/partners"),
  });
  const permMeta = useQuery<{ permissions: PermMeta[]; hopeDefaults: string[] }>({
    queryKey: ["intg-permissions"],
    queryFn: () => api.get("/api/integration/admin/permissions"),
  });
  // Catalogue rows an admin has drafted but not approved. Kept alongside the unmapped
  // queue because they are different facts: this one is "a mapping exists and is
  // waiting for a signature", that one is "a Hope line has no mapping at all". The old
  // panel showed ONLY this, which is why it read "Nothing pending." while real
  // referrals sat unsolvable.
  const pendingMappings = useQuery<{ mappings: Mapping[] }>({
    queryKey: ["intg-mappings-pending"],
    queryFn: () => api.get("/api/integration/admin/mappings?status=pending_review"),
  });
  // The queue that is actually true: unmapped items sitting on real Hope referrals.
  // `pendingMappings` above can only ever list rows somebody already wrote into the
  // catalogue, and the ingest path writes none, so it said "Nothing pending." while
  // referrals sat unsolvable in the inbox.
  const unmapped = useQuery<{ items: UnmappedItem[]; truncated: boolean }>({
    queryKey: ["intg-unmapped-items"],
    queryFn: () => api.get("/api/integration/admin/unmapped-items"),
  });
  const attempts = useQuery<{ attempts: Attempt[] }>({
    queryKey: ["intg-attempts", expanded],
    queryFn: () => api.get(`/api/integration/admin/outbox/${expanded}/attempts`),
    enabled: expanded != null,
  });

  const hopePartner = useMemo(
    () => partners.data?.partners.find((p) => p.code.toUpperCase() === "HOPE"),
    [partners.data],
  );
  const hopePerms = parsePerms(hopePartner?.permissions);
  const waEnabled = hopePerms.includes("whatsapp:enqueue");

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["intg-outbox"] });
    qc.invalidateQueries({ queryKey: ["intg-partners"] });
    qc.invalidateQueries({ queryKey: ["intg-mappings-pending"] });
    qc.invalidateQueries({ queryKey: ["intg-unmapped-items"] });
  };
  const ok = (msg: string) => { setBanner({ kind: "ok", msg }); refresh(); };
  const err = (e: unknown) => setBanner({ kind: "err", msg: (e as Error)?.message ?? "Action failed" });

  // Retry re-queues the row; the useful part is telling the operator whether anything
  // was actually fixed. A row whose last error was a name that does not resolve will
  // dead-letter again on its first failure, and "Event re-queued for delivery." is how
  // that got pressed twice over 23 rows on 2026-11-27.
  const retry = useMutation({
    mutationFn: (id: number) => api.post<{ previousError: string | null; errorHelp: ErrorHelp | null }>(`/api/integration/admin/outbox/${id}/retry`, {}),
    onSuccess: (r) => {
      const help = r?.errorHelp;
      // Two different facts, and the sentence must not swap them: a row that got an
      // HTTP answer means the connection works and Hope said no, while a row that
      // never resolved means nothing left CARE. "Not a delivery problem" over the
      // first one would be a lie about a request Hope really received.
      ok(
        help
          ? help.reachedHope
            ? `Re-queued. The connection worked — the last failure was Hope's own answer: ${help.meaning} ${help.fix}`
            : `Re-queued, but the last failure happened before any request reached Hope: ${help.meaning} ${help.fix}`
          : "Event re-queued for delivery.",
      );
    },
    onError: err,
  });
  const probe = useMutation({
    mutationFn: () => api.get<{ probe: CallbackProbe }>(
      `/api/integration/admin/callback-probe${hopePartner ? `?partnerId=${hopePartner.id}` : ""}`,
    ),
    onSuccess: (r) => setProbeResult(r.probe),
    onError: err,
  });

  // The picker reuses the inbox's own catalogue search rather than a second copy of it:
  // one list of active CARE tests and packages, so the two screens cannot drift.
  const catalogue = useQuery<{ tests: CatalogueTest[]; packages: CataloguePackage[] }>({
    queryKey: ["intg-catalogue", mapQuery],
    queryFn: () => api.get(`/api/hope-referrals/catalogue?q=${encodeURIComponent(mapQuery)}`),
    enabled: mapFor != null,
    staleTime: 30_000,
  });
  const resolveItem = useMutation({
    mutationFn: (v: { sourceName: string; sourceCode?: string | null; sourceModality?: string | null; careTestId?: number; carePackageId?: number }) =>
      api.post<{ items: number; referrals: number; reusedMapping: boolean }>("/api/integration/admin/unmapped-items/resolve", v),
    onSuccess: (r) => {
      const plural = (n: number) => (n === 1 ? "" : "s");
      setMapFor(null);
      setMapQuery("");
      ok(r.items > 0
        ? `Saved in the catalogue and applied to ${r.items} pending test line${plural(r.items)} on ${r.referrals} referral${plural(r.referrals)} — those can be accepted now.`
        : "Saved in the catalogue. Hope referrals that arrive with this name will map themselves.");
    },
    onError: err,
  });
  const dispatch = useMutation({
    mutationFn: () => api.post<{ sent: number; failed: number; dead: number; claimed: number }>("/api/integration/admin/dispatch-outbox", {}),
    onSuccess: (r) => ok(`Dispatch: ${r.sent} sent, ${r.failed} failed, ${r.dead} dead of ${r.claimed}.`),
    onError: err,
  });
  const reconcile = useMutation({
    mutationFn: () => api.post("/api/integration/admin/reconcile-results", {}),
    onSuccess: () => ok("Reconcile run complete."),
    onError: err,
  });

  const createHope = useMutation({
    mutationFn: () => api.post<{ apiKey: string; partner: { id: number; code: string } }>("/api/integration/admin/partners", {
      code: "HOPE",
      name: "Hope NeuroTrauma Hospital",
      sourceOrgCode: "HOPE",
      permissions: permMeta.data?.hopeDefaults,
    }),
    onSuccess: (data) => {
      setNewApiKey(data.apiKey);
      ok("Hope connection created. Copy the API key below into Hope's CARE_PARTNER_KEY — it is shown only once.");
    },
    onError: err,
  });

  const updatePartner = useMutation({
    mutationFn: (payload: { id: number; permissions?: string[]; isActive?: boolean }) =>
      api.put(`/api/integration/admin/partners/${payload.id}`, payload),
    onSuccess: () => ok("Saved."),
    onError: err,
  });

  const rotateKey = useMutation({
    mutationFn: (id: number) => api.post<{ apiKey: string }>(`/api/integration/admin/partners/${id}/rotate-key`, {}),
    onSuccess: (data) => {
      setNewApiKey(data.apiKey);
      ok("New API key generated — copy it into Hope now. The old key stops working immediately.");
    },
    onError: err,
  });

  function toggleWa(on: boolean) {
    if (!hopePartner || !permMeta.data) return;
    const base = new Set(parsePerms(hopePartner.permissions));
    if (on) base.add("whatsapp:enqueue");
    else base.delete("whatsapp:enqueue");
    updatePartner.mutate({ id: hopePartner.id, permissions: [...base] });
  }

  function togglePerm(permId: string, on: boolean) {
    if (!hopePartner) return;
    const base = new Set(parsePerms(hopePartner.permissions));
    if (on) base.add(permId);
    else base.delete(permId);
    updatePartner.mutate({ id: hopePartner.id, permissions: [...base] });
  }

  async function copyKey() {
    if (!newApiKey) return;
    await navigator.clipboard.writeText(newApiKey);
    ok("API key copied to clipboard.");
  }

  return (
    <div className="p-4 flex flex-col gap-4 max-w-5xl">
      <div className="flex flex-wrap items-center gap-3">
        <Plug className="h-6 w-6 text-blue-600" />
        <div>
          <h1 className="text-xl font-semibold">Hope Hospital connection</h1>
          <p className="text-sm text-muted-foreground">Link CARE Diagnostics with Hope ERP — lab orders & shared WhatsApp.</p>
        </div>
        <div className="ml-auto flex gap-2">
          <Button variant="outline" size="sm" onClick={() => dispatch.mutate()} disabled={dispatch.isPending}>
            <Send className="h-4 w-4 mr-1" />Sync now
          </Button>
          <Button variant="outline" size="sm" onClick={refresh}>
            <RefreshCw className="h-4 w-4 mr-1" />Refresh
          </Button>
        </div>
      </div>

      {banner && (
        <div className={`rounded-md px-3 py-2 text-sm ${banner.kind === "ok" ? "bg-green-50 text-green-800 border border-green-200" : "bg-red-50 text-red-800 border border-red-200"}`}>
          {banner.msg}
          <button type="button" className="float-right opacity-60 hover:opacity-100" onClick={() => setBanner(null)}>✕</button>
        </div>
      )}

      {/* ── Hope setup card (doctor-friendly) ── */}
      <section className="rounded-lg border-2 border-blue-200 bg-blue-50/40 p-4 space-y-4">
        <div className="flex items-start gap-3">
          <MessageCircle className="h-8 w-8 text-green-600 shrink-0 mt-0.5" />
          <div className="flex-1 space-y-1">
            <h2 className="font-semibold text-lg">Step 1 — Connect Hope Hospital</h2>
            <p className="text-sm text-muted-foreground">
              One connection key lets Hope send lab orders <em>and</em> patient WhatsApp messages through CARE's number (you pay Meta once, not twice).
            </p>
          </div>
        </div>

        {!hopePartner ? (
          <div className="rounded-md border border-dashed bg-white p-4 text-center space-y-3">
            <p className="text-sm">No Hope connection yet.</p>
            <Button onClick={() => createHope.mutate()} disabled={createHope.isPending || !permMeta.data}>
              <KeyRound className="h-4 w-4 mr-2" />
              {createHope.isPending ? "Creating…" : "Create Hope connection"}
            </Button>
          </div>
        ) : (
          <div className="rounded-md bg-white border p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <span className="font-medium">{hopePartner.name}</span>
                <span className="text-xs text-muted-foreground ml-2">key {hopePartner.keyPrefix}…</span>
                {hopePartner.lastUsedAt && (
                  <span className="text-xs text-muted-foreground ml-2">last used {new Date(hopePartner.lastUsedAt).toLocaleString()}</span>
                )}
              </div>
              <Badge variant={hopePartner.isActive ? "default" : "secondary"}>{hopePartner.isActive ? "Active" : "Inactive"}</Badge>
            </div>

            <div className="flex items-center justify-between gap-4 rounded-lg border border-green-200 bg-green-50/60 p-3">
              <div>
                <Label className="font-medium">WhatsApp from Hope Hospital</Label>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Follow-up reminders & billing texts go through CARE's WhatsApp — toggle this on after WhatsApp is configured in CARE Settings.
                </p>
              </div>
              <Switch checked={waEnabled} onCheckedChange={toggleWa} disabled={updatePartner.isPending} />
            </div>

            <details className="text-sm">
              <summary className="cursor-pointer text-muted-foreground hover:text-foreground">Other permissions</summary>
              <div className="mt-2 space-y-2 pl-1">
                {(permMeta.data?.permissions ?? []).filter((p) => p.id !== "whatsapp:enqueue").map((p) => (
                  <div key={p.id} className="flex items-center justify-between gap-3 py-1">
                    <div>
                      <div className="font-medium text-sm">{p.label}</div>
                      <div className="text-xs text-muted-foreground">{p.hint}</div>
                    </div>
                    <Switch
                      checked={hopePerms.includes(p.id)}
                      onCheckedChange={(on) => togglePerm(p.id, on)}
                      disabled={updatePartner.isPending}
                    />
                  </div>
                ))}
              </div>
            </details>

            <div className="flex flex-wrap gap-2 pt-1">
              <Button variant="outline" size="sm" onClick={() => rotateKey.mutate(hopePartner.id)} disabled={rotateKey.isPending}>
                <RotateCw className="h-3.5 w-3.5 mr-1" />Generate new API key
              </Button>
            </div>
          </div>
        )}

        {newApiKey && (
          <div className="rounded-md border-2 border-amber-300 bg-amber-50 p-3 space-y-2">
            <p className="text-sm font-medium text-amber-900">Copy this key into Hope's <code className="text-xs bg-white px-1 rounded">CARE_PARTNER_KEY</code> — shown only once:</p>
            <div className="flex gap-2">
              <code className="flex-1 text-xs break-all bg-white border rounded p-2 font-mono">{newApiKey}</code>
              <Button size="sm" variant="outline" onClick={() => void copyKey()}><Copy className="h-4 w-4" /></Button>
            </div>
            <p className="text-xs text-amber-800">In Hope .env also set: ENABLE_CARE_INTEGRATION=1, CARE_REFERRAL_URL=…/api/integration/v1, NOTIFY_PROVIDER=care</p>
          </div>
        )}

        <div className="text-xs text-muted-foreground border-t pt-3">
          <strong>Free option (no WhatsApp Business API):</strong> In Hope set NOTIFY_PROVIDER=manual — staff use "Open WhatsApp" buttons; no key needed for messaging.
        </div>
      </section>

      {/* Outbox — collapsed by default for doctors */}
      <details className="rounded-lg border border-slate-200">
        <summary className="cursor-pointer p-3 font-medium flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 text-amber-600" />
          Sync errors & advanced tools
        </summary>
        <div className="border-t px-3 pb-3 space-y-3">
          <div className="flex flex-wrap gap-2 pt-2">
            <Button variant="outline" size="sm" onClick={() => probe.mutate()} disabled={probe.isPending}>
              <Plug className="h-4 w-4 mr-1" />{probe.isPending ? "Testing…" : "Test connection to Hope"}
            </Button>
            <Button variant="outline" size="sm" onClick={() => reconcile.mutate()} disabled={reconcile.isPending}>
              <RotateCw className="h-4 w-4 mr-1" />Reconcile results
            </Button>
            <select className="text-sm border rounded px-2 py-1" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
              {/* `sending` is in the list because that is the state an abandoned
                  delivery sits in: claimed by a worker that never reported an
                  outcome. Left out, the default view said "All synced." about a
                  report nobody was sending. `failed` stays because pre-#995 rows
                  carry it even though nothing writes it now. */}
              <option value="dead,sending,failed,pending">Unresolved</option>
              <option value="dead">Dead-lettered</option>
              <option value="sent">Sent</option>
            </select>
          </div>

          {probeResult && (
            <div className={`rounded-md border p-3 text-sm space-y-1 ${probeResult.reachable ? "border-green-200 bg-green-50/60" : "border-amber-200 bg-amber-50"}`}>
              <div className="flex items-center gap-2">
                {probeResult.reachable
                  ? <CheckCircle2 className="h-4 w-4 text-green-600 shrink-0" />
                  : <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" />}
                <span className="font-medium">
                  {probeResult.reachable ? `Reachable — HTTP ${probeResult.httpStatus}` : "Not reachable from CARE's server"}
                </span>
                <button type="button" className="ml-auto text-xs opacity-60 hover:opacity-100" onClick={() => setProbeResult(null)}>✕</button>
              </div>
              <p className="text-xs">{probeResult.summary}</p>
              {probeResult.help && (
                <p className="text-xs text-amber-900"><strong>What to do:</strong> {probeResult.help.fix}</p>
              )}
              <p className="text-[11px] text-muted-foreground">
                A probe is a GET with no signature, so an answer here proves the network path —
                never that Hope accepted a report. Only the rows below say that.
              </p>
            </div>
          )}

          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-left text-xs text-muted-foreground">
                <tr><th className="p-2">Event</th><th className="p-2">Referral</th><th className="p-2">Status</th><th className="p-2">What happened</th><th className="p-2"></th></tr>
              </thead>
              <tbody>
                {outbox.isLoading && <tr><td colSpan={5} className="p-4 text-muted-foreground">Loading…</td></tr>}
                {outbox.data?.events.length === 0 && <tr><td colSpan={5} className="p-4 text-green-700"><CheckCircle2 className="inline h-4 w-4 mr-1" />All synced.</td></tr>}
                {outbox.data?.events.map((e) => (
                  <Fragment key={e.id}>
                    <tr className="border-t align-top">
                      <td className="p-2">{e.eventType}<div className="text-[11px] text-muted-foreground">{e.attempts}/{e.maxAttempts} attempts</div></td>
                      <td className="p-2 text-xs">{e.correlationId ?? "—"}</td>
                      <td className="p-2"><span className={`text-[10px] rounded px-1.5 py-0.5 ${statusBadge(e.status)}`}>{e.status}</span></td>
                      <td className="p-2 text-xs max-w-[340px]">
                        <div className="text-red-700 break-words">{e.lastError ?? "—"}</div>
                        {e.errorHelp && (
                          <>
                            <div className="text-slate-700 mt-0.5">{e.errorHelp.meaning}</div>
                            <div className="text-[11px] text-muted-foreground mt-0.5">{e.errorHelp.fix}</div>
                          </>
                        )}
                      </td>
                      <td className="p-2 whitespace-nowrap">
                        {(e.status === "dead" || e.status === "failed") && (
                          <Button size="sm" variant="outline" onClick={() => retry.mutate(e.id)}>Retry</Button>
                        )}{" "}
                        {/* The advice above says "open the attempt history". If nothing
                            sets `expanded`, that instruction leads nowhere — so the
                            control has to exist for the sentence to be true. */}
                        <Button size="sm" variant="ghost" onClick={() => setExpanded(expanded === e.id ? null : e.id)}>
                          {expanded === e.id ? "Hide" : "History"}
                        </Button>
                      </td>
                    </tr>
                    {expanded === e.id && (
                      <tr className="bg-slate-50/60">
                        <td colSpan={5} className="p-2">
                          {attempts.isLoading && <div className="text-xs text-muted-foreground">Loading…</div>}
                          {attempts.data?.attempts.length === 0 && (
                            <div className="text-xs text-muted-foreground">
                              No attempt recorded — CARE never sent this event (a configuration gap, not a rejection by Hope).
                            </div>
                          )}
                          <ul className="text-[11px] space-y-1">
                            {(attempts.data?.attempts ?? []).slice(0, 8).map((a) => (
                              <li key={a.id} className="flex flex-wrap gap-2">
                                <span className="text-muted-foreground shrink-0">#{a.attemptNo} {new Date(a.createdAt).toLocaleString()}</span>
                                <span className="shrink-0">{a.httpStatus ? `HTTP ${a.httpStatus}` : a.error ?? a.status}</span>
                                {a.errorHelp && <span className="text-slate-600">{a.errorHelp.meaning}</span>}
                              </li>
                            ))}
                          </ul>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </details>

      <section className="rounded-lg border border-slate-200">
        <div className="flex items-center gap-2 p-3 border-b">
          <FlaskConical className="h-4 w-4 text-orange-600" />
          <h2 className="font-medium">Hope test names CARE could not price</h2>
          <span className="text-xs text-muted-foreground ml-auto">
            {unmapped.data ? `${unmapped.data.items.length}${unmapped.data.truncated ? "+" : ""} name${unmapped.data.items.length === 1 ? "" : "s"}` : ""}
          </span>
        </div>
        <div className="p-2 flex flex-col gap-1">
          {(pendingMappings.data?.mappings.length ?? 0) > 0 && (
            <div className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded p-2">
              {pendingMappings.data!.mappings.length} drafted mapping{pendingMappings.data!.mappings.length === 1 ? "" : "s"} in the catalogue still awaiting approval
              ({pendingMappings.data!.mappings.slice(0, 6).map((m) => m.sourceName).join(", ")}
              {pendingMappings.data!.mappings.length > 6 ? ", …" : ""}).
            </div>
          )}
          {unmapped.isLoading && <div className="text-sm text-muted-foreground p-2">Loading…</div>}
          {unmapped.data?.items.length === 0 && (
            <div className="text-sm text-green-700 p-2"><CheckCircle2 className="inline h-4 w-4 mr-1" />Nothing pending — every test name on an open Hope referral maps to a CARE item.</div>
          )}
          {unmapped.data?.truncated && (
            <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded p-2">
              Showing the 200 most-requested names. More are still unmapped.
            </div>
          )}
          {(unmapped.data?.items ?? []).map((it) => (
            <div key={it.sourceTestName} className="rounded-md border p-2 text-sm space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{it.sourceTestName || "(blank)"}</span>
                {it.sourceTestCode && <span className="text-xs text-muted-foreground">code {it.sourceTestCode}</span>}
                {it.hasUrgent && <Badge className="bg-red-100 text-red-800">urgent</Badge>}
                <span className="text-xs text-muted-foreground">
                  {it.itemCount} line{it.itemCount === 1 ? "" : "s"} on {it.referralCount} referral{it.referralCount === 1 ? "" : "s"}
                </span>
                <Button
                  size="sm" variant="outline" className="ml-auto"
                  onClick={() => { setMapFor(it); setMapQuery(""); }}
                  disabled={resolveItem.isPending}
                >
                  {it.activeMappings.length > 0 ? "Apply existing mapping" : "Map this name"}
                </Button>
              </div>
              {it.activeMappings.length > 0 && (
                <div className="text-xs text-blue-800 bg-blue-50 border border-blue-200 rounded p-2">
                  The catalogue already knows this name ({it.activeMappings.map((m) => m.careDisplayName ?? `item ${m.careTestId ?? m.carePackageId}`).join(", ")}).
                  These referrals arrived before it was saved, or were prescribed with different wording — applying it books them without a new decision.
                </div>
              )}
              {it.draftMappings.length > 0 && it.activeMappings.length === 0 && (
                <div className="text-xs text-muted-foreground">
                  {it.draftMappings.length} unapproved mapping{it.draftMappings.length === 1 ? "" : "s"} exists for this name — approving one in the catalogue list will clear these.
                </div>
              )}
              {mapFor?.sourceTestName === it.sourceTestName && (
                <div className="border-t pt-2 space-y-2">
                  <Input
                    autoFocus
                    placeholder="Search CARE tests or packages…"
                    value={mapQuery}
                    onChange={(e) => setMapQuery(e.target.value)}
                    className="h-8 text-sm"
                  />
                  <p className="text-xs text-muted-foreground">
                    {mapFor.sourceTestName.includes("+")
                      ? "This line names several investigations together — pick the CARE PACKAGE that contains them, not one test."
                      : "Pick the CARE item this should be billed as. The same choice then applies to every open referral waiting on this name."}
                  </p>
                  {catalogue.isLoading && <div className="text-xs text-muted-foreground">Searching…</div>}
                  <div className="max-h-56 overflow-y-auto space-y-1">
                    {(catalogue.data?.tests ?? []).map((t) => (
                      <button
                        key={`t${t.id}`} type="button"
                        className="w-full text-left rounded border px-2 py-1 text-xs hover:bg-slate-50 flex items-center gap-2"
                        onClick={() => resolveItem.mutate({
                          sourceName: it.sourceTestName, sourceCode: it.sourceTestCode, sourceModality: it.sourceModality, careTestId: t.id,
                        })}
                      >
                        <span className="font-medium">{t.name}</span>
                        <span className="text-muted-foreground">{t.code ?? "—"} · {t.department ?? "—"}</span>
                        <span className="ml-auto text-blue-700">map to this test</span>
                      </button>
                    ))}
                    {(catalogue.data?.packages ?? []).map((p) => (
                      <button
                        key={`p${p.id}`} type="button"
                        className="w-full text-left rounded border px-2 py-1 text-xs hover:bg-slate-50 flex items-center gap-2"
                        onClick={() => resolveItem.mutate({
                          sourceName: it.sourceTestName, sourceCode: it.sourceTestCode, sourceModality: it.sourceModality, carePackageId: p.id,
                        })}
                      >
                        <span className="font-medium">{p.name}</span>
                        <Badge variant="secondary" className="text-[10px]">package · {p.testCount} tests</Badge>
                        <span className="ml-auto text-blue-700">map to this package</span>
                      </button>
                    ))}
                    {catalogue.data && catalogue.data.tests.length === 0 && catalogue.data.packages.length === 0 && (
                      <div className="text-xs text-muted-foreground p-1">
                        Nothing in the CARE catalogue matches “{mapQuery}”. If CARE genuinely does not offer this test, decline the line on the referral instead of inventing an item.
                      </div>
                    )}
                  </div>
                  <Button size="sm" variant="ghost" onClick={() => { setMapFor(null); setMapQuery(""); }}>Cancel</Button>
                </div>
              )}
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
