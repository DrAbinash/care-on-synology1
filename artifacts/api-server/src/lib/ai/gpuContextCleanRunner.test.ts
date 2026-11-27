import { describe, expect, it } from "vitest";
import {
  decideGpuContextProbeAction,
  formatGpuContextDiagnosticReport,
  GPU_CONTEXT_CLEAN_RUNNER_MATRIX,
  type GpuContextProbeRow,
} from "./gpuContextCleanRunner";
import { isModelAbsentFromPs, type OllamaPsSnapshot } from "./ollamaRunnerDiagnostics";

function emptyRow(partial: Partial<GpuContextProbeRow> & Pick<GpuContextProbeRow, "id" | "imageCount" | "numCtx">): GpuContextProbeRow {
  return {
    optional: false,
    skipped: false,
    skipReason: null,
    pass: true,
    httpStatus: 200,
    elapsedMs: 1000,
    estimatedRequestTokens: 1000,
    ollamaRequestTokens: 1000,
    ollamaAvailableContext: 4096,
    errorCode: null,
    gpuOutOfMemory: false,
    contextBudgetExceeded: false,
    outputBudgetExhausted: false,
    responseLength: 20,
    parserSuccess: null,
    candidateCount: null,
    usableOutput: true,
    psBefore: "ps=0 runners",
    psAfter: "ps=1 qwen",
    runnerClearedBeforeRequest: true,
    runnerDisposition: "absent",
    ...partial,
  };
}

describe("GPU_CONTEXT_CLEAN_RUNNER_MATRIX", () => {
  it("matches the minimal benchmark (4096 1/2 img, 6144 1 img)", () => {
    expect(GPU_CONTEXT_CLEAN_RUNNER_MATRIX.map((c) => `${c.imageCount}@${c.numCtx}`)).toEqual([
      "1@4096",
      "2@4096",
      "1@6144",
    ]);
    expect(GPU_CONTEXT_CLEAN_RUNNER_MATRIX.filter((c) => c.optional).length).toBe(0);
  });
});

describe("decideGpuContextProbeAction", () => {
  const cell2 = GPU_CONTEXT_CLEAN_RUNNER_MATRIX[1]!;
  const cell6144 = GPU_CONTEXT_CLEAN_RUNNER_MATRIX[2]!;

  it("stops remaining after GPU_OUT_OF_MEMORY", () => {
    const prior = [
      emptyRow({
        id: "gpu-1-4096",
        imageCount: 1,
        numCtx: 4096,
        pass: false,
        gpuOutOfMemory: true,
        errorCode: "GPU_OUT_OF_MEMORY",
      }),
    ];
    const d = decideGpuContextProbeAction({
      cell: cell2,
      prior,
      availableImageCount: 6,
      hardStop: "none",
    });
    expect(d.action).toBe("skip");
    expect(d.hardStop).toBe("gpu_out_of_memory");
  });

  it("skips larger N@same ctx after CONTEXT_BUDGET_EXCEEDED", () => {
    const prior = [
      emptyRow({
        id: "gpu-1-4096",
        imageCount: 1,
        numCtx: 4096,
        pass: false,
        contextBudgetExceeded: true,
        errorCode: "CONTEXT_BUDGET_EXCEEDED",
      }),
    ];
    const skip2 = decideGpuContextProbeAction({
      cell: cell2,
      prior,
      availableImageCount: 6,
      hardStop: "none",
    });
    expect(skip2.action).toBe("skip");
    expect(skip2.hardStop).toBe("none");
    const runHigherCtx = decideGpuContextProbeAction({
      cell: cell6144,
      prior,
      availableImageCount: 6,
      hardStop: "none",
    });
    expect(runHigherCtx.action).toBe("run");
  });

  it("stops when the residency contaminates the next cell", () => {
    const prior = [
      emptyRow({
        id: "gpu-1-4096",
        imageCount: 1,
        numCtx: 4096,
        runnerClearedBeforeRequest: false,
        runnerDisposition: "resident-other-ctx",
        pass: false,
        errorCode: "RUNNER_NOT_CLEARED",
      }),
    ];
    const d = decideGpuContextProbeAction({
      cell: cell6144,
      prior,
      availableImageCount: 6,
      hardStop: "none",
    });
    expect(d.action).toBe("skip");
    expect(d.hardStop).toBe("runner_not_cleared");
    // The old text blamed the model server for our own budget; the disposition names the
    // half that actually failed.
    expect(d.reason).toContain("resident-other-ctx");
  });

  it("carries on when the resident runner is already at the requested ctx", () => {
    // This is the case the clinic hit on every run: the model would not leave, but the
    // cache that stayed WAS the size being probed. Refusing it lost the evidence; running
    // it measures the same thing, and the row records that it was not a clean unload.
    const prior = [
      emptyRow({
        id: "gpu-1-4096",
        imageCount: 1,
        numCtx: 4096,
        runnerClearedBeforeRequest: false,
        runnerDisposition: "resident-matching-ctx",
      }),
    ];
    const sameCtx = decideGpuContextProbeAction({
      cell: cell2,
      prior,
      availableImageCount: 6,
      hardStop: "none",
    });
    expect(sameCtx.action).toBe("run");
    expect(sameCtx.hardStop).toBe("none");
    const higherCtx = decideGpuContextProbeAction({
      cell: cell6144,
      prior,
      availableImageCount: 6,
      hardStop: "none",
    });
    expect(higherCtx.action).toBe("run");
  });

  it("treats an unreadable /api/ps as contamination, not as an absence", () => {
    const prior = [
      emptyRow({
        id: "gpu-1-4096",
        imageCount: 1,
        numCtx: 4096,
        runnerClearedBeforeRequest: false,
        runnerDisposition: "ps-unreadable",
      }),
    ];
    const d = decideGpuContextProbeAction({
      cell: cell2,
      prior,
      availableImageCount: 6,
      hardStop: "none",
    });
    expect(d.action).toBe("skip");
    expect(d.hardStop).toBe("runner_not_cleared");
  });
});

describe("formatGpuContextDiagnosticReport", () => {
  it("emits a compact paste-back table without claiming production defaults changed", () => {
    const text = formatGpuContextDiagnosticReport({
      selfTestId: "abc",
      model: "qwen3-vl:8b",
      endpoint: "http://172.16.1.140:11434",
      availableImageCount: 6,
      hardStop: "none",
      rows: [
        emptyRow({ id: "gpu-1-4096", imageCount: 1, numCtx: 4096 }),
      ],
      productionDefaultsChanged: false,
    });
    expect(text).toContain("GPU/CONTEXT CLEAN-RUNNER DIAGNOSTIC");
    expect(text).toContain("productionDefaultsChanged: false");
    expect(text).toContain("gpu-1-4096 | 1 | 4096");
    expect(text).not.toMatch(/patient|accession|studyInstanceUid/i);
  });

  it("prints which residency outcome each row measured, so a probe is not read as a clean unload", () => {
    const text = formatGpuContextDiagnosticReport({
      selfTestId: "abc",
      model: "qwen3-vl:8b",
      endpoint: "http://127.0.0.1:11434",
      availableImageCount: 6,
      hardStop: "none",
      rows: [
        emptyRow({ id: "gpu-1-4096", imageCount: 1, numCtx: 4096 }),
        emptyRow({
          id: "gpu-2-4096",
          imageCount: 2,
          numCtx: 4096,
          runnerClearedBeforeRequest: false,
          runnerDisposition: "resident-matching-ctx",
        }),
        emptyRow({
          id: "gpu-1-6144",
          imageCount: 1,
          numCtx: 6144,
          skipped: true,
          skipReason: "SKIP — only 1 image(s) available (need 2)",
          runnerDisposition: null,
        }),
      ],
      productionDefaultsChanged: false,
    });
    // The header carries the column and the legend says what its values mean; a paste-back
    // that only says "PASS" cannot be reviewed for whether the runner was ever alone.
    expect(text).toContain("availCtx | err | runner | respLen");
    expect(text).toContain("resident-matching-ctx");
    expect(text).toContain("absent");
    expect(text).toContain("the KV cache is the requested size");
    expect(text).toContain("the runner's own expires_at");
  });
});

describe("isModelAbsentFromPs", () => {
  it("treats empty runners as absent", () => {
    const ps: OllamaPsSnapshot = {
      capturedAt: new Date().toISOString(),
      ok: true,
      httpStatus: 200,
      runnerCount: 0,
      runners: [],
      totalSizeVramBytes: null,
    };
    expect(isModelAbsentFromPs(ps, "qwen3-vl:8b")).toBe(true);
  });

  it("detects matching runner present", () => {
    const ps: OllamaPsSnapshot = {
      capturedAt: new Date().toISOString(),
      ok: true,
      httpStatus: 200,
      runnerCount: 1,
      runners: [
        {
          model: "qwen3-vl:8b",
          sizeBytes: 1,
          sizeVramBytes: 1,
          contextLength: 8192,
          expiresAt: null,
          done: true,
        },
      ],
      totalSizeVramBytes: 1,
    };
    expect(isModelAbsentFromPs(ps, "qwen3-vl:8b")).toBe(false);
  });
});
