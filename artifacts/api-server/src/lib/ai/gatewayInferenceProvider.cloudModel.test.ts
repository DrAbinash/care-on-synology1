/**
 * Which cloud MODEL the overnight arm puts a patient's frames in front of.
 *
 * WHY: turning on `nightVisionProvider=qwen` used to mean "ask Qwen", and the
 * model named in the request came from `defaultModelForProvider("qwen", true)`,
 * which returns the FIRST qwen row that claims vision — `qwen3.7-plus`, the
 * composer's TEXT model. Row order, not a decision. An unattended night job
 * therefore could not be pointed at the vendor's actual vision model without a
 * code change and a deploy, which is the opposite of what an experimental cloud
 * arm is for.
 *
 * Two rules are proven here:
 *  - the operator's name is honoured, and the audit row plus the provenance
 *    string both carry THAT name (so a row can be read as "we asked X");
 *  - a name CARE's capability table does not credit with sight refuses the send
 *    instead of silently substituting a different vendor model. Patient images
 *    must not end up at a model nobody chose.
 *
 * The capability lookups are the REAL table, not a stub: a mock would make
 * "qwen3-vl-plus is vision-capable" a tautology of the test's own fixture.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  generateAiResponse: vi.fn(),
  requestStructuredReport: vi.fn(),
  ops: {
    nightVisionProvider: "local" as string,
    deepseekCloudVisionAllowed: false,
    nightVisionModel: null as string | null,
  },
  vision: {
    model: "gemma3:12b",
    endpointUrl: "http://172.16.1.140:11434",
    numCtx: 16384,
    think: false,
    temperature: 0.2,
    policy: {
      safeMode: false,
      maxTokens: 4096,
      timeoutMs: 60_000,
      maxImages: 10,
      imageCapReason: "test cap",
      numCtxSource: "runtime.ollamaNumCtx (unchanged)",
    },
  },
  audit: [] as Array<Record<string, unknown>>,
  auditFiled: true,
  policy: {
    mode: "development" as "clinical" | "development",
    cloudVisionAllowed: true,
    requireAttestation: false,
    strictAudit: false,
  },
}));

vi.mock("@workspace/db", () => ({ db: {} }));
vi.mock("@workspace/crypto", () => ({ decryptSecret: (s: string) => s }));
vi.mock("@workspace/ai-providers", async (importOriginal) => ({
  // Spread of the real module so `defaultModelForProvider`, `modelSupportsVision`
  // and `listBuiltinModels` are the shipped capability table. Only the two network
  // seams are replaced.
  ...(await importOriginal<Record<string, unknown>>()),
  generateAiResponse: (...args: unknown[]) => h.generateAiResponse(...args),
  requestStructuredReport: (...args: unknown[]) => h.requestStructuredReport(...args),
}));
vi.mock("./overnightVisionConfig", () => ({
  getOvernightVisionInferenceOptions: async () => h.vision,
}));
vi.mock("./clinicalConfigService", () => ({
  getOvernightOpsControls: async () => h.ops,
}));
vi.mock("./imageSendAudit", () => ({
  recordImageSendAudit: (record: Record<string, unknown>) => {
    h.audit.push(record);
    return Promise.resolve({ filed: h.auditFiled });
  },
}));
vi.mock("./aiSecurityPolicy", () => ({
  resolveAiSecurityPolicy: async () => h.policy,
}));
// The digest probe is a real HTTP call to the Ollama box. This file is about which
// MODEL the cloud arm names, and `modelDigest` is asserted nowhere here, so the
// probe is stubbed out rather than left to time out on a machine with no .140.
vi.mock("./ollamaModelDigest", () => ({
  cachedOllamaModelDigest: async () => "sha256:testdigest",
}));

const {
  gatewayInferenceProvider,
  resolveNightCloudModel,
  nightCloudModelOptions,
} = await import("./gatewayInferenceProvider");

const STUDY = "1.2.840.10000.cloudmodel";
const PIXEL = "/9j/4AAQSkZJRgABAQAAAQABAAD/";
const JPEG = { seriesUid: "1.2.s", sopUid: "1.2.i", frameNumber: 1, imageData: PIXEL };

function input(overrides: Record<string, unknown> = {}) {
  return {
    studyInstanceUid: STUDY,
    modality: "MR",
    imageAnchors: [{ seriesUid: "1.2.s", sopUid: "1.2.i", frameNumber: 1 }],
    images: [{ ...JPEG, sopUid: "1.2.i1" }, JPEG],
    jobReference: "ai_shadow_job:4200",
    // After Stage 2 this is what lets the cloud arm run at all: no attestation, no
    // send, in either security mode. This file is about WHICH model the arm names, so
    // its fixture carries the attestation and the two cases that study the refusal
    // take it back out. `gatewayInferenceProvider.localOnly.test.ts` is where the
    // gate itself is proven.
    imageConsent: { attestedBy: "staff-user:12", attestedAt: "2026-10-19T03:00:00.000Z" },
    ...overrides,
  } as never;
}

function answer(provider: string, model: string, text: string) {
  return {
    success: true,
    text,
    error: undefined,
    execution: { locality: provider === "ollama" ? "local" : "cloud", provider, model },
    diagnostics: null,
  };
}

function structured(provider: string, model: string) {
  return {
    report: {
      studyContext: { studyInstanceUid: STUDY, modality: "MR", imageCount: 2 },
      findings: [],
      measurements: [],
      impression: ["Draft."],
    },
    degraded: false,
    provider,
    model,
    modelDigest: null,
    attempts: 1,
    detail: "ok",
  };
}

/** The chain the validation seam is told produced the answer. */
async function chainProviderAndModel(): Promise<{ provider: string; model: string }> {
  const seam = h.requestStructuredReport.mock.calls[0] as unknown as [
    unknown,
    { selectChain: () => Promise<Array<{ provider: string; model: string }>> },
  ];
  const [row] = await seam[1].selectChain();
  return { provider: row.provider, model: row.model };
}

beforeEach(() => {
  h.ops = {
    nightVisionProvider: "local",
    deepseekCloudVisionAllowed: false,
    nightVisionModel: null,
  };
  h.audit.length = 0;
  h.auditFiled = true;
  h.policy = {
    mode: "development",
    cloudVisionAllowed: true,
    requireAttestation: false,
    strictAudit: false,
  };
  h.generateAiResponse.mockReset();
  h.requestStructuredReport.mockReset();
  h.generateAiResponse
    .mockResolvedValueOnce(answer("ollama", "gemma3:12b", '{"impression":["Local."]}'))
    .mockResolvedValue(answer("qwen", "qwen3-vl-plus", '{"impression":["Cloud."]}'));
  h.requestStructuredReport.mockResolvedValue(structured("qwen", "qwen3-vl-plus"));
});

describe("resolveNightCloudModel — the name that may be sent to", () => {
  /**
   * The non-degeneracy proof for everything below: the test asserts that
   * `qwen3-vl-plus` is honoured, which would be vacuous if the table did not
   * actually carry the row.
   */
  it("the shipped table really does list a Qwen vision model distinct from the default", () => {
    const ids = nightCloudModelOptions("qwen").map((o) => o.model);
    expect(ids).toContain("qwen3-vl-plus");
    expect(ids).toContain("qwen3.7-plus");
    expect(resolveNightCloudModel({ provider: "qwen", requested: null }).model).toBe("qwen3.7-plus");
  });

  it("with no operator choice the arm behaves exactly as it did before this field existed", () => {
    const r = resolveNightCloudModel({ provider: "deepseek", requested: null });
    expect(r).toMatchObject({ model: "deepseek-v4-flash-vision-exp", source: "default", refusal: null });
  });

  it("treats junk, blank and a missing key as 'the operator named nothing'", () => {
    for (const raw of [undefined, null, "", "   ", 42, {}, [], true]) {
      expect(resolveNightCloudModel({ provider: "qwen", requested: raw }).source).toBe("default");
    }
  });

  it("accepts the operator's model whatever case or padding the settings row carries", () => {
    expect(resolveNightCloudModel({ provider: "qwen", requested: "  QWEN3-VL-Plus " })).toMatchObject({
      model: "qwen3-vl-plus",
      source: "operator",
      refusal: null,
    });
  });

  it("refuses a model the table does not record as able to see, and names why", () => {
    const r = resolveNightCloudModel({ provider: "qwen", requested: "qwen-max-latest" });
    expect(r.model).toBeNull();
    expect(r.requested).toBe("qwen-max-latest");
    expect(r.refusal).toMatch(/qwen-max-latest is not recorded as vision-capable for qwen/i);
  });

  it("does not let a vision claim leak across providers", () => {
    // `gpt-4o` is an openai row; naming it under qwen must not be honoured.
    expect(resolveNightCloudModel({ provider: "qwen", requested: "gpt-4o" }).model).toBeNull();
  });
});

describe("nightCloudModelOptions — what Settings may offer", () => {
  it("offers nothing for LOCAL ONLY, because nothing egresses", () => {
    expect(nightCloudModelOptions("local")).toEqual([]);
  });

  it("marks exactly the row the default arm would pick as the default", () => {
    const opts = nightCloudModelOptions("qwen");
    const defaults = opts.filter((o) => o.isDefault);
    expect(defaults).toHaveLength(1);
    expect(defaults[0].model).toBe("qwen3.7-plus");
  });

  it("lists the A/B arm under the vendor that arm actually calls", () => {
    expect(nightCloudModelOptions("ab").map((o) => o.model)).toEqual(
      nightCloudModelOptions("deepseek").map((o) => o.model),
    );
    expect(nightCloudModelOptions("ab").map((o) => o.model)).not.toContain("qwen3-vl-plus");
  });
});

describe("the overnight send uses the model the operator named", () => {
  it("calls Qwen with qwen3-vl-plus and files that name in the audit row", async () => {
    h.ops = {
      nightVisionProvider: "qwen",
      deepseekCloudVisionAllowed: true,
      nightVisionModel: "qwen3-vl-plus",
    };
    const out = await gatewayInferenceProvider.infer(input());
    expect(h.generateAiResponse.mock.calls.map((c) => String(c[0]))).toEqual(["ollama", "qwen"]);
    expect(h.generateAiResponse.mock.calls[1][3]).toMatchObject({ model: "qwen3-vl-plus" });

    const cloudRow = h.audit.find((r) => r.provider === "qwen");
    expect(cloudRow, "the cloud arm filed no row").toBeDefined();
    expect(cloudRow).toMatchObject({ model: "qwen3-vl-plus", success: true, numImages: 2 });

    // Not the stub's own `model`: `selectChain` hands back the module's authoritative
    // row, so this is the resolved name read back out of the code under test.
    const chain = await chainProviderAndModel();
    expect(chain).toEqual({ provider: "qwen", model: "qwen3-vl-plus" });
    expect(out.provenance.detail).toContain("cloud=qwen:qwen3-vl-plus (operator)");
    expect(out.provenance.detail).toContain("authoritative=qwen");
  });

  it("leaves the request byte-identical to the old arm when no model is chosen", async () => {
    h.ops = { nightVisionProvider: "qwen", deepseekCloudVisionAllowed: true, nightVisionModel: null };
    h.requestStructuredReport.mockResolvedValue(structured("qwen", "qwen3.7-plus"));
    const out = await gatewayInferenceProvider.infer(input());
    expect(h.generateAiResponse.mock.calls[1][3]).toMatchObject({ model: "qwen3.7-plus" });
    expect(out.provenance.detail).toContain("cloud=qwen:qwen3.7-plus (default)");
  });

  it("sends NOTHING to a model it cannot confirm sees, and says so in the row and the draft", async () => {
    h.ops = {
      nightVisionProvider: "qwen",
      deepseekCloudVisionAllowed: true,
      nightVisionModel: "qwen-max-latest",
    };
    await gatewayInferenceProvider.infer(input());
    // Only the local call: the cloud arm never ran, so no patient frame left for it.
    expect(h.generateAiResponse.mock.calls.map((c) => String(c[0]))).toEqual(["ollama"]);
    const refusal = h.audit.find((r) => r.provider === "qwen");
    expect(refusal, "the model refusal was not filed").toBeDefined();
    expect(refusal).toMatchObject({
      model: "qwen-max-latest",
      success: false,
      executedLocality: "cloud",
      jobReference: "ai_shadow_job:4200",
    });
    expect(String(refusal!.safeFailureReason)).toContain("NIGHT_VISION_MODEL_NOT_VISION_CAPABLE");
    // The draft stays the local answer rather than an empty cloud non-answer.
    const chain = await chainProviderAndModel();
    expect(chain.provider).toBe("ollama");
    expect(chain.model).toBe("gemma3:12b");
    expect(h.audit.filter((r) => r.provider === "qwen")).toHaveLength(1);
  });

  it("reports the attestation refusal when that is the reason that binds first", async () => {
    h.policy = {
      mode: "clinical",
      cloudVisionAllowed: true,
      requireAttestation: true,
      strictAudit: true,
    };
    h.ops = {
      nightVisionProvider: "qwen",
      deepseekCloudVisionAllowed: true,
      // A model the table CAN see, so the thing that stops this send is the missing
      // attestation and not the Settings entry. With a blind name in this fixture the
      // row above would name the model instead, which is the other case below.
      nightVisionModel: "qwen3-vl-plus",
    };
    await gatewayInferenceProvider.infer(input({ imageConsent: null }));
    expect(h.audit).toHaveLength(2);
    expect(String(h.audit[1].safeFailureReason)).toContain("PHI_IMAGE_CLOUD_UNATTESTED");
  });

  it("carries the refusal into an empty draft's provenance, not only a successful one", async () => {
    h.ops = {
      nightVisionProvider: "qwen",
      deepseekCloudVisionAllowed: true,
      nightVisionModel: "qwen-max-latest",
    };
    h.generateAiResponse.mockReset().mockResolvedValue({
      success: false,
      text: "",
      error: "ollama_unreachable",
      execution: { locality: "local" },
      diagnostics: { httpStatus: null, errorCode: "connection_refused", elapsedMs: 12 },
    });
    const out = await gatewayInferenceProvider.infer(input());
    expect(out.provenance.degraded).toBe(true);
    expect(out.provenance.detail).toContain("REFUSED_NOT_VISION");
  });

  it("says cloud=off for a local-only night, so the field is never mistaken for a send", async () => {
    const out = await gatewayInferenceProvider.infer(input());
    expect(out.provenance.detail).toContain("cloud=off");
  });

  it("names the withholding in the provenance when nobody attested", async () => {
    // A cloud-configured night whose draft still came from the local model is the
    // normal case now. Readable only if the provenance says so: otherwise the row
    // looks like the vendor was asked and answered nothing.
    h.ops = {
      nightVisionProvider: "qwen",
      deepseekCloudVisionAllowed: true,
      nightVisionModel: "qwen3-vl-plus",
    };
    const out = await gatewayInferenceProvider.infer(input({ imageConsent: null }));
    expect(out.provenance.detail).toContain("FRAMES_WITHHELD_UNATTESTED");
    expect(await chainProviderAndModel()).toEqual({ provider: "ollama", model: "gemma3:12b" });
  });
});
