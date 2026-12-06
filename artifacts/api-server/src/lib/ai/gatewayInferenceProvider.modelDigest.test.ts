/**
 * `ai_shadow_drafts.model_digest` is NULL on every row in the clinic's database, and
 * the audit signal that reads it — `aiComparison`'s `modelChanged` — can therefore
 * never become true. Cause: this provider handed the gateway `modelDigest: null` in
 * its chain entry, and the gateway's fallback reads `ai_model_capabilities`, a table
 * nothing in this repo has ever written. Meanwhile the clinic's own Ollama box
 * reports the digest for the tag it just ran.
 *
 * These cases pin the one thing that makes the column fill: the digest the box
 * reported must travel with the answer, on the endpoint that actually produced it,
 * and its absence must never cost a study its draft.
 *
 * The gateway is mocked, so `requestStructuredReport` is made to echo the chain entry
 * the way the real one does (`lib/ai-providers/src/gateway.ts:132` —
 * `choice.modelDigest ?? await d.resolveDigest(...)`). That echo is the contract
 * between the two files, and it is asserted below rather than assumed.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  generateAiResponse: vi.fn(),
  requestStructuredReport: vi.fn(),
  cachedOllamaModelDigest: vi.fn(),
  ops: { nightVisionProvider: "local", deepseekCloudVisionAllowed: false },
}));

vi.hoisted(() => {
  (globalThis as { __capturedDeps?: unknown }).__capturedDeps = undefined;
});

vi.mock("./imageSendAudit", () => ({
  recordImageSendAudit: () => Promise.resolve({ filed: true }),
}));
vi.mock("@workspace/db", () => ({ db: {} }));
vi.mock("@workspace/crypto", () => ({ decryptSecret: (s: string) => s }));
vi.mock("./ollamaModelDigest", () => ({
  cachedOllamaModelDigest: (...args: unknown[]) => h.cachedOllamaModelDigest(...args),
}));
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
  getOvernightOpsControls: async () => h.ops,
}));
// Development-mode policy: no per-request attestation is demanded, so the cloud arm
// can actually run here. Its own rules belong to `aiSecurityPolicy.test.ts`; this file
// needs only a cloud answer that becomes authoritative, to ask whether the digest
// probe followed the answer or followed the local endpoint.
vi.mock("./aiSecurityPolicy", () => ({
  resolveAiSecurityPolicy: async () => ({
    mode: "development",
    requireAttestation: false,
    strictAudit: false,
  }),
}));

const { gatewayInferenceProvider } = await import("./gatewayInferenceProvider");

const ANSWER = JSON.stringify({
  findings: [{ key: "f1", text: "Ventricles are normal in size." }],
  impression: ["No acute intracranial abnormality."],
});
const DIGEST = "sha256:7f3ac1e0d2b44c9a";

const input = {
  studyInstanceUid: "1.2.840.digest.naming",
  modality: "MR",
  imageAnchors: [{ seriesUid: "1.2.s", sopUid: "1.2.i", frameNumber: 1 }],
  images: [{ imageData: "ZmFrZQ==", seriesUid: "1.2.s", sopUid: "1.2.i", frameNumber: 1 }],
};

type ChainEntry = { provider: string; model: string; modelDigest: string | null };
type CapturedDeps = {
  selectChain: () => Promise<ChainEntry[]>;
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
  h.cachedOllamaModelDigest.mockReset();
  h.ops = { nightVisionProvider: "local", deepseekCloudVisionAllowed: false };
  (globalThis as { __capturedDeps?: unknown }).__capturedDeps = undefined;

  h.generateAiResponse.mockResolvedValue({
    success: true,
    text: ANSWER,
    error: undefined,
    diagnostics: {
      provider: "ollama",
      model: "gemma3:12b",
      httpStatus: 200,
      responseLength: ANSWER.length,
      elapsedMs: 24_000,
      errorCode: null,
      thinkingLength: 0,
      ollamaEvalCount: 140,
      finishReason: "stop",
    },
  });
  h.cachedOllamaModelDigest.mockResolvedValue(DIGEST);
  // Echo the chain entry exactly as the real gateway resolves it.
  h.requestStructuredReport.mockImplementation(async (_req: unknown, deps: CapturedDeps) => {
    (globalThis as { __capturedDeps?: unknown }).__capturedDeps = deps;
    const [choice] = await deps.selectChain();
    return {
      report: {
        studyContext: { studyInstanceUid: input.studyInstanceUid, modality: "MR", imageCount: 1 },
        findings: [{ key: "f1", text: "Ventricles are normal in size." }],
        measurements: [],
        impression: ["No acute intracranial abnormality."],
      },
      degraded: false,
      provider: choice.provider,
      model: choice.model,
      modelDigest: choice.modelDigest,
      attempts: 1,
      detail: `ok via ${choice.provider}/${choice.model}`,
    };
  });
});

describe("the overnight answer carries the model binary that produced it", () => {
  it("asks the endpoint that actually answered, for the tag that ran", async () => {
    const out = await gatewayInferenceProvider.infer(input);

    expect(h.cachedOllamaModelDigest).toHaveBeenCalledTimes(1);
    // Not OLLAMA_BASE_URL and not a re-resolved runtime: `vision.endpointUrl` is the
    // URL the inference call was made against, so the digest describes that box.
    expect(h.cachedOllamaModelDigest).toHaveBeenCalledWith("http://172.16.1.140:11434", "gemma3:12b");
    expect(out.provenance.modelVersion).toBe("gemma3:12b");
  });

  it("hands the digest to the gateway so the empty pin table is never consulted", async () => {
    const out = await gatewayInferenceProvider.infer(input);
    const [choice] = await capturedDeps().selectChain();

    expect(choice.modelDigest).toBe(DIGEST);
    // gateway.ts resolves the DB pin only when the chain entry is null; a non-null
    // entry here is what stops the per-draft query, and what fills the column.
    expect(out.provenance.modelDigest).toBe(DIGEST);
  });

  it("still drafts the study when the box will not say", async () => {
    h.cachedOllamaModelDigest.mockResolvedValue(null);
    const out = await gatewayInferenceProvider.infer(input);

    // The answer was in hand before the probe ran; an unanswerable provenance question
    // must not become a spent study — the #1494 failure in a new costume.
    expect(out.draft.impression).toEqual(["No acute intracranial abnormality."]);
    expect(out.provenance.degraded).toBe(false);
    expect(out.provenance.attempts).toBe(1);
    expect(out.provenance.modelDigest).toBeNull();
  });

  it("probes nothing when no answer came back to attribute", async () => {
    h.generateAiResponse.mockResolvedValue({
      success: false,
      text: "",
      error: "connect ECONNREFUSED 172.16.1.140:11434",
      diagnostics: { provider: "ollama", httpStatus: 503, responseLength: 0, elapsedMs: 3_000, errorCode: "ECONNREFUSED" },
    });

    const out = await gatewayInferenceProvider.infer(input);

    expect(h.cachedOllamaModelDigest).not.toHaveBeenCalled();
    expect(out.provenance.modelDigest).toBeNull();
    expect(out.provenance.attempts).toBe(0);
  });

  it("does not ask the local box about a cloud answer that superseded it", async () => {
    h.ops = { nightVisionProvider: "deepseek", deepseekCloudVisionAllowed: true };
    h.generateAiResponse.mockImplementation(async (provider: string) => ({
      success: true,
      text: ANSWER,
      error: undefined,
      diagnostics: {
        provider,
        model: provider === "ollama" ? "gemma3:12b" : "qwen3.7-plus",
        httpStatus: 200,
        responseLength: ANSWER.length,
        elapsedMs: 4_000,
        errorCode: null,
        thinkingLength: 0,
        finishReason: "stop",
      },
    }));

    // Stage 2: an unattended night no longer reaches the cloud arm at all, so this
    // fixture carries the one thing that opens it. The case is about which binary gets
    // stamped once a cloud answer IS authoritative, which needs the arm to have run.
    const out = await gatewayInferenceProvider.infer({
      ...input,
      imageConsent: { attestedBy: "staff-user:12", attestedAt: "2026-10-19T03:00:00.000Z" },
    } as never);
    const [choice] = await capturedDeps().selectChain();

    // The cloud answer is the authoritative one here, so `authoritativeModel` is a
    // vendor tag the Ollama box has never heard of. Reading the digest above the
    // cloud override would stamp a local binary onto a cloud draft — the exact
    // mis-attribution `model_digest` exists to prevent.
    expect(choice.provider).toBe("deepseek");
    expect(out.provenance.modelVersion).toBe("qwen3.7-plus");
    expect(h.cachedOllamaModelDigest).not.toHaveBeenCalled();
    expect(choice.modelDigest).toBeNull();
    expect(out.provenance.modelDigest).toBeNull();
  });
});
