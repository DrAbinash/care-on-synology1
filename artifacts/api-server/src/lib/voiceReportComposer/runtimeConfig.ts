/**
 * Resolve task-specific Report Composer model — separate from vision model.
 */
import { desc, eq } from "drizzle-orm";
import { db } from "@workspace/db";
import { clinicSettingsTable } from "@workspace/db";
import { resolveLocalAiRuntime } from "../aiPipeline/runtimeConfig";
import { normalizeOllamaBaseUrl } from "../aiPipeline/canonicalLocalAi";
import { COMPOSER_LOCAL_MAX_NUM_CTX } from "../reportComposer/composerContextBudget";

export type ComposerRuntime = {
  enabled: boolean;
  /**
   * Local AI as such (`ollama_enabled`), independent of whether a Report Composer
   * model has been chosen. `enabled` is BOTH, so it cannot answer the question the
   * session picker asks: "is Ollama switched off here, or simply not configured for
   * drafting yet?" A radiologist who names a local model for one draft is an
   * operator's choice, and only the first answer should refuse it.
   */
  localAiEnabled: boolean;
  endpoint: string;
  endpointSource: string;
  model: string;
  fallbackModel: string | null;
  numCtx: number;
  temperature: number;
  timeoutMs: number;
  localOnly: boolean;
  visionModel: string;
};

let cache: { value: ComposerRuntime; expiresAt: number } | null = null;

export function invalidateComposerRuntimeCache(): void {
  cache = null;
}

export async function resolveComposerRuntime(force = false): Promise<ComposerRuntime> {
  const now = Date.now();
  if (!force && cache && cache.expiresAt > now) return cache.value;

  const localRuntime = await resolveLocalAiRuntime(force);
  let composerModel: string | null = null;
  let fallbackModel: string | null = null;
  let numCtx = 4096;
  let temperature = 0.1;
  // Approved deploy-gate default (owner 2026-10-23): 45 s measured a 3.1 %
  // cold-start timeout rate and loses every contended request (60.4 s worst);
  // 90 s covers the worst measured case with ~49 % margin. An explicit
  // clinic_settings value still wins (clamp 10–120).
  let timeoutSeconds = 90;
  let localOnly = false;

  try {
    const [row] = await db
      .select({
        ollamaComposerModel: clinicSettingsTable.ollamaComposerModel,
        ollamaComposerFallbackModel: clinicSettingsTable.ollamaComposerFallbackModel,
        ollamaComposerNumCtx: clinicSettingsTable.ollamaComposerNumCtx,
        ollamaComposerTemperature: clinicSettingsTable.ollamaComposerTemperature,
        ollamaComposerTimeoutSeconds: clinicSettingsTable.ollamaComposerTimeoutSeconds,
        ollamaLocalOnly: clinicSettingsTable.ollamaLocalOnly,
      })
      .from(clinicSettingsTable)
      .orderBy(desc(clinicSettingsTable.id))
      .limit(1);

    if (row) {
      composerModel = row.ollamaComposerModel?.trim() || null;
      fallbackModel = row.ollamaComposerFallbackModel?.trim() || null;
      // The ceiling is the Composer's own, and it is the number the context
      // planners promise in their refusal text: an admin raising
      // `ollama_composer_num_ctx` must be able to reach exactly the window CARE
      // says it will use, and no further.
      numCtx = Math.max(2048, Math.min(COMPOSER_LOCAL_MAX_NUM_CTX, Number(row.ollamaComposerNumCtx ?? 4096)));
      temperature = Math.max(0, Math.min(1, Number(row.ollamaComposerTemperature ?? 0.1)));
      timeoutSeconds = Math.max(10, Math.min(120, Number(row.ollamaComposerTimeoutSeconds ?? 90)));
      localOnly = row.ollamaLocalOnly ?? false;
    }
  } catch {
    // tests / early boot
  }

  const value: ComposerRuntime = {
    enabled: localRuntime.ollamaEnabled && !!composerModel,
    localAiEnabled: localRuntime.ollamaEnabled,
    endpoint: normalizeOllamaBaseUrl(localRuntime.ollamaBaseUrl),
    endpointSource: localRuntime.ollamaUrlSource,
    model: composerModel ?? "",
    fallbackModel,
    numCtx,
    temperature,
    timeoutMs: timeoutSeconds * 1000,
    localOnly,
    visionModel: localRuntime.localChatVisionModel,
  };

  cache = { value, expiresAt: now + 5000 };
  return value;
}
