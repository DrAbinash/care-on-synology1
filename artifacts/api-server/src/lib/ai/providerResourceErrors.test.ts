import { describe, expect, it } from "vitest";
import {
  classifyResourceFailure,
  detectContextEdgeTruncation,
  detectOutputBudgetExhausted,
} from "./providerResourceErrors";

describe("detectOutputBudgetExhausted", () => {
  it("detects eval=num_predict with empty content (qwen3 thinking budget)", () => {
    expect(
      detectOutputBudgetExhausted({
        responseLength: 0,
        evalCount: 48,
        numPredict: 48,
        thinkingLength: 120,
        finishReason: "stop",
      }),
    ).toBe(true);
  });

  it("detects done_reason length", () => {
    expect(
      detectOutputBudgetExhausted({
        responseLength: 0,
        evalCount: 10,
        numPredict: 256,
        finishReason: "length",
      }),
    ).toBe(true);
  });

  it("returns false when content is present", () => {
    expect(
      detectOutputBudgetExhausted({
        responseLength: 42,
        evalCount: 48,
        numPredict: 48,
      }),
    ).toBe(false);
  });
});

describe("classifyResourceFailure", () => {
  it("classifies OUTPUT_BUDGET_EXHAUSTED before EMPTY_MODEL_OUTPUT", () => {
    const r = classifyResourceFailure({
      success: true,
      httpStatus: 200,
      responseLength: 0,
      evalCount: 48,
      numPredict: 48,
      thinkingLength: 200,
      finishReason: "stop",
    });
    expect(r.code).toBe("OUTPUT_BUDGET_EXHAUSTED");
    expect(r.detail).toContain("eval=48");
  });

  it("still classifies plain empty as EMPTY_MODEL_OUTPUT", () => {
    const r = classifyResourceFailure({
      success: true,
      httpStatus: 200,
      responseLength: 0,
      evalCount: 5,
      numPredict: 256,
      thinkingLength: 0,
    });
    expect(r.code).toBe("EMPTY_MODEL_OUTPUT");
  });
});

describe("detectContextEdgeTruncation", () => {
  it("is true for the shape the clinic's overnight rows actually have", () => {
    // The recorded production shape: 692 of the 709 drafts labelled "budget exhausted"
    // stopped short of the budget they asked for, at a median `eval` of 396 tokens against
    // `num_predict=4096` — 683 of them at 13 images in a `num_ctx=16384` window, spanning
    // `eval` 86–901. Stopping a few hundred tokens into a 4,096-token answer while
    // `done_reason` still says "length" means the window closed first. `prompt_eval=16017`
    // is NOT a recorded number — nothing in the lane ever recorded it, which is the whole
    // defect; it is the smallest input counter consistent with those facts, i.e. num_ctx
    // minus the eval the run actually used.
    expect(
      detectContextEdgeTruncation({
        responseLength: 0,
        evalCount: 367,
        numPredict: 4096,
        promptEvalCount: 16_017,
        numCtx: 16_384,
        finishReason: "length",
      }),
    ).toBe(true);
  });

  it("is false when the answer budget is what ran out", () => {
    expect(
      detectContextEdgeTruncation({
        responseLength: 0,
        evalCount: 4096,
        numPredict: 4096,
        promptEvalCount: 7_300,
        numCtx: 16_384,
        finishReason: "length",
      }),
    ).toBe(false);
  });

  it("still says answer budget when the window was ALSO reached at the same time", () => {
    // The shape that makes the guard above load-bearing: 12,600 prompt tokens plus a full
    // 4,096-token answer does cross num_ctx, so `prompt_eval + eval >= num_ctx` alone would
    // call this the window. It is not — the model used every token it asked for, so the
    // budget is the limit that actually bound and raising the ceiling is the only reading
    // that would not be wrong twice.
    expect(
      detectContextEdgeTruncation({
        responseLength: 0,
        evalCount: 4096,
        numPredict: 4096,
        promptEvalCount: 12_600,
        numCtx: 16_384,
        finishReason: "length",
      }),
    ).toBe(false);
  });

  it("is false without the input counter, rather than guessing at a cause", () => {
    expect(
      detectContextEdgeTruncation({
        responseLength: 0,
        evalCount: 367,
        numPredict: 4096,
        promptEvalCount: null,
        numCtx: 16_384,
        finishReason: "length",
      }),
    ).toBe(false);
  });

  it("is false while the window still has room", () => {
    expect(
      detectContextEdgeTruncation({
        responseLength: 0,
        evalCount: 367,
        numPredict: 4096,
        promptEvalCount: 9_000,
        numCtx: 16_384,
        finishReason: "length",
      }),
    ).toBe(false);
  });

  it("is false once any content arrived", () => {
    expect(
      detectContextEdgeTruncation({
        responseLength: 40,
        evalCount: 16_000,
        numPredict: 4096,
        promptEvalCount: 16_017,
        numCtx: 16_384,
        finishReason: "length",
      }),
    ).toBe(false);
  });

  it("is false when the model stopped on its own", () => {
    expect(
      detectContextEdgeTruncation({
        responseLength: 0,
        evalCount: 367,
        numPredict: 4096,
        promptEvalCount: 16_017,
        numCtx: 16_384,
        finishReason: "stop",
      }),
    ).toBe(false);
  });
});

describe("classifyResourceFailure — window full vs answer budget spent", () => {
  it("names the window, not the answer budget, when the films left no room to answer", () => {
    const r = classifyResourceFailure({
      success: true,
      httpStatus: 200,
      responseLength: 0,
      evalCount: 367,
      numPredict: 4096,
      thinkingLength: 1555,
      finishReason: "length",
      promptEvalCount: 16_017,
      numCtx: 16_384,
    });
    expect(r.code).toBe("CONTEXT_BUDGET_EXCEEDED");
    // The detail has to carry the numbers that decided it, so the row proves its own cause.
    expect(r.detail).toContain("prompt_eval=16017");
    expect(r.detail).toContain("eval=367");
    expect(r.detail).toContain("num_ctx=16384");
    expect(r.detail).not.toContain("budget exhausted");
  });

  it("keeps the answer-budget name when the budget really was spent, and shows both counters", () => {
    const r = classifyResourceFailure({
      success: true,
      httpStatus: 200,
      responseLength: 0,
      evalCount: 4096,
      numPredict: 4096,
      thinkingLength: 19_900,
      finishReason: "length",
      promptEvalCount: 7_300,
      numCtx: 16_384,
    });
    expect(r.code).toBe("OUTPUT_BUDGET_EXHAUSTED");
    expect(r.detail).toContain("num_predict budget exhausted");
    expect(r.detail).toContain("prompt_eval=7300");
    expect(r.detail).toContain("num_ctx=16384");
  });

  it("does not re-route to the window when both limits were reached", () => {
    // The detector is consulted BEFORE the answer-budget branch, so this is the one place
    // where getting the tie-break wrong would silently rename the thinking-only drafts —
    // the 1,699 rows whose fix is a bigger ceiling or a model that does not think.
    const r = classifyResourceFailure({
      success: true,
      httpStatus: 200,
      responseLength: 0,
      evalCount: 4096,
      numPredict: 4096,
      thinkingLength: 19_900,
      finishReason: "length",
      promptEvalCount: 12_600,
      numCtx: 16_384,
    });
    expect(r.code).toBe("OUTPUT_BUDGET_EXHAUSTED");
    expect(r.detail).not.toContain("context window full");
  });

  it("does not reach for the window when the producer sent no input counter", () => {
    const r = classifyResourceFailure({
      success: true,
      httpStatus: 200,
      responseLength: 0,
      evalCount: 367,
      numPredict: 4096,
      thinkingLength: 1555,
      finishReason: "length",
    });
    expect(r.code).toBe("OUTPUT_BUDGET_EXHAUSTED");
  });
});
