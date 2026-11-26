/**
 * Resolve task-specific Report Composer model — separate from vision model.
 */
import { desc, eq } from "drizzle-orm";
import { db } from "@workspace/db";
import { clinicSettingsTable } from "@workspace/db";
import { resolveLocalAiRuntime } from "../aiPipeline/runtimeConfig";
import { normalizeOllamaBaseUrl } from "../aiPipeline/canonicalLocalAi";
import { COMPOSER_LOCAL_MAX_NUM_CTX } from "../reportComposer/composerContextBudget";

/**
 * How long the Composer may wait for the answer it asked for — declared once,
 * because three places used to write `10–120` independently: this clamp, the
 * Settings route that validates the stored row, and the Settings input that
 * offers the value. Same defect class as the two copies of the context ceiling.
 *
 * The old 120 s ceiling was chosen when the composer asked for 4,096 tokens of
 * context. It now asks for up to 16,384, and the box that made that window legal
 * also measured what it costs: **107 s** cold for 4 images plus a full-length
 * typed lumbar report (`COMPOSER_LOCAL_MAX_NUM_CTX` in
 * `reportComposer/composerContextBudget`, recorded by #1442). A 13 % margin on
 * the slowest legitimate request is not a budget — and when it is exceeded the
 * radiologist sees a timeout where there was a draft being written.
 *
 * 300 s is not chosen for its own sake: it is `AI_REQUEST_TIMEOUT_DEFAULT_SECONDS`
 * in `lib/ai-providers` — the deadline CARE already lets an interactive
 * six-image draft run to. With the ceiling here at the same figure, no lane can
 * be configured to wait longer than another lane already does, and the 900 s
 * provider ceiling stays above both.
 *
 * The DEFAULT stays 90 s: the owner's 2026-10-23 deploy-gate ruling (45 s timed
 * out on 3.1 % of cold starts and lost every contended request; 90 s covers the
 * worst measured case with ~49 % margin). Nothing in this change alters what the
 * clinic runs today — it makes the largest-window request survivable when an
 * operator asks for it, instead of silently unreachable.
 */
export const COMPOSER_TIMEOUT_SECONDS_MIN = 10;
export const COMPOSER_TIMEOUT_SECONDS_DEFAULT = 90;
export const COMPOSER_TIMEOUT_SECONDS_MAX = 300;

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
  // The owner-approved deploy-gate default, and the band an explicit
  // clinic_settings value is clamped into — both documented once, on
  // COMPOSER_TIMEOUT_SECONDS_* above.
  let timeoutSeconds = COMPOSER_TIMEOUT_SECONDS_DEFAULT;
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
      timeoutSeconds = Math.max(
        COMPOSER_TIMEOUT_SECONDS_MIN,
        Math.min(COMPOSER_TIMEOUT_SECONDS_MAX, Number(row.ollamaComposerTimeoutSeconds ?? COMPOSER_TIMEOUT_SECONDS_DEFAULT)),
      );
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
