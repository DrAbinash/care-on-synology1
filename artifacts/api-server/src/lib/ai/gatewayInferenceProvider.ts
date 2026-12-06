/**
 * Gateway inference provider — Phase P2 / Gate G7 + overnight MRI hardening.
 *
 * Implements the P1 shadow-inference seam by calling the AI Gateway
 * (@workspace/ai-providers requestStructuredReport + generateAiResponse).
 *
 * Cloud overnight (Qwen/DeepSeek/OpenAI) is EXPERIMENTAL and opt-in only.
 * DEFAULT remains local Ollama / qwen3-vl:8b. No DeepSeek side-door imports.
 */
import { requestStructuredReport, defaultModelForProvider, listBuiltinModels, modelSupportsVision, PROVISIONAL_REPORT_JSON_SCHEMA } from "@workspace/ai-providers";
import type { ShadowInferenceProvider, ShadowInferenceInput, ShadowInferenceOutput } from "./shadowInference";
import { getOvernightVisionInferenceOptions } from "./overnightVisionConfig";
import { normalizeNightVisionModel } from "./overnightOpsControls";
import { classifyOvernightProviderFailure } from "./productionVisionPolicy";
import { recordImageSendAudit } from "./imageSendAudit";
import { resolveAiAuditOutcome } from "./aiAuditOutcome";
import { cachedOllamaModelDigest } from "./ollamaModelDigest";

const RADIOLOGY_TASK_KEY = "overnight_vision";
const P2_PROMPT_VERSION = "radiology-draft-mri-grounded-v2";

/** Exported for unit tests — overnight MRI grounding rules. */
export function buildRadiologyDraftPrompt(input: ShadowInferenceInput & { safeMode?: boolean }): string {
  const imageCount = input.images?.length ?? 0;
  const safeNote = input.safeMode
    ? [
        "",
        "SAFE MODE: Only ONE representative image is supplied.",
        "State clearly that this is a LIMITED REVIEW and does not represent review of the complete MRI examination.",
      ].join("\n")
    : "";
  return [
    "You are a radiology reporting assistant producing a STRUCTURED PROVISIONAL AI DRAFT only.",
    "This is NEVER a final report. A radiologist must review/edit/finalize separately.",
    "",
    "HARD GROUNDING RULES:",
    "1. Use ONLY the supplied study images and any clinical/history text included in this prompt.",
    "2. Do NOT invent patient demographics (age, sex), Study IDs, physician names, institution names, report numbers, or acquisition dates for the report body — even if OCR-like text appears in images.",
    "3. Do NOT invent measurements. If a measurement is not clearly readable on the supplied images, omit it or mark indeterminate.",
    "4. Do NOT claim contrast enhancement unless a supplied series/anchor is explicitly identified as post-contrast. Bright T1 alone is NOT proof of contrast.",
    "5. Do NOT state diffusion restriction unless both DWI and ADC evidence is available among the supplied images/anchors (or an evidence policy explicitly supports it). DWI hyperintensity alone without ADC → indeterminate, not definite restriction.",
    "6. Do NOT invent sequence names solely from appearance if metadata/anchors do not identify them.",
    "7. Do NOT manufacture normal findings for anatomy not adequately demonstrated on the supplied images.",
    "8. Limited screenshots/key images → wording appropriate to a LIMITED REVIEW (state limitations).",
    "9. Unsupported certainty → use 'indeterminate/not assessable on supplied images' rather than fabricating detail.",
    "10. Do NOT add generic recommendations (CSF analysis, oncology referral, neuropsychology, etc.) unless an explicit clinical rule or radiologist input in the prompt requires it.",
    "11. Do NOT claim institutional standards (AIIMS/Apollo/etc.).",
    "12. Do NOT expose chain-of-thought or reasoning. Output JSON only.",
    safeNote,
    "",
    `Study modality: ${input.modality ?? "unknown"}. ${imageCount} representative image(s) are provided.`,
    "Return ONLY JSON conforming to the provisional-report contract: { studyContext, findings[], measurements[], impression[] }.",
    "Every abnormal finding MUST include an evidence anchor referencing one of the provided image series/SOP UIDs.",
    "Do not invent series/SOP UIDs. If unsure, omit the finding or mark it indeterminate.",
    "Distinguish OBSERVATION (findings[]) from IMPRESSION (impression[]).",
    // Without the sweep the model answers findings:[] and echoes the safe-path sentence below as its entire impression — measured on real MR film (0 → 9 evidence-anchored findings).
    "FINDINGS SWEEP: findings[] must contain at least one entry per supplied image anchor that demonstrates interpretable anatomy — each entry's text states what that image actually shows, and a normal appearance phrased for the demonstrated anatomy is a valid, wanted observation. Anchor every entry to the image it reads via evidence[]. Leave findings[] empty ONLY when no supplied anchor demonstrates interpretable anatomy, and then the first impression line must say exactly that. " +
      "If the supplied images show no significant abnormality (or only a limited review is possible), still return a non-empty impression[] with a concise reviewable statement such as 'No significant abnormality identified on the supplied images — radiologist review required.' Do NOT invent anatomy-specific normal findings for sequences that were not demonstrated.",
    `Available image anchors: ${JSON.stringify(input.imageAnchors.slice(0, 20))}`,
  ].filter(Boolean).join("\n");
}

type NightMode = "local" | "deepseek" | "qwen" | "openai" | "ab";

/**
 * Did this refusal come from the SHAPE of the request body rather than from the
 * study, the model or the machine?
 *
 * Ollama before v0.5 has no structured-output decoding, and a request carrying a
 * JSON Schema object is answered with a 4xx instead of an answer — the same
 * rejection the voice composer documents and works around. A 404 is excluded:
 * that says the MODEL name is wrong, and resending 13 patient frames against a
 * missing model cannot fix it. Context and GPU refusals are excluded too, because
 * the provider already parsed them into their own codes — the body shape is not
 * what failed, and a retry spends the one resource that is short.
 */
function isSchemaShapeRejection(r: {
  diagnostics?: { httpStatus?: number | null; errorCode?: string | null } | null;
}): boolean {
  const status = r.diagnostics?.httpStatus ?? null;
  if (status === null || status < 400 || status > 499 || status === 404) return false;
  const code = r.diagnostics?.errorCode ?? null;
  return code === null || code === `HTTP_${status}`;
}

function resolveNightCloudProvider(mode: NightMode): "deepseek" | "qwen" | "openai" | null {
  if (mode === "deepseek" || mode === "qwen" || mode === "openai") return mode;
  if (mode === "ab") return "deepseek"; // A/B telemetry arm defaults to DeepSeek when opted in
  return null;
}

export { resolveNightCloudProvider };

/**
 * The models the Night Vision Provider setting may be paired with, per mode.
 *
 * Built from the capability table rather than typed into the Settings screen: the
 * repo has already been bitten by a second copy of a model list disagreeing with
 * the first, and here the list decides which vendor an MRI's frames go to. `ab`
 * resolves to DeepSeek (the telemetry arm's vendor), so it gets that provider's
 * rows — the panel must not offer a model the arm will never call.
 */
export function nightCloudModelOptions(
  mode: NightMode,
): Array<{ model: string; displayName: string; isDefault: boolean }> {
  const provider = resolveNightCloudProvider(mode);
  if (!provider) return [];
  const visionDefault = defaultModelForProvider(provider, true);
  return listBuiltinModels({ provider, vision: true }).map((row) => ({
    model: row.model,
    displayName: row.displayName,
    isDefault: row.model === visionDefault,
  }));
}

/**
 * Which cloud MODEL the night arm is allowed to put a patient's frames in front
 * of.
 *
 * Two different answers, deliberately kept apart:
 *  - `source: "default"` — the operator named nothing, so the capability table's
 *    first vision row for the provider is used. That is today's behaviour, and it
 *    is why this function exists: for qwen the "vision default" is
 *    `qwen3.7-plus`, the composer text model, chosen by row order rather than by
 *    anyone who wanted a vision draft.
 *  - `source: "operator"` — a name from Settings, honoured only if CARE's own
 *    capability table says that model can see.
 *
 * When the named model fails that check the answer is a refusal, not a
 * substitution. Sending to a different vendor model than the one the operator
 * chose would move patient images to an endpoint nobody authorized, and the audit
 * row would then name a model that was never in the settings screen. The refusal
 * is what gets recorded instead.
 */
export function resolveNightCloudModel(opts: {
  provider: "deepseek" | "qwen" | "openai";
  requested: unknown;
}): {
  model: string | null;
  source: "default" | "operator";
  requested: string | null;
  refusal: string | null;
} {
  const requested = normalizeNightVisionModel(opts.requested);
  if (!requested) {
    return {
      model:
        defaultModelForProvider(opts.provider, true)
        || (opts.provider === "deepseek" ? "deepseek-v4-flash-vision-exp" : "qwen3.7-plus"),
      source: "default",
      requested: null,
      refusal: null,
    };
  }
  if (!modelSupportsVision(opts.provider, requested)) {
    return {
      model: null,
      source: "operator",
      requested,
      refusal:
        `${requested} is not recorded as vision-capable for ${opts.provider}, so CARE will not`
        + " send patient images to it. Pick a model the provider can read images with.",
    };
  }
  return { model: requested, source: "operator", requested, refusal: null };
}

/**
 * Did this answer carry a draft, or only the shape of one?
 *
 * `resolveAiAuditOutcome` falls back to "the text is not empty", which is the right
 * rule for a prose route and the wrong rule here. This route's product is
 * `{studyContext, findings[], measurements[], impression[]}`, and two answers that
 * are not empty and are not a report both used to be filed as `Success: Yes` — the
 * free text that the JSON contract rejected (measured 2026-11-26: 7 studies, each
 * provider-OK, each PARSE_FAILED, each row spent as if it had been reported), and the
 * empty envelope a model returns when the grounding rules leave it nothing to say.
 * That is why a week of nightly drafts could read as a healthy lane: the column that
 * answers "did the radiologist get anything" was answering "did the HTTP call work".
 *
 * Judged on what the provider returned, not on the post-validation draft — this row
 * records the egress. A draft with no findings but a real impression line still
 * counts: the shipped prompt asks for exactly that when the images show nothing, and
 * refusing it would punish the honest answer.
 */
export function answerCarriesDraft(text: string | null | undefined): boolean {
  const raw = (text ?? "").replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  if (!raw) return false;
  let value: unknown;
  try {
    // Same tolerance the contract parser has: ```json fences and a sentence either
    // side of the object.
    const braces = raw.match(/\{[\s\S]*\}/);
    value = JSON.parse(braces ? braces[0] : raw);
  } catch {
    return false;
  }
  const obj = (value ?? {}) as Record<string, unknown>;
  const sayableLines = (v: unknown): string[] =>
    Array.isArray(v)
      ? v
        .map((row) =>
          typeof row === "string"
            ? row
            : String((row as Record<string, unknown> | null)?.text ?? ""),
        )
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
      : [];
  return sayableLines(obj.findings).length > 0 || sayableLines(obj.impression).length > 0;
}

export const gatewayInferenceProvider: ShadowInferenceProvider = {
  name: "ai-gateway-v1",
  async infer(input: ShadowInferenceInput): Promise<ShadowInferenceOutput> {
    const images = (input.images ?? []).map((i) => i.imageData);
    const vision = await getOvernightVisionInferenceOptions();
    let lastError: string | undefined;
    let lastDiag: {
      errorCode?: string | null;
      httpStatus?: number | null;
      elapsedMs?: number | null;
      responseLength?: number | null;
      thinkingLength?: number | null;
      evalCount?: number | null;
      promptEvalCount?: number | null;
      finishReason?: string | null;
      formatSent?: "schema" | "json" | null;
    } | null = null;

    const { generateAiResponse } = await import("@workspace/ai-providers");
    const prompt = buildRadiologyDraftPrompt({ ...input, safeMode: vision.policy.safeMode });

    let nightVisionProvider: NightMode = "local";
    let nightVisionModel: unknown = null;
    let cloudVisionAllowed = false;
    try {
      const { getOvernightOpsControls } = await import("./clinicalConfigService");
      const ops = await getOvernightOpsControls();
      nightVisionProvider = (ops.nightVisionProvider ?? "local") as NightMode;
      nightVisionModel = (ops as { nightVisionModel?: unknown }).nightVisionModel ?? null;
      cloudVisionAllowed =
        ops.deepseekCloudVisionAllowed === true ||
        (ops as { cloudVisionAllowed?: boolean }).cloudVisionAllowed === true;
    } catch {
      nightVisionProvider = "local";
    }

    // STAGE 1 PR-A2 — how strict this send is, from the one place that decides it.
    // The cloud-vision opt-in above is unchanged; what the mode adds is whether an
    // attestation is demanded at all, which is the term that made this arm
    // local-only in PR-A.
    const { resolveAiSecurityPolicy } = await import("./aiSecurityPolicy");
    const securityPolicy = await resolveAiSecurityPolicy();
    const attestationRequired = securityPolicy.requireAttestation !== false;

    // ALWAYS run local first — overnight default path unchanged.
    let authoritativeProvider = "ollama";
    let authoritativeModel = vision.model;
    const localVisionCall = (format: string | Record<string, unknown>) =>
      generateAiResponse("ollama", prompt, images, {
        model: vision.model,
        numCtx: vision.numCtx,
        think: vision.think,
        temperature: vision.temperature,
        maxTokens: vision.policy.maxTokens,
        endpointUrl: vision.endpointUrl,
        timeoutMs: vision.policy.timeoutMs,
        format,
      });

    // The contract below rejects anything that is not JSON, and until this line
    // the request never ASKED for JSON: a prompt sentence is a request, Ollama's
    // `format` is a guarantee. Measured on the clinic's own overnight lane 2026-11-26:
    // 7 studies answered in 28.2 s average, each one provider-OK, each one
    // PARSE_FAILED, and the row was spent as if it had been reported.
    let direct = await localVisionCall(PROVISIONAL_REPORT_JSON_SCHEMA);
    let schemaRejected: string | null = null;
    if (!direct.success && isSchemaShapeRejection(direct)) {
      schemaRejected = `${direct.diagnostics?.httpStatus ?? "?"}: ${String(direct.error ?? "").replace(/\s+/g, " ").slice(0, 160)}`;
      // One retry, bare json mode, so a pre-v0.5 Ollama still drafts instead of
      // failing the study. The frames are unchanged and stay on the LAN, which is
      // why this is not counted as a second egress in the audit row below.
      direct = await localVisionCall("json");
    }

    const cloudProvider = resolveNightCloudProvider(nightVisionProvider);
    // Which cloud model the named provider may be asked to use — resolved BEFORE
    // the gate below, because a model CARE cannot confirm can see is a reason not
    // to send, alongside the flag and the attestation.
    const cloudChoice = cloudProvider
      ? resolveNightCloudModel({ provider: cloudProvider, requested: nightVisionModel })
      : null;
    // STAGE 1 PR-A made the admin flag necessary; PR-A2 decided it was also
    // sufficient in Development mode. After the owner read a whole night of drafts on
    // 2026-12-05, neither: the unattended lane does not put patient frames in front of
    // a cloud model at all, in any mode.
    //
    // What this arm used to do: on `ops.deepseekCloudVisionAllowed` alone it re-sent
    // the SAME patient pixels a second time to a named cloud provider — including in
    // "ab" mode, where the cloud answer was only telemetry and the local answer stayed
    // authoritative. Two callers reach this seam: a cron tick (`shadowPipeline.ts:266`)
    // and an admin self-test (`aiPipelineSelfTest.ts:2058`), and both say in a comment
    // that they deliberately carry no `imageConsent`, because nobody in either room is
    // a clinician authorising this patient's pixels. Development mode did not satisfy
    // that rule — it bypassed it, from a settings checkbox an unattended job read as
    // someone else's decision.
    //
    // So the term that opens this door is the one an unattended job cannot produce.
    // The seam stays for a caller that carries a real attestation, which is the path
    // the owner asked for instead: images attached by hand, to one request, for a
    // study he selected, from the reporting workspace.
    //
    // Either way a refusal is still filed, because "we did not send it, and here is
    // why" is the answer an auditor needs; silence looks like an absent feature.
    const attested = input.imageConsent != null
      && String(input.imageConsent.attestedBy ?? "").trim() !== ""
      && String(input.imageConsent.attestedAt ?? "").trim() !== "";
    const mayCallCloud =
      cloudVisionAllowed &&
      attested &&
      images.length > 0 &&
      cloudProvider != null &&
      cloudChoice?.model != null &&
      (nightVisionProvider === "ab" ||
        nightVisionProvider === "deepseek" ||
        nightVisionProvider === "qwen" ||
        nightVisionProvider === "openai");

    // Every image reaching this provider is a frame rendered from the study in
    // Orthanc, so its provenance is stated rather than guessed.
    const imageSourceTypes = images.map(() => "DICOM");

    // A row per IMAGE send, which is the same rule `jobService` applies: a
    // text-only shadow run is not an image egress, and filing it as one would
    // make the census "how many patient frames left the clinic" unreadable.
    //
    // `direct.success` is the TRANSPORT verdict — the Ollama arm returns
    // `success: true` for any HTTP 200, including the one that carries no answer
    // text — so it cannot be written into a column that means "the clinician was
    // given usable text". Measured on the clinic's own endpoint 2026-10-21: one
    // installed vision model answered 200-empty on 9 of 9 attempts, and every one
    // of those rows used to be filed as a success. Same rule the interactive routes
    // use, so an overnight row and a keyboard row answer the question the same way.
    const directOutcome = resolveAiAuditOutcome({
      providerReportedSuccess: direct.success,
      identityVerified: true,
      answerText: direct.text,
      // Not-empty text is the right test for prose and the wrong test for this
      // route, whose product is a JSON draft — see `answerCarriesDraft`.
      usableContent: answerCarriesDraft(direct.text),
      providerError: direct.error,
    });
    if (images.length > 0) {
      await recordImageSendAudit(
        {
          studyInstanceUID: input.studyInstanceUid,
          provider: authoritativeProvider,
          model: authoritativeModel ?? null,
          resolvedUrl: vision.endpointUrl ?? null,
          executedLocality: direct.execution?.locality ?? null,
          numImages: images.length,
          imageSourceTypes,
          jobReference: input.jobReference ?? null,
          success: directOutcome.success,
          safeFailureReason: directOutcome.errorMessage,
        },
      );
    }

    // One refusal row per cloud arm that pointed at a study and did not send. Which
    // reason gets named is decided by what the operator can still act on: a blind
    // model name is a Settings error that is true for every study that night, while
    // the missing attestation is now true for every study by design. Report the first,
    // or the night rows would read "unattested" a hundred times and never say that
    // `qwen-max-latest` cannot see.
    //
    // Inside this guard `mayCallCloud` is false for exactly two reasons — the model
    // lookup refused, or nobody attested — so no send is ever left unexplained and no
    // send is explained twice.
    if (cloudVisionAllowed && images.length > 0 && cloudProvider && !mayCallCloud) {
      const reason = cloudChoice?.refusal
        ? `NIGHT_VISION_MODEL_NOT_VISION_CAPABLE — ${cloudChoice.refusal}`
        : attestationRequired
          ? "PHI_IMAGE_CLOUD_UNATTESTED — cloud vision is permitted for the clinic, but no clinician attested these patient-derived frames for this request."
          : "NIGHT_LANE_CLOUD_FRAMES_WITHHELD — the unattended overnight lane sends no patient frames to any cloud model, in either security mode: a cron tick has no clinician attestation, and Development mode is not one. To draft from images, select them in the reporting workspace and ask once from there.";
      await recordImageSendAudit(
        {
          studyInstanceUID: input.studyInstanceUid,
          provider: cloudProvider,
          model: cloudChoice?.model ?? cloudChoice?.requested ?? null,
          resolvedUrl: null,
          executedLocality: "cloud",
          numImages: images.length,
          imageSourceTypes,
          jobReference: input.jobReference ?? null,
          success: false,
          safeFailureReason: reason,
        },
      );
    }

    if (mayCallCloud && cloudProvider && cloudChoice?.model) {
      // Resolved once, above the gate: a `null` there is what refused this send,
      // and the name that reaches the vendor is the name the audit row below
      // files, so the two can never disagree.
      const cloudModel = cloudChoice.model;
      const cloud = await generateAiResponse(cloudProvider, prompt, images, {
        model: cloudModel,
        temperature: vision.temperature,
        maxTokens: vision.policy.maxTokens,
        timeoutMs: vision.policy.timeoutMs,
        cloudVisionAllowed: true,
        imageSourceTypes,
        consentAttestedPerRequest: attested,
        requireAttestation: attestationRequired,
      });
      const cloudOutcome = resolveAiAuditOutcome({
        providerReportedSuccess: cloud.success,
        identityVerified: true,
        answerText: cloud.text,
        // The same test the local row is held to, so a vendor that answered with an
        // empty envelope is not the one arm whose failure gets filed as a success.
        usableContent: answerCarriesDraft(cloud.text),
        providerError: cloud.error,
      });
      const cloudAudit = await recordImageSendAudit(
        {
          studyInstanceUID: input.studyInstanceUid,
          provider: cloudProvider,
          model: cloudModel,
          resolvedUrl: null,
          executedLocality: cloud.execution?.locality ?? "cloud",
          numImages: images.length,
          imageSourceTypes,
          jobReference: input.jobReference ?? null,
          // The attested human is named in the row that proves consent. The
          // identity itself is not stored: `attestedBy` is a user reference, and
          // an audit table is not where a name belongs when `user_id` exists.
          userId: null,
          success: cloudOutcome.success,
          safeFailureReason: cloudOutcome.errorMessage,
        },
      );
      // STAGE 1 PR-A2 — Clinical mode's audit enforcement, without touching local
      // inference. The cloud answer was already sent by the time the row failed to
      // write, so nothing here unsends it; what it refuses to do is let an
      // unaccounted-for external answer become the shadow draft. The local answer
      // stays, still attributed to the provider that actually produced it.
      const auditWithheld = securityPolicy.strictAudit && !cloudAudit.filed;
      // ab = telemetry only; local stays authoritative.
      if (nightVisionProvider !== "ab" && cloud.success && !auditWithheld) {
        direct = cloud;
        authoritativeProvider = cloudProvider;
        authoritativeModel = cloudModel;
      } else if (nightVisionProvider !== "ab" && !cloud.success && !direct.success) {
        // A failed cloud answer replacing a failed local answer is still an
        // honest attribution: `authoritativeProvider` records who is being
        // reported, and nothing here turns a refusal into a success.
        direct = cloud;
        authoritativeProvider = cloudProvider;
        authoritativeModel = cloudModel;
      }
    }

    lastError = direct.error;
    lastDiag = direct.diagnostics
      ? {
          errorCode: direct.diagnostics.errorCode,
          httpStatus: direct.diagnostics.httpStatus,
          elapsedMs: direct.diagnostics.elapsedMs,
          responseLength: direct.diagnostics.responseLength,
          thinkingLength: direct.diagnostics.thinkingLength,
          evalCount: direct.diagnostics.ollamaEvalCount,
          promptEvalCount: direct.diagnostics.ollamaPromptEvalCount,
          finishReason: direct.diagnostics.finishReason,
          formatSent: direct.diagnostics.formatSent ?? null,
        }
      : null;

    // Which structured-output enforcement actually rode the call, and whether the
    // schema attempt had to be downgraded. Without this an empty draft cannot be
    // read as "the model ignored the schema" vs "this Ollama cannot take a schema".
    const formatNote = schemaRejected
      ? `schema_rejected=${schemaRejected}; format=json (retry)`
      : `format=${lastDiag?.formatSent ?? "unknown"}`;

    // Which cloud model this job pointed at, and whether the name the operator
    // chose in Settings was the one used. An empty night draft otherwise reads the
    // same whether the vendor was asked, was refused by the attestation rule, or
    // was never reached because the configured model cannot see.
    const cloudNote = !cloudProvider
      ? "cloud=off"
      : cloudChoice?.refusal
        ? `cloud=${cloudProvider}:${cloudChoice.requested} REFUSED_NOT_VISION`
        : !attested
          // The reason a cloud-configured night still produced a local-only draft.
          // Without it the row reads as if the vendor had been asked.
          ? `cloud=${cloudProvider}:${cloudChoice?.model ?? "not_sent"} FRAMES_WITHHELD_UNATTESTED (${cloudChoice?.source ?? "n/a"})`
          : `cloud=${cloudProvider}:${cloudChoice?.model ?? "not_sent"} (${cloudChoice?.source ?? "n/a"})`;

    if (!direct.success) {
      const fail = classifyOvernightProviderFailure({
        success: false,
        httpStatus: lastDiag?.httpStatus,
        errorCode: lastDiag?.errorCode,
        errorMessage: lastError,
        responseLength: lastDiag?.responseLength,
        thinkingLength: lastDiag?.thinkingLength,
        evalCount: lastDiag?.evalCount,
        numPredict: vision.policy.maxTokens,
        finishReason: lastDiag?.finishReason,
        promptEvalCount: lastDiag?.promptEvalCount,
        numCtx: vision.numCtx,
      });
      return {
        draft: {
          studyContext: {
            studyInstanceUid: input.studyInstanceUid,
            modality: input.modality,
            imageCount: images.length,
          },
          findings: [],
          measurements: [],
          impression: [],
        },
        provenance: {
          modelVersion: authoritativeModel,
          modelDigest: null,
          provider: authoritativeProvider,
          degraded: true,
          detail: `${fail.detail}; ${formatNote}; ${cloudNote}`,
          failureCode: fail.code,
          failureDetail: fail.detail,
          resourceFailureCode:
            fail.code === "GPU_OUT_OF_MEMORY" || fail.code === "CONTEXT_BUDGET_EXCEEDED"
              ? fail.code
              : fail.code === "PROVIDER_TIMEOUT"
                ? "PROVIDER_TIMEOUT"
                : fail.code === "PROVIDER_HTTP_ERROR"
                  ? "PROVIDER_HTTP_ERROR"
                  : null,
          httpStatus: lastDiag?.httpStatus ?? null,
          elapsedMs: lastDiag?.elapsedMs ?? null,
          requestedImages: images.length,
          selectedImages: images.length,
          numCtx: vision.numCtx,
          recoveredOnce: false,
          // The provider never answered, so the validation contract below was
          // never reached. Recorded rather than left absent: a row with no
          // attempt is a row where nothing was ever checked.
          attempts: 0,
        },
      };
    }

    // Successful provider text → validate via gateway contract (no second inference).
    // Provenance uses the ACTUAL authoritative provider — never force "ollama".
    //
    // And which binary that tag pointed at when it answered. Only the local box can
    // be asked (cloud vendors report no digest here), and only its own listing is
    // believed, so a model that is not pulled reads null instead of borrowing a
    // neighbour's digest. Best-effort by design: a failed probe must not cost the
    // clinic a draft whose answer is already in hand.
    const answeredDigest = authoritativeProvider === "ollama"
      ? await cachedOllamaModelDigest(vision.endpointUrl, authoritativeModel)
      : null;
    const result = await requestStructuredReport(
      {
        taskKey: RADIOLOGY_TASK_KEY,
        studyInstanceUid: input.studyInstanceUid,
        modality: input.modality,
        prompt,
        promptVersion: P2_PROMPT_VERSION,
        images,
        required: { vision: images.length > 0, groundedJson: true },
        timeoutMs: vision.policy.timeoutMs,
        maxAttempts: 1,
      },
      {
        call: async () => ({ success: true, text: direct.text }),
        // The breaker guards network calls. This one makes none: `call` hands back the text
        // the single local request above already returned, so an open circuit here cannot
        // protect the clinic from anything — it only discards an answer that is in hand and
        // records it as PARSE_FAILED. `getProviderCircuitState` reads the last five rows for
        // the provider with no age limit, and the clinic's table held four rows, all failures,
        // all from 20 Aug: the overnight lane validated nothing for 100 days, which is why
        // 199/199 drafts came back empty and why no fix to the prompt or the schema moved it.
        circuitState: async () => "closed",
        selectChain: async () => [
          {
            provider: authoritativeProvider,
            model: authoritativeModel,
            // Handed to the gateway rather than left null: a null here makes it go
            // and resolve a pin from `ai_model_capabilities`, a table nothing in this
            // repo has ever written, so the answer was always the same null — with a
            // query and a wrong-model risk on the way (resolveModelPin filtered on
            // provider alone). The digest the box reported is the better fact.
            modelDigest: answeredDigest,
            isLocal: authoritativeProvider === "ollama",
            phiEligible: authoritativeProvider === "ollama",
          },
        ],
      },
    );

    // A degraded-but-successful call is the case the clinic actually sees: HTTP 200,
    // an empty draft, and no record of why. Classify while the diagnostics are still
    // in scope so "budget exhausted" is not reported as "provider/parse failure".
    let failureCode: string | null = null;
    let failureDetail: string | null = null;
    let contractReason: string | null = null;
    if (result.degraded) {
      const emptied = classifyOvernightProviderFailure({
        success: true,
        httpStatus: lastDiag?.httpStatus ?? 200,
        errorCode: lastDiag?.errorCode ?? null,
        errorMessage: lastError ?? null,
        responseLength: (direct.text ?? "").length,
        thinkingLength: lastDiag?.thinkingLength ?? null,
        evalCount: lastDiag?.evalCount ?? null,
        numPredict: vision.policy.maxTokens,
        finishReason: lastDiag?.finishReason ?? null,
        promptEvalCount: lastDiag?.promptEvalCount ?? null,
        numCtx: vision.numCtx,
        // The gateway reached us with text that produced no draft; that is what
        // parserSuccess=false means here.
        parserSuccess: false,
      });
      failureCode = emptied.code;
      failureDetail = emptied.detail;
      // The gateway already named the rule the answer broke, and only a parse
      // refusal can use it: a draft that was emptied by a spent budget never
      // reached validation. The other code names are left byte-identical because
      // the clinic's scoreboard groups on them.
      const contract = /last contract failure — (.+)$/.exec(result.detail ?? "");
      if (contract?.[1]) contractReason = contract[1].slice(0, 240);
      if (emptied.code === "PARSE_FAILED" && contractReason) {
        failureDetail = `${emptied.detail} (${contractReason})`;
      }
    }

    return {
      draft: {
        studyContext: result.report.studyContext,
        findings: result.report.findings.map((f) => ({
          key: f.key,
          text: f.text,
          laterality: f.laterality,
          negated: f.negated,
          evidence: f.evidence,
        })),
        measurements: result.report.measurements,
        impression: result.report.impression,
      },
      provenance: {
        modelVersion: result.model ? `${result.model}` : authoritativeModel,
        modelDigest: result.modelDigest,
        provider: result.provider || authoritativeProvider,
        degraded: result.degraded,
        detail: `${result.detail}; endpoint=${vision.endpointUrl}; num_ctx=${vision.numCtx}; think=${vision.think}; ${formatNote}; safeMode=${vision.policy.safeMode}; ${cloudNote}; nightVisionProvider=${nightVisionProvider}; authoritative=${authoritativeProvider}; gateway_attempts=${result.attempts}${
          failureCode ? `; cause=${failureCode} (${failureDetail})` : ""
        }`,
        resourceFailureCode:
          // A window that closed before the answer could start is a resource failure, not a
          // draft. Naming it here hands it to the pipeline's existing halve-the-images
          // recovery instead of storing HTTP 200 with no content as a success; the other
          // causes on this arm (spent answer budget, no content at all, unparseable text)
          // stay null, because nothing about the box failed for them and the clinic's
          // scoreboard groups on those names.
          failureCode === "CONTEXT_BUDGET_EXCEEDED" ? "CONTEXT_BUDGET_EXCEEDED" : null,
        failureCode,
        failureDetail,
        httpStatus: lastDiag?.httpStatus ?? (direct.success ? 200 : null),
        elapsedMs: lastDiag?.elapsedMs ?? null,
        requestedImages: images.length,
        selectedImages: images.length,
        numCtx: vision.numCtx,
        recoveredOnce: false,
        // Carried out of the detail string and into a field: `attempts = 0`
        // beside a provider that answered is the signature of a validation the
        // gateway skipped, which is exactly what went unnoticed for 100 days.
        attempts: result.attempts,
      },
    };
  },
};
