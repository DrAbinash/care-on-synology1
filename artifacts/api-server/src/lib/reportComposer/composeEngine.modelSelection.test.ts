/**
 * V1 / V3 — the model named for a draft is the model that does the seeing.
 *
 * The workspace picker writes `snapshot.sessionModel`, and the TEXT run honoured
 * it while the IMAGE run threw it away: for Ollama the image was read by
 * `local_chat_vision_model` from Settings, and when that probe failed the engine
 * swapped in the clinic's composer text model if IT passed. Either way the job row
 * recorded the operator's pick and the inference used something else — so a draft
 * was attributed to a model that never saw the patient, and moving the picker
 * changed nothing. Requirement 2 is explicit: no silent provider or model
 * substitution. These pins are the seam between the pick and the request.
 *
 * Mocked at the provider and storage boundary, so no Ollama, no database and no
 * patient bytes are involved.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const {
  resolveComposerRuntime,
  validateOllamaUrl,
  resolveSelectedKeyImagesForCompose,
  assertVisionCapableModel,
  suggestVisionCapableLocalModels,
  resolveComposerProvider,
  assertComposerProviderPolicy,
  composeMock,
} = vi.hoisted(() => ({
  resolveComposerRuntime: vi.fn(),
  validateOllamaUrl: vi.fn(() => ({ ok: true as const })),
  resolveSelectedKeyImagesForCompose: vi.fn(),
  assertVisionCapableModel: vi.fn(),
  suggestVisionCapableLocalModels: vi.fn(async () => [] as string[]),
  resolveComposerProvider: vi.fn(),
  assertComposerProviderPolicy: vi.fn(() => ({ ok: true as const })),
  composeMock: vi.fn(),
}));

vi.mock("../voiceReportComposer/runtimeConfig", () => ({ resolveComposerRuntime }));
vi.mock("../ssrf/ollamaUrlGuard", () => ({ validateOllamaUrl }));
vi.mock("./resolveSelectedKeyImages", () => ({
  resolveSelectedKeyImagesForCompose,
  COMPOSER_MAX_IMAGE_BYTES: 2_500_000,
  COMPOSER_MAX_TOTAL_IMAGE_BYTES: 8_000_000,
}));
vi.mock("../ai/resolvePatientIdentifiers", () => ({
  resolvePatientIdentifiersForEgress: vi.fn(async () => ({
    ok: true as const,
    resolvedFrom: "patient_row" as const,
    identifiers: {
      patientName: "Zqtest Synthpatient",
      firstName: "Zqtest",
      lastName: "Synthpatient",
      dateOfBirth: "1990-01-01",
      mrn: "SYN-0001",
      patientId: "SYN-0001",
      extraForbiddenTerms: [],
    },
  })),
}));
vi.mock("./visionCapability", () => ({
  assertVisionCapableModel,
  suggestVisionCapableLocalModels,
  __resetVisionCapabilityCacheForTests: vi.fn(),
}));
vi.mock("./providers", async () => {
  const actual = await vi.importActual<typeof import("./providers")>("./providers");
  return {
    ...actual,
    resolveComposerProvider,
    assertComposerProviderPolicy,
  };
});

import { runReportComposer } from "./composeEngine";
import { parseComposerSnapshot, type ComposerInputSnapshot } from "./types";

function baseRuntime(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    localAiEnabled: true,
    endpoint: "http://127.0.0.1:11434",
    endpointSource: "test",
    model: "clinic-composer-text",
    fallbackModel: null as string | null,
    numCtx: 8192,
    temperature: 0.1,
    timeoutMs: 30_000,
    localOnly: true,
    visionModel: "settings-vision-model",
    ...overrides,
  };
}

function snapshot(opts: Partial<ComposerInputSnapshot> = {}): ComposerInputSnapshot {
  return parseComposerSnapshot({
    modality: "MR",
    region: "Brain",
    regions: ["Brain"],
    bodyPart: "BRAIN",
    family: "brain",
    protocol: "Plain",
    reportTitle: "MRI BRAIN PLAIN",
    studyType: "MRI Brain Plain",
    findings: "Few punctate T2/FLAIR hyperintense white matter lesions.",
    impression: "Mild chronic small-vessel ischemic changes.",
    recommendation: "",
    observations: [],
    jobKindHint: "FULL_REPORT",
    ...opts,
  });
}

function imageSnapshot(extra: Partial<ComposerInputSnapshot> = {}) {
  return snapshot({
    aiMode: "SELECTED_IMAGES",
    selectedKeyImages: [
      { keyImageId: 1, caption: "axial T2" },
      { keyImageId: 2, caption: "sagittal T1" },
      { keyImageId: 3, caption: "post-contrast" },
    ],
    ...extra,
  });
}

function resolvedOk(ids: number[], skipped: Array<Record<string, unknown>> = []) {
  return {
    ok: true as const,
    images: ids.map((keyImageId) => ({
      keyImageId,
      mimeType: "image/jpeg" as const,
      base64: "AAAJPEG",
      bytes: 12,
      observationId: null,
      caption: `frame ${keyImageId}`,
      sourceType: "UPLOAD",
    })),
    selectedKeyImageIds: ids,
    linkedObservationIds: [],
    skipped,
  };
}

const OWNERSHIP = {
  draftId: 42,
  studyId: 7,
  worklistId: null,
  patientId: null,
  draftStudyId: 7,
  draftWorklistId: null,
  draftPatientId: null,
};

function imageRequest(snap: ComposerInputSnapshot) {
  return {
    kind: "FULL_REPORT" as const,
    snapshot: snap,
    allowDeterministicFallback: false,
    ownership: OWNERSHIP,
  };
}

function composeAnswer() {
  return {
    ok: true,
    text: JSON.stringify({
      findings: "Image-assisted findings.",
      impression: "Image-assisted impression.",
      recommendation: "",
    }),
    provider: "ollama",
    model: "answered-model",
    latencyMs: 1,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resolveComposerRuntime.mockResolvedValue(baseRuntime());
  validateOllamaUrl.mockReturnValue({ ok: true });
  assertComposerProviderPolicy.mockReturnValue({ ok: true });
  assertVisionCapableModel.mockResolvedValue({ ok: true });
  suggestVisionCapableLocalModels.mockResolvedValue([]);
  resolveSelectedKeyImagesForCompose.mockResolvedValue(resolvedOk([1, 2, 3]));
  composeMock.mockResolvedValue(composeAnswer());
  resolveComposerProvider.mockReturnValue({
    name: "ollama",
    getCapabilities: async () => ({ text: true, vision: true, local: true }),
    compose: composeMock,
  });
});

describe("the selected model does the seeing (V1)", () => {
  it("sends the images to the model the session named, not to the Settings vision model", async () => {
    const result = await runReportComposer(
      imageRequest(imageSnapshot({ sessionModel: "qwen3-vl:8b" })),
    );
    expect(result.ok).toBe(true);
    const req = composeMock.mock.calls[0]![0] as { model: string };
    expect(req.model).toBe("qwen3-vl:8b");
    // Probed the model that is about to be used — a probe of a different tag would
    // let an unreadable model through.
    expect(assertVisionCapableModel).toHaveBeenCalledWith(
      expect.objectContaining({ model: "qwen3-vl:8b" }),
    );
  });

  it("keeps the previous answer when the session named nothing", async () => {
    // Requirement 10: with no explicit choice the behaviour must be exactly what it
    // was, so this feature cannot change a clinic that never opted into it.
    const result = await runReportComposer(imageRequest(imageSnapshot()));
    expect(result.ok).toBe(true);
    expect((composeMock.mock.calls[0]![0] as { model: string }).model).toBe(
      "settings-vision-model",
    );
  });

  it("lets a model override win over the session picker", async () => {
    const snap = imageSnapshot({ sessionModel: "qwen3-vl:8b" });
    const result = await runReportComposer({
      kind: "FULL_REPORT",
      snapshot: snap,
      modelOverride: "medgemma1.5:4b",
      allowDeterministicFallback: false,
      ownership: OWNERSHIP,
    });
    expect(result.ok).toBe(true);
    expect((composeMock.mock.calls[0]![0] as { model: string }).model).toBe("medgemma1.5:4b");
  });

  it("accepts a session-named local model with no clinic-wide composer model set", async () => {
    // `enabled` is `ollama_enabled AND a composer model was chosen`, so a clinic
    // with a working Ollama and no Settings entry used to refuse the image draft
    // while the same click produced deterministic text.
    resolveComposerRuntime.mockResolvedValue(
      baseRuntime({ enabled: false, model: "", localAiEnabled: true }),
    );
    const result = await runReportComposer(
      imageRequest(imageSnapshot({ sessionModel: "qwen3-vl:8b" })),
    );
    expect(result.ok).toBe(true);
    expect((composeMock.mock.calls[0]![0] as { model: string }).model).toBe("qwen3-vl:8b");
  });

  it("still refuses when Local AI itself is switched off, even for a named model", async () => {
    // The switch is clinic policy, not a gap. A picker row must not be a way to
    // draft against a service the administrator turned off.
    resolveComposerRuntime.mockResolvedValue(
      baseRuntime({ enabled: false, model: "", localAiEnabled: false }),
    );
    const result = await runReportComposer(
      imageRequest(imageSnapshot({ sessionModel: "qwen3-vl:8b" })),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.safeError).toBe("composer_model_not_configured");
    expect(composeMock).not.toHaveBeenCalled();
  });
});

describe("no substitution, ever (V3)", () => {
  it("refuses instead of handing the images to a model that passed the probe", async () => {
    // The code this replaces: the chosen model failed `/api/show`, the clinic's
    // composer text model passed, and the engine silently re-assigned it. The
    // draft reached the radiologist labelled with the model on screen.
    assertVisionCapableModel.mockImplementation(async ({ model }: { model: string }) =>
      model === "clinic-composer-text"
        ? { ok: true }
        : { ok: false, safeError: "vision_model_required", detail: "no image encoder reported" },
    );
    suggestVisionCapableLocalModels.mockResolvedValue(["qwen3-vl:8b", "llava:13b"]);

    const result = await runReportComposer(
      imageRequest(imageSnapshot({ sessionModel: "text-only-model:latest" })),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.safeError).toBe("vision_model_required");
    expect(composeMock).not.toHaveBeenCalled();
    const reason = String(result.provenance?.degradedReason ?? "");
    // The names are offered, and nothing picks them.
    expect(reason).toContain("qwen3-vl:8b");
    expect(reason).toContain("llava:13b");
    expect(reason).toContain("text-only-model:latest");
    expect(reason.toLowerCase()).not.toMatch(/\bswitched to\b|\bnow using\b|\bfell back to\b/);
  });

  it("probes exactly one model for an image draft", async () => {
    // A second probe was how the substitution found its replacement.
    await runReportComposer(imageRequest(imageSnapshot({ sessionModel: "qwen3-vl:8b" })));
    expect(assertVisionCapableModel).toHaveBeenCalledTimes(1);
  });

  it("says so when the machine has nothing to suggest", async () => {
    assertVisionCapableModel.mockResolvedValue({
      ok: false,
      safeError: "vision_capability_unverified",
      detail: "Ollama reported no image encoder",
    });
    suggestVisionCapableLocalModels.mockResolvedValue([]);
    const result = await runReportComposer(
      imageRequest(imageSnapshot({ sessionModel: "mystery:1x" })),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(String(result.provenance?.degradedReason)).toMatch(
      /No model installed on this Ollama is recognised/,
    );
  });
});

describe("the model is told which pictures it actually got (V4)", () => {
  it("lists only the readable images and names the ones it must not describe", async () => {
    resolveSelectedKeyImagesForCompose.mockResolvedValue(
      resolvedOk([1, 2], [{ keyImageId: 3, reason: "unreadable", detail: "file missing" }]),
    );
    const result = await runReportComposer(
      imageRequest(imageSnapshot({ sessionModel: "qwen3-vl:8b" })),
    );
    expect(result.ok).toBe(true);
    const req = composeMock.mock.calls[0]![0] as { userPrompt: string; images: unknown[] };
    expect(req.images).toHaveLength(2);
    expect(req.userPrompt).toContain("NOT AVAILABLE TO YOU");
    expect(req.userPrompt).toContain("keyImageId=3");
    expect(req.userPrompt).toContain("1 of the 3 images");
    expect(req.userPrompt).toContain("Do NOT describe or infer their content.");
    // The metadata list is the two the model was given, so the count it reads
    // cannot disagree with the attachments.
    expect(req.userPrompt).not.toMatch(/#3\s*\|/);
  });

  it("keeps the prompt unchanged when every selected image was read", async () => {
    const result = await runReportComposer(
      imageRequest(imageSnapshot({ sessionModel: "qwen3-vl:8b" })),
    );
    expect(result.ok).toBe(true);
    const req = composeMock.mock.calls[0]![0] as { userPrompt: string };
    expect(req.userPrompt).not.toContain("NOT AVAILABLE TO YOU");
    expect(req.userPrompt).toContain("#3");
  });

  it("carries the dropped images in the job provenance for the panel to read", async () => {
    const skipped = [
      { keyImageId: 3, reason: "size", detail: "It is 3.2 MB, over the 2.5 MB per-image limit." },
    ];
    resolveSelectedKeyImagesForCompose.mockResolvedValue(resolvedOk([1, 2], skipped));
    const result = await runReportComposer(
      imageRequest(imageSnapshot({ sessionModel: "qwen3-vl:8b" })),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const provenance = result.provenance as Record<string, unknown>;
    expect(provenance.imagesLoaded).toBe(2);
    expect(provenance.skippedImages).toEqual(skipped);
  });

  it("records the model that answered, from the operator's pick", async () => {
    const result = await runReportComposer(
      imageRequest(imageSnapshot({ sessionModel: "qwen3-vl:8b" })),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((result.provenance as Record<string, unknown>).model).toBe("qwen3-vl:8b");
  });
});
