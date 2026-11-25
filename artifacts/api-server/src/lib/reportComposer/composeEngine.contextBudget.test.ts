/**
 * The composer's selected-image path must size its own context window and must
 * refuse rather than let Ollama truncate the radiologist's observations.
 *
 * Two halves on purpose:
 *  A) with a controlled short system prompt, the arithmetic for 1/2/3/4 images;
 *  B) with the REAL CARE radiologist persona, what actually happens to a
 *     4-image LS-spine request today.
 *
 * Harness (mock surface) mirrors composeEngine.mimeAndFallback.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const {
  resolveComposerRuntime,
  validateOllamaUrl,
  resolveSelectedKeyImagesForCompose,
  assertVisionCapableModel,
  resolveComposerProvider,
  assertComposerProviderPolicy,
  composeMock,
  buildCareSystemPromptMock,
  isFeatureEnabledServer,
} = vi.hoisted(() => ({
  resolveComposerRuntime: vi.fn(),
  validateOllamaUrl: vi.fn(() => ({ ok: true as const })),
  resolveSelectedKeyImagesForCompose: vi.fn(),
  assertVisionCapableModel: vi.fn(async () => ({ ok: true as const })),
  resolveComposerProvider: vi.fn(),
  assertComposerProviderPolicy: vi.fn(() => ({ ok: true as const })),
  composeMock: vi.fn(),
  buildCareSystemPromptMock: vi.fn(() => "S".repeat(400)),
  isFeatureEnabledServer: vi.fn(async () => false),
}));

vi.mock("../voiceReportComposer/runtimeConfig", () => ({ resolveComposerRuntime }));
vi.mock("../ssrf/ollamaUrlGuard", () => ({ validateOllamaUrl }));
vi.mock("./resolveSelectedKeyImages", () => ({ resolveSelectedKeyImagesForCompose }));
vi.mock("./visionCapability", () => ({
  assertVisionCapableModel,
  suggestVisionCapableLocalModels: vi.fn(async () => [] as string[]),
  __resetVisionCapabilityCacheForTests: vi.fn(),
}));
// The clinic-wide reference-knowledge switch, pinned here instead of inherited from whatever the
// test database happens to say: `ff_radiology_ai_rag` is seeded ENABLED (owner decision 2026-11-03),
// so a suite that reads the real row answers differently on a CI box with a migrated database and on
// a laptop without one. The per-job override is only meaningful against a known flag state, so the
// state is a fixture, never an environment variable.
vi.mock("../featureFlags", () => ({ isFeatureEnabledServer }));
vi.mock("./providers", async () => {
  const actual = await vi.importActual<typeof import("./providers")>("./providers");
  return { ...actual, resolveComposerProvider, assertComposerProviderPolicy };
});
vi.mock("./persona", () => ({
  buildCareSystemPrompt: buildCareSystemPromptMock,
  CARE_PERSONA_VERSION: "vitest-persona",
}));

import { runReportComposer } from "./composeEngine";
import {
  COMPOSER_LOCAL_MAX_NUM_CTX,
  COMPOSER_OUTPUT_RESERVE_TOKENS,
  planComposerVisionContext,
} from "./composerContextBudget";
import { parseComposerSnapshot, resolveRagOverride, type ComposerInputSnapshot } from "./types";
import { REFERENCE_KNOWLEDGE_HEADER } from "./knowledgeRetrieval";
import { estimateVisionPromptTokens } from "../ai/contextBudget";

function snapshot(opts: Partial<ComposerInputSnapshot> = {}): ComposerInputSnapshot {
  return parseComposerSnapshot({
    modality: "MR",
    region: "LS Spine",
    regions: ["LS Spine"],
    bodyPart: "SPINE_LUMBAR",
    family: "spine",
    spineSegment: "lumbar",
    protocol: "MRI Lumbar Spine",
    reportTitle: "MRI LS SPINE",
    studyType: "MRI LS Spine",
    clinicalHistory: "Low back pain with right leg radiculopathy.",
    technique: "Multiplanar multisequence MRI of the lumbar spine.",
    findings: "Loss of lordosis. Disc desiccation at L3-L4, L4-L5 and L5-S1.",
    impression: "L4-L5 disc bulge with canal stenosis.",
    recommendation: "",
    observations: [
      {
        concept: "canal_ap",
        source: "structured" as const,
        region: "LS Spine",
        level: "L4-L5",
        measurement: "7.1",
        findingsText: "At L4-L5, AP canal diameter measures 7.1 mm.",
      },
    ],
    jobKindHint: "FULL_REPORT",
    ...opts,
  });
}

function baseRuntime(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    endpoint: "http://127.0.0.1:11434",
    endpointSource: "test",
    model: "test-composer",
    fallbackModel: null as string | null,
    numCtx: 4096,
    temperature: 0.1,
    timeoutMs: 30_000,
    localOnly: true,
    visionModel: "test-vision",
    ...overrides,
  };
}

function images(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    keyImageId: i + 1,
    mimeType: "image/jpeg" as const,
    base64: "AAAJPEG",
    bytes: 10,
    observationId: null,
    caption: `frame ${i + 1}`,
  }));
}

function mockImages(count: number) {
  resolveSelectedKeyImagesForCompose.mockResolvedValue({
    ok: true,
    images: images(count),
    linkedObservationIds: [],
    skipped: [],
    selectedKeyImageIds: Array.from({ length: count }, (_, i) => i + 1),
  });
}

const OWNERSHIP = {
  draftId: 42,
  studyId: 7,
  worklistId: 7,
  patientId: 11,
  draftStudyId: 7,
  draftWorklistId: 7,
  draftPatientId: 11,
};

async function composeSelectedImages(snap = snapshot({ aiMode: "SELECTED_IMAGES" })) {
  return runReportComposer({
    kind: "FULL_REPORT",
    snapshot: snap,
    allowDeterministicFallback: false,
    ownership: OWNERSHIP,
  });
}

function sentRequest() {
  return composeMock.mock.calls[0]?.[0] as {
    numCtx: number;
    maxTokens?: number;
    images?: unknown[];
    userPrompt: string;
    systemPrompt: string;
  };
}

/**
 * Is the answer CARE asked for inside the window CARE sized?
 *
 * Priced from the sent request alone. `expect(sent.numCtx).toBeGreaterThanOrEqual(
 * plan.estimatedTokens + plan.maxTokens)` would be circular — the engine assigns
 * both fields off that one plan object, so it cannot see the pairing that produced
 * the bug: a window sized for 1,024 tokens of draft while `num_predict` asked for
 * more. Under the pre-fix pairing this is false for the clinic's own 4-image report.
 */
function answerFitsWindow(sent: ReturnType<typeof sentRequest>): boolean {
  const readTokens = estimateVisionPromptTokens({
    imageCount: sent.images?.length ?? 0,
    promptLength: sent.systemPrompt.length + sent.userPrompt.length,
  });
  return readTokens + (sent.maxTokens ?? 0) <= sent.numCtx;
}

beforeEach(() => {
  vi.clearAllMocks();
  resolveComposerRuntime.mockResolvedValue(baseRuntime());
  validateOllamaUrl.mockReturnValue({ ok: true });
  assertComposerProviderPolicy.mockReturnValue({ ok: true });
  assertVisionCapableModel.mockResolvedValue({ ok: true });
  buildCareSystemPromptMock.mockReturnValue("S".repeat(400));
  resolveComposerProvider.mockReturnValue({
    name: "ollama",
    getCapabilities: async () => ({ text: true, vision: true, local: true }),
    compose: composeMock,
  });
  composeMock.mockResolvedValue({
    ok: true,
    text: JSON.stringify({
      findings: "Findings.",
      impression: "Impression.",
      recommendation: "",
      unresolvedQuestions: [],
      warnings: [],
    }),
    provider: "ollama",
    model: "test-vision",
    latencyMs: 5,
    execution: "LOCAL",
  });
});

describe("A. selected-image num_ctx arithmetic (controlled prompt)", () => {
  it("1 image fits the clinic default and is not inflated", async () => {
    mockImages(1);
    const run = await composeSelectedImages();
    expect(run.ok).toBe(true);
    expect(sentRequest().numCtx).toBe(4096);
  });

  it("2 images still fit the clinic default", async () => {
    mockImages(2);
    const run = await composeSelectedImages();
    expect(run.ok).toBe(true);
    expect(sentRequest().numCtx).toBe(4096);
  });

  it("3 images raise num_ctx above the default, within the ceiling", async () => {
    mockImages(3);
    const run = await composeSelectedImages();
    expect(run.ok).toBe(true);
    const sent = sentRequest();
    expect(sent.numCtx).toBeGreaterThan(4096);
    expect(sent.numCtx).toBeLessThanOrEqual(COMPOSER_LOCAL_MAX_NUM_CTX);
  });

  it("4 images raise num_ctx further and still stay inside the ceiling", async () => {
    mockImages(4);
    const run = await composeSelectedImages();
    expect(run.ok).toBe(true);
    const sent = sentRequest();
    expect(sent.numCtx).toBeGreaterThan(4096);
    expect(sent.numCtx).toBeLessThanOrEqual(COMPOSER_LOCAL_MAX_NUM_CTX);
    // Monotonic: more images never mean less requested context.
    expect(sent.numCtx).toBeGreaterThan(3_000);
  });

  it("sends exactly what the shared estimator asked for", async () => {
    mockImages(4);
    const snap = snapshot({ aiMode: "SELECTED_IMAGES" });
    await composeSelectedImages(snap);
    const expected = planComposerVisionContext({
      imageCount: 4,
      systemPrompt: sentRequest().systemPrompt,
      userPrompt: sentRequest().userPrompt,
      configuredNumCtx: 4096,
    });
    expect(sentRequest().numCtx).toBe(expected.numCtx);
    // The window and the answer allowance come off the same plan. Sent
    // separately they drift, and the drift is a request the runner cannot
    // finish: Ollama answers `done_reason: length` and CARE must refuse its
    // own draft as `composer_output_truncated`.
    expect(sentRequest().maxTokens).toBe(expected.maxTokens);
    expect(answerFitsWindow(sentRequest())).toBe(true);
  });

  it("never lowers a configured window that already fits", async () => {
    resolveComposerRuntime.mockResolvedValue(baseRuntime({ numCtx: 8192 }));
    mockImages(2);
    await composeSelectedImages();
    expect(sentRequest().numCtx).toBe(8192);
  });

  it("fails closed and sends NOTHING when even the ceiling cannot hold it", async () => {
    mockImages(4);
    buildCareSystemPromptMock.mockReturnValue("S".repeat(60_000));
    const run = await composeSelectedImages();
    expect(run.ok).toBe(false);
    expect(run.safeError).toBe("composer_context_budget_exceeded");
    expect(composeMock).not.toHaveBeenCalled();
    expect(run.provenance?.degradedReason).toMatch(/fewer key images/i);
    expect(run.provenance?.imagesLoaded).toBe(4);
  });

  it("TEXT_ONLY keeps using the configured window untouched", async () => {
    const run = await composeSelectedImages(snapshot({ aiMode: "TEXT_ONLY" }));
    expect(run.ok).toBe(true);
    const sent = sentRequest();
    expect(sent.numCtx).toBe(4096);
    expect(sent.images).toBeUndefined();
  });

  it("selected-image drafting never degrades to a deterministic draft", async () => {
    resolveComposerRuntime.mockResolvedValue(baseRuntime({ enabled: false, model: "" }));
    mockImages(4);
    const run = await composeSelectedImages();
    expect(run.safeError).toBe("composer_model_not_configured");
    expect(composeMock).not.toHaveBeenCalled();
  });
});

describe("B. at the measured real persona size, what the clinic can actually do", () => {
  // Measured against the live composer prompt assembly for an MRI LS Spine
  // FULL_REPORT request: system 11,053 characters (+ ~1.5k user prompt).
  const MEASURED_PERSONA_CHARS = 11_053;
  // The ceiling CARE enforced until this change. Written as a literal on
  // purpose: it is history, and the point of these cases is that the ordinary
  // 4-image clinic request used to fall on the wrong side of it.
  const OLD_CEILING = 8_192;

  it("3 images still go through, at a raised but legal window", async () => {
    mockImages(3);
    buildCareSystemPromptMock.mockReturnValue("S".repeat(MEASURED_PERSONA_CHARS));
    const run = await composeSelectedImages();
    expect(run.ok).toBe(true);
    const sent = sentRequest();
    expect(sent.numCtx).toBeGreaterThan(4096);
    expect(sent.numCtx).toBeLessThanOrEqual(COMPOSER_LOCAL_MAX_NUM_CTX);
  });

  // This is the request the owner has been unable to make work: four key images
  // on a lumbar MRI with the real persona. CARE used to refuse it from its own
  // constant, before Ollama was ever asked, and the refusal was recorded as
  // `composer_context_budget_exceeded` on the job row.
  it("4 images go through, at a window the old ceiling refused to open", async () => {
    mockImages(4);
    buildCareSystemPromptMock.mockReturnValue("S".repeat(MEASURED_PERSONA_CHARS));
    const run = await composeSelectedImages();
    expect(run.ok).toBe(true);
    expect(composeMock).toHaveBeenCalledTimes(1);
    const sent = sentRequest();
    const plan = planComposerVisionContext({
      imageCount: 4,
      systemPrompt: sent.systemPrompt,
      userPrompt: sent.userPrompt,
      configuredNumCtx: 4096,
    });
    expect(plan.requiredTokens).toBeGreaterThan(OLD_CEILING);
    expect(sent.numCtx).toBeGreaterThan(OLD_CEILING);
    expect(sent.numCtx).toBeLessThanOrEqual(COMPOSER_LOCAL_MAX_NUM_CTX);
    expect(sent.numCtx).toBe(plan.requiredTokens);
    expect(sent.maxTokens).toBe(plan.maxTokens);
    // The half of the fix that the ceiling raise cannot do on its own: this
    // request asks for 1,586 tokens of answer (measured, not estimated), and a
    // window sized for 1,024 would have come back truncated rather than drafted.
    expect(sent.maxTokens!).toBeGreaterThan(COMPOSER_OUTPUT_RESERVE_TOKENS);
    expect(answerFitsWindow(sent)).toBe(true);
  });

  it("a persona larger than the ceiling is still refused, with the number that DOES fit", async () => {
    mockImages(4);
    buildCareSystemPromptMock.mockReturnValue("S".repeat(44_000));
    const run = await composeSelectedImages();
    expect(run.ok).toBe(false);
    expect(run.safeError).toBe("composer_context_budget_exceeded");
    expect(composeMock).not.toHaveBeenCalled();
    expect(run.provenance?.degradedReason).toMatch(/fit this report/i);
    expect(run.provenance?.degradedReason).toMatch(/ollama_composer_num_ctx cannot help/i);
    expect(run.provenance?.degradedReason).toMatch(
      new RegExp(`clamps it to ${COMPOSER_LOCAL_MAX_NUM_CTX}`),
    );
  });
});

/**
 * D. THE PER-JOB REFERENCE-KNOWLEDGE OVERRIDE, AT THE ENGINE BOUNDARY
 *
 * The retrieval cases in `knowledgeBudget.test.ts` prove the switch works inside
 * `applyReferenceKnowledge`. What has to be proven HERE is the two things that route a clinician's
 * one-off request through a server-wide flag: that `runReportComposer` actually passes the override
 * down, and that the run records what it did in the job's own provenance — because the job row is
 * the only thing that still exists when someone asks, months later, why this draft reads the way
 * it does.
 *
 * The flag is a fixture here (`isFeatureEnabledServer`, mocked at the top of this file), never an
 * environment lookup, so the ON-with-the-flag-OFF case — the combination the whole feature exists
 * to make possible — is exercised rather than assumed.
 */
describe("D. per-job reference-knowledge override reaches the prompt and the job row", () => {
  const textSnap = () => snapshot({ aiMode: "TEXT_ONLY" });

  async function composeText(ragOverride?: ReturnType<typeof resolveRagOverride>) {
    return runReportComposer({
      kind: "FULL_REPORT",
      snapshot: textSnap(),
      allowDeterministicFallback: false,
      ...(ragOverride ? { ragOverride } : {}),
    });
  }

  function sentUserPrompt() {
    return (composeMock.mock.calls[0]![0] as { userPrompt: string }).userPrompt;
  }

  beforeEach(() => {
    // A window roomy enough that the reference block always fits: these cases are about WHICH
    // prompt is sent, not about the budget fight `knowledgeBudget.test.ts` already covers.
    resolveComposerRuntime.mockResolvedValue(baseRuntime({ numCtx: 8192 }));
    isFeatureEnabledServer.mockResolvedValue(false);
  });

  it("with no override the run is exactly today's run — the flag decides, and nothing extra is recorded", async () => {
    isFeatureEnabledServer.mockResolvedValue(true);
    const run = await composeText();
    expect(run.ok).toBe(true);
    expect(sentUserPrompt()).toContain(REFERENCE_KNOWLEDGE_HEADER);
    expect(run.provenance?.referenceKnowledge?.length).toBeGreaterThan(0);
    // Byte-identical audit shape: a job that never mentioned the field gains no new keys, so the
    // row cannot be told apart from one written before this feature existed.
    const p = run.provenance as Record<string, unknown>;
    expect(p).not.toHaveProperty("ragOverrideRequested");
    expect(p).not.toHaveProperty("ragOverrideApplied");
    expect(p).not.toHaveProperty("referenceKnowledgeEffective");
  });

  it("OFF removes the reference block, still sends the report, and names the operator's decision", async () => {
    isFeatureEnabledServer.mockResolvedValue(true);
    const run = await composeText(resolveRagOverride("off", true));
    expect(run.ok).toBe(true);
    expect(composeMock).toHaveBeenCalledTimes(1);
    expect(sentUserPrompt()).not.toContain(REFERENCE_KNOWLEDGE_HEADER);
    const p = run.provenance as Record<string, unknown>;
    expect(p.referenceKnowledge).toBeUndefined();
    expect(p.referenceKnowledgeEffective).toBe("off");
    expect(p.ragOverrideRequested).toBe("off");
    expect(p.ragOverrideApplied).toBe(true);
    expect(String(p.referenceKnowledgeNote)).toMatch(/per-job/i);
    expect(String(p.referenceKnowledgeNote)).not.toContain("feature flag");
  });

  it("ON retrieves while the clinic flag is off — the combination the flag alone could never give", async () => {
    isFeatureEnabledServer.mockResolvedValue(false);
    const offByFlag = await composeText();
    expect(offByFlag.ok).toBe(true);
    expect(sentUserPrompt()).not.toContain(REFERENCE_KNOWLEDGE_HEADER);

    composeMock.mockClear();
    const run = await composeText(resolveRagOverride("on", true));
    expect(run.ok).toBe(true);
    expect(sentUserPrompt()).toContain(REFERENCE_KNOWLEDGE_HEADER);
    const p = run.provenance as Record<string, unknown>;
    expect((p.referenceKnowledge as unknown[])?.length).toBeGreaterThan(0);
    expect(p.referenceKnowledgeEffective).toBe("on");
    expect(p.ragOverrideApplied).toBe(true);
  });

  it("an unauthorized request is ignored, the job runs on the clinic default, and the row says so", async () => {
    isFeatureEnabledServer.mockResolvedValue(true);
    const ignored = resolveRagOverride("off", false);
    const run = await composeText(ignored);
    expect(run.ok).toBe(true);
    // Ignored means ignored: the flag's answer is what the model saw.
    expect(sentUserPrompt()).toContain(REFERENCE_KNOWLEDGE_HEADER);
    const p = run.provenance as Record<string, unknown>;
    expect(p.ragOverrideRequested).toBe("off");
    expect(p.ragOverrideApplied).toBe(false);
    expect(p.referenceKnowledgeEffective).toBe("default");
    expect(p.ragOverrideIgnoredReason).toBe("not authorized");
  });

  it("an explicit \"default\" changes nothing against a run that omits the field", async () => {
    isFeatureEnabledServer.mockResolvedValue(true);
    const explicit = await composeText(resolveRagOverride("default", true));
    const promptWith = sentUserPrompt();
    const provenanceWith = JSON.stringify(explicit.provenance);
    composeMock.mockClear();
    const omitted = await composeText();
    expect(sentUserPrompt()).toBe(promptWith);
    expect(JSON.stringify(omitted.provenance)).toBe(provenanceWith);
  });
});
