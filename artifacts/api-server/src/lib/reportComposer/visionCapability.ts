/**
 * Positive vision-capability confirmation for SELECTED_IMAGES compose mode.
 * `unknown` name classification is NOT treated as vision-capable.
 */
import {
  classifyOllamaModelVisionByName,
  probeOllamaModelVision,
  probeOllamaReachable,
} from "@workspace/ai-providers";
import { getCached, invalidateCachedPrefix, setCached } from "../ttlCache";

const VISION_PROBE_TTL_MS = 60_000;
const VISION_CACHE_PREFIX = "composer:vision:";

/** Test-only: clear successful/failed vision probe cache entries. */
export function __resetVisionCapabilityCacheForTests(): void {
  invalidateCachedPrefix(VISION_CACHE_PREFIX);
}

export type VisionCapabilityResult =
  | { ok: true; model: string; source: "api_show" | "known_name" }
  | { ok: false; safeError: "vision_model_required" | "vision_capability_unverified"; detail: string };

/**
 * Confirm the exact configured model supports vision before sending images.
 * Prefer Ollama /api/show; fall back to name only for explicitly known vision models.
 */
export async function assertVisionCapableModel(opts: {
  endpoint: string;
  model: string;
}): Promise<VisionCapabilityResult> {
  const model = (opts.model || "").trim();
  if (!model) {
    return {
      ok: false,
      safeError: "vision_model_required",
      detail: "Selected-image drafting requires a configured vision-capable local model.",
    };
  }

  const cacheKey = `${VISION_CACHE_PREFIX}${opts.endpoint}:${model}`;
  const cached = getCached<VisionCapabilityResult>(cacheKey);
  if (cached) return cached;

  const nameClass = classifyOllamaModelVisionByName(model);

  // Confirm model exists locally (/api/tags).
  const reach = await probeOllamaReachable(opts.endpoint, 4000);
  if (!reach.reachable) {
    return {
      ok: false,
      safeError: "vision_capability_unverified",
      detail: reach.error?.includes("Timed out")
        ? "Vision capability probe timed out."
        : "Local Ollama is unreachable for vision capability probe.",
    };
  }
  const models = reach.models ?? [];
  const present = models.some(
    (m) => m === model || m.startsWith(`${model}:`) || model.startsWith(`${m}:`) || m.split(":")[0] === model.split(":")[0],
  );
  // Strict: exact or tag-family match against pulled models.
  const exactOrTagged = models.some((m) => {
    const a = m.toLowerCase();
    const b = model.toLowerCase();
    return a === b || a.startsWith(`${b}:`) || b.startsWith(`${a}:`);
  });
  if (models.length > 0 && !exactOrTagged && !present) {
    const result: VisionCapabilityResult = {
      ok: false,
      safeError: "vision_model_required",
      detail: `Configured model '${model}' is not present on the local Ollama instance.`,
    };
    setCached(cacheKey, result, VISION_PROBE_TTL_MS);
    return result;
  }

  const show = await probeOllamaModelVision(opts.endpoint, model, 4000);
  if (show === true) {
    const result: VisionCapabilityResult = { ok: true, model, source: "api_show" };
    setCached(cacheKey, result, VISION_PROBE_TTL_MS);
    return result;
  }
  if (show === false) {
    const result: VisionCapabilityResult = {
      ok: false,
      safeError: "vision_model_required",
      detail: "Ollama /api/show reports this model is not vision-capable.",
    };
    setCached(cacheKey, result, VISION_PROBE_TTL_MS);
    return result;
  }

  // show === null (timeout / no capabilities array): the server answered nothing,
  // so the name table decides — and only in the direction it has always decided,
  // by withholding confidence. It can rescue a family CARE knows to be vision
  // (that is what the list is for); it can never confirm one the server denies,
  // and now that the probe runs first it can no longer refuse one the server
  // confirms. Measured 2026-10-20: `/api/show` answers
  // `["completion","vision","audio","tools","thinking"]` for `gemma4:latest` while
  // `OLLAMA_TEXT_ONLY_NAME_PATTERNS` matches that name via `/^gemma(?!3)/i`, so the
  // old order refused a model the clinic's own Ollama reports as seeing.
  if (nameClass === "vision") {
    const result: VisionCapabilityResult = { ok: true, model, source: "known_name" };
    setCached(cacheKey, result, VISION_PROBE_TTL_MS);
    return result;
  }
  if (nameClass === "text-only") {
    const result: VisionCapabilityResult = {
      ok: false,
      safeError: "vision_model_required",
      detail:
        "Selected-image drafting requires a vision-capable local model, and this Ollama sent no "
        + "capability list for the configured model, so CARE fell back to its model-name table, "
        + "which knows this family as text-only.",
    };
    setCached(cacheKey, result, VISION_PROBE_TTL_MS);
    return result;
  }

  // unknown → fail closed
  return {
    ok: false,
    safeError: "vision_capability_unverified",
    detail: "Could not positively confirm vision capability for the configured model.",
  };
}

/**
 * The models this Ollama actually has that CARE recognises as able to read an
 * image, excluding `except`.
 *
 * WHY THIS EXISTS. A refusal that says "the configured model cannot see" leaves a
 * radiologist with a settings screen and no idea what to type in it. The names are
 * already fetched by the probe above, so the answer costs one cache read. It is
 * deliberately a SUGGESTION, never a selection: nothing here switches the model,
 * because a draft produced by a different model than the one the operator chose is
 * a draft attributed to the wrong thing. The classification is the name table, not
 * `/api/show` — probing every installed model would put a request per tag in front
 * of a cold Ollama for the sake of an error message — so the wording the caller
 * uses has to stay "CARE recognises", which is exactly what the table is.
 *
 * Best-effort: an unreachable server or a failed read returns an empty list, and
 * the refusal stays useful without one.
 */
export async function suggestVisionCapableLocalModels(
  endpoint: string,
  opts?: { except?: string },
): Promise<string[]> {
  try {
    const reach = await probeOllamaReachable(endpoint, 4000);
    if (!reach.reachable) return [];
    const except = (opts?.except ?? "").trim().toLowerCase();
    return [...new Set((reach.models ?? []).map((m) => String(m).trim()).filter(Boolean))]
      .filter((m) => m.toLowerCase() !== except)
      .filter((m) => classifyOllamaModelVisionByName(m) === "vision")
      .slice(0, 6);
  } catch {
    return [];
  }
}
