/**
 * Model capability helpers for the Report Composer domain facade.
 * Delegates to @workspace/ai-providers builtin capabilities (not a parallel registry).
 */
import {
  listBuiltinModels,
  lookupBuiltinCapability,
  modelSupportsVision,
  assertVisionCapable,
  defaultModelForProvider,
  classifyOllamaModelVisionByName,
  type BuiltinModelCapability,
} from "@workspace/ai-providers";
import type { ComposerProviderCapabilities, ComposerProviderName } from "./types";

export type RegisteredModel = {
  provider: ComposerProviderName;
  modelId: string;
  displayName: string;
  text: boolean;
  vision: boolean;
  structuredOutput: boolean;
  local: boolean;
  enabled: boolean;
  experimental: boolean;
};

function toRegistered(m: BuiltinModelCapability): RegisteredModel {
  return {
    provider: m.provider as ComposerProviderName,
    modelId: m.model,
    displayName: m.displayName,
    text: true,
    vision: m.supportsVision,
    structuredOutput: m.supportsGroundedJson,
    local: m.isLocal,
    enabled: true,
    experimental: m.experimental === true,
  };
}

export function listModels(opts?: {
  provider?: ComposerProviderName;
  text?: boolean;
  vision?: boolean;
}): RegisteredModel[] {
  return listBuiltinModels({
    provider: opts?.provider,
    vision: opts?.vision,
  }).map(toRegistered);
}

export function getRegisteredModel(
  provider: ComposerProviderName,
  modelId: string,
): RegisteredModel | null {
  const row = lookupBuiltinCapability(provider, modelId);
  return row ? toRegistered(row) : null;
}

export function defaultModelFor(
  provider: ComposerProviderName,
  capability: "text" | "vision",
): string | null {
  return defaultModelForProvider(provider, capability === "vision");
}

export function modelCapabilities(
  provider: ComposerProviderName,
  modelId: string,
): ComposerProviderCapabilities {
  const row = lookupBuiltinCapability(provider, modelId);
  if (row) {
    return {
      text: true,
      vision: row.supportsVision,
      structuredOutput: row.supportsGroundedJson,
      local: row.isLocal,
    };
  }
  if (provider === "ollama") {
    return {
      text: true,
      vision: modelSupportsVision("ollama", modelId),
      structuredOutput: true,
      local: true,
    };
  }
  if (provider === "local_openai_compatible") {
    // Vision is enforced asynchronously via Settings in the adapter.
    // Builtin "bonsai" declares vision; unknown models stay local + text.
    const builtinVision = modelSupportsVision("local_openai_compatible", modelId);
    return {
      text: true,
      vision: builtinVision,
      structuredOutput: true,
      local: true,
    };
  }
  return { text: true, vision: false, structuredOutput: true, local: false };
}

export function assertModelSupportsCapability(
  provider: ComposerProviderName,
  modelId: string,
  need: "text" | "vision",
): { ok: true } | { ok: false; safeError: string } {
  if (need === "vision") {
    if (provider === "local_openai_compatible") {
      // Adapter enforces Settings.supportsVision fail-closed asynchronously.
      // Sync builtin check is informational; do not block configured served ids here.
      return { ok: true };
    }
    return assertVisionCapable(provider, modelId);
  }
  return { ok: true };
}

export { modelSupportsVision };

/**
 * What one model can do, in the three states a picker has to distinguish.
 *
 * `unconfirmed` is not `no`. For Ollama the registry is a name table and the
 * server itself is the authority (`/api/show`), so a tag CARE has never seen may
 * read images perfectly well — and a picker that hid it would make the clinic's
 * own registry the reason a working model cannot be chosen. It is still refused at
 * send time until `/api/show` or the name table confirms it, so the third state
 * costs nothing in safety and buys the operator an honest list.
 */
export type ComposerModelVisionState = "yes" | "no" | "unconfirmed";

export type ComposerModelOption = {
  modelId: string;
  displayName: string;
  vision: ComposerModelVisionState;
  local: boolean;
  /** The model this provider is configured to use — the picker's default row. */
  configured: boolean;
  experimental: boolean;
};

/**
 * Every model the composer may offer for one provider: the registry rows, plus the
 * model the clinic configured even when CARE has never heard of it (a local tag,
 * a vendor's newer id), plus `knownLocalModelIds` — the tags the machine itself
 * reported to the Local AI page (`clinic_settings.ollamaKnownModels`). Sorting is
 * the caller's; nothing here is filtered out, so the surface can explain WHY a row
 * is unusable rather than making it vanish.
 *
 * The third list is what makes a picker honest on a local install. CARE's registry
 * is a name table written by a developer in one clinic; the clinic's Ollama has
 * whatever the technician pulled, and a radiologist cannot be asked to trust a
 * dropdown that omits the model in front of them. Tags the table does not know are
 * offered as `unconfirmed`, never as usable — send-time verification still governs.
 */
export function composerModelOptions(
  provider: ComposerProviderName,
  configuredModel?: string | null,
  knownLocalModelIds?: readonly string[],
): ComposerModelOption[] {
  const want = (configuredModel ?? "").trim();
  const rows = listModels({ provider });
  const out: ComposerModelOption[] = rows.map((r) => ({
    modelId: r.modelId,
    displayName: r.displayName,
    vision: r.vision ? "yes" : "no",
    local: r.local,
    configured: want.length > 0 && r.modelId.toLowerCase() === want.toLowerCase(),
    experimental: r.experimental,
  }));
  const seen = new Set(out.map((o) => o.modelId.toLowerCase()));
  // `ollamaKnownModels` names tags on ONE machine. Folded into a cloud provider's
  // list it would offer a local tag name to a remote endpoint, which is the
  // wrong-model substitution the provider routing rules exist to prevent.
  if (provider === "ollama") {
    for (const rawId of knownLocalModelIds ?? []) {
      const modelId = (rawId ?? "").trim();
      if (!modelId || seen.has(modelId.toLowerCase())) continue;
      seen.add(modelId.toLowerCase());
      const byName = classifyOllamaModelVisionByName(modelId);
      out.push({
        modelId,
        displayName: modelId,
        vision: byName === "vision" ? "yes" : byName === "text-only" ? "no" : "unconfirmed",
        local: true,
        configured: modelId.toLowerCase() === want.toLowerCase(),
        experimental: false,
      });
    }
  }
  if (want && !out.some((o) => o.configured)) {
    const caps = modelCapabilities(provider, want);
    out.push({
      modelId: want,
      displayName: want,
      vision: caps.vision ? "yes" : unconfirmedVision(provider, want) ? "unconfirmed" : "no",
      local: caps.local,
      configured: true,
      experimental: false,
    });
  }
  return out;
}

/**
 * Only a local Ollama tag CARE does not recognise is "unconfirmed": the model
 * exists on the operator's machine and Ollama can be asked. A cloud id absent from
 * the registry stays a `no`, because nothing can confirm it and an unverified
 * remote model must never be offered as a possible image reader.
 */
function unconfirmedVision(provider: ComposerProviderName, modelId: string): boolean {
  return provider === "ollama" && classifyOllamaModelVisionByName(modelId) === "unknown";
}
