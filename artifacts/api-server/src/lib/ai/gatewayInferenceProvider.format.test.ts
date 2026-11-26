/**
 * The overnight vision lane validates its answer against the provisional-report
 * contract — which rejects anything that is not JSON — while the request itself
 * never asked Ollama for JSON. Measured 2026-11-26 on the clinic's own endpoint:
 * 7 studies, every one answered in ~28 s, every one recorded PARSE_FAILED, and
 * the study's row was spent as though it had been reported.
 *
 * So these tests are about the request body, not the prose: that the schema is
 * sent, that the ONE server that cannot take it is downgraded exactly once, and
 * that a downgrade is never attempted when the failure was about resources.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  generateAiResponse: vi.fn(),
  requestStructuredReport: vi.fn(),
  realSchema: null as Record<string, unknown> | null,
}));

const auditSpy = vi.hoisted(() => vi.fn());
vi.mock("./imageSendAudit", () => ({
  recordImageSendAudit: (record: unknown) => {
    auditSpy(record);
    return Promise.resolve({ filed: true });
  },
}));

vi.mock("@workspace/db", () => ({ db: {} }));
vi.mock("@workspace/crypto", () => ({ decryptSecret: (s: string) => s }));
vi.mock("@workspace/ai-providers", async () => {
  // The REAL schema, not a stand-in: an assertion that `format` equals a stub
  // this file wrote would pass even if production sent the old four-key hint.
  const actual = await vi.importActual<Record<string, unknown>>("@workspace/ai-providers");
  h.realSchema = actual.PROVISIONAL_REPORT_JSON_SCHEMA as Record<string, unknown>;
  return {
    generateAiResponse: (...args: unknown[]) => h.generateAiResponse(...args),
    requestStructuredReport: (...args: unknown[]) => h.requestStructuredReport(...args),
    defaultModelForProvider: () => "gpt-4o",
    PROVISIONAL_REPORT_JSON_SCHEMA: actual.PROVISIONAL_REPORT_JSON_SCHEMA,
  };
});
vi.mock("./overnightVisionConfig", () => ({
  getOvernightVisionInferenceOptions: async () => ({
    model: "gemma3:12b",
    endpointUrl: "http://10.0.0.9:11434",
    numCtx: 16384,
    think: false,
    temperature: 0.1,
    policy: {
      safeMode: false,
      maxTokens: 4096,
      timeoutMs: 600_000,
      maxImages: 13,
      imageCapReason: "test cap",
      numCtxSource: "env",
    },
  }),
}));
vi.mock("./clinicalConfigService", () => ({
  getOvernightOpsControls: async () => ({
    nightVisionProvider: "local",
    deepseekCloudVisionAllowed: false,
  }),
}));

const { gatewayInferenceProvider } = await import("./gatewayInferenceProvider");

const input = {
  studyInstanceUid: "1.2.840.10000.format",
  modality: "MR",
  imageAnchors: [{ seriesUid: "1.2.s", sopUid: "1.2.i", frameNumber: 1 }],
  images: [{ imageData: "ZmFrZQ==", seriesUid: "1.2.s", sopUid: "1.2.i", frameNumber: 1 }],
};

function ok(text: string) {
  return {
    success: true,
    text,
    error: undefined,
    diagnostics: {
      provider: "ollama", httpStatus: 200, responseLength: text.length, elapsedMs: 28_000,
      errorCode: null, errorClass: null, thinkingLength: 0, ollamaEvalCount: 200,
      finishReason: "stop", formatSent: "schema",
    },
  };
}

function refused(status: number, errorCode: string | null, message: string) {
  return {
    success: false,
    text: "",
    error: message,
    diagnostics: {
      provider: "ollama", httpStatus: status, responseLength: 0, elapsedMs: 400,
      errorCode: errorCode ?? `HTTP_${status}`, errorClass: "OllamaHttpError",
      thinkingLength: 0, ollamaEvalCount: null, finishReason: null, formatSent: "schema",
    },
  };
}

/** The options object `generateAiResponse` was handed on call `n`. */
function optionsOf(call: number) {
  return h.generateAiResponse.mock.calls[call][3] as Record<string, unknown>;
}

function gatewayDegraded(detail: string) {
  return {
    report: { studyContext: { studyInstanceUid: input.studyInstanceUid, modality: "MR", imageCount: 1 }, findings: [], measurements: [], impression: [] },
    degraded: true, provider: null, model: null, modelDigest: null, attempts: 1, detail,
  };
}

beforeEach(() => {
  h.generateAiResponse.mockReset();
  h.requestStructuredReport.mockReset();
  auditSpy.mockReset();
  h.requestStructuredReport.mockResolvedValue(gatewayDegraded("all providers failed/invalid — deterministic-only"));
});

describe("the overnight vision call carries structured-output enforcement", () => {
  it("sends the provisional-report schema on the first local request", async () => {
    h.generateAiResponse.mockResolvedValue(ok('{"findings":[],"impression":["review"]}'));
    await gatewayInferenceProvider.infer(input);

    expect(h.generateAiResponse).toHaveBeenCalledTimes(1);
    expect(h.generateAiResponse.mock.calls[0][0]).toBe("ollama");
    expect(optionsOf(0).format).toBe(h.realSchema);
    // Nothing else about the request moved: same model, same budget, same deadline.
    expect(optionsOf(0)).toMatchObject({ model: "gemma3:12b", numCtx: 16384, think: false, maxTokens: 4096 });
  });

  it("records which enforcement rode the call, so a prose answer and a rejected answer are distinguishable", async () => {
    h.generateAiResponse.mockResolvedValue(ok("The study is unremarkable."));
    const out = await gatewayInferenceProvider.infer(input);
    expect(out.provenance.detail).toContain("format=schema");
  });

  it("downgrades to bare json mode ONCE when the server refuses the schema shape", async () => {
    // Ollama before v0.5 has no structured output and answers the schema with a
    // 400. The study must still get a draft instead of failing.
    h.generateAiResponse
      .mockResolvedValueOnce(refused(400, null, "Ollama /api/chat 400: invalid format: expected \"json\" or an object"))
      .mockResolvedValueOnce(ok('{"findings":[],"impression":["review after downgrade"]}'));
    const out = await gatewayInferenceProvider.infer(input);

    expect(h.generateAiResponse).toHaveBeenCalledTimes(2);
    expect(optionsOf(1).format).toBe("json");
    expect(out.provenance.detail).toContain("schema_rejected=400");
    expect(out.provenance.detail).toContain("format=json (retry)");
  });

  it("still files exactly one image-send audit row when it retried", async () => {
    // The retry sends the SAME frames to the SAME local endpoint. Two rows would
    // read as two egresses and double the image census for one study.
    h.generateAiResponse
      .mockResolvedValueOnce(refused(400, null, "Ollama /api/chat 400: unsupported schema"))
      .mockResolvedValueOnce(ok('{"findings":[],"impression":["x"]}'));
    await gatewayInferenceProvider.infer(input);
    expect(auditSpy).toHaveBeenCalledTimes(1);
    expect(auditSpy.mock.calls[0][0]).toMatchObject({ provider: "ollama", numImages: 1 });
  });

  it("does not retry a context refusal — resending the films is what filled the window", async () => {
    h.generateAiResponse.mockResolvedValue(
      refused(400, "CONTEXT_BUDGET_EXCEEDED", "Ollama /api/chat 400: context length is 8192, request wants 15213 tokens"),
    );
    await gatewayInferenceProvider.infer(input);
    expect(h.generateAiResponse).toHaveBeenCalledTimes(1);
  });

  it("does not retry a missing model — the name is the failure, not the body", async () => {
    h.generateAiResponse.mockResolvedValue(refused(404, null, 'Ollama /api/chat 404: model "gemma3:12b" not found'));
    await gatewayInferenceProvider.infer(input);
    expect(h.generateAiResponse).toHaveBeenCalledTimes(1);
  });

  it("does not retry a GPU or transport failure", async () => {
    h.generateAiResponse.mockResolvedValueOnce(refused(500, "PROVIDER_ERROR", "CUDA error: out of memory"));
    await gatewayInferenceProvider.infer(input);
    expect(h.generateAiResponse).toHaveBeenCalledTimes(1);

    h.generateAiResponse.mockReset();
    h.generateAiResponse.mockResolvedValue({
      success: false, text: "", error: "connect ECONNREFUSED 10.0.0.9:11434",
      diagnostics: { provider: "ollama", httpStatus: null, errorCode: "ECONNREFUSED", responseLength: 0, elapsedMs: 12 },
    });
    await gatewayInferenceProvider.infer(input);
    expect(h.generateAiResponse).toHaveBeenCalledTimes(1);
  });

  it("carries the gateway's contract reason into the name the radiologist is shown", async () => {
    // PARSE_FAILED used to stop at "could not be parsed". The gateway knows which
    // rule broke, so the pointer can say whether the answer was prose or JSON that
    // violated a shape — the difference between a model problem and a schema one.
    h.generateAiResponse.mockResolvedValue(ok("The study is unremarkable, no findings."));
    h.requestStructuredReport.mockResolvedValue(
      gatewayDegraded("all providers failed/invalid — deterministic-only; last contract failure — ollama/gemma3:12b: model output is not valid JSON"),
    );
    const out = await gatewayInferenceProvider.infer(input);
    expect(out.provenance.failureCode).toBe("PARSE_FAILED");
    expect(out.provenance.failureDetail).toContain("could not be parsed");
    expect(out.provenance.failureDetail).toContain("ollama/gemma3:12b: model output is not valid JSON");
  });

  it("leaves a non-parse cause named exactly as before", async () => {
    // The scoreboard groups on these strings. A schema fix must not silently
    // rename the budget/window causes.
    h.generateAiResponse.mockResolvedValue({
      ...ok(""),
      diagnostics: { ...ok("").diagnostics, responseLength: 0, finishReason: "length", ollamaEvalCount: 4096 },
    });
    const out = await gatewayInferenceProvider.infer(input);
    expect(out.provenance.failureCode).toBe("OUTPUT_BUDGET_EXHAUSTED");
    expect(out.provenance.failureDetail).not.toContain("contract failure");
  });
});
