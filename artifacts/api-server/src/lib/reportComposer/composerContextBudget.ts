/**
 * Selected-image Composer context budget — a thin projection of the EXISTING
 * `lib/ai/contextBudget` estimator onto the Report Composer's vision request.
 *
 * Why this exists: the composer sent `options.num_ctx` straight from
 * `clinic_settings.ollama_composer_num_ctx` (default 4096) while CARE's own
 * measured cost is ~1076 tokens per key image. Four images therefore cost more
 * context than the default window holds, and the request either fails or is
 * silently truncated by Ollama. The overnight pipeline and the interactive
 * `/api/ai-reporting/draft` path already size their context with these helpers;
 * the composer was the one vision caller that did not.
 *
 * No new estimator lives here. `EMPIRICAL_TOKENS_PER_VISION_IMAGE`,
 * `estimateVisionPromptTokens` and `maxImagesForContextBudget` are the same
 * values the rest of CARE already trusts. Only the CEILING is this file's own,
 * and it is documented on `COMPOSER_LOCAL_MAX_NUM_CTX` below.
 *
 * Safety rules this upholds:
 *  - num_ctx is chosen PER REQUEST only. Ollama's server config and every other
 *    task's context stay untouched.
 *  - The chosen value never exceeds `COMPOSER_LOCAL_MAX_NUM_CTX`, which is also
 *    the upper bound of `resolveComposerRuntime`'s clamp and of what the Settings
 *    route will accept, so this cannot silently inflate context beyond what an
 *    admin could already configure.
 *  - It never lowers an admin's configured value.
 *  - When the request cannot fit even at the ceiling it FAILS CLEARLY instead of
 *    sending a request Ollama would truncate — truncating clinical input is the
 *    one outcome a radiology draft must never have.
 *  - TEXT_ONLY composition is not routed through this at all.
 */
import {
  EMPIRICAL_TOKENS_PER_VISION_IMAGE,
  estimateVisionPromptTokens,
  maxImagesForContextBudget,
} from "../ai/contextBudget";
import { COMPOSER_MAX_SELECTED_KEY_IMAGES } from "./types";

/** JSON draft of a full report needs room to answer, not just to read. */
export const COMPOSER_OUTPUT_RESERVE_TOKENS = 1024;

/**
 * The largest context window CARE will ask a LOCAL composer model for.
 *
 * It used to be `PREFERRED_MULTI_IMAGE_DRAFT_NUM_CTX` (8192) — a number derived
 * from one measured 6-image MRI payload that fits inside it, then reused as an
 * upper bound. That bound was the clinic's most effective draft-killer: on
 * 2026-11-26 the shipped planner refused 9 of 15 realistic report shapes before
 * Ollama was ever asked, including the ordinary one (4 key images with 6 typed
 * observations needs ~8,967 tokens and was denied by ~800). Production recorded
 * the same refusal as `composer_context_budget_exceeded`.
 *
 * 16,384 is chosen from the box, not from a guess:
 *  - Every model installed on the clinic AI PC advertises a window many times
 *    larger (`/api/show` reads 131,072 for `gemma3:12b` and `medgemma1.5:4b`,
 *    262,144 for `qwen3-vl:8b`, and the smallest row in the library is 40,960),
 *    so nothing here asks a model for more than it claims to hold.
 *  - Measured on that box with 4 images and a full-length typed lumbar report at
 *    `num_ctx` 16,384: the request answered — valid Composer JSON, 2,726 characters
 *    of Findings — in 107 s cold, and `/api/ps` reported the runner resident at
 *    7.18 GB with `ctx=16384`. VRAM was not the limit; CARE's own constant was.
 *  - It is asymmetric with the rest of CARE in the *safe* direction: cloud
 *    composition was already allowed `CLOUD_COMPOSER_MAX_CONTEXT_TOKENS` = 16,384.
 *    The clinic's own hardware had been held to half of what an outside vendor is
 *    trusted with, while the patient data stays on site.
 *
 * Small requests are not inflated by it: `num_ctx` is still `requiredTokens` when
 * that is what fits, so a one- or two-image draft asks for what it needs, not for
 * 16,384.
 */
export const COMPOSER_LOCAL_MAX_NUM_CTX = 16_384;

/**
 * Ceiling on the answer the Composer asks a cloud model for. A professionalised
 * spine report runs to ~1,200 tokens and a combined cervical+lumbar report
 * beyond that; 4,096 leaves headroom without leaving the request unbounded,
 * which is what `max_tokens` was declared for and never sent.
 */
export const COMPOSER_MAX_OUTPUT_TOKENS = 4096;

/**
 * Conservative context ceiling assumed for a cloud composer request.
 *
 * CARE does not know a vendor's real window from here, and guessing high would
 * turn an over-long report into a provider error at the far end. Every model the
 * composer can currently be pointed at (gpt-4o, qwen3.7-plus, deepseek-v4) is
 * many times above this, so the number only ever refuses an absurdly large
 * request rather than a real one.
 */
export const CLOUD_COMPOSER_MAX_CONTEXT_TOKENS = 16_384;

/** Rough text-token cost of the prompt itself (same chars/4 convention as contextBudget). */
export function composerPromptTextTokens(systemPrompt: string, userPrompt: string): number {
  return Math.ceil(((systemPrompt ?? "").length + (userPrompt ?? "").length) / 4);
}

/**
 * How much room to leave for the answer. Half the input, at least one report,
 * at most `COMPOSER_MAX_OUTPUT_TOKENS`: a request that grows grows its own
 * output allowance, so a long report is not professionalised into a truncated
 * one.
 */
export function composerOutputReserveTokens(inputTokens: number): number {
  return Math.min(
    COMPOSER_MAX_OUTPUT_TOKENS,
    Math.max(COMPOSER_OUTPUT_RESERVE_TOKENS, Math.ceil(Math.max(0, inputTokens) / 2)),
  );
}

export type ComposerTextContextPlan = {
  fits: boolean;
  /** num_ctx to send for THIS local request (Ollama only). */
  numCtx: number;
  /** max_tokens to send (both transports; the cloud ceiling on the answer). */
  maxTokens: number;
  estimatedTokens: number;
  requiredTokens: number;
  ceilingTokens: number;
  reason: string;
};

/**
 * Text-only Composer context plan — the same rule the selected-image path has
 * used since #904, applied to the requests that carry NO images.
 *
 * Why this exists: the refinement/`PROFESSIONALIZE` prompt used to solve an
 * oversized report by cutting the report (first 1,200 characters of Findings,
 * first 12 observations). Cutting clinical text the radiologist wrote is the
 * failure this file's sibling docstring already calls "the one outcome a
 * radiology draft must never have". The prompt now carries the whole report and
 * this planner answers the question the cut was pretending to solve: does it
 * actually fit? When it does not, the request FAILS with the ceiling named in
 * the message instead of sending a truncated report and calling the answer
 * successful.
 */
export function planComposerTextContext(opts: {
  systemPrompt: string;
  userPrompt: string;
  transport: "ollama" | "cloud";
  /** Ollama only: the admin-configured composer window. */
  configuredNumCtx?: number;
}): ComposerTextContextPlan {
  const estimatedTokens = composerPromptTextTokens(opts.systemPrompt, opts.userPrompt);
  const maxTokens = composerOutputReserveTokens(estimatedTokens);
  const requiredTokens = estimatedTokens + maxTokens;

  if (opts.transport === "cloud") {
    const ceiling = CLOUD_COMPOSER_MAX_CONTEXT_TOKENS;
    const fits = requiredTokens <= ceiling;
    return {
      fits,
      numCtx: requiredTokens,
      maxTokens,
      estimatedTokens,
      requiredTokens,
      ceilingTokens: ceiling,
      reason: fits
        ? `~${estimatedTokens} input tokens + ${maxTokens} reserved for the answer → ${requiredTokens} of ${ceiling}`
        : `This request needs ~${requiredTokens} tokens and the Composer's cloud ceiling is ${ceiling}. `
          + "Nothing was sent. Split the report into a Findings edit and a separate Impression edit, "
          + "or shorten the narrative the AI is being asked to preserve.",
    };
  }

  const configured = Math.max(2048, Math.floor(opts.configuredNumCtx || 0));
  const ceiling = Math.max(COMPOSER_LOCAL_MAX_NUM_CTX, configured);
  const fits = requiredTokens <= ceiling;
  return {
    fits,
    numCtx: Math.min(ceiling, Math.max(configured, requiredTokens)),
    maxTokens,
    estimatedTokens,
    requiredTokens,
    ceilingTokens: ceiling,
    reason: fits
      ? `~${estimatedTokens} input tokens + ${maxTokens} reserved for the answer → num_ctx ${Math.min(ceiling, Math.max(configured, requiredTokens))} (configured ${configured}, ceiling ${ceiling})`
      : `This report needs ~${requiredTokens} tokens but the local Composer context ceiling is ${ceiling}, `
        + "so nothing was sent — a truncated request would silently drop part of your report. "
        + "Ask for one section at a time (Findings, then Impression), or route this study to a cloud "
        + "model in AI Reporting Settings, which is not limited by the local window.",
  };
}

export type ComposerVisionContextPlan = {
  fits: boolean;
  /** num_ctx to send for THIS request. Equals configured when configured already fits. */
  numCtx: number;
  /**
   * num_predict to send with this num_ctx. The plan and the request must carry the
   * SAME number: sizing the window for one answer allowance and asking the model
   * for a larger one is how a draft comes back with `done_reason: length` and the
   * adapter refuses it as `composer_output_truncated`.
   */
  maxTokens: number;
  /** Images + prompt + the answer allowance actually being asked for. */
  requiredTokens: number;
  /** Images + prompt, without the output reserve. */
  estimatedTokens: number;
  configuredNumCtx: number;
  ceilingNumCtx: number;
  /** How many images would fit at the ceiling for this same prompt. */
  maxImagesAtCeiling: number;
  /** Radiologist-readable, surfaced through provenance.degradedReason. */
  reason: string;
};

export function planComposerVisionContext(opts: {
  imageCount: number;
  systemPrompt: string;
  userPrompt: string;
  configuredNumCtx: number;
  maxImages?: number;
}): ComposerVisionContextPlan {
  const imageCount = Math.max(0, Math.floor(opts.imageCount));
  const configured = Math.max(2048, Math.floor(opts.configuredNumCtx || 0));
  // Never lower what the clinic configured; never exceed the ceiling the
  // composer clamp already allows.
  const ceiling = Math.max(COMPOSER_LOCAL_MAX_NUM_CTX, configured);
  const hardCap = opts.maxImages ?? COMPOSER_MAX_SELECTED_KEY_IMAGES;

  const promptTextTokens = composerPromptTextTokens(opts.systemPrompt, opts.userPrompt);
  const estimatedTokens = estimateVisionPromptTokens({
    imageCount,
    promptLength: (opts.systemPrompt ?? "").length + (opts.userPrompt ?? "").length,
  });
  // The answer allowance grows with the report, exactly as the request's own
  // num_predict does, so num_ctx is never sized for a shorter answer than the
  // one being asked for. `COMPOSER_OUTPUT_RESERVE_TOKENS` stays the floor.
  const maxTokens = composerOutputReserveTokens(promptTextTokens);
  const requiredTokens = estimatedTokens + maxTokens;
  const numCtx = Math.min(ceiling, Math.max(configured, requiredTokens));
  const fits = requiredTokens <= ceiling;

  const fitAtCeiling = maxImagesForContextBudget({
    numCtx: ceiling,
    promptReserveTokens: promptTextTokens,
    outputReserveTokens: maxTokens,
    hardCap,
  });

  const reason = fits
    ? `${imageCount} image(s) ≈ ${estimatedTokens} tokens (${EMPIRICAL_TOKENS_PER_VISION_IMAGE}/image) + ${maxTokens} for the answer → num_ctx ${numCtx} (configured ${configured}, ceiling ${ceiling})`
    : `${imageCount} image(s) need ~${requiredTokens} tokens but the composer ceiling is ${ceiling}. Select fewer key images (${fitAtCeiling.maxImages} fit this report), or shorten the report text. Raising ollama_composer_num_ctx cannot help — resolveComposerRuntime clamps it to ${ceiling}.`;

  return {
    fits,
    numCtx,
    maxTokens,
    requiredTokens,
    estimatedTokens,
    configuredNumCtx: configured,
    ceilingNumCtx: ceiling,
    maxImagesAtCeiling: fitAtCeiling.maxImages,
    reason,
  };
}
