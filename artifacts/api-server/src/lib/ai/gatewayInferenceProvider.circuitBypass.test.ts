/**
 * The overnight lane asks Ollama once and then hands the answer it already holds to the
 * gateway purely to be validated. `requestStructuredReport` skips any chain entry whose circuit
 * breaker is open — correct for a network call, fatal for a validation-only one, because the
 * skipped answer was then recorded as PARSE_FAILED and the study was spent as if reported.
 *
 * Measured on the clinic's own database: `ai_provider_health_logs` holds four rows, all failures,
 * all from 20 Aug 2026, and the breaker reads the last five rows with no age limit. So the
 * breaker was open for 100 days and not one overnight draft was ever validated — which is why
 * 199/199 drafts came back empty and why neither the JSON contract (#1461) nor frame selection
 * (#1463) changed the yield.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  generateAiResponse: vi.fn(),
  requestStructuredReport: vi.fn(),
}));

vi.hoisted(() => {
  // Captures the deps object the provider passes to the gateway.
  (globalThis as { __capturedDeps?: unknown }).__capturedDeps = undefined;
});

vi.mock("./imageSendAudit", () => ({
  recordImageSendAudit: () => Promise.resolve({ filed: true }),
}));
vi.mock("@workspace/db", () => ({ db: {} }));
vi.mock("@workspace/crypto", () => ({ decryptSecret: (s: string) => s }));
vi.mock("@workspace/ai-providers", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  generateAiResponse: (...args: unknown[]) => h.generateAiResponse(...args),
  requestStructuredReport: (...args: unknown[]) => h.requestStructuredReport(...args),
  defaultModelForProvider: () => "qwen3.7-plus",
}));
vi.mock("./overnightVisionConfig", () => ({
  getOvernightVisionInferenceOptions: async () => ({
    model: "gemma3:12b",
    endpointUrl: "http://172.16.1.140:11434",
    numCtx: 16384,
    think: false,
    temperature: 0.2,
    policy: {
      safeMode: false,
      maxTokens: 4096,
      timeoutMs: 60_000,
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

const ANSWER = JSON.stringify({
  findings: [{ key: "f1", text: "Ventricles are normal in size." }],
  impression: ["No acute intracranial abnormality."],
});

const input = {
  studyInstanceUid: "1.2.840.10000.naming",
  modality: "MR",
  imageAnchors: [{ seriesUid: "1.2.s", sopUid: "1.2.i", frameNumber: 1 }],
  images: [{ imageData: "ZmFrZQ==", seriesUid: "1.2.s", sopUid: "1.2.i", frameNumber: 1 }],
};

type CapturedDeps = {
  circuitState?: (p: string) => Promise<string>;
  call: (a: unknown) => Promise<{ success: boolean; text: string }>;
};

function capturedDeps(): CapturedDeps {
  const deps = (globalThis as { __capturedDeps?: unknown }).__capturedDeps as CapturedDeps | undefined;
  expect(deps).toBeTruthy();
  return deps!;
}

beforeEach(() => {
  h.generateAiResponse.mockReset();
  h.requestStructuredReport.mockReset();
  (globalThis as { __capturedDeps?: unknown }).__capturedDeps = undefined;
  h.requestStructuredReport.mockImplementation(async (_req: unknown, deps: unknown) => {
    (globalThis as { __capturedDeps?: unknown }).__capturedDeps = deps;
    return {
      report: {
        studyContext: { studyInstanceUid: input.studyInstanceUid, modality: "MR", imageCount: 1 },
        findings: [{ key: "f1", text: "Ventricles are normal in size." }],
        measurements: [],
        impression: ["No acute intracranial abnormality."],
      },
      degraded: false,
      provider: "ollama",
      model: "gemma3:12b",
      modelDigest: null,
      attempts: 1,
      detail: "ok via ollama/gemma3:12b",
    };
  });
});

describe("overnight validation is not gated by the circuit breaker", () => {
  it("declares the circuit closed for its own validation call", async () => {
    h.generateAiResponse.mockResolvedValue({
      success: true,
      text: ANSWER,
      error: undefined,
      diagnostics: {
        provider: "ollama",
        model: "gemma3:12b",
        httpStatus: 200,
        responseLength: ANSWER.length,
        elapsedMs: 32_000,
        errorCode: null,
        thinkingLength: 0,
        ollamaEvalCount: 120,
        finishReason: "stop",
      },
    });

    const out = await gatewayInferenceProvider.infer(input);
    const deps = capturedDeps();

    // Without this key the gateway resolves the DB-backed breaker, which the clinic's stale
    // rows hold open, and the answer is thrown away.
    expect(typeof deps.circuitState).toBe("function");
    await expect(deps.circuitState!("ollama")).resolves.toBe("closed");

    // The draft that comes back is the model's, not a deterministic empty one.
    expect(out.provenance.failureCode).toBeNull();
    expect(out.draft.impression).toEqual(["No acute intracranial abnormality."]);
    // The instrument for the next silent skip: an answer in hand plus
    // `gateway_attempts=0` means the gateway never looked at it. Nothing in the row
    // said so for 100 days, which is why this read as a model problem.
    expect(out.provenance.detail).toContain("gateway_attempts=1");
    // The same fact as a FIELD, not only inside a sentence: the draft row's
    // attestation reads this, so "was my answer ever checked" is answerable
    // from the database instead of by parsing free text.
    expect(out.provenance.attempts).toBe(1);
  });

  it("records attempts=0 when the provider never answered, so validation was unreachable", async () => {
    h.generateAiResponse.mockResolvedValue({
      success: false,
      text: "",
      error: "connect ECONNREFUSED 172.16.1.140:11434",
      diagnostics: {
        provider: "ollama",
        httpStatus: 503,
        responseLength: 0,
        elapsedMs: 12_000,
        errorCode: "ECONNREFUSED",
      },
    });

    const out = await gatewayInferenceProvider.infer(input);

    // No answer in hand means the validation contract was never entered — and
    // the gateway must not be called just to produce that verdict.
    expect(out.provenance.attempts).toBe(0);
    expect(out.provenance.degraded).toBe(true);
    expect(h.requestStructuredReport).not.toHaveBeenCalled();
    expect((globalThis as { __capturedDeps?: unknown }).__capturedDeps).toBeUndefined();
  });

  it("reuses the answer already in hand instead of inferring again", async () => {
    h.generateAiResponse.mockResolvedValue({
      success: true,
      text: ANSWER,
      error: undefined,
      diagnostics: {
        provider: "ollama",
        httpStatus: 200,
        responseLength: ANSWER.length,
        elapsedMs: 30_000,
        errorCode: null,
      },
    });

    await gatewayInferenceProvider.infer(input);

    expect(h.generateAiResponse).toHaveBeenCalledTimes(1);
    const replayed = await capturedDeps().call({});
    expect(replayed).toEqual({ success: true, text: ANSWER });
  });
});
