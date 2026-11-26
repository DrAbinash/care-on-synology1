/**
 * Permanent resource / provider failure semantics for radiology AI.
 * CUDA OOM must never collapse into EMPTY / READY / generic HTTP.
 */

export const RESOURCE_FAILURE_CODES = [
  "CONTEXT_BUDGET_EXCEEDED",
  "GPU_OUT_OF_MEMORY",
  "PROVIDER_TIMEOUT",
  "PROVIDER_HTTP_ERROR",
  "PARSE_FAILED",
  "OUTPUT_BUDGET_EXHAUSTED",
  "EMPTY_MODEL_OUTPUT",
  "QUARANTINED",
] as const;

export type ResourceFailureCode = (typeof RESOURCE_FAILURE_CODES)[number];

export interface GpuifiedResourceFailure {
  code: ResourceFailureCode | "OK" | "UNKNOWN";
  httpStatus: number | null;
  detail: string;
  /** True when the runner may be wedged / VRAM fragmented — larger probes should stop. */
  stopLargerProbes: boolean;
}

const CUDA_OOM_RE =
  /cudaMalloc|out of memory|CUDA error|failed to allocate CUDA|ggml_cuda|gpu.?oom|VRAM/i;

/**
 * HTTP 200 with empty `message.content` but eval_count at num_predict — common on
 * qwen3-vl when chain-of-thought consumed the output budget (even with think:false).
 */
export function detectOutputBudgetExhausted(opts: {
  responseLength?: number | null;
  thinkingLength?: number | null;
  evalCount?: number | null;
  numPredict?: number | null;
  finishReason?: string | null;
}): boolean {
  const responseLength = opts.responseLength ?? 0;
  if (responseLength > 0) return false;

  const finish = (opts.finishReason ?? "").trim().toLowerCase();
  if (finish === "length") return true;

  const evalCount = opts.evalCount;
  const numPredict = opts.numPredict;
  if (
    numPredict != null &&
    numPredict > 0 &&
    evalCount != null &&
    evalCount >= numPredict
  ) {
    return true;
  }

  const thinkingLength = opts.thinkingLength ?? 0;
  if (
    thinkingLength > 0 &&
    numPredict != null &&
    numPredict > 0 &&
    evalCount != null &&
    evalCount >= numPredict - 1
  ) {
    return true;
  }

  return false;
}

/**
 * HTTP 200, no content, `done_reason: "length"` — and the answer budget was NOT the limit:
 * the films filled the window, so generation stopped at `num_ctx` having used only a few
 * hundred of the 4,096 tokens it asked for.
 *
 * This is what the clinic's overnight lane actually does. Its own records hold 709 drafts
 * labelled "budget exhausted", and 692 of them used less than the budget they asked for:
 * a median `eval` of 396 against `num_predict=4096`, 683 of them at 13 images in a
 * `num_ctx=16384` window (that group spans `eval` 86–901). The 17 rows that did spend the
 * budget carry 10,606–19,900 characters of thinking. Stopping that far short while
 * `done_reason` still says "length" means the other limit closed first — the window. The two
 * shapes need opposite fixes: one wants a bigger answer ceiling, the other fewer images or a
 * bigger window, so they must not share a name, and the shared name is why every attempt so
 * far raised the ceiling.
 *
 * `prompt_eval_count` is the only counter that tells them apart, so without it the older
 * reading is kept rather than guessed at.
 */
export function detectContextEdgeTruncation(opts: {
  responseLength?: number | null;
  evalCount?: number | null;
  numPredict?: number | null;
  promptEvalCount?: number | null;
  numCtx?: number | null;
  finishReason?: string | null;
}): boolean {
  if ((opts.responseLength ?? 0) > 0) return false;
  if ((opts.finishReason ?? "").trim().toLowerCase() !== "length") return false;

  const { evalCount, promptEvalCount, numCtx, numPredict } = opts;
  if (evalCount == null || promptEvalCount == null || numCtx == null) return false;

  // The budget ran out first: that is the other shape, and it keeps its own name.
  if (numPredict != null && numPredict > 0 && evalCount >= numPredict) return false;

  return promptEvalCount + evalCount >= numCtx;
}

/** Parse Ollama / CUDA OOM from HTTP body or thrown message (PHI-safe slice). */
export function parseGpuOutOfMemory(errorMessage: string | null | undefined): {
  code: "GPU_OUT_OF_MEMORY";
  rawMessage: string;
} | null {
  const raw = (errorMessage ?? "").slice(0, 500);
  if (!raw || !CUDA_OOM_RE.test(raw)) return null;
  return { code: "GPU_OUT_OF_MEMORY", rawMessage: raw.slice(0, 400) };
}

/**
 * Classify a provider/probe outcome into stable failure codes.
 * Prefer specific codes over HTTP_* / EMPTY.
 */
export function classifyResourceFailure(opts: {
  success: boolean;
  httpStatus?: number | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  responseLength?: number | null;
  parserSuccess?: boolean | null;
  quarantined?: boolean | null;
  thinkingLength?: number | null;
  evalCount?: number | null;
  numPredict?: number | null;
  finishReason?: string | null;
  /**
   * Ollama's input-side token counter, and the window the request was given. Together they
   * are the only way to tell "the answer budget ran out" from "the window ran out before the
   * answer could start" — both arrive as HTTP 200, no content, `done_reason: "length"`.
   */
  promptEvalCount?: number | null;
  numCtx?: number | null;
}): GpuifiedResourceFailure {
  const msg = opts.errorMessage ?? "";
  const codeHint = opts.errorCode ?? "";

  if (opts.quarantined) {
    return {
      code: "QUARANTINED",
      httpStatus: opts.httpStatus ?? null,
      detail: "findings quarantined by trust gauntlet",
      stopLargerProbes: false,
    };
  }

  if (
    codeHint === "CONTEXT_BUDGET_EXCEEDED" ||
    /CONTEXT_BUDGET_EXCEEDED|exceed_context_size_error|exceeds the available context size/i.test(
      `${codeHint} ${msg}`,
    )
  ) {
    return {
      code: "CONTEXT_BUDGET_EXCEEDED",
      httpStatus: opts.httpStatus ?? 400,
      detail: msg.slice(0, 300) || "request exceeds available context",
      stopLargerProbes: false,
    };
  }

  if (codeHint === "GPU_OUT_OF_MEMORY" || parseGpuOutOfMemory(msg) || parseGpuOutOfMemory(codeHint)) {
    return {
      code: "GPU_OUT_OF_MEMORY",
      httpStatus: opts.httpStatus ?? 500,
      detail: (parseGpuOutOfMemory(msg)?.rawMessage ?? msg).slice(0, 300) || "CUDA / GPU out of memory",
      stopLargerProbes: true,
    };
  }

  if (
    codeHint === "TIMEOUT_OR_ABORT" ||
    codeHint === "PROVIDER_TIMEOUT" ||
    /aborted|timed out|TimeoutError/i.test(msg)
  ) {
    return {
      code: "PROVIDER_TIMEOUT",
      httpStatus: opts.httpStatus ?? null,
      detail: msg.slice(0, 300) || "provider timeout",
      stopLargerProbes: false,
    };
  }

  if (
    opts.success &&
    detectContextEdgeTruncation({
      responseLength: opts.responseLength,
      evalCount: opts.evalCount,
      numPredict: opts.numPredict,
      promptEvalCount: opts.promptEvalCount,
      numCtx: opts.numCtx,
      finishReason: opts.finishReason,
    })
  ) {
    // CONTEXT_BUDGET_EXCEEDED rather than a new code: the HTTP-400 arm already means
    // "this request does not fit the window", which is exactly what just happened, and the
    // code already has an operator sentence, already stops retries, and is already what the
    // pipeline's halve-the-images recovery keys off.
    return {
      code: "CONTEXT_BUDGET_EXCEEDED",
      httpStatus: opts.httpStatus ?? 200,
      detail:
        `context window full before the answer could be written (prompt_eval=${opts.promptEvalCount} ` +
        `eval=${opts.evalCount} num_ctx=${opts.numCtx} num_predict=${opts.numPredict ?? "—"} ` +
        `thinkingLen=${opts.thinkingLength ?? 0})`,
      stopLargerProbes: false,
    };
  }

  if (
    codeHint === "OUTPUT_BUDGET_EXHAUSTED" ||
    (opts.success &&
      detectOutputBudgetExhausted({
        responseLength: opts.responseLength,
        thinkingLength: opts.thinkingLength,
        evalCount: opts.evalCount,
        numPredict: opts.numPredict,
        finishReason: opts.finishReason,
      }))
  ) {
    const evalCount = opts.evalCount ?? "—";
    const numPredict = opts.numPredict ?? "—";
    const thinkingLength = opts.thinkingLength ?? 0;
    return {
      code: "OUTPUT_BUDGET_EXHAUSTED",
      httpStatus: opts.httpStatus ?? 200,
      detail:
        `num_predict budget exhausted with empty content (eval=${evalCount} num_predict=${numPredict} thinkingLen=${thinkingLength}` +
        `${opts.promptEvalCount != null ? ` prompt_eval=${opts.promptEvalCount}` : ""}` +
        `${opts.numCtx != null ? ` num_ctx=${opts.numCtx}` : ""})`,
      stopLargerProbes: false,
    };
  }

  if (opts.success && (opts.responseLength ?? 0) === 0) {
    return {
      code: "EMPTY_MODEL_OUTPUT",
      httpStatus: opts.httpStatus ?? 200,
      detail: "provider returned HTTP success with empty model text",
      stopLargerProbes: false,
    };
  }

  if (opts.success && opts.parserSuccess === false) {
    return {
      code: "PARSE_FAILED",
      httpStatus: opts.httpStatus ?? 200,
      detail: "model output could not be parsed into usable draft sections",
      stopLargerProbes: false,
    };
  }

  if (opts.success) {
    return {
      code: "OK",
      httpStatus: opts.httpStatus ?? 200,
      detail: "ok",
      stopLargerProbes: false,
    };
  }

  if (opts.httpStatus != null && opts.httpStatus >= 400) {
    return {
      code: "PROVIDER_HTTP_ERROR",
      httpStatus: opts.httpStatus,
      detail: msg.slice(0, 300) || `HTTP ${opts.httpStatus}`,
      stopLargerProbes: false,
    };
  }

  if (/HTTP_\d+/.test(codeHint)) {
    return {
      code: "PROVIDER_HTTP_ERROR",
      httpStatus: opts.httpStatus ?? null,
      detail: msg.slice(0, 300) || codeHint,
      stopLargerProbes: false,
    };
  }

  return {
    code: "UNKNOWN",
    httpStatus: opts.httpStatus ?? null,
    detail: msg.slice(0, 300) || codeHint || "unknown provider failure",
    stopLargerProbes: false,
  };
}
