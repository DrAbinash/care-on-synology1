/**
 * Development-mode PHI relaxation (owner ruling) — the as-is cloud send, proven
 * at every layer that touches it.
 *
 * WHAT THE OWNER RULED
 * The clinic is a single-owner deployment in clinical evaluation. In Development
 * security mode (`aiSecurityMode === "development"`) PHI may leave for the cloud
 * vendor as-is, so the vision trial can be judged on real studies without
 * standing up the on-premises OCR read first — and anything that DOES leave must
 * be labelled for exactly what happened to it, never as a checked send.
 *
 * WHAT THIS FILE PINS
 *  - the gate: in `developmentMode`, pixels go without a `PixelEgressProof`
 *    (posture stays `not_verified`) and detected identifiers go unscrubbed
 *    (posture `identifiers_sent_as_is`); every permission/payload refusal is
 *    unchanged; a real proof still wins;
 *  - the adapter: the mode is resolved by the adapter itself (never from the
 *    request), the proof build — and with it the on-premises OCR pass — is
 *    skipped, and the caller's own bytes reach the wire;
 *  - the trial: `runDeepSeekVisionAbTrial` forwards the mode, so the
 *    /vision-trial screen gets the same relaxation from the route's own policy
 *    read;
 *  - paired arms: the same fixture with the mode NOT development refuses —
 *    exactly as the clinical-mode suites pin elsewhere — so "relaxed" here can
 *    never mean "gone".
 *
 * The REAL `assertGatewayPrivacy` runs in every case; only the security-policy
 * resolver and the transport are injected.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  globalSettings: null as string | null,
  qwenEncryptedKey: "test-key" as string | null,
  qwenEndpointUrl: "https://dashscope.example.com/compatible-mode/v1" as string | null,
  qwenIsEnabled: true,
  forcedPolicy: null as null | {
    mode: "development" | "clinical";
    cloudVisionAllowed: boolean;
    requireAttestation: boolean;
    strictAudit: boolean;
  },
  deidentifyCalls: 0,
}));

const chatSpy = vi.hoisted(() => vi.fn());

vi.mock("drizzle-orm", () => ({
  eq: (_col: unknown, value: unknown) => ({ provider: value }),
  and: (...parts: unknown[]) => parts,
  inArray: (...parts: unknown[]) => parts,
}));

vi.mock("@workspace/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (cond: { provider?: unknown }) => ({
          limit: async () => {
            const provider = String(cond?.provider ?? "");
            if (provider === "__global__") {
              return h.globalSettings ? [{ settingsJson: h.globalSettings }] : [];
            }
            if (provider === "qwen") {
              return [
                {
                  encryptedApiKey: h.qwenEncryptedKey,
                  endpointUrl: h.qwenEndpointUrl,
                  isEnabled: h.qwenIsEnabled,
                },
              ];
            }
            return [];
          },
        }),
      }),
    }),
  },
  aiProviderSettingsTable: {
    provider: "provider",
    settingsJson: "settings_json",
    encryptedApiKey: "encrypted_api_key",
    defaultModel: "default_model",
    endpointUrl: "endpoint_url",
    isEnabled: "is_enabled",
  },
  aiModelRoutesTable: { taskKey: "task_key", provider: "provider", model: "model" },
}));

vi.mock("@workspace/crypto", () => ({
  decryptSecret: (s: string) => `decrypted(${s})`,
  encryptSecret: (s: string) => s,
}));

vi.mock("@workspace/ai-providers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@workspace/ai-providers")>();
  return { ...actual, openAiCompatibleChat: chatSpy };
});

vi.mock("../../ai/aiSecurityPolicy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../ai/aiSecurityPolicy")>();
  return {
    ...actual,
    resolveAiSecurityPolicy: async () =>
      h.forcedPolicy ?? {
        mode: "clinical" as const,
        cloudVisionAllowed: false,
        requireAttestation: true,
        strictAudit: true,
      },
  };
});

import {
  assertGatewayPrivacy,
  type PixelEgressProof,
} from "./gatewayPrivacy";
import {
  QwenComposerAdapter,
  __setComposerCloudVisionDepsForTests,
} from "./compatibleComposerAdapters";
import { runDeepSeekVisionAbTrial } from "./deepseekVisionTrial";
import type { ComposerProviderImage, ComposerProviderName } from "./types";

const JPEG: ComposerProviderImage = { mimeType: "image/jpeg", base64: "AAAA" };

const CLINICAL_PROMPT =
  "46-year-old male. Low back pain for 3 months with right-sided radicular referral.";

const PHI_PROMPT = [
  "CLINICAL INFORMATION",
  "Patient: Ramesh Kumar",
  "UHID: 45812",
  "Low back pain radiating to the right leg.",
].join("\n");

function devPolicy() {
  return {
    mode: "development" as const,
    cloudVisionAllowed: true,
    requireAttestation: false,
    strictAudit: false,
  };
}

beforeEach(() => {
  chatSpy.mockReset();
  h.globalSettings = null;
  h.qwenEncryptedKey = "test-key";
  h.qwenEndpointUrl = "https://dashscope.example.com/compatible-mode/v1";
  h.qwenIsEnabled = true;
  h.forcedPolicy = null;
  h.deidentifyCalls = 0;
  delete process.env.QWEN_API_KEY;
  delete process.env.DASHSCOPE_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  // If any arm under test reaches for the on-premises de-identification pass in
  // Development mode, it answers with a refusal AND a counted call — the count
  // is what the dev-mode assertions check, and the refusal is what a clinical
  // caller would (correctly) surface.
  __setComposerCloudVisionDepsForTests({
    deidentify: async () => {
      h.deidentifyCalls += 1;
      return {
        ok: false as const,
        safeError: "deidentify_ran_in_dev",
        detail: "the on-premises pass must not run in Development mode",
      };
    },
  });
});

afterEach(() => {
  delete process.env.QWEN_API_KEY;
  delete process.env.DASHSCOPE_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  __setComposerCloudVisionDepsForTests(null);
});

describe("assertGatewayPrivacy — Development mode sends as-is and says so", () => {
  it("passes cloud pixels with no proof, posture not_verified, bytes untouched", async () => {
    const r = await assertGatewayPrivacy({
      provider: "deepseek",
      userPrompt: CLINICAL_PROMPT,
      images: [JPEG],
      filenames: ["lumbar-sag.jpg"],
      cloudVisionAllowed: true,
      developmentMode: true,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.pixelPosture).toBe("not_verified");
    expect(r.images).toHaveLength(1);
    expect(r.images[0].base64).toBe(JPEG.base64);
    expect(r.textPosture).toBe("clean_undetected");
    expect(r.rawDicomExcluded).toBe(true);
  });

  it("still flags possible burned-in identifiers it can see", async () => {
    const r = await assertGatewayPrivacy({
      provider: "deepseek",
      userPrompt: CLINICAL_PROMPT,
      images: [JPEG],
      filenames: ["UHID-45812-scan.jpg"],
      cloudVisionAllowed: true,
      developmentMode: true,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.burnedInPhiFlags).toContain("possible_burned_in_identifier_text");
  });

  it("sends detected PHI text unscrubbed and labels it identifiers_sent_as_is", async () => {
    const r = await assertGatewayPrivacy({
      provider: "deepseek",
      userPrompt: PHI_PROMPT,
      cloudVisionAllowed: true,
      developmentMode: true,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.textPosture).toBe("identifiers_sent_as_is");
    expect(r.userPrompt).toBe(PHI_PROMPT);
    expect(r.userPrompt).toContain("Ramesh Kumar");
    expect(r.phiCategories.length).toBeGreaterThan(0);
  });

  it("paired arm: the same pixels refuse without developmentMode", async () => {
    const r = await assertGatewayPrivacy({
      provider: "deepseek",
      userPrompt: CLINICAL_PROMPT,
      images: [JPEG],
      filenames: ["lumbar-sag.jpg"],
      cloudVisionAllowed: true,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.safeError).toBe("cloud_image_not_verified");
  });

  it("paired arm: the same PHI text refuses without developmentMode", async () => {
    const r = await assertGatewayPrivacy({
      provider: "deepseek",
      userPrompt: PHI_PROMPT,
      cloudVisionAllowed: true,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.safeError).toBe("PHI_TEXT_CLOUD_BLOCKED");
  });

  it("a real proof still wins in Development mode: verified_clean and the proof's bytes", async () => {
    const verified = { base64: "VkVSSUZJRURCWVRFUw==", mimeType: "image/jpeg" as const };
    const proof: PixelEgressProof = { posture: "clean", images: [verified] };
    const r = await assertGatewayPrivacy({
      provider: "deepseek",
      userPrompt: CLINICAL_PROMPT,
      images: [JPEG],
      cloudVisionAllowed: true,
      pixelProof: proof,
      developmentMode: true,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.pixelPosture).toBe("verified_clean");
    expect(r.images).toEqual([verified]);
    expect(r.images[0].base64).not.toBe(JPEG.base64);
  });

  it("Development mode does not unlock the permission doors", async () => {
    const noOptIn = await assertGatewayPrivacy({
      provider: "deepseek",
      userPrompt: CLINICAL_PROMPT,
      images: [JPEG],
      cloudVisionAllowed: false,
      developmentMode: true,
    });
    expect(noOptIn.ok).toBe(false);
    if (!noOptIn.ok) expect(noOptIn.safeError).toBe("cloud_vision_not_allowed");

    const notAllowed = await assertGatewayPrivacy({
      provider: "deepseek",
      userPrompt: CLINICAL_PROMPT,
      images: [JPEG],
      cloudVisionAllowed: true,
      cloudAllowed: false,
      developmentMode: true,
    });
    expect(notAllowed.ok).toBe(false);
    if (!notAllowed.ok) expect(notAllowed.safeError).toBe("cloud_provider_not_allowed");
  });

  it("Development mode does not unlock the payload doors", async () => {
    const dicom = await assertGatewayPrivacy({
      provider: "deepseek",
      userPrompt: CLINICAL_PROMPT,
      images: [
        { mimeType: "application/dicom" as unknown as ComposerProviderImage["mimeType"], base64: "AAAA" },
      ],
      cloudVisionAllowed: true,
      developmentMode: true,
    });
    expect(dicom.ok).toBe(false);
    if (!dicom.ok) expect(dicom.safeError).toBe("raw_dicom_upload_forbidden");

    const badMime = await assertGatewayPrivacy({
      provider: "deepseek",
      userPrompt: CLINICAL_PROMPT,
      images: [
        { mimeType: "application/pdf" as unknown as ComposerProviderImage["mimeType"], base64: "AAAA" },
      ],
      cloudVisionAllowed: true,
      developmentMode: true,
    });
    expect(badMime.ok).toBe(false);
    if (!badMime.ok) expect(badMime.safeError).toBe("cloud_image_mime_not_allowed");
  });

  it("an unrecognised provider is still refused by name in Development mode", async () => {
    const r = await assertGatewayPrivacy({
      provider: "gemini" as unknown as ComposerProviderName,
      userPrompt: CLINICAL_PROMPT,
      cloudVisionAllowed: true,
      developmentMode: true,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.safeError).toBe("composer_provider_not_supported");
  });

  it("the local arm is unchanged with the flag set: nothing egresses, nothing rewritten", async () => {
    const r = await assertGatewayPrivacy({
      provider: "ollama",
      userPrompt: PHI_PROMPT,
      developmentMode: true,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.cloud).toBe(false);
    expect(r.textPosture).toBe("not_applicable");
    expect(r.userPrompt).toBe(PHI_PROMPT);
    expect(r.pixelPosture).toBe("not_verified");
  });
});

describe("QwenComposerAdapter — the mode is resolved by the adapter, not the request", () => {
  it("in Development mode, images without a resolvable patient leave as-is", async () => {
    h.forcedPolicy = devPolicy();
    chatSpy.mockResolvedValue({
      ok: true,
      text: JSON.stringify({ findings: "F", impression: "I", recommendation: "" }),
      provider: "qwen",
      model: "qwen3-vl-plus",
      latencyMs: 40,
      usage: { promptTokens: 1200, completionTokens: 300, totalTokens: 1500 },
    });
    const adapter = new QwenComposerAdapter();
    const r = await adapter.compose({
      systemPrompt: "You are CARE's radiology reporting assistant.",
      userPrompt: CLINICAL_PROMPT,
      model: "qwen3-vl-plus",
      temperature: 0.1,
      timeoutMs: 30_000,
      images: [JPEG, JPEG],
      cloudVisionAllowed: true,
      // No patientIdentifiers on purpose — the exact request that dies
      // `cloud_image_not_verifiable` in Clinical mode below.
    });
    expect(r.ok).toBe(true);
    expect(r.ok && r.pixelPosture).toBe("not_verified");
    // The proof build never ran, so the wire carries the caller's own bytes.
    expect(h.deidentifyCalls).toBe(0);
    const sent = chatSpy.mock.calls[0][0] as {
      images?: Array<{ mimeType: string; base64: string }>;
    };
    expect(sent.images).toHaveLength(2);
    for (const img of sent.images ?? []) {
      expect(img.base64).toBe(JPEG.base64);
      expect(img.mimeType).toBe("image/jpeg");
    }
  });

  it("paired arm: in Clinical mode the same request is refused before anything is built", async () => {
    chatSpy.mockResolvedValue({
      ok: true,
      text: JSON.stringify({ findings: "F", impression: "I", recommendation: "" }),
      provider: "qwen",
      model: "qwen3-vl-plus",
      latencyMs: 40,
      usage: { promptTokens: 1200, completionTokens: 300, totalTokens: 1500 },
    });
    const adapter = new QwenComposerAdapter();
    const r = await adapter.compose({
      systemPrompt: "You are CARE's radiology reporting assistant.",
      userPrompt: CLINICAL_PROMPT,
      model: "qwen3-vl-plus",
      temperature: 0.1,
      timeoutMs: 30_000,
      images: [JPEG, JPEG],
      cloudVisionAllowed: true,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.safeError).toBe("cloud_image_not_verifiable");
    expect(chatSpy).not.toHaveBeenCalled();
  });

  it("in Development mode, PHI text reaches the wire unscrubbed", async () => {
    h.forcedPolicy = devPolicy();
    chatSpy.mockResolvedValue({
      ok: true,
      text: JSON.stringify({ findings: "F", impression: "I", recommendation: "" }),
      provider: "qwen",
      model: "qwen3-vl-plus",
      latencyMs: 40,
      usage: { promptTokens: 1200, completionTokens: 300, totalTokens: 1500 },
    });
    const adapter = new QwenComposerAdapter();
    const r = await adapter.compose({
      systemPrompt: "You are CARE's radiology reporting assistant.",
      userPrompt: PHI_PROMPT,
      model: "qwen3-vl-plus",
      temperature: 0.1,
      timeoutMs: 30_000,
    });
    expect(r.ok).toBe(true);
    const sent = chatSpy.mock.calls[0][0] as { userPrompt?: string };
    expect(sent.userPrompt).toBe(PHI_PROMPT);
    expect(sent.userPrompt).toContain("UHID: 45812");
  });

  it("paired arm: in Clinical mode PHI text is refused, not mailed", async () => {
    chatSpy.mockResolvedValue({
      ok: true,
      text: JSON.stringify({ findings: "F", impression: "I", recommendation: "" }),
      provider: "qwen",
      model: "qwen3-vl-plus",
      latencyMs: 40,
      usage: { promptTokens: 1200, completionTokens: 300, totalTokens: 1500 },
    });
    const adapter = new QwenComposerAdapter();
    const r = await adapter.compose({
      systemPrompt: "You are CARE's radiology reporting assistant.",
      userPrompt: PHI_PROMPT,
      model: "qwen3-vl-plus",
      temperature: 0.1,
      timeoutMs: 30_000,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.safeError).toBe("PHI_TEXT_CLOUD_BLOCKED");
    expect(chatSpy).not.toHaveBeenCalled();
  });

  it("in Development mode the vision opt-in is still demanded", async () => {
    h.forcedPolicy = { ...devPolicy(), cloudVisionAllowed: false };
    const adapter = new QwenComposerAdapter();
    const r = await adapter.compose({
      systemPrompt: "You are CARE's radiology reporting assistant.",
      userPrompt: CLINICAL_PROMPT,
      model: "qwen3-vl-plus",
      temperature: 0.1,
      timeoutMs: 30_000,
      images: [JPEG],
      cloudVisionAllowed: false,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.safeError).toBe("cloud_vision_not_allowed");
    expect(chatSpy).not.toHaveBeenCalled();
  });
});

describe("runDeepSeekVisionAbTrial — the trial screen forwards the mode", () => {
  const trialImages = [
    {
      mimeType: "image/jpeg" as const,
      base64: "AAAA",
      label: "trial arm image",
      filename: "lumbar-sag.jpg",
    },
  ];

  it("in Development mode the gate passes and the send reaches the provider check", async () => {
    h.forcedPolicy = devPolicy();
    const out = await runDeepSeekVisionAbTrial({
      images: trialImages,
      clinicalPrompt: CLINICAL_PROMPT,
      confirmCloudVisionTrial: true,
      cloudVisionAllowed: true,
      developmentMode: true,
      runLocal: false,
      runDeepSeek: true,
    });
    // No deepseek row and no env key: the gate has passed (dev relaxation) and the
    // run stopped at the credential check — the refusal AFTER the gate, never the
    // gate's own refusal.
    expect(out.deepseek?.safeError).toBe("deepseek_api_key_not_configured");
    expect(out.privacy.rawDicomExcluded).toBe(true);
    expect(out.privacy.pixelIdentifiers).toBe("not_verified");
    expect(out.privacy.textIdentifiers).toBe("clean_undetected");
    expect(out.sameImageCount).toBe(1);
  });

  it("paired arm: without the mode the same trial is refused by the gate", async () => {
    const out = await runDeepSeekVisionAbTrial({
      images: trialImages,
      clinicalPrompt: CLINICAL_PROMPT,
      confirmCloudVisionTrial: true,
      cloudVisionAllowed: true,
      developmentMode: false,
      runLocal: false,
      runDeepSeek: true,
    });
    expect(out.deepseek?.safeError).toBe("cloud_image_not_verified");
  });
});
