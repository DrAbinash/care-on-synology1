// ============================================================================
// Electronic Film integration settings — persisted in pacs_settings (category
// electronic_film) so operators can toggle rollout without redeploying.
// ============================================================================
import { and, eq } from "drizzle-orm";
import { db, pacsSettingsTable } from "@workspace/db";

const CATEGORY = "electronic_film";

export interface ElectronicFilmSettings {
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
}

const DEFAULTS: ElectronicFilmSettings = {
  integrationEnabled: true,
  autoImport: true,
  autoSendHope: false,
  importEnabledAt: null,
  pollIntervalSeconds: 120,
  bridgeUrl: "",
  bridgeSecretConfigured: false,
  orthancImportEnabled: true,
  orthancLookbackDays: 3,
  orthancPageMaxSidePx: 1600,
};

async function readSetting(key: string): Promise<string | null> {
  const [row] = await db
    .select({ value: pacsSettingsTable.value })
    .from(pacsSettingsTable)
    .where(and(eq(pacsSettingsTable.key, key), eq(pacsSettingsTable.category, CATEGORY)))
    .limit(1);
  return row?.value ?? null;
}

async function writeSetting(key: string, value: string, isSecret = false): Promise<void> {
  const [existing] = await db
    .select({ id: pacsSettingsTable.id })
    .from(pacsSettingsTable)
    .where(and(eq(pacsSettingsTable.key, key), eq(pacsSettingsTable.category, CATEGORY)))
    .limit(1);
  if (existing) {
    await db.update(pacsSettingsTable).set({ value, updatedAt: new Date() }).where(eq(pacsSettingsTable.id, existing.id));
  } else {
    await db.insert(pacsSettingsTable).values({ key, value, category: CATEGORY, isSecret });
  }
}

export async function getElectronicFilmSettings(): Promise<ElectronicFilmSettings> {
  const rows = await db
    .select({ key: pacsSettingsTable.key, value: pacsSettingsTable.value, isSecret: pacsSettingsTable.isSecret })
    .from(pacsSettingsTable)
    .where(eq(pacsSettingsTable.category, CATEGORY));
  const map = new Map(rows.map((r) => [r.key, r]));

  const envUrl = (process.env.PRINT_BRIDGE_URL || "").replace(/\/+$/, "");
  const envSecret = process.env.PRINT_BRIDGE_SECRET || "";

  // An absent key takes the default; a key that exists takes what it says. The
  // previous reading OR-ed every value against DEFAULTS, which are all true for
  // the two switches, so `auto_import=false` was indistinguishable from unset and
  // the operator's toggles could not turn the poller off.
  const boolOf = (key: string, fallback: boolean): boolean => {
    const raw = map.get(key)?.value;
    if (raw === undefined || raw === "") return fallback;
    return raw === "true" || raw === "1";
  };
  const numOf = (key: string, fallback: number, min: number, max: number): number => {
    const n = Number(map.get(key)?.value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.floor(n)));
  };

  return {
    integrationEnabled: boolOf("integration_enabled", DEFAULTS.integrationEnabled),
    autoImport: boolOf("auto_import", DEFAULTS.autoImport),
    autoSendHope: boolOf("auto_send_hope", DEFAULTS.autoSendHope),
    importEnabledAt: map.get("import_enabled_at")?.value ?? DEFAULTS.importEnabledAt,
    pollIntervalSeconds: numOf("poll_interval_seconds", DEFAULTS.pollIntervalSeconds, 30, 3600),
    bridgeUrl: map.get("bridge_url")?.value || envUrl,
    bridgeSecretConfigured: !!(map.get("bridge_secret")?.value || envSecret),
    orthancImportEnabled: boolOf("orthanc_import_enabled", DEFAULTS.orthancImportEnabled),
    orthancLookbackDays: numOf("orthanc_lookback_days", DEFAULTS.orthancLookbackDays, 0, 14),
    orthancPageMaxSidePx: numOf("orthanc_page_max_side_px", DEFAULTS.orthancPageMaxSidePx, 512, 4096),
  };
}

export async function updateElectronicFilmSettings(
  patch: Partial<Pick<ElectronicFilmSettings, "integrationEnabled" | "autoImport" | "autoSendHope" | "importEnabledAt" | "pollIntervalSeconds" | "bridgeUrl" | "orthancImportEnabled" | "orthancLookbackDays" | "orthancPageMaxSidePx">>,
  bridgeSecret?: string,
): Promise<ElectronicFilmSettings> {
  if (patch.integrationEnabled !== undefined) await writeSetting("integration_enabled", patch.integrationEnabled ? "true" : "false");
  if (patch.autoImport !== undefined) await writeSetting("auto_import", patch.autoImport ? "true" : "false");
  if (patch.autoSendHope !== undefined) await writeSetting("auto_send_hope", patch.autoSendHope ? "true" : "false");
  if (patch.importEnabledAt !== undefined) await writeSetting("import_enabled_at", patch.importEnabledAt ?? "");
  if (patch.pollIntervalSeconds !== undefined) await writeSetting("poll_interval_seconds", String(patch.pollIntervalSeconds));
  if (patch.bridgeUrl !== undefined) await writeSetting("bridge_url", patch.bridgeUrl);
  if (patch.orthancImportEnabled !== undefined) await writeSetting("orthanc_import_enabled", patch.orthancImportEnabled ? "true" : "false");
  if (patch.orthancLookbackDays !== undefined) await writeSetting("orthanc_lookback_days", String(patch.orthancLookbackDays));
  if (patch.orthancPageMaxSidePx !== undefined) await writeSetting("orthanc_page_max_side_px", String(patch.orthancPageMaxSidePx));
  if (bridgeSecret) await writeSetting("bridge_secret", bridgeSecret, true);
  return getElectronicFilmSettings();
}

export async function resolveBridgeCredentials(): Promise<{ url: string; secret: string } | null> {
  const s = await getElectronicFilmSettings();
  const url = s.bridgeUrl || (process.env.PRINT_BRIDGE_URL || "").replace(/\/+$/, "");
  const dbSecret = await readSetting("bridge_secret");
  const secret = dbSecret || process.env.PRINT_BRIDGE_SECRET || "";
  if (!url || !secret) return null;
  return { url, secret };
}

export async function ensureImportCutover(): Promise<string> {
  const at = await readSetting("import_enabled_at");
  if (at) return at;
  const now = new Date().toISOString();
  await writeSetting("import_enabled_at", now);
  return now;
}
