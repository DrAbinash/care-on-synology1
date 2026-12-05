/**
 * Thin cloud Composer adapters — translate ComposerProviderRequest into
 * @workspace/ai-providers shared OpenAI-compatible transport.
 * Do NOT own duplicate SDK clients / fetch / usage extraction.
 *
 * These three adapters are the only way composer text reaches a cloud vendor,
 * so they are where the two things CARE was missing are now enforced:
 *  - `assertGatewayPrivacy` runs before any network call (cloud-bound composer
 *    text previously bypassed every PHI control CARE has).
 *  - credentials resolve through `ai_provider_settings` first, like the rest of
 *    CARE, instead of environment-only (see cloudComposerConfig.ts), and a
 *    provider the admin has switched OFF there is refused rather than used.
 */
import {
  openAiCompatibleChat,
  assertVisionCapable,
  estimateUsageCostUsd,
  COMPATIBLE_PROVIDER_DEFAULTS,
  cloudReasoningBody,
  maxTokensWithThinking,
  type CompatibleChatResult,
  type CompatibleImagePart,
} from "@workspace/ai-providers";
import type {
  ComposerProviderAdapter,
  ComposerProviderCapabilities,
  ComposerProviderRequest,
  ComposerProviderResult,
  ComposerProviderName,
} from "./types";
import { modelCapabilities } from "./modelRegistry";
import { assertGatewayPrivacy, type PixelEgressProof } from "./gatewayPrivacy";
import { resolveCloudComposerConfig, type CloudComposerProvider } from "./cloudComposerConfig";
import { CLOUD_COMPOSER_MAX_OUTPUT_RETRY_TOKENS } from "../composerContextBudget";
import { resolveAiSecurityPolicy } from "../../ai/aiSecurityPolicy";
import {
  deidentifyImagesForCloudEgress,
  type PatientIdentifiers,
} from "../../ai/imageDeidentification";
import { createLocalBurnedInOcrRunner } from "../../ai/localBurnedInOcr";

type CloudId = CloudComposerProvider;

/**
 * Injectable seams for the cloud-vision egress proof, so tests can exercise the
 * wiring without a local OCR model. Production resolves these once per module
 * load; the runners themselves stay lazy (the OCR runner resolves the vision
 * model per call, and the de-identification gate only runs when pixels are
 * actually cleared to leave).
 */
type ComposerCloudVisionDeps = {
  deidentify: typeof deidentifyImagesForCloudEgress;
  buildOcrRunner: typeof createLocalBurnedInOcrRunner;
};

const defaultCloudVisionDeps: ComposerCloudVisionDeps = {
  deidentify: deidentifyImagesForCloudEgress,
  buildOcrRunner: createLocalBurnedInOcrRunner,
};

let cloudVisionDeps: ComposerCloudVisionDeps = defaultCloudVisionDeps;

/** Test-only: swap or restore the egress-proof dependencies. */
export function __setComposerCloudVisionDepsForTests(
  deps: Partial<ComposerCloudVisionDeps> | null,
): void {
  cloudVisionDeps = deps ? { ...defaultCloudVisionDeps, ...deps } : defaultCloudVisionDeps;
}

/**
 * Produce the pixel egress proof for the EXACT bytes about to be sent.
 *
 * This is the wiring `assertGatewayPrivacy` demanded and every composer cloud send
 * went through: the gate refuses pixels unless a `PixelEgressProof` accompanies
 * them — the one exception being the owner-ruled Development security mode, where
 * the caller skips this builder and sends as-is, and the posture row honestly reads
 * `not_verified` (Clinical mode keeps the demand). The proof is
 * built here — inside the adapter, from the request's own images — rather than
 * accepted from the caller, so no future call site can forget it, forge it, or
 * verify one set of bytes and send another.
 *
 * Fail closed on every limb: no identifiers (the engine could not resolve the
 * patient), a re-encode failure, or an on-premises model that cannot read the
 * image all refuse the send. A clinic with no local vision model gets honest
 * text-only cloud AI, never a silently weaker privacy control.
 */
async function buildPixelEgressProof(
  provider: CloudId,
  images: NonNullable<ComposerProviderRequest["images"]>,
  identifiers: PatientIdentifiers | undefined,
): Promise<{ ok: true; proof: PixelEgressProof } | { ok: false; safeError: string; detail: string }> {
  if (!identifiers) {
    return {
      ok: false,
      safeError: "cloud_image_not_verifiable",
      detail:
        "The patient behind this study could not be resolved, so the images cannot be "
        + "verified free of that patient's identifiers. Nothing was sent to "
        + provider
        + ". Link the study to a patient record, or keep this draft on a local provider.",
    };
  }
  const deidentified = await cloudVisionDeps.deidentify(
    {
      images: images.map((i) => ({ base64: i.base64, mimeType: i.mimeType })),
      identifiers,
      runLocalOcr: cloudVisionDeps.buildOcrRunner(),
    },
  );
  if (!deidentified.ok) {
    return { ok: false, safeError: deidentified.safeError, detail: deidentified.detail };
  }
  return {
    ok: true,
    proof: {
      posture: "clean",
      images: deidentified.images.map((i) => ({ base64: i.base64, mimeType: i.mimeType })),
    },
  };
}

function failed(
  provider: CloudId,
  model: string,
  safeError: string,
  detail?: string,
): ComposerProviderResult {
  return {
    ok: false,
    provider,
    model,
    safeError,
    latencyMs: 0,
    execution: "CLOUD",
    ...(detail ? { detail } : {}),
  };
}

async function composeViaSharedTransport(
  provider: CloudId,
  request: ComposerProviderRequest,
): Promise<ComposerProviderResult> {
  // The Composer's own model setting wins; then the model named in AI Provider
  // Settings; then the vendor default. The middle term is new: without it a
  // clinic that configured its model in one screen and left the other alone got
  // a draft from a model neither of them named.
  const cfg = await resolveCloudComposerConfig(provider);
  const model =
    (request.model || "").trim() || cfg.defaultModel || COMPATIBLE_PROVIDER_DEFAULTS[provider]?.defaultModel || "";
  const imageCount = request.images?.length ?? 0;
  const execution = "CLOUD" as const;

  if (imageCount > 0) {
    const vis = assertVisionCapable(provider, model);
    if (!vis.ok) {
      return {
        ok: false,
        provider,
        model,
        safeError: vis.safeError,
        latencyMs: 0,
        execution,
      };
    }
  }

  // ─── Which provider may be used at all ─────────────────────────────────────
  // Resolved before the privacy gate on purpose: PHI detection and image
  // verification are the expensive steps, and neither should run for a provider
  // the admin has switched off. Nothing here dials out — this is one settings
  // read — so no clinical text is exposed by ordering it first.
  if (!cfg.apiKey) {
    return failed(
      provider,
      model,
      `${provider}_api_key_not_configured`,
      "No API key found for this provider in AI Provider Settings or the environment.",
    );
  }
  if (!cfg.baseURL) {
    return failed(
      provider,
      model,
      `${provider}_endpoint_not_configured`,
      `No endpoint configured for ${provider}.`,
    );
  }
  // `enabled === false` is a stored row that says OFF. The rest of CARE already
  // refuses on it (`resolveInteractiveTarget`, `/generate`); the composer read
  // only the key and ignored the switch, so the same settings screen produced a
  // working draft here and a "provider is disabled" error there.
  // `null` (no row) is not a statement about enablement and stays allowed, so a
  // clinic that configured its key through the environment is not switched off
  // by a check that was never shown to it.
  if (cfg.enabled === false) {
    return failed(
      provider,
      model,
      `${provider}_provider_disabled`,
      `${provider} is switched OFF in AI Provider Settings. Enable it there, or select a provider that is on.`,
    );
  }

  // ─── Privacy gate: runs before the request exists on the wire ───────────────
  // The gate may redact identifier VALUES (never clinical content) and returns
  // the exact text that is allowed to leave. Anything it refuses is refused
  // here, not silently sent.
  //
  // ─── Pixel proof: produced HERE, for THESE bytes ──────────────────────────
  // An opt-in and a MIME check are permissions, not inspections. The gate
  // demands the record of an inspection (`PixelEgressProof`), and the proof is
  // built immediately above it so the bytes verified are the bytes sent. Only
  // built when the flag says pixels may leave at all — a request without
  // `cloudVisionAllowed` is refused by the gate below without spending an
  // on-premises OCR pass on images that are going nowhere.
  //
  // The security mode is read HERE, once per send, from the same resolver every
  // other cloud path asks — never from the request, which could grant itself the
  // relaxation. In Development mode the owner's as-is ruling applies: the proof
  // (and the local OCR pass it needs) is skipped, the gate is told the mode, and
  // the send it permits is recorded as `not_verified`, never as checked.
  const securityPolicy = await resolveAiSecurityPolicy();
  const developmentMode = securityPolicy.mode === "development";
  let pixelProof: PixelEgressProof | null = null;
  if (imageCount > 0 && request.cloudVisionAllowed === true && !developmentMode) {
    const proofResult = await buildPixelEgressProof(provider, request.images ?? [], request.patientIdentifiers);
    if (!proofResult.ok) {
      return failed(provider, model, proofResult.safeError, proofResult.detail);
    }
    pixelProof = proofResult.proof;
  }

  const privacy = await assertGatewayPrivacy({
    provider,
    systemPrompt: request.systemPrompt,
    userPrompt: request.userPrompt,
    images: request.images,
    cloudVisionAllowed: request.cloudVisionAllowed === true,
    pixelProof,
    developmentMode,
  });
  if (!privacy.ok) {
    return failed(provider, model, privacy.safeError, privacy.detail);
  }

  // The gate returns the exact bytes that cleared verification — a re-encoded,
  // metadata-stripped set, not the ones it was shown. Taking them from
  // `request.images` instead would inspect one image and send another, the same
  // way sending `request.userPrompt` rather than `privacy.userPrompt` would
  // un-redact text the gate had just scrubbed.
  const images: CompatibleImagePart[] | undefined = privacy.images.map((i) => ({
    mimeType: i.mimeType,
    base64: i.base64,
  }));

  // ─── Thinking: the clinic's knob, not a constant ────────────────────────────
  // This used to be `provider === "qwen" ? { enable_thinking: false }`, applied to
  // every Qwen model on every job, which is how a reasoning model ended up
  // reporting a radiology draft it had been forbidden from reasoning about. The
  // level now comes from AI Provider Settings, and the output allowance grows to
  // cover it: thinking tokens are billed out of `max_tokens`, so enabling a think
  // without widening the ceiling is how a report gets cut in half.
  const reasoning = cloudReasoningBody(provider, cfg.cloudReasoning);
  const answerTokens = request.maxTokens ?? null;
  const baseURL = cfg.baseURL;
  const apiKey = cfg.apiKey;

  const sendOnce = (answerAllowance: number | null): Promise<CompatibleChatResult> =>
    openAiCompatibleChat({
      provider,
      baseURL,
      apiKey,
      model,
      systemPrompt: privacy.systemPrompt,
      userPrompt: privacy.userPrompt,
      images,
      temperature: request.temperature,
      timeoutMs: request.timeoutMs,
      // "Output limits are configured": without this the vendor's own default
      // caps a long report mid-sentence and the JSON arrives unparseable.
      ...(answerAllowance != null
        ? { maxTokens: maxTokensWithThinking(answerAllowance, reasoning) }
        : {}),
      jsonMode: request.jsonMode !== false,
      ...(reasoning.needsStream ? { stream: true } : {}),
      extraBody: reasoning.body,
    });

  let r = await sendOnce(answerTokens);

  // One bounded retry, and only for the failure this file can actually fix.
  // `cloud_output_truncated` means the vendor ran out of room, not that the model
  // had nothing to say, and the room is a number CARE chose. Asking for double,
  // capped at the composer's own ceiling, converts the most common truncation
  // (a think that ate the answer) into a draft; a second `length` is reported as
  // the failure it is instead of silently shipping half a report.
  if (!r.ok && r.safeError === "cloud_output_truncated" && answerTokens != null) {
    const wider = Math.min(CLOUD_COMPOSER_MAX_OUTPUT_RETRY_TOKENS, answerTokens * 2);
    if (wider > answerTokens) r = await sendOnce(wider);
  }

  if (!r.ok) {
    // The cloud's own truncation code becomes the one the radiologist already has
    // words for. `jobStatusNotice.ts` explains `composer_output_truncated` as
    // "nothing was written to your report", which is exactly true here; passing
    // the transport code straight through would have shown a bare code instead.
    if (r.safeError === "cloud_output_truncated") {
      return {
        ok: false,
        provider,
        model: r.model,
        safeError: "composer_output_truncated",
        detail:
          `The cloud model reached its output limit part-way through and the answer was not `
          + `saved. CARE asked for ${maxTokensWithThinking(answerTokens ?? 0, reasoning)} output tokens `
          + `(the last ${reasoning.thinkingReserveTokens} of them reserved for the model's own `
          + `reasoning). ${reasoning.effort !== "off" ? "Lower the thinking level, or compose one section at a time." : "Compose one section at a time."}`,
        latencyMs: r.latencyMs,
        execution,
      };
    }
    return {
      ok: false,
      provider,
      model: r.model,
      safeError: r.safeError,
      latencyMs: r.latencyMs,
      execution,
    };
  }

  const usage = {
    promptTokens: r.usage.promptTokens,
    completionTokens: r.usage.completionTokens,
    totalTokens: r.usage.totalTokens,
    approximateCostUsd: estimateUsageCostUsd({
      provider,
      model: r.model,
      promptTokens: r.usage.promptTokens,
      completionTokens: r.usage.completionTokens,
    }),
  };

  return {
    ok: true,
    text: r.text,
    provider,
    model: r.model,
    latencyMs: r.latencyMs,
    execution,
    usage,
    // The posture the gate established for the pixels that left; the engine
    // records it in the job's provenance so "were these images checked?" is
    // answerable from the row. A Development-mode send carries no proof and is
    // recorded `not_verified` — an as-is send must not read as a checked one.
    ...(imageCount > 0
      ? { pixelPosture: pixelProof ? ("verified_clean" as const) : ("not_verified" as const) }
      : {}),
  };
}

function caps(provider: ComposerProviderName, model: string): ComposerProviderCapabilities {
  return modelCapabilities(provider, model);
}

export class QwenComposerAdapter implements ComposerProviderAdapter {
  readonly name = "qwen" as const;
  async getCapabilities(model: string) {
    return caps("qwen", model);
  }
  compose(request: ComposerProviderRequest) {
    return composeViaSharedTransport("qwen", request);
  }
}

export class DeepSeekComposerAdapter implements ComposerProviderAdapter {
  readonly name = "deepseek" as const;
  async getCapabilities(model: string) {
    return caps("deepseek", model);
  }
  compose(request: ComposerProviderRequest) {
    return composeViaSharedTransport("deepseek", request);
  }
}

export class OpenAiComposerAdapter implements ComposerProviderAdapter {
  readonly name = "openai" as const;
  async getCapabilities(model: string) {
    return caps("openai", model);
  }
  compose(request: ComposerProviderRequest) {
    return composeViaSharedTransport("openai", request);
  }
}

export class ZaiComposerAdapter implements ComposerProviderAdapter {
  readonly name = "zai" as const;
  async getCapabilities(model: string) {
    return caps("zai", model);
  }
  compose(request: ComposerProviderRequest) {
    return composeViaSharedTransport("zai", request);
  }
}
