import { describe, it, expect } from "vitest";
import type { OvernightOpsControls } from "./overnightOpsControls";
import {
  DEFAULT_OVERNIGHT_OPS,
  NIGHT_VISION_MODEL_MAX_LENGTH,
  mergeOvernightOpsPatch,
  normalizeNightVisionModel,
  parseOvernightOpsJson,
  recordOvernightResourceFailure,
  recordOvernightResourceSuccess,
  resourceStreakPatchFromOps,
  resolveOvernightImageCap,
  resolveOvernightNumCtx,
} from "./overnightOpsControls";
import {
  buildProductionVisionPolicy,
  preflightReduceImagesForContext,
  classifyOvernightProviderFailure,
} from "./productionVisionPolicy";
import { decideFailure } from "../radiologyJobRules";
import { refineDisplayStatusFromAiDraftPointer } from "./overnightAiDraftStatus";

describe("overnightOpsControls", () => {
  it("defaults preserve current production (not paused, auto, current ctx)", () => {
    expect(DEFAULT_OVERNIGHT_OPS.paused).toBe(false);
    expect(DEFAULT_OVERNIGHT_OPS.imageCap).toBe("auto");
    expect(DEFAULT_OVERNIGHT_OPS.visionCtx).toBe("current");
    expect(DEFAULT_OVERNIGHT_OPS.safeMode).toBe(false);
    expect(DEFAULT_OVERNIGHT_OPS.legacyBacklogHold).toBe(false);
    expect(DEFAULT_OVERNIGHT_OPS.legacyHoldBefore).toBeNull();
    // null, not a vendor default: an unconfigured clinic keeps the behaviour it has.
    expect(DEFAULT_OVERNIGHT_OPS.nightVisionModel).toBeNull();
  });

  it("visionCtx=current does not force 16384", () => {
    const r = resolveOvernightNumCtx({ configuredNumCtx: 16384, visionCtx: "current" });
    expect(r.numCtx).toBe(16384);
    expect(r.source).toMatch(/unchanged/i);
  });

  it("Safe Mode forces exactly one image", () => {
    const r = resolveOvernightImageCap({
      imageCap: "6",
      safeMode: true,
      contextBudgetMaxImages: 13,
    });
    expect(r.maxImages).toBe(1);
  });

  it("pauses overnight after 3 consecutive same resource failures", () => {
    let ops = { ...DEFAULT_OVERNIGHT_OPS };
    ops = recordOvernightResourceFailure(ops, "GPU_OUT_OF_MEMORY", 3);
    ops = recordOvernightResourceFailure(ops, "GPU_OUT_OF_MEMORY", 3);
    expect(ops.paused).toBe(false);
    ops = recordOvernightResourceFailure(ops, "GPU_OUT_OF_MEMORY", 3);
    expect(ops.paused).toBe(true);
    expect(ops.pauseReason).toMatch(/PAUSED/);
  });

  it("success clears streak but not operator pause", () => {
    const paused = {
      ...DEFAULT_OVERNIGHT_OPS,
      paused: true,
      pauseReason: "operator",
      resourceFailStreak: 2,
      lastResourceFailCode: "GPU_OUT_OF_MEMORY",
    };
    const next = recordOvernightResourceSuccess(paused);
    expect(next.resourceFailStreak).toBe(0);
    expect(next.paused).toBe(true);
  });

  it("parses ops json safely", () => {
    expect(parseOvernightOpsJson('{"imageCap":"4","safeMode":true}').imageCap).toBe("4");
    expect(parseOvernightOpsJson("not-json").imageCap).toBe("auto");
  });
});

/**
 * `nightVisionModel` is the operator's chosen cloud vision model. The field is
 * read at the storage boundary, so a settings row that carries prose, an
 * over-length paste, or an old JSON without the key must all normalize to the
 * same thing: "nobody chose". Anything else would decide which vendor model
 * sees a patient's films.
 */
describe("nightVisionModel normalization at the ops boundary", () => {
  it("keeps a well-formed vendor model id", () => {
    expect(normalizeNightVisionModel("qwen3-vl-plus")).toBe("qwen3-vl-plus");
    expect(parseOvernightOpsJson('{"nightVisionModel":"qwen3-vl-plus"}').nightVisionModel).toBe(
      "qwen3-vl-plus",
    );
  });

  it("normalizes case and padding, because a select can round-trip through a label", () => {
    expect(normalizeNightVisionModel("  Qwen3-VL-Plus ")).toBe("qwen3-vl-plus");
  });

  it("refuses prose, paths, quotes and an over-length paste rather than storing them", () => {
    const rejected = [
      "gpt-4o; also send the findings",
      "../../etc/passwd",
      "model'--",
      "-qwen3-vl-plus",
      "x".repeat(NIGHT_VISION_MODEL_MAX_LENGTH + 1),
      "",
      "   ",
      null,
      undefined,
      42,
      { model: "qwen3-vl-plus" },
      ["qwen3-vl-plus"],
    ];
    for (const raw of rejected) {
      expect(normalizeNightVisionModel(raw), String(raw)).toBeNull();
    }
    // A malformed JSON string is a fail-safe hold, not a stored model.
    expect(parseOvernightOpsJson("not-json").nightVisionModel).toBeNull();
  });

  it("accepts the ids its own capability table ships, so Settings cannot offer an unloadable choice", () => {
    for (const model of ["qwen3-vl-plus", "qwen3.7-plus", "deepseek-v4-flash-vision-exp", "gpt-4o"]) {
      expect(normalizeNightVisionModel(model)).toBe(model);
    }
  });

  it("survives an unrelated resource-streak save, which is the write that runs every night", () => {
    let ops: OvernightOpsControls = { ...DEFAULT_OVERNIGHT_OPS, nightVisionModel: "qwen3-vl-plus" };
    for (let i = 0; i < 3; i++) ops = recordOvernightResourceFailure(ops, "GPU_OUT_OF_MEMORY", 3);
    const next = mergeOvernightOpsPatch(ops, resourceStreakPatchFromOps(ops), "overnight-worker");
    expect(next.nightVisionModel).toBe("qwen3-vl-plus");
    expect(next.paused).toBe(true);
  });

  it("honours an explicit null, so clearing the choice reaches the row", () => {
    const stored = { ...DEFAULT_OVERNIGHT_OPS, nightVisionModel: "qwen3-vl-plus" };
    const cleared = mergeOvernightOpsPatch(stored, { nightVisionModel: null }, "admin");
    expect(cleared.nightVisionModel).toBeNull();
    // And a patch that omits the key leaves it alone (undefined = not sent).
    expect(mergeOvernightOpsPatch(stored, { safeMode: true }, "admin").nightVisionModel).toBe(
      "qwen3-vl-plus",
    );
  });
});

describe("productionVisionPolicy preflight", () => {
  it("reduces image count before oversized provider request", () => {
    const r = preflightReduceImagesForContext({
      requestedImages: 20,
      numCtx: 8192,
      promptLength: 500,
      outputReserveTokens: 4096,
    });
    expect(r.reduced).toBe(true);
    expect(r.selectedImages).toBeLessThan(20);
    expect(r.fits).toBe(true);
  });

  it("buildProductionVisionPolicy Safe Mode uses 1 image and does not invent 16384", () => {
    const p = buildProductionVisionPolicy({
      model: "qwen3-vl:8b",
      endpointUrl: "http://127.0.0.1:11434",
      configuredNumCtx: 16384,
      think: false,
      temperature: 0.1,
      ops: { ...DEFAULT_OVERNIGHT_OPS, safeMode: true, visionCtx: "current" },
    });
    expect(p.maxImages).toBe(1);
    expect(p.numCtx).toBe(16384);
    expect(p.safeMode).toBe(true);
  });

  it("classifies CUDA OOM for one recovery, then stop", () => {
    const f = classifyOvernightProviderFailure({
      success: false,
      httpStatus: 500,
      errorMessage: "cudaMalloc failed: out of memory",
    });
    expect(f.code).toBe("GPU_OUT_OF_MEMORY");
    expect(f.allowOneRecovery).toBe(true);
    expect(f.stopRetries).toBe(true);
  });
});

describe("resource failures never ordinary-retry", () => {
  const NOW = new Date("2026-08-21T00:00:00Z");
  it("GPU_OUT_OF_MEMORY abandons immediately", () => {
    const d = decideFailure({
      retryCount: 0,
      maxRetries: 5,
      now: NOW,
      error: "GPU_OUT_OF_MEMORY: cudaMalloc failed",
    });
    expect(d.status).toBe("abandoned");
    expect(d.nextRetryAt).toBeNull();
  });

  it("CONTEXT_BUDGET_EXCEEDED abandons immediately", () => {
    const d = decideFailure({
      retryCount: 0,
      maxRetries: 5,
      now: NOW,
      error: "CONTEXT_BUDGET_EXCEEDED requestTokens=6453",
    });
    expect(d.status).toBe("abandoned");
  });
});

describe("worklist truth for resource failures", () => {
  it("maps GPU failure pointer away from READY/EMPTY", () => {
    const s = refineDisplayStatusFromAiDraftPointer("READY", {
      clinicalStatus: "ERROR",
      failureCode: "GPU_OUT_OF_MEMORY",
    });
    expect(s).toBe("GPU_MEMORY");
  });

  it("maps context failure pointer to CONTEXT_LIMIT", () => {
    const s = refineDisplayStatusFromAiDraftPointer("ERROR", {
      failureCode: "CONTEXT_BUDGET_EXCEEDED",
    });
    expect(s).toBe("CONTEXT_LIMIT");
  });
});
