/**
 * Canonical overnight / Production Auto Policy for qwen3-vl vision drafts.
 *
 * Self-test "PRODUCTION AUTO POLICY" and shadowPipeline MUST call the same
 * resolve + budget + error classification path. No second resolver.
 */
import { estimateVisionPromptTokens, maxImagesForContextBudget, visionTokensPerImageForModel } from "./contextBudget";
import {
  classifyResourceFailure,
  parseGpuOutOfMemory,
  type ResourceFailureCode,
} from "./providerResourceErrors";
import {
  DEFAULT_OVERNIGHT_OPS,
  parseOvernightOpsJson,
  resolveOvernightImageCap,
  resolveOvernightNumCtx,
  type OvernightOpsControls,
} from "./overnightOpsControls";
import { parseOllamaContextExceeded } from "./contextBudget";

export interface ProductionVisionPolicy {
  model: string;
  endpointUrl: string;
  /** Effective num_ctx for overnight / Production Auto Policy. */
  numCtx: number;
  numCtxSource: string;
  think: boolean;
  temperature: number;
  concurrency: 1;
  maxImages: number;
  imageCapReason: string;
  /** Tokens one rendered film costs THIS model — the figure the cap was priced with. */
  tokensPerImage: number;
  safeMode: boolean;
  overnightPaused: boolean;
  pauseReason: string | null;
  maxTokens: number;
  timeoutMs: number;
  /** Infra/diagnostic: short output; clinical overnight still uses structured draft. */
  ops: OvernightOpsControls;
  configuredNumCtx: number;
  reason: string;
}

export interface PreflightImageBudgetResult {
  requestedImages: number;
  selectedImages: number;
  numCtx: number;
  estimatedTokens: number;
  reduced: boolean;
  reasonForReduction: string | null;
  fits: boolean;
}

/**
 * The answer ceiling an overnight draft request sends as `num_predict`, and Safe Mode's.
 *
 * Named because the image cap has to reserve exactly this much room: the cap and the
 * request are two reads of one window, and when the cap reserved 1,024 against a 4,096
 * request it certified 13 films that left the answer a quarter of what it asked for.
 */
export const OVERNIGHT_NUM_PREDICT_TOKENS = 4096;
export const OVERNIGHT_SAFE_MODE_NUM_PREDICT_TOKENS = 1024;

/**
 * Pure preflight: shrink N until estimated tokens fit num_ctx with reserves.
 * Prefer reducing images over sending a request that will HTTP 400.
 *
 * `outputReserveTokens` is required rather than defaulted. It used to fall back to 1,024,
 * while every request this guard protects sends `num_predict=4096` — so the preflight could
 * certify a film count that left the answer a quarter of the room it had asked for, and the
 * draft came back HTTP 200 with nothing in it. A caller that has to name the reserve it is
 * guarding cannot make that mistake again, and cannot make it silently.
 *
 * `tokensPerImage` is the same lesson one level further down: this guard and
 * `buildProductionVisionPolicy` must price a film with the SAME number, and that number
 * belongs to the model, not to the lane. Left out, both readers fall back to the April
 * gemma figure and a qwen3-vl request gets certified at a count the box refuses — measured
 * 2026-11-30: 4 sheets refused at 17,359 against 16,384.
 */
export function preflightReduceImagesForContext(opts: {
  requestedImages: number;
  numCtx: number;
  promptLength?: number;
  outputReserveTokens: number;
  minImages?: number;
  tokensPerImage?: number;
}): PreflightImageBudgetResult {
  const minImages = Math.max(1, opts.minImages ?? 1);
  const requested = Math.max(0, Math.floor(opts.requestedImages));
  const outputReserve = Math.max(0, Math.floor(opts.outputReserveTokens));
  const usable = Math.max(512, opts.numCtx - outputReserve);

  let n = requested;
  let estimated = estimateVisionPromptTokens({
    imageCount: Math.max(1, n),
    promptLength: opts.promptLength,
    tokensPerImage: opts.tokensPerImage,
  });
  let reduced = false;
  let reason: string | null = null;

  while (n > minImages && estimated > usable) {
    n -= 1;
    reduced = true;
    estimated = estimateVisionPromptTokens({
      imageCount: n,
      promptLength: opts.promptLength,
      tokensPerImage: opts.tokensPerImage,
    });
  }

  if (n >= 1 && estimated > usable) {
    // Even 1 image may not fit (extreme) — still select 1 and mark unfit.
    reason = `even ${n} image(s) estTokens=${estimated} exceed usable context ${usable} (num_ctx=${opts.numCtx} − reserve ${outputReserve})`;
    return {
      requestedImages: requested,
      selectedImages: n,
      numCtx: opts.numCtx,
      estimatedTokens: estimated,
      reduced,
      reasonForReduction: reason,
      fits: false,
    };
  }

  if (reduced) {
    reason = `reduced ${requested} → ${n} so estTokens=${estimated} ≤ usable ${usable} (num_ctx=${opts.numCtx})`;
  }

  return {
    requestedImages: requested,
    selectedImages: Math.max(minImages, n),
    numCtx: opts.numCtx,
    estimatedTokens: estimated,
    reduced,
    reasonForReduction: reason,
    fits: estimated <= usable,
  };
}

/** Build policy from runtime + ops controls (pure aside from inputs). */
export function buildProductionVisionPolicy(opts: {
  model: string;
  endpointUrl: string;
  configuredNumCtx: number;
  think: boolean;
  temperature: number;
  ops?: OvernightOpsControls | null;
}): ProductionVisionPolicy {
  const ops = opts.ops ?? DEFAULT_OVERNIGHT_OPS;
  const { numCtx, source: numCtxSource } = resolveOvernightNumCtx({
    configuredNumCtx: opts.configuredNumCtx,
    visionCtx: ops.visionCtx,
  });
  // Resolved before the image cap, because the cap has to reserve the answer room this
  // same policy will ask for as num_predict. With a 1,024 reserve against a 4,096 request
  // the cap was 13 films at num_ctx=16384 for a gemma-class film (13 x 1,076 ≈ 14,000 of
  // the 16,384 window) — and the answer came back HTTP 200 with nothing in it. Reserving
  // 4,096 caps that class at 10. The per-film price is the other half of that arithmetic
  // and it is NOT model-independent: a qwen3-vl sheet costs 4,161, so the same window
  // holds 2 of them, not 10.
  const maxTokens = ops.safeMode
    ? OVERNIGHT_SAFE_MODE_NUM_PREDICT_TOKENS
    : OVERNIGHT_NUM_PREDICT_TOKENS;
  const tokensPerImage = visionTokensPerImageForModel(opts.model);
  const budget = maxImagesForContextBudget({
    numCtx,
    hardCap: 20,
    outputReserveTokens: maxTokens,
    tokensPerImage,
  });
  const cap = resolveOvernightImageCap({
    imageCap: ops.imageCap,
    safeMode: ops.safeMode,
    contextBudgetMaxImages: budget.maxImages,
  });

  return {
    model: opts.model,
    endpointUrl: opts.endpointUrl,
    numCtx,
    numCtxSource,
    think: ops.safeMode ? false : opts.think,
    temperature: opts.temperature,
    concurrency: 1,
    maxImages: cap.maxImages,
    imageCapReason: cap.reason,
    tokensPerImage,
    safeMode: ops.safeMode,
    overnightPaused: ops.paused,
    pauseReason: ops.pauseReason,
    maxTokens,
    timeoutMs: 10 * 60_000,
    ops,
    configuredNumCtx: opts.configuredNumCtx,
    reason: [
      ops.safeMode ? "Safe Mode ON" : "Safe Mode OFF",
      `num_ctx=${numCtx} (${numCtxSource})`,
      cap.reason,
      ops.paused ? `PAUSED: ${ops.pauseReason ?? "operator"}` : "not paused",
    ].join("; "),
  };
}

/**
 * Classify an overnight vision attempt.
 *
 * The diagnostics fields below are what make an HTTP 200 that produced no text
 * distinguishable from a provider that was unreachable. They were added for the
 * self-test, which passes them, and omitted here — which is why the radiology
 * draft path could never reach OUTPUT_BUDGET_EXHAUSTED even though the detector
 * for it exists and names qwen3-vl in its own comment.
 */
export function classifyOvernightProviderFailure(opts: {
  success: boolean;
  httpStatus?: number | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  responseLength?: number | null;
  thinkingLength?: number | null;
  evalCount?: number | null;
  numPredict?: number | null;
  finishReason?: string | null;
  /**
   * The input-side token counter and the window that was given, both from the same response.
   * Without them an HTTP 200 that stopped at the window edge is indistinguishable from one
   * that spent its answer budget, and the overnight lane has been recording the first as the
   * second — see `detectContextEdgeTruncation`.
   */
  promptEvalCount?: number | null;
  numCtx?: number | null;
  /** False when text arrived but no usable draft could be built from it. */
  parserSuccess?: boolean | null;
}): {
  code: ResourceFailureCode | "OK" | "UNKNOWN";
  stopRetries: boolean;
  allowOneRecovery: boolean;
  detail: string;
} {
  const gpu = parseGpuOutOfMemory(opts.errorMessage) || parseGpuOutOfMemory(opts.errorCode);
  const ctx = parseOllamaContextExceeded(opts.errorMessage ?? "");
  const classified = classifyResourceFailure({
    success: opts.success,
    httpStatus: opts.httpStatus,
    errorCode:
      opts.errorCode ??
      (gpu ? "GPU_OUT_OF_MEMORY" : ctx ? "CONTEXT_BUDGET_EXCEEDED" : null),
    errorMessage: opts.errorMessage,
    responseLength: opts.responseLength,
    parserSuccess: opts.parserSuccess,
    thinkingLength: opts.thinkingLength,
    evalCount: opts.evalCount,
    numPredict: opts.numPredict,
    finishReason: opts.finishReason,
    promptEvalCount: opts.promptEvalCount,
    numCtx: opts.numCtx,
  });

  if (classified.code === "GPU_OUT_OF_MEMORY") {
    return {
      code: "GPU_OUT_OF_MEMORY",
      stopRetries: true,
      allowOneRecovery: true,
      detail: classified.detail,
    };
  }
  if (classified.code === "CONTEXT_BUDGET_EXCEEDED") {
    return {
      code: "CONTEXT_BUDGET_EXCEEDED",
      stopRetries: true,
      allowOneRecovery: true,
      detail: classified.detail,
    };
  }
  return {
    code: classified.code,
    stopRetries: false,
    allowOneRecovery: false,
    detail: classified.detail,
  };
}

export { parseOvernightOpsJson, DEFAULT_OVERNIGHT_OPS };
