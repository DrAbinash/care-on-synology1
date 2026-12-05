/**
 * OpenAI-compatible AiProvider (DeepSeek / Qwen / OpenAI / Local OpenAI-Compatible).
 * Uses shared openAiCompatibleChat — no per-vendor SDK duplication.
 */
import type { AiProvider, AiProviderConfig, AiQueryOptions, AiQueryResult } from "./index";
import {
  openAiCompatibleChat,
  probeOpenAiCompatibleModels,
  COMPATIBLE_PROVIDER_DEFAULTS,
  isLocalOpenAiCompatibleProvider,
  type CompatibleImagePart,
} from "./openAiCompatible";
import { estimateUsageCostUsd } from "./pricing";
import { assertVisionCapable } from "./builtinModelCapabilities";
import { cloudReasoningBody, maxTokensWithThinking, readCloudReasoningSetting, type CloudReasoningEffort } from "./cloudReasoning";

export type OpenAiCompatibleProviderOptions = {
  allowEmptyApiKey?: boolean;
  /** Default false for local servers that may lack response_format support. */
  defaultJsonMode?: boolean;
  /**
   * Overrides the stored `ai_provider_settings` knob for this instance. Omitted
   * means "read the row", which is what makes the setting apply to every lane —
   * the composer builds its transport directly, while the interactive and
   * overnight lanes arrive here through a factory that never saw the setting.
   */
  cloudReasoning?: CloudReasoningEffort | null;
};

export class OpenAiCompatibleProvider implements AiProvider {
  config: AiProviderConfig;

  constructor(
    private providerName: string,
    private apiKey: string,
    private baseURL: string,
    config: AiProviderConfig,
    private opts: OpenAiCompatibleProviderOptions = {},
  ) {
    this.config = config;
  }

  async query(opts: AiQueryOptions): Promise<AiQueryResult> {
    const images: CompatibleImagePart[] = (opts.images ?? []).map((b64) => ({
      mimeType: "image/jpeg" as const,
      base64: b64,
    }));
    const defaults = COMPATIBLE_PROVIDER_DEFAULTS[this.providerName];
    const model = opts.model || defaults?.defaultModel || "unknown";
    // The clinic's thinking knob, read off the provider row that constructed this
    // instance. An unset row resolves to `off`, which is exactly the
    // `{ enable_thinking: false }` this line used to hardcode for Qwen, so the
    // lane changes only when an administrator changes it.
    const reasoning = cloudReasoningBody(
      this.providerName,
      this.opts.cloudReasoning ?? (await readCloudReasoningSetting(this.providerName)),
    );

    if (images.length > 0) {
      const vis = assertVisionCapable(this.providerName, model);
      if (!vis.ok) {
        return {
          text: "",
          success: false,
          error: vis.safeError,
          diagnostics: {
            provider: this.providerName,
            resolvedEndpoint: this.baseURL,
            model,
            numberOfImages: images.length,
            totalImageBytes: 0,
            promptLength: (opts.prompt ?? "").length,
            startedAt: new Date().toISOString(),
            elapsedMs: 0,
            httpStatus: null,
            responseLength: 0,
            finishReason: null,
            errorClass: "ModelNotVisionCapable",
            errorCode: "MODEL_NOT_VISION_CAPABLE",
            errorMessage: vis.safeError,
            timeoutStage: null,
            timeoutMsConfigured: opts.timeoutMs ?? null,
          },
        };
      }
    }

    const allowEmpty =
      this.opts.allowEmptyApiKey === true ||
      defaults?.allowEmptyApiKey === true ||
      isLocalOpenAiCompatibleProvider(this.providerName);

    const r = await openAiCompatibleChat({
      provider: this.providerName,
      baseURL: this.baseURL,
      apiKey: this.apiKey,
      model,
      userPrompt: opts.prompt,
      images: images.length > 0 ? images : undefined,
      temperature: opts.temperature,
      // The reasoning pass is paid for out of `max_tokens`, so the allowance the
      // caller asked for is the ANSWER allowance and the think sits on top of it.
      maxTokens: opts.maxTokens != null ? maxTokensWithThinking(opts.maxTokens, reasoning) : undefined,
      timeoutMs: opts.timeoutMs,
      jsonMode: this.opts.defaultJsonMode ?? false,
      allowEmptyApiKey: allowEmpty,
      ...(reasoning.needsStream ? { stream: true } : {}),
      extraBody: reasoning.body,
      // SECURITY: Enforce DNS binding and disable redirects for local providers.
      enforceLocalBinding: isLocalOpenAiCompatibleProvider(this.providerName),
    });

    const baseDiag = {
      provider: this.providerName,
      resolvedEndpoint: this.baseURL,
      model: r.model,
      numberOfImages: images.length,
      totalImageBytes: 0,
      promptLength: (opts.prompt ?? "").length,
      startedAt: new Date().toISOString(),
      elapsedMs: r.latencyMs,
      promptTokens: r.usage.promptTokens,
      completionTokens: r.usage.completionTokens,
      approximateCostUsd: estimateUsageCostUsd({
        provider: this.providerName,
        model: r.model,
        promptTokens: r.usage.promptTokens,
        completionTokens: r.usage.completionTokens,
      }),
      timeoutMsConfigured: opts.timeoutMs ?? null,
    };

    if (!r.ok) {
      return {
        text: "",
        success: false,
        error: r.safeError,
        diagnostics: {
          ...baseDiag,
          httpStatus: null,
          responseLength: 0,
          // Was the ANSWER truncated, or did the model never produce one? The
          // difference decides whether the fix is a bigger budget or a different
          // model, and "stop" written into this field by hand hid it.
          finishReason: r.finishReason ?? null,
          errorClass: "CompatibleProviderError",
          errorCode: r.safeError.split(":")[0] ?? "COMPATIBLE_PROVIDER_ERROR",
          errorMessage: r.safeError,
          timeoutStage: null,
        },
      };
    }

    return {
      text: r.text,
      success: true,
      diagnostics: {
        ...baseDiag,
        httpStatus: 200,
        responseLength: r.text.length,
        finishReason: r.finishReason ?? "stop",
        errorClass: null,
        errorCode: null,
        errorMessage: null,
        timeoutStage: null,
      },
    };
  }

  async testConnection(model?: string): Promise<{
    ok: boolean;
    message: string;
    availableModels?: string[];
  }> {
    const defaults = COMPATIBLE_PROVIDER_DEFAULTS[this.providerName];
    // OpenAI probe historically used gpt-4o-mini when model omitted.
    const probe =
      model ||
      (this.providerName === "openai" ? "gpt-4o-mini" : defaults?.defaultModel) ||
      "unknown";
    const allowEmpty =
      this.opts.allowEmptyApiKey === true ||
      defaults?.allowEmptyApiKey === true ||
      isLocalOpenAiCompatibleProvider(this.providerName);

    // A local OpenAI-compatible server has a cheap GET /models; ask it first so
    // "down", "needs a key" and "model not loaded" stop looking identical.
    // Cloud vendors are deliberately not probed — this adds no external call.
    let availableModels: string[] | undefined;
    let note = "";
    if (isLocalOpenAiCompatibleProvider(this.providerName)) {
      const listing = await probeOpenAiCompatibleModels(this.baseURL, {
        apiKey: this.apiKey,
        enforceLocalBinding: true,
      });
      if (listing.reachable) {
        availableModels = listing.models;
        if (listing.models.length > 0 && probe !== "unknown" && !listing.models.includes(probe)) {
          note = ` — server lists ${listing.models.length} model(s), "${probe}" is not one of them`;
        }
      } else if (listing.httpStatus == null || listing.httpStatus >= 500) {
        // No socket answer or a server-side failure: the chat call cannot succeed,
        // and waiting its 30s deadline only delays the operator's answer.
        return {
          ok: false,
          message: `local server unreachable at ${this.baseURL}/models (${listing.error})`,
        };
      } else {
        // 401/403/404 — the server is alive but /models is gated or unimplemented;
        // the chat completion below remains the real verdict.
        note = ` (GET /models: ${listing.error})`;
      }
    }

    // The probe asks the question the lane will actually ask. Without this the
    // Settings screen's green tick described a request the composer no longer
    // makes: a clinic that switched thinking ON would see "CONNECTED" from a
    // parameter-free probe and empty answers from every draft, and a clinic that
    // left it OFF would see a probe that relied on the vendor's default holding.
    const probeReasoning = cloudReasoningBody(
      this.providerName,
      this.opts.cloudReasoning ?? (await readCloudReasoningSetting(this.providerName)),
    );
    const r = await openAiCompatibleChat({
      provider: this.providerName,
      baseURL: this.baseURL,
      apiKey: this.apiKey,
      model: probe,
      userPrompt: "Reply with exactly the word: CONNECTED",
      temperature: 0,
      // Ten tokens is the ANSWER allowance; a thinking pass gets room on top, so
      // an enabled knob cannot make a working endpoint read as broken.
      maxTokens: maxTokensWithThinking(10, probeReasoning),
      timeoutMs: 30_000,
      jsonMode: false,
      allowEmptyApiKey: allowEmpty,
      ...(probeReasoning.needsStream ? { stream: true } : {}),
      extraBody: probeReasoning.body,
      enforceLocalBinding: isLocalOpenAiCompatibleProvider(this.providerName),
    });
    if (!r.ok) {
      // `empty_final_content` on a ten-token probe almost always means the model
      // is reachable and thinking: the vendor answered 200, spent the whole
      // budget on reasoning and left `content` empty. Saying only the code is
      // what made a working endpoint look broken (measured 2026-12-05 with
      // qwen4-35b-a3b), so the two cases are named apart here.
      if (r.safeError === "empty_final_content") {
        const thought = r.finishReason === "length";
        return {
          ok: false,
          message: thought
            ? `${r.safeError} — the endpoint answered, but the model used the whole 10-token probe on reasoning and wrote no answer. It is reachable; the probe is too small for a thinking model.`
            : `${r.safeError}${note}`,
        };
      }
      return { ok: false, message: `${r.safeError}${note}` };
    }
    return { ok: true, message: `${r.text.slice(0, 200)}${note}`, availableModels };
  }

  /**
   * Optional vision probe — sends a 1×1 JPEG data URI. Fail closed on error.
   * Does not expose secrets.
   */
  async testVision(model?: string): Promise<{ ok: boolean; message: string }> {
    const defaults = COMPATIBLE_PROVIDER_DEFAULTS[this.providerName];
    const probe = model || defaults?.defaultModel || "unknown";
    const vis = assertVisionCapable(this.providerName, probe);
    if (!vis.ok) {
      return { ok: false, message: vis.safeError };
    }
    // 1×1 white JPEG
    const tinyJpegBase64 =
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAGfAP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAQUCf//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQMBAT8Bf//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQIBAT8Bf//Z";
    const allowEmpty =
      this.opts.allowEmptyApiKey === true ||
      defaults?.allowEmptyApiKey === true ||
      isLocalOpenAiCompatibleProvider(this.providerName);
    // Same reasoning as the connection probe: a vision model that thinks must be
    // tested the way the composer will use it, or the tick describes a request
    // nothing ever sends. The clinic's `qwen4-35b-a3b` answers 200-empty at 16
    // tokens, which previously read as "vision not available" on a working model.
    const visionReasoning = cloudReasoningBody(
      this.providerName,
      this.opts.cloudReasoning ?? (await readCloudReasoningSetting(this.providerName)),
    );
    const r = await openAiCompatibleChat({
      provider: this.providerName,
      baseURL: this.baseURL,
      apiKey: this.apiKey,
      model: probe,
      userPrompt: "Reply with exactly the word: VISION_OK",
      images: [{ mimeType: "image/jpeg", base64: tinyJpegBase64 }],
      temperature: 0,
      maxTokens: maxTokensWithThinking(16, visionReasoning),
      timeoutMs: 60_000,
      jsonMode: false,
      allowEmptyApiKey: allowEmpty,
      ...(visionReasoning.needsStream ? { stream: true } : {}),
      extraBody: visionReasoning.body,
      enforceLocalBinding: isLocalOpenAiCompatibleProvider(this.providerName),
    });
    if (!r.ok) return { ok: false, message: r.safeError };
    return { ok: true, message: r.text.slice(0, 200) };
  }
}
