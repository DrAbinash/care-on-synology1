/**
 * Ollama context-budget helpers — pure, PHI-safe.
 *
 * Live caredeoghar proof (2026-04): 6 draft-shaped MRI JPEGs → ~6453 prompt
 * tokens rejected against available context 4096 when options.num_ctx was omitted.
 */
export const OLLAMA_DEFAULT_CTX_WHEN_UNSET = 4096;
/** Lowest context that fits the measured ~6453-token 6-image MRI payload with headroom. */
export const PREFERRED_MULTI_IMAGE_DRAFT_NUM_CTX = 8192;
/** Empirical tokens/image from live 6-image / 6453-token rejection (includes amortized prompt). */
export const EMPIRICAL_TOKENS_PER_VISION_IMAGE = Math.ceil(6453 / 6); // 1076

/**
 * The largest context window CARE will ask a LOCAL model for, on any lane.
 *
 * One number, one piece of evidence, because two lanes now read it: the Report
 * Composer (`composerContextBudget.COMPOSER_LOCAL_MAX_NUM_CTX` is this constant)
 * and the interactive `/api/ai-reporting/draft` path. It used to be
 * `PREFERRED_MULTI_IMAGE_DRAFT_NUM_CTX` (8192) — a figure derived from one
 * measured 6-image MRI payload that fits inside it, then reused as an upper
 * bound. That bound was the clinic's most effective draft-killer: on 2026-11-26
 * the shipped planner refused 9 of 15 realistic report shapes before Ollama was
 * ever asked, including the ordinary one (4 key images with 6 typed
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
 * Small requests are not inflated by it: a window is still chosen per request, so
 * a one- or two-image draft asks for what it needs, not for 16,384.
 */
export const LOCAL_AI_MAX_NUM_CTX = 16_384;

/**
 * Answer room added to a draft request's input cost when sizing its window.
 *
 * This is the INTERACTIVE lane's own reserve, and the overnight lane no longer reads a
 * number from here: it reserves the num_predict its request actually sends
 * (`productionVisionPolicy.OVERNIGHT_NUM_PREDICT_TOKENS`), because a fixed 1,024 there
 * certified 13 films into a window that left the answer a quarter of its budget.
 */
export const INTERACTIVE_DRAFT_OUTPUT_RESERVE_TOKENS = 1024;

export interface ContextExceededInfo {
  code: "CONTEXT_BUDGET_EXCEEDED";
  requestTokens: number | null;
  availableContext: number | null;
  rawMessage: string;
}

/** Parse Ollama exceed_context_size_error (nested JSON or plain text). */
export function parseOllamaContextExceeded(errorMessage: string | null | undefined): ContextExceededInfo | null {
  const raw = errorMessage ?? "";
  if (!raw) return null;
  const looks =
    /exceed_context_size_error|exceeds the available context size|n_prompt_tokens/i.test(raw);
  if (!looks) return null;

  let requestTokens: number | null = null;
  let availableContext: number | null = null;

  const reqMatch = raw.match(/request\s*\((\d+)\s*tokens?\)/i);
  if (reqMatch) requestTokens = Number(reqMatch[1]);
  const availMatch = raw.match(/available context size\s*\((\d+)\s*tokens?\)/i);
  if (availMatch) availableContext = Number(availMatch[1]);
  const promptTok = raw.match(/"n_prompt_tokens"\s*:\s*(\d+)/i);
  if (promptTok && requestTokens == null) requestTokens = Number(promptTok[1]);

  return {
    code: "CONTEXT_BUDGET_EXCEEDED",
    requestTokens,
    availableContext,
    rawMessage: raw.slice(0, 400),
  };
}

export function estimateVisionPromptTokens(opts: {
  imageCount: number;
  promptLength?: number;
  tokensPerImage?: number;
}): number {
  const per = opts.tokensPerImage ?? EMPIRICAL_TOKENS_PER_VISION_IMAGE;
  const textTok = Math.ceil((opts.promptLength ?? 0) / 4);
  // Empirically per-image already amortizes some prompt; add text only when large.
  return Math.max(1, opts.imageCount) * per + Math.max(0, textTok - 200);
}

/**
 * What one rendered film costs the model a request is about to be sent to.
 *
 * `EMPIRICAL_TOKENS_PER_VISION_IMAGE` is one April 2026 gemma payload, and until now it
 * was the only number every film budget used — so the budget certified a qwen3-vl request
 * that the box then refused outright. Measured on the clinic AI PC 2026-11-30, same study,
 * same rendered sheets, `num_ctx=16384`:
 *  - `gemma3:12b` 10 sheets → `prompt_eval` 4,482
 *  - `medgemma1.5:4b` 10 sheets → `prompt_eval` 4,482 — identical, because both advertise
 *    the `gemma3/clip` tower; the 4 B model is a smaller head, not a smaller eye.
 *  - `qwen3-vl:8b` 10 sheets → refused; 4 sheets → refused again, and the refusal text
 *    carried the pair 17,359 against 16,384. Its prompt was 3,660 characters ≈ 715
 *    billable text tokens on this estimator's own convention, so the sheets cost
 *    (17,359 − 715) ÷ 4 = 4,161 each — 3.9× the constant above.
 *
 * 4,161 is the conservative reading. If Ollama's 17,359 already includes the
 * `num_predict` reserve of 4,096, the true cost is 3,137 per sheet, which would fit 3
 * rather than 2 into the same window; 2 is what fits under both readings, and a draft
 * from two sheets beats the HTTP 400 the lane files today at any count.
 */
export const QWEN3_VL_TOKENS_PER_VISION_IMAGE = Math.ceil((17_359 - 715) / 4);

export function visionTokensPerImageForModel(model: string | null | undefined): number {
  const m = String(model || "").trim().toLowerCase();
  return m.startsWith("qwen3-vl") ? QWEN3_VL_TOKENS_PER_VISION_IMAGE : EMPIRICAL_TOKENS_PER_VISION_IMAGE;
}

export function contextHeadroom(opts: {
  availableContext: number;
  estimatedOrRequestTokens: number;
}): number {
  return opts.availableContext - opts.estimatedOrRequestTokens;
}

/**
 * Interactive /api/ai-reporting/draft num_ctx resolution.
 * Does NOT silently omit num_ctx (that forced Ollama's ~4096 default).
 *
 * The window is sized from the whole request — the films AND the report text the
 * radiologist has already typed, which this prompt carries — never from the image
 * count alone. It never asks for LESS than the flat
 * `PREFERRED_MULTI_IMAGE_DRAFT_NUM_CTX` this lane used before it could see the
 * prompt, so no request that already worked gets a smaller window.
 */
export function resolveInteractiveDraftNumCtx(opts: {
  configuredNumCtx: number;
  imageCount: number;
  /**
   * Character count of the prompt about to be sent. LENGTH only, never content:
   * the same convention `resolveOcrNumCtx` uses, so a budget decision cannot
   * carry patient text into a log line or an audit row.
   */
  promptLength?: number | null;
  draftNumCtxOverride?: number | null;
}): {
  requestedNumCtx: number;
  configuredNumCtx: number;
  estimatedInputTokens: number;
  requiredTokens: number;
  reason: string;
} {
  const configured = Math.max(2048, Math.floor(opts.configuredNumCtx || OLLAMA_DEFAULT_CTX_WHEN_UNSET));
  const promptLength = Math.max(0, Math.floor(opts.promptLength ?? 0));
  const estimatedInputTokens = estimateVisionPromptTokens({ imageCount: opts.imageCount, promptLength });
  const requiredTokens = estimatedInputTokens + INTERACTIVE_DRAFT_OUTPUT_RESERVE_TOKENS;
  const ceiling = Math.max(LOCAL_AI_MAX_NUM_CTX, configured);

  if (opts.draftNumCtxOverride != null && Number.isFinite(opts.draftNumCtxOverride)) {
    const v = Math.max(2048, Math.floor(opts.draftNumCtxOverride));
    return {
      requestedNumCtx: v,
      configuredNumCtx: configured,
      estimatedInputTokens,
      requiredTokens,
      reason: "OLLAMA_DRAFT_NUM_CTX override",
    };
  }

  // Exactly what this lane asked for before it could count the prompt: 8192 for a
  // multi-image study, and never more than 8192 for a single film.
  const previous =
    opts.imageCount <= 1
      ? Math.min(configured, PREFERRED_MULTI_IMAGE_DRAFT_NUM_CTX)
      : Math.max(
          PREFERRED_MULTI_IMAGE_DRAFT_NUM_CTX,
          Math.min(configured, PREFERRED_MULTI_IMAGE_DRAFT_NUM_CTX),
        );
  const requestedNumCtx = Math.min(ceiling, Math.max(previous, requiredTokens));

  const reason =
    requestedNumCtx > previous
      ? `${opts.imageCount} image(s) plus ${promptLength} characters of prompt ≈ ${estimatedInputTokens} tokens, `
        + `+${INTERACTIVE_DRAFT_OUTPUT_RESERVE_TOKENS} reserved for the answer: ${previous} would not hold this `
        + `request, so the window is ${requestedNumCtx} (ceiling ${ceiling}, configured ${configured})`
      : `${opts.imageCount} image(s) plus ${promptLength} characters ≈ ${estimatedInputTokens} tokens, `
        + `+${INTERACTIVE_DRAFT_OUTPUT_RESERVE_TOKENS} for the answer fits the ${previous} window this lane `
        + `already asks for (configured ${configured}, ceiling ${ceiling})`;

  return { requestedNumCtx, configuredNumCtx: configured, estimatedInputTokens, requiredTokens, reason };
}

/** Cap overnight image count so estimated tokens fit num_ctx with reserves. */
export function maxImagesForContextBudget(opts: {
  numCtx: number;
  tokensPerImage?: number;
  promptReserveTokens?: number;
  outputReserveTokens?: number;
  hardCap?: number;
}): { maxImages: number; estimatedTokenBudget: number; reason: string } {
  const numCtx = Math.max(2048, opts.numCtx);
  const per = opts.tokensPerImage ?? EMPIRICAL_TOKENS_PER_VISION_IMAGE;
  const promptReserve = opts.promptReserveTokens ?? 800;
  const outputReserve = opts.outputReserveTokens ?? 1024;
  const hardCap = opts.hardCap ?? 20;
  const budget = Math.max(per, numCtx - promptReserve - outputReserve);
  const maxImages = Math.max(1, Math.min(hardCap, Math.floor(budget / per)));
  return {
    maxImages,
    estimatedTokenBudget: budget,
    reason: `num_ctx=${numCtx} − promptReserve=${promptReserve} − outputReserve=${outputReserve} → ~${budget} image tokens ÷ ${per}/img → max ${maxImages} (cap ${hardCap})`,
  };
}

export function classifyContextBudgetCheck(opts: {
  configuredNumCtx: number | null;
  requestedNumCtx: number | null;
  availableContext: number | null;
  requestTokens: number | null;
  estimatedTokens?: number | null;
}): {
  ok: boolean;
  code: "OK" | "CONTEXT_BUDGET_EXCEEDED" | "NUM_CTX_NOT_SENT" | "UNKNOWN";
  headroom: number | null;
  detail: string;
} {
  const tokens = opts.requestTokens ?? opts.estimatedTokens ?? null;
  const available =
    opts.availableContext ?? opts.requestedNumCtx ?? opts.configuredNumCtx ?? null;

  if (opts.requestedNumCtx == null && (opts.requestTokens ?? 0) > OLLAMA_DEFAULT_CTX_WHEN_UNSET) {
    return {
      ok: false,
      code: "NUM_CTX_NOT_SENT",
      headroom: null,
      detail: `options.num_ctx was not sent; Ollama likely used ~${OLLAMA_DEFAULT_CTX_WHEN_UNSET} while request needed ${opts.requestTokens} tokens`,
    };
  }

  if (tokens != null && available != null) {
    const headroom = available - tokens;
    if (headroom < 0) {
      return {
        ok: false,
        code: "CONTEXT_BUDGET_EXCEEDED",
        headroom,
        detail: `requestTokens=${tokens} availableContext=${available} headroom=${headroom}`,
      };
    }
    return {
      ok: true,
      code: "OK",
      headroom,
      detail: `configured=${opts.configuredNumCtx} requested=${opts.requestedNumCtx} tokens=${tokens} headroom=${headroom}`,
    };
  }

  return {
    ok: true,
    code: "UNKNOWN",
    headroom: null,
    detail: "insufficient token metadata",
  };
}

/**
 * Document OCR input floor, measured on the live clinic box 2026-11-25: one
 * photographed bill at `preprocessScanImage`'s own 2,400 px resize costed
 * 4,491 tokens, and Ollama rejected it before inference started because the OCR
 * lane sent no `options.num_ctx` (so `OLLAMA_DEFAULT_CTX_WHEN_UNSET` applied).
 *
 * It is deliberately NOT `EMPIRICAL_TOKENS_PER_VISION_IMAGE`: that figure comes
 * from six MRI frames amortising one prompt, and a document scan is a wall of
 * small text — one high-resolution page costs more than four times it.
 */
export const MEASURED_DOCUMENT_SCAN_INPUT_TOKENS = 4491;
/** Floor: the same 8,192 the multi-image draft path already proves on this GPU. */
export const OCR_MIN_NUM_CTX_TOKENS = PREFERRED_MULTI_IMAGE_DRAFT_NUM_CTX;
/** Ceiling: above this a statement should be chunked, not answered slower. */
export const OCR_MAX_NUM_CTX_TOKENS = 16384;
/** Chat framing + a partial answer's worth of slack, so the ceiling is never the answer's. */
const OCR_REQUEST_SLACK_TOKENS = 512;

/**
 * The context a document-OCR request needs, so the lane can send it explicitly
 * instead of inheriting Ollama's 4,096.
 *
 * Pure and PHI-safe: prompt LENGTH only, never content.
 */
export function resolveOcrNumCtx(opts: {
  promptLength: number;
  imageCount: number;
  maxOutputTokens: number;
}): { numCtx: number; estimatedRequestTokens: number; reason: string } {
  const imageTokens =
    Math.max(0, Math.floor(opts.imageCount)) * Math.max(0, MEASURED_DOCUMENT_SCAN_INPUT_TOKENS);
  // Statement text arrives inside the prompt, so it is charged separately.
  const textTokens = Math.ceil(Math.max(0, opts.promptLength) / 4);
  const outputTokens = Math.max(0, Math.floor(opts.maxOutputTokens));
  const estimatedRequestTokens = imageTokens + textTokens;
  const needed = estimatedRequestTokens + outputTokens + OCR_REQUEST_SLACK_TOKENS;
  const numCtx = Math.min(
    Math.max(OCR_MIN_NUM_CTX_TOKENS, needed),
    OCR_MAX_NUM_CTX_TOKENS,
  );
  return {
    numCtx,
    estimatedRequestTokens,
    reason:
      `images=${Math.max(0, Math.floor(opts.imageCount))}@${MEASURED_DOCUMENT_SCAN_INPUT_TOKENS} ` +
      `text=${textTokens} output=${outputTokens} slack=${OCR_REQUEST_SLACK_TOKENS} ` +
      `→ ${numCtx} (floor ${OCR_MIN_NUM_CTX_TOKENS}, ceiling ${OCR_MAX_NUM_CTX_TOKENS})`,
  };
}
