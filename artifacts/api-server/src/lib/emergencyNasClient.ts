import { db, emergencyNasConfigTable, emergencyMasterPushLogTable, emergencyReconciliationBatchesTable, pool } from "@workspace/db";
import { desc, eq, gt, gte, sql } from "drizzle-orm";
import {
  emergencyMasterSyncIntervalHours,
  type EmergencySessionRecord,
  type EmergencyTransaction,
  type PushInitiator,
} from "@workspace/emergency-billing";
import { buildEmergencyMasterSnapshot } from "./emergencyMasterSnapshot";
import { resolveVersionInfo } from "./operationsContext";
import {
  EMERGENCY_MASTER_PUSH_LOCK_KEY,
  emergencyStatusFromState,
  fetchEmergencyCapability,
  fetchEmergencyOpsStatus,
  fetchPendingHttp,
  nasHeaders,
  probeEmergencyNas,
  runEmergencyMasterPush,
  type MasterPushLogRow,
  type MasterPushResult,
} from "./emergencyMasterPush";

export async function getEmergencyNasConfig() {
  const [row] = await db.select().from(emergencyNasConfigTable).where(eq(emergencyNasConfigTable.id, 1)).limit(1);
  return row ?? null;
}

export function publicNasConfig(row: typeof emergencyNasConfigTable.$inferSelect | null) {
  if (!row) {
    return { baseUrl: "", fetchTokenSet: false, lastFetchAt: null, lastMasterPushAt: null };
  }
  return {
    baseUrl: row.baseUrl ?? "",
    fetchTokenSet: !!(row.fetchToken || row.fetchTokenSet),
    lastFetchAt: row.lastFetchAt,
    lastMasterPushAt: row.lastMasterPushAt,
  };
}

function resolveNasTarget(cfg: Awaited<ReturnType<typeof getEmergencyNasConfig>>, opts?: { baseUrl?: string; token?: string }) {
  const baseUrl = (opts?.baseUrl || cfg?.baseUrl || process.env.EMERGENCY_NAS_URL || "").replace(/\/+$/, "");
  const token = opts?.token || cfg?.fetchToken || process.env.EMERGENCY_NAS_FETCH_TOKEN || "";
  return { baseUrl, token };
}

async function recordPushLog(row: MasterPushLogRow) {
  await db.insert(emergencyMasterPushLogTable).values({
    pushedAt: row.pushedAt ?? new Date(),
    initiatedBy: row.initiatedBy,
    userName: row.userName,
    userId: row.userId,
    targetUrl: row.targetUrl,
    snapshotFormat: row.snapshotFormat,
    snapshotVersion: row.snapshotVersion,
    serviceCount: row.serviceCount,
    doctorCount: row.doctorCount,
    patientCount: row.patientCount,
    staffCount: row.staffCount,
    success: row.success,
    errorMessage: row.errorMessage,
  });
}

function livePushDeps() {
  return {
    getConfig: async () => {
      const cfg = await getEmergencyNasConfig();
      const { baseUrl, token } = resolveNasTarget(cfg);
      if (!baseUrl) throw new Error("Emergency NAS URL is not configured");
      if (!token) throw new Error("Emergency NAS fetch token is not configured");
      return { baseUrl, token };
    },
    lastSuccessAt: async () => {
      const cfg = await getEmergencyNasConfig();
      return cfg?.lastMasterPushAt ?? null;
    },
    buildSnapshot: () => buildEmergencyMasterSnapshot(),
    fetchImpl: fetch,
    recordLog: recordPushLog,
    markLastSuccess: async (at: Date, updatedBy: string) => {
      const existing = await getEmergencyNasConfig();
      if (existing) {
        await db.update(emergencyNasConfigTable).set({ lastMasterPushAt: at, updatedBy }).where(eq(emergencyNasConfigTable.id, 1));
      } else {
        await db.insert(emergencyNasConfigTable).values({ id: 1, lastMasterPushAt: at, updatedBy });
      }
    },
    tryLock: async () => true,
    intervalHours: emergencyMasterSyncIntervalHours(),
  };
}

/**
 * Session-level advisory lock around a scheduled push so two CARE API/worker
 * processes cannot both push. Manual pushes do not take this lock (the push
 * itself is idempotent).
 */
async function withSchedulerLock<T>(fn: (locked: boolean) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    const r = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock(hashtext($1)) AS locked",
      [EMERGENCY_MASTER_PUSH_LOCK_KEY],
    );
    const locked = !!r.rows[0]?.locked;
    try {
      return await fn(locked);
    } finally {
      if (locked) {
        await client.query("SELECT pg_advisory_unlock(hashtext($1))", [EMERGENCY_MASTER_PUSH_LOCK_KEY]);
      }
    }
  } finally {
    client.release();
  }
}

export async function fetchPendingFromEmergencyNas(opts?: {
  baseUrl?: string;
  token?: string;
}): Promise<{
  sessions: EmergencySessionRecord[];
  transactions: EmergencyTransaction[];
  masterDataLastSyncedAt: string | null;
}> {
  const cfg = await getEmergencyNasConfig();
  const { baseUrl, token } = resolveNasTarget(cfg, opts);
  if (!baseUrl) throw new Error("Emergency NAS URL is not configured");
  if (!token) throw new Error("Emergency NAS fetch token is not configured");
  return fetchPendingHttp({ baseUrl, token });
}

export async function pushMasterToEmergencyNas(opts: {
  initiatedBy: PushInitiator;
  userName: string;
  userId?: number | null;
  respectInterval?: boolean;
  requireLock?: boolean;
}): Promise<MasterPushResult> {
  const deps = livePushDeps();
  if (opts.requireLock) {
    return withSchedulerLock(async (locked) => {
      if (!locked) return { ok: true as const, skipped: true as const, reason: "lock" as const };
      return runEmergencyMasterPush(
        {
          initiatedBy: opts.initiatedBy,
          userName: opts.userName,
          userId: opts.userId ?? null,
          respectInterval: opts.respectInterval,
          requireLock: false,
        },
        deps,
      );
    });
  }
  return runEmergencyMasterPush(
    {
      initiatedBy: opts.initiatedBy,
      userName: opts.userName,
      userId: opts.userId ?? null,
      respectInterval: opts.respectInterval,
      requireLock: false,
    },
    deps,
  );
}

export async function pushEmergencyMasterIfConfigured(updatedBy: string): Promise<MasterPushResult> {
  return pushMasterToEmergencyNas({
    initiatedBy: "SCHEDULER",
    userName: updatedBy,
    respectInterval: true,
    requireLock: true,
  });
}

export async function getEmergencyBillingStatus() {
  const cfg = await getEmergencyNasConfig();
  const { baseUrl, token } = resolveNasTarget(cfg);
  const configured = !!(baseUrl && token);
  const nasStatus = configured ? await probeEmergencyNas(baseUrl) : "OFFLINE";
  const capability = nasStatus === "ONLINE" ? await fetchEmergencyCapability(baseUrl) : null;
  const ops = nasStatus === "ONLINE" && token
    ? await fetchEmergencyOpsStatus({ baseUrl, token })
    : null;
  const [lastOk] = await db
    .select()
    .from(emergencyMasterPushLogTable)
    .where(eq(emergencyMasterPushLogTable.success, true))
    .orderBy(desc(emergencyMasterPushLogTable.pushedAt))
    .limit(1);
  const [lastFail] = await db
    .select()
    .from(emergencyMasterPushLogTable)
    .where(eq(emergencyMasterPushLogTable.success, false))
    .orderBy(desc(emergencyMasterPushLogTable.pushedAt))
    .limit(1);
  const lastSuccessfulPushAt = lastOk?.pushedAt ?? cfg?.lastMasterPushAt ?? null;
  const since = new Date(Date.now() - 24 * 3_600_000);
  let failedImportCount24h = 0;
  let lastSuccessfulReconciliationAt: Date | null = null;
  try {
    const [failRow] = await db
      .select({ n: sql<number>`coalesce(sum(${emergencyReconciliationBatchesTable.failureCount}), 0)` })
      .from(emergencyReconciliationBatchesTable)
      .where(gte(emergencyReconciliationBatchesTable.importedAt, since));
    failedImportCount24h = Number(failRow?.n ?? 0);
    const [recon] = await db
      .select({ importedAt: emergencyReconciliationBatchesTable.importedAt })
      .from(emergencyReconciliationBatchesTable)
      .where(gt(emergencyReconciliationBatchesTable.importedCount, 0))
      .orderBy(desc(emergencyReconciliationBatchesTable.importedAt))
      .limit(1);
    lastSuccessfulReconciliationAt = recon?.importedAt ?? null;
  } catch {
    failedImportCount24h = 0;
  }
  const version = resolveVersionInfo();
  return emergencyStatusFromState({
    configured,
    nasStatus,
    lastSuccessfulPushAt,
    counts: lastOk
      ? {
          serviceCount: lastOk.serviceCount ?? 0,
          doctorCount: lastOk.doctorCount ?? 0,
          patientCount: lastOk.patientCount ?? 0,
          staffCount: lastOk.staffCount ?? 0,
        }
      : null,
    lastFailure: lastFail
      ? {
          at: lastFail.pushedAt.toISOString(),
          error: lastFail.errorMessage || "Push failed",
          initiatedBy: lastFail.initiatedBy,
        }
      : null,
    capability,
    ops,
    lastSuccessfulFetchAt: cfg?.lastFetchAt ?? null,
    lastSuccessfulReconciliationAt,
    failedImportCount24h,
    careAppVersion: version.version,
    careBuildSha: version.commit,
  });
}

export async function listEmergencyMasterPushLog(limit = 50) {
  return db
    .select()
    .from(emergencyMasterPushLogTable)
    .orderBy(desc(emergencyMasterPushLogTable.pushedAt))
    .limit(limit);
}

export type MarkReconciledOutcome = {
  attempted: boolean;
  ok: boolean;
  count: number;
  /** Why nothing was attempted — the device stays PENDING until this is fixed. */
  skipped?: "not_configured";
  status?: number;
  error?: string;
};

/**
 * Tell the emergency device that CARE has turned these bills into real ones, so
 * its own screen can stop showing PENDING. Best-effort by design, but the
 * outcome is returned and logged: a silent no-op here is what let bills sit
 * marked PENDING on the device for two months while the configured NAS address
 * was already dead.
 */
export async function markEmergencyNasReconciled(opts: {
  uuids: Array<{ emergencyTransactionUuid: string; careBillId: number }>;
}): Promise<MarkReconciledOutcome> {
  const count = opts.uuids.length;
  if (count === 0) return { attempted: false, ok: true, count: 0 };
  const cfg = await getEmergencyNasConfig();
  const { baseUrl, token } = resolveNasTarget(cfg);
  if (!baseUrl || !token) {
    const error = "Emergency NAS URL / fetch token is not configured — device bills stay PENDING";
    await recordPushLog({
      initiatedBy: "EVENT",
      userName: "system",
      userId: null,
      targetUrl: baseUrl || "(unset)",
      snapshotFormat: "CARE_EMERGENCY_RECONCILE_MARK",
      snapshotVersion: null,
      serviceCount: null,
      doctorCount: null,
      patientCount: count,
      staffCount: null,
      success: false,
      errorMessage: error,
    }).catch(() => undefined);
    return { attempted: false, ok: false, count, skipped: "not_configured", error };
  }
  try {
    const res = await fetch(`${baseUrl}/api/internal/mark-reconciled`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Emergency-Fetch-Token": token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ items: opts.uuids }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const error = `Emergency device rejected mark-reconciled (HTTP ${res.status})`;
      await recordPushLog({
        initiatedBy: "EVENT",
        userName: "system",
        userId: null,
        targetUrl: baseUrl,
        snapshotFormat: "CARE_EMERGENCY_RECONCILE_MARK",
        snapshotVersion: null,
        serviceCount: null,
        doctorCount: null,
        patientCount: count,
        staffCount: null,
        success: false,
        errorMessage: error,
      }).catch(() => undefined);
      return { attempted: true, ok: false, count, status: res.status, error };
    }
    return { attempted: true, ok: true, count, status: res.status };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await recordPushLog({
      initiatedBy: "EVENT",
      userName: "system",
      userId: null,
      targetUrl: baseUrl,
      snapshotFormat: "CARE_EMERGENCY_RECONCILE_MARK",
      snapshotVersion: null,
      serviceCount: null,
      doctorCount: null,
      patientCount: count,
      staffCount: null,
      success: false,
      errorMessage: error,
    }).catch(() => undefined);
    console.warn("[emergency-billing] mark-reconciled on NAS failed", err);
    return { attempted: true, ok: false, count, error };
  }
}

async function nasJsonPost<T>(
  path: string,
  body: unknown,
): Promise<{ ok: true; data: T } | { ok: false; status: number; error: string }> {
  const cfg = await getEmergencyNasConfig();
  const { baseUrl, token } = resolveNasTarget(cfg);
  if (!baseUrl || !token) {
    return { ok: false, status: 503, error: "Emergency NAS URL / fetch token is not configured" };
  }
  try {
    const res = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        ...nasHeaders(token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text().catch(() => "");
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      const err =
        data && typeof data === "object" && data !== null && "error" in data
          ? String((data as { error: unknown }).error)
          : text.slice(0, 300) || `Emergency NAS HTTP ${res.status}`;
      return { ok: false, status: res.status, error: err };
    }
    return { ok: true, data: data as T };
  } catch (err) {
    return { ok: false, status: 502, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Void a PENDING emergency bill on DS225+ (history kept as VOID — never deleted). */
export async function voidEmergencyBillOnNas(opts: {
  emergencyTransactionUuid: string;
  reason: string;
  voidedBy: string;
}): Promise<{ ok: true; alreadyVoid: boolean } | { ok: false; status: number; error: string }> {
  const result = await nasJsonPost<{ ok?: boolean; alreadyVoid?: boolean }>(
    "/api/internal/void-bill",
    {
      emergencyTransactionUuid: opts.emergencyTransactionUuid,
      reason: opts.reason,
      voidedBy: opts.voidedBy,
    },
  );
  if (!result.ok) return result;
  return { ok: true, alreadyVoid: !!result.data?.alreadyVoid };
}

/** Close the open emergency session on DS225+ (clears Daily Summary open-session alert). */
export async function endEmergencySessionOnNas(opts: {
  endedBy: string;
  reason?: string;
}): Promise<{ ok: true; sessionUuid: string } | { ok: false; status: number; error: string }> {
  const result = await nasJsonPost<{ ok?: boolean; sessionUuid?: string }>(
    "/api/internal/end-session",
    {
      endedBy: opts.endedBy,
      reason: opts.reason,
    },
  );
  if (!result.ok) return result;
  return { ok: true, sessionUuid: String(result.data?.sessionUuid || "") };
}
