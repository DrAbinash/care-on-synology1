/**
 * STAGE 1 PR-A, kept and widened by Stage 2 — the overnight/shadow gateway cannot put
 * a patient's frames in front of a cloud provider with nobody in the room.
 *
 * What this seam used to do: when the admin turned on `deepseekCloudVisionAllowed`
 * (or ran the A/B arm), every scheduled shadow tick re-sent the SAME DICOM frames
 * a second time to a named cloud endpoint, and nothing recorded that it happened.
 * Two callers reach it — a cron tick and an admin self-test — and neither is a
 * clinician authorising a patient's pixels.
 *
 * The rule under test: the flag is necessary and the attestation is necessary, and an
 * unattended job can produce neither. PR-A2 had made Development mode sufficient on its
 * own; after the owner read a night of drafts on 2026-12-05 the images stopped going
 * automatically, so the mode no longer opens this door in either direction — the
 * attestation term is the same one Clinical mode already enforced. What still holds
 * from PR-A2 is that a refusal is filed rather than swallowed, because "we did not send
 * it, and here is why" is evidence and silence is not.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  generateAiResponse: vi.fn(),
  requestStructuredReport: vi.fn(),
  ops: {
    nightVisionProvider: "local" as string,
    deepseekCloudVisionAllowed: false,
  },
  vision: {
    model: "qwen3-vl:8b",
    endpointUrl: "http://172.16.1.140:11434",
    numCtx: 8192,
    think: false,
    temperature: 0.2,
    policy: {
      safeMode: false,
      maxTokens: 4096,
      timeoutMs: 60_000,
      maxImages: 4,
      imageCapReason: "test cap",
      numCtxSource: "env",
    },
  },
  audit: [] as Array<Record<string, unknown>>,
  auditFiled: true,
  policy: {
    mode: "clinical" as "clinical" | "development",
    cloudVisionAllowed: false,
    requireAttestation: true,
    strictAudit: true,
  },
}));

vi.mock("@workspace/db", () => ({ db: {} }));
vi.mock("@workspace/crypto", () => ({ decryptSecret: (s: string) => s }));
vi.mock("@workspace/ai-providers", async (importOriginal) => ({
  // Spread of the real module: the provider now imports the provisional-report
  // JSON Schema from here, and a mock that omits it fails at the call rather
  // than proving anything about what was sent.
  ...(await importOriginal<Record<string, unknown>>()),
  generateAiResponse: (...args: unknown[]) => h.generateAiResponse(...args),
  requestStructuredReport: (...args: unknown[]) => h.requestStructuredReport(...args),
  defaultModelForProvider: (provider: string, vision = false) =>
    vision ? `${provider}-vision-model` : `${provider}-text-model`,
}));
vi.mock("./overnightVisionConfig", () => ({
  getOvernightVisionInferenceOptions: async () => h.vision,
}));
vi.mock("./clinicalConfigService", () => ({
  getOvernightOpsControls: async () => h.ops,
}));
// The writer itself is proven against PostgreSQL in `imageSendAudit.request.test.ts`;
// here it is captured so these cases can read exactly what was filed.
vi.mock("./imageSendAudit", () => ({
  recordImageSendAudit: (record: Record<string, unknown>) => {
    h.audit.push(record);
    // PR-A2: the writer now reports whether the row landed, because Clinical mode
    // has to decide whether an unrecorded external answer may become the draft.
    return Promise.resolve({ filed: h.auditFiled });
  },
}));
// PR-A2: the mode is resolved from PostgreSQL by `aiSecurityPolicy`, whose own rules
// are proven in `aiSecurityPolicy.test.ts` and against a real database in
// `aiSecurityPolicy.request.test.ts`. Here it is injected so these cases can pin what
// the GATEWAY does with each answer, not how the answer was computed.
vi.mock("./aiSecurityPolicy", () => ({
  resolveAiSecurityPolicy: async () => h.policy,
}));

const { gatewayInferenceProvider } = await import("./gatewayInferenceProvider");

const STUDY = "1.2.840.10000.localonly";
const PIXEL = "/9j/4AAQSkZJRgABAQAAAQABAAD/";
const JPEG = { seriesUid: "1.2.s", sopUid: "1.2.i", frameNumber: 1, imageData: PIXEL };

function input(overrides: Record<string, unknown> = {}) {
  return {
    studyInstanceUid: STUDY,
    modality: "MR",
    imageAnchors: [{ seriesUid: "1.2.s", sopUid: "1.2.i", frameNumber: 1 }],
    images: [{ ...JPEG, sopUid: "1.2.i1" }, JPEG],
    jobReference: "ai_shadow_job:4182",
    ...overrides,
  } as never;
}

function localAnswer() {
  return {
    success: true,
    text: '{"findings":[],"impression":["No significant abnormality."]}',
    error: undefined,
    execution: { locality: "local", provider: "ollama", model: "qwen3-vl:8b" },
    diagnostics: null,
  };
}

function cloudAnswer() {
  return {
    success: true,
    text: '{"findings":[],"impression":["Cloud answer."]}',
    error: undefined,
    execution: { locality: "cloud", provider: "deepseek", model: "deepseek-vision-model" },
    diagnostics: null,
  };
}

function structured(text: string) {
  return {
    report: {
      studyContext: { studyInstanceUid: STUDY, modality: "MR", imageCount: 2 },
      findings: [],
      measurements: [],
      impression: [text],
    },
    degraded: false,
    provider: "ollama",
    model: "qwen3-vl:8b",
    modelDigest: null,
    attempts: 1,
    detail: "ok",
  };
}

beforeEach(() => {
  h.ops.nightVisionProvider = "local";
  h.ops.deepseekCloudVisionAllowed = false;
  h.audit.length = 0;
  h.auditFiled = true;
  h.policy = {
    mode: "clinical",
    cloudVisionAllowed: false,
    requireAttestation: true,
    strictAudit: true,
  };
  h.generateAiResponse.mockReset();
  h.requestStructuredReport.mockReset();
  h.generateAiResponse.mockResolvedValue(localAnswer());
  h.requestStructuredReport.mockResolvedValue(structured("No significant abnormality."));
});

function providersCalled(): string[] {
  return h.generateAiResponse.mock.calls.map((c) => String(c[0]));
}

describe("gatewayInferenceProvider — Stage 1 keeps patient frames local", () => {
  it("does not call a cloud provider when the admin flag is on but nobody attested", async () => {
    h.ops = { nightVisionProvider: "deepseek", deepseekCloudVisionAllowed: true };
    const out = await gatewayInferenceProvider.infer(input());
    expect(providersCalled()).toEqual(["ollama"]);
    expect(out.provenance.provider).toBe("ollama");
  });

  it("does not call cloud on the A/B arm either — that arm used to send frames purely as telemetry", async () => {
    h.ops = { nightVisionProvider: "ab", deepseekCloudVisionAllowed: true };
    await gatewayInferenceProvider.infer(input());
    expect(providersCalled()).toEqual(["ollama"]);
  });

  it("files the local send with the locality the send layer reported and the job that asked", async () => {
    await gatewayInferenceProvider.infer(input());
    expect(h.audit).toHaveLength(1);
    const row = h.audit[0];
    expect(row).toMatchObject({
      studyInstanceUID: STUDY,
      provider: "ollama",
      model: "qwen3-vl:8b",
      resolvedUrl: "http://172.16.1.140:11434",
      executedLocality: "local",
      numImages: 2,
      imageSourceTypes: ["DICOM", "DICOM"],
      jobReference: "ai_shadow_job:4182",
      success: true,
    });
  });

  it("files the cloud refusal too, so a non-send is evidence and not a silence", async () => {
    h.ops = { nightVisionProvider: "deepseek", deepseekCloudVisionAllowed: true };
    await gatewayInferenceProvider.infer(input());
    expect(h.audit).toHaveLength(2);
    expect(h.audit[1]).toMatchObject({
      provider: "deepseek",
      executedLocality: "cloud",
      numImages: 2,
      jobReference: "ai_shadow_job:4182",
      success: false,
    });
    expect(String(h.audit[1].safeFailureReason)).toContain("PHI_IMAGE_CLOUD_UNATTESTED");
  });

  it("files no refusal when the admin never permitted cloud in the first place", async () => {
    h.ops = { nightVisionProvider: "deepseek", deepseekCloudVisionAllowed: false };
    await gatewayInferenceProvider.infer(input());
    expect(h.audit).toHaveLength(1);
    expect(providersCalled()).toEqual(["ollama"]);
  });

  it("files no refusal when the night mode is local — nothing was being refused", async () => {
    h.ops = { nightVisionProvider: "local", deepseekCloudVisionAllowed: true };
    await gatewayInferenceProvider.infer(input());
    expect(h.audit).toHaveLength(1);
    expect(h.audit[0].provider).toBe("ollama");
  });

  it("sends the second time when a named clinician attested THESE frames", async () => {
    h.ops = { nightVisionProvider: "deepseek", deepseekCloudVisionAllowed: true };
    await gatewayInferenceProvider.infer(
      input({ imageConsent: { attestedBy: "staff-user:12", attestedAt: "2026-10-19T03:00:00.000Z" } }),
    );
    expect(providersCalled()).toEqual(["ollama", "deepseek"]);
    const cloudCall = h.generateAiResponse.mock.calls[1];
    // The policy in `assertCloudImageEgress` only clears a send that carries both
    // the provenance and the attestation, so the seam has to pass them down.
    expect(cloudCall[3]).toMatchObject({
      cloudVisionAllowed: true,
      consentAttestedPerRequest: true,
      imageSourceTypes: ["DICOM", "DICOM"],
    });
    // Two rows and no refusal: the local send, and the cloud send a human asked
    // for. A filed refusal here would mean the attestation was ignored.
    expect(h.audit).toHaveLength(2);
    expect(h.audit[1]).toMatchObject({ provider: "deepseek", success: true, numImages: 2 });
  });

  it("treats an attestation that names nobody as no attestation at all", async () => {
    h.ops = { nightVisionProvider: "deepseek", deepseekCloudVisionAllowed: true };
    await gatewayInferenceProvider.infer(
      input({ imageConsent: { attestedBy: "   ", attestedAt: "2026-10-19T03:00:00.000Z" } }),
    );
    expect(providersCalled()).toEqual(["ollama"]);
  });

  it("treats an attestation with no timestamp as no attestation", async () => {
    h.ops = { nightVisionProvider: "deepseek", deepseekCloudVisionAllowed: true };
    await gatewayInferenceProvider.infer(
      input({ imageConsent: { attestedBy: "staff-user:12", attestedAt: "" } }),
    );
    expect(providersCalled()).toEqual(["ollama"]);
  });

  it("never reports a local failure as a cloud success it never obtained", async () => {
    h.ops = { nightVisionProvider: "deepseek", deepseekCloudVisionAllowed: true };
    h.generateAiResponse.mockResolvedValue({
      success: false,
      text: "",
      error: "ollama_unreachable",
      execution: { locality: "local" },
      diagnostics: { httpStatus: null, errorCode: "connection_refused", elapsedMs: 10 },
    });
    const out = await gatewayInferenceProvider.infer(input());
    expect(providersCalled()).toEqual(["ollama"]);
    expect(out.draft.impression).toHaveLength(0);
    expect(out.provenance.degraded).toBe(true);
    expect(out.provenance.provider).toBe("ollama");
    const refused = h.audit[0];
    expect(refused.success).toBe(false);
    expect(refused.safeFailureReason).toBe("ollama_unreachable");
  });

  it("files nothing for a text-only shadow run, which is not an image egress", async () => {
    h.ops = { nightVisionProvider: "deepseek", deepseekCloudVisionAllowed: true };
    await gatewayInferenceProvider.infer(input({ images: [] }));
    expect(h.audit).toHaveLength(0);
    expect(providersCalled()).toEqual(["ollama"]);
  });
});

/**
 * PR-A2 — the same gateway under the two security modes.
 *
 * These cases are the whole point of making the strictness configurable: the send
 * layer, the provenance it passes down, and the rows it files must all follow the
 * one policy answer. Nothing here weakens a boundary — an unconfigured cloud
 * provider is still refused, and an endpoint whose URL is public is still reclassified.
 */
describe("gatewayInferenceProvider — PR-A2 Development and Clinical modes", () => {
  function cloudThenLocal() {
    h.generateAiResponse
      .mockReset()
      .mockResolvedValueOnce(localAnswer())
      .mockResolvedValue(cloudAnswer());
    h.requestStructuredReport.mockResolvedValue(structured("Cloud answer."));
  }

  it("Development: the admin's enablement alone no longer reaches the cloud provider", async () => {
    cloudThenLocal();
    h.ops = { nightVisionProvider: "deepseek", deepseekCloudVisionAllowed: true };
    h.policy = {
      mode: "development",
      cloudVisionAllowed: true,
      requireAttestation: false,
      strictAudit: false,
    };
    const out = await gatewayInferenceProvider.infer(input());
    // Stage 2: the unattended lane sends nothing cloud. A checkbox a cron tick reads is
    // not somebody agreeing to move this patient's images.
    expect(providersCalled()).toEqual(["ollama"]);
    expect(h.audit).toHaveLength(2);
    expect(h.audit[1]).toMatchObject({ provider: "deepseek", success: false, numImages: 2 });
    // Named as the withholding reason for THIS mode, so the row cannot be misread as
    // the Clinical rule firing: Development mode demands no attestation, and the lane
    // still refuses to egress without one.
    expect(String(h.audit[1].safeFailureReason)).toContain("NIGHT_LANE_CLOUD_FRAMES_WITHHELD");
    expect(out.provenance.detail).toContain("FRAMES_WITHHELD_UNATTESTED");
    // The draft stays the local answer, attributed to the model that produced it.
    const chain = await (
      h.requestStructuredReport.mock.calls[0] as unknown as [
        unknown,
        { selectChain: () => Promise<Array<{ provider: string; model: string; isLocal: boolean }>> },
      ]
    )[1].selectChain();
    expect(chain[0].provider).toBe("ollama");
    expect(chain[0].isLocal).toBe(true);
    expect(out.draft.impression.length).toBeGreaterThan(0);
  });

  it("Development: the same run WITH a clinician attestation still reaches the cloud provider", async () => {
    // The positive control the case above needs. Without it, "Development mode closed
    // the automatic send" and "this seam can never reach a cloud model" pass
    // identically, and a later change that welded the seam shut would read as
    // compliance instead of a regression. The seam stays for an attested, per-request
    // call: images chosen for one study by a named person.
    cloudThenLocal();
    h.ops = { nightVisionProvider: "deepseek", deepseekCloudVisionAllowed: true };
    h.policy = {
      mode: "development",
      cloudVisionAllowed: true,
      requireAttestation: false,
      strictAudit: false,
    };
    await gatewayInferenceProvider.infer(
      input({ imageConsent: { attestedBy: "staff-user:12", attestedAt: "2026-10-19T03:00:00.000Z" } }),
    );
    expect(providersCalled()).toEqual(["ollama", "deepseek"]);
    // Two rows, both sends, no refusal: a refusal beside an attestation that named it
    // would mean the attestation was ignored.
    expect(h.audit).toHaveLength(2);
    expect(h.audit.every((r) => r.success === true)).toBe(true);
    const chain = await (
      h.requestStructuredReport.mock.calls[0] as unknown as [
        unknown,
        { selectChain: () => Promise<Array<{ provider: string }>> },
      ]
    )[1].selectChain();
    expect(chain[0].provider).toBe("deepseek");
  });

  it("Development without the opt-in still sends nothing cloud — the mode is not the permission", async () => {
    h.ops = { nightVisionProvider: "deepseek", deepseekCloudVisionAllowed: false };
    h.policy = {
      mode: "development",
      cloudVisionAllowed: false,
      requireAttestation: false,
      strictAudit: false,
    };
    await gatewayInferenceProvider.infer(input());
    expect(providersCalled()).toEqual(["ollama"]);
    expect(h.audit).toHaveLength(1);
  });

  it("Clinical: an unfiled audit row keeps the cloud answer out of the draft", async () => {
    cloudThenLocal();
    h.ops = { nightVisionProvider: "deepseek", deepseekCloudVisionAllowed: true };
    h.policy = {
      mode: "clinical",
      cloudVisionAllowed: true,
      requireAttestation: true,
      strictAudit: true,
    };
    h.auditFiled = false;
    await gatewayInferenceProvider.infer(
      input({ imageConsent: { attestedBy: "staff-user:12", attestedAt: "2026-10-19T03:00:00.000Z" } }),
    );
    // The send itself already happened — nothing here unsends it. What Clinical mode
    // refuses to do is present an external answer nobody can account for.
    expect(providersCalled()).toEqual(["ollama", "deepseek"]);
    const chain = await (
      h.requestStructuredReport.mock.calls[0] as unknown as [
        unknown,
        { selectChain: () => Promise<Array<{ provider: string }>> },
      ]
    )[1].selectChain();
    expect(chain[0].provider).toBe("ollama");
  });

  it("Development: the same unfiled audit row does NOT withhold the answer", async () => {
    cloudThenLocal();
    h.ops = { nightVisionProvider: "deepseek", deepseekCloudVisionAllowed: true };
    h.policy = {
      mode: "development",
      cloudVisionAllowed: true,
      requireAttestation: false,
      strictAudit: false,
    };
    h.auditFiled = false;
    // Attested, so this reaches the arm the assertion is about. An unfiled row only
    // matters for an answer that was actually sent.
    await gatewayInferenceProvider.infer(
      input({ imageConsent: { attestedBy: "staff-user:12", attestedAt: "2026-10-19T03:00:00.000Z" } }),
    );
    // Best-effort auditing is the ruling for this mode; making it block would turn a
    // database outage into a clinical outage.
    const chain = await (
      h.requestStructuredReport.mock.calls[0] as unknown as [
        unknown,
        { selectChain: () => Promise<Array<{ provider: string }>> },
      ]
    )[1].selectChain();
    expect(chain[0].provider).toBe("deepseek");
  });

  it("Clinical keeps PR-A's behaviour exactly: attestation still required with the mode row absent", async () => {
    // The default policy in `beforeEach` is what a clinic that never touched the new
    // setting gets, and it must be identical to the reviewed PR-A behaviour.
    h.ops = { nightVisionProvider: "deepseek", deepseekCloudVisionAllowed: true };
    await gatewayInferenceProvider.infer(input());
    expect(providersCalled()).toEqual(["ollama"]);
    expect(h.audit).toHaveLength(2);
    expect(String(h.audit[1].safeFailureReason)).toContain("PHI_IMAGE_CLOUD_UNATTESTED");
  });

  it("a policy that never answered the attestation term is read as REQUIRED", async () => {
    // The term is tested as `!== false`, not `=== true`, and the difference only
    // shows when the field is missing: a partial or older policy must fall to the
    // strict side, or "the setting was not read" silently becomes permission to
    // send a patient's frames to a vendor.
    cloudThenLocal();
    h.ops = { nightVisionProvider: "deepseek", deepseekCloudVisionAllowed: true };
    h.policy = { mode: "clinical", cloudVisionAllowed: true } as never;
    await gatewayInferenceProvider.infer(input());
    expect(providersCalled()).toEqual(["ollama"]);
    // The refusal is filed, which is the visible half of "the missing term meant
    // strict, not permissive".
    expect(h.audit).toHaveLength(2);
    expect(String(h.audit[1].safeFailureReason)).toContain("PHI_IMAGE_CLOUD_UNATTESTED");
  });
});

/**
 * What the overnight row is allowed to CLAIM about the answer, as distinct from
 * whether the send happened.
 *
 * The Ollama arm returns `success: true` for any HTTP 200 — including the one that
 * carries no answer text, which is what the clinic's vision endpoint did for
 * `qwen3-vl:8b` on 9 of 9 measured attempts (2026-10-21, docs/CARE_LOCAL_VISION_MODEL_BENCHMARK.md).
 * This table's `success` column means "the clinician was given usable text", so an
 * empty 200 has to be filed as the failure it is, using the same rule every
 * interactive writer already uses.
 */
describe("the image-send row claims only what the model produced", () => {
  function localRow() {
    const row = h.audit.find((r) => r.jobReference === "ai_shadow_job:4182");
    expect(row, "no image-send row was filed").toBeDefined();
    return row!;
  }

  it("files an HTTP 200 that carried no text as a failed generation", async () => {
    h.generateAiResponse.mockResolvedValue({ ...localAnswer(), text: "   " });
    await gatewayInferenceProvider.infer(input());
    expect(localRow().success).toBe(false);
    expect(String(localRow().safeFailureReason)).toMatch(/no usable clinical content/i);
  });

  it("files a draft with real content as the success it is", async () => {
    await gatewayInferenceProvider.infer(input());
    expect(localRow().success).toBe(true);
    expect(localRow().safeFailureReason).toBeNull();
  });

  it("keeps a transport failure worded exactly as before", async () => {
    h.generateAiResponse.mockResolvedValue({
      ...localAnswer(), success: false, text: "", error: "upstream 503",
    });
    await gatewayInferenceProvider.infer(input());
    expect(localRow().success).toBe(false);
    expect(String(localRow().safeFailureReason)).toContain("upstream 503");
  });

  it("applies the same rule to the cloud arm's row", async () => {
    h.ops = { nightVisionProvider: "deepseek", deepseekCloudVisionAllowed: true };
    h.policy = { mode: "development", cloudVisionAllowed: true, requireAttestation: false, strictAudit: false };
    h.generateAiResponse.mockReset();
    h.generateAiResponse.mockImplementation(async (provider: string) =>
      provider === "deepseek" ? { ...cloudAnswer(), text: "" } : localAnswer(),
    );
    await gatewayInferenceProvider.infer(input({ imageConsent: { attestedBy: "staff-user:12", attestedAt: "2026-10-19T03:00:00.000Z" } }));
    const cloudRow = h.audit.find((r) => r.provider === "deepseek");
    expect(cloudRow, "the cloud arm filed no row").toBeDefined();
    expect(cloudRow!.success).toBe(false);
    expect(String(cloudRow!.safeFailureReason)).toMatch(/no usable clinical content/i);
  });

  /**
   * The shape the owner actually read on 2026-12-05. Non-empty text, a valid
   * contract envelope, and nothing in it — which "is the answer non-empty" cannot see
   * and which every row of that night filed as a successful generation.
   */
  it("files a 200 whose draft envelope was empty as a failed generation", async () => {
    h.generateAiResponse.mockResolvedValue({
      ...localAnswer(),
      text: '{"studyContext":{"studyInstanceUid":"x","imageCount":2},"findings":[],"measurements":[],"impression":[]}',
    });
    await gatewayInferenceProvider.infer(input());
    expect(localRow().success).toBe(false);
    expect(String(localRow().safeFailureReason)).toMatch(/no usable clinical content/i);
  });

  it("files prose that is not a contract draft as a failed generation", async () => {
    // This is the 2026-11-26 case: HTTP 200, text, and PARSE_FAILED downstream. The
    // gateway rejects the answer, so the egress row may not claim it produced one.
    h.generateAiResponse.mockResolvedValue({
      ...localAnswer(),
      text: "I am unable to review these images without a clinical question.",
    });
    await gatewayInferenceProvider.infer(input());
    expect(localRow().success).toBe(false);
    expect(String(localRow().safeFailureReason)).toMatch(/no usable clinical content/i);
  });

  it("counts a finding that carries no words as no finding", async () => {
    h.generateAiResponse.mockResolvedValue({
      ...localAnswer(),
      text: '{"findings":[{"key":"f1","text":"   "}],"impression":[]}',
    });
    await gatewayInferenceProvider.infer(input());
    expect(localRow().success).toBe(false);
  });

  it("accepts findings alone, and an honest nil impression alone", async () => {
    // Positive control for the three cases above: the rule is "something a clinician
    // could read", not "the JSON parsed". A draft with only findings is usable, and so
    // is the shipped prompt's own nil-review sentence with no findings at all —
    // refusing that would file the honest answer as a failure.
    h.generateAiResponse.mockResolvedValue({
      ...localAnswer(),
      text: '{"findings":[{"key":"f1","text":"Lateral ventricles are normal in size."}],"impression":[]}',
    });
    await gatewayInferenceProvider.infer(input());
    expect(localRow().success).toBe(true);

    h.audit.length = 0;
    h.generateAiResponse.mockResolvedValue({
      ...localAnswer(),
      text: '{"findings":[],"impression":["No significant abnormality identified on the supplied images."]}',
    });
    await gatewayInferenceProvider.infer(input());
    expect(localRow().success).toBe(true);
  });
});
