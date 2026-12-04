/**
 * Cloud reasoning (thinking) control for the OpenAI-compatible lanes.
 *
 * Until this file existed the composer forced thinking OFF for the entire Qwen
 * provider (`compatibleComposerAdapters.ts` sent `enable_thinking: false` for
 * every model, every job) and forced it off for z.ai too, while the transport
 * never read `finish_reason`. Measured on the clinic's own endpoint 2026-12-05:
 * a thinking model given `max_tokens: 10` answers HTTP 200 with no visible
 * content, which the probe reported as `empty_final_content` and the composer
 * reported as a successful draft. The defect was that the answer was a constant
 * nobody could set and nobody could size: a radiology draft is the job where a
 * reasoning pass can earn its latency, but thinking tokens are billed against
 * `max_tokens`, so switching it on without widening the ceiling truncates the
 * report — which is the half `finish_reason` now catches.
 *
 * So the default stays OFF. What changes is that the level is the clinic's
 * decision, per provider, and that enabling it pays for itself: `max_tokens` must
 * cover the reasoning pass AND the answer, or thinking silently cuts the report
 * in half.
 *
 * What is deliberately NOT here: a switch CARE has not verified the vendor
 * offers. DeepSeek's OpenAI-compatible endpoint has no thinking parameter CARE
 * can name from its docs, so `cloudReasoningBody("deepseek", …)` sends nothing
 * and says so through `documented: false` rather than inventing a key that the
 * server would ignore (or reject). An ignored knob is a lie in a settings
 * screen; a refused one is a fact.
 */
import { db } from "@workspace/db";
import { aiProviderSettingsTable } from "@workspace/db";
import { eq } from "drizzle-orm";

export type CloudReasoningEffort = "auto" | "off" | "low" | "medium" | "high";

export const CLOUD_REASONING_EFFORTS: readonly CloudReasoningEffort[] = [
  "auto",
  "off",
  "low",
  "medium",
  "high",
];

export function isCloudReasoningEffort(value: unknown): value is CloudReasoningEffort {
  return (CLOUD_REASONING_EFFORTS as readonly string[]).includes(String(value ?? ""));
}

/** Cloud providers the settings screen offers the knob for. */
export const CLOUD_REASONING_PROVIDERS: readonly string[] = ["qwen", "zai", "openai", "deepseek"];

/**
 * Tokens the reasoning pass may spend, per level.
 *
 * `high` is not "uncapped": an uncapped chain of thought on a 128K-output model
 * plus a 4,096-token answer is a request this file's caller cannot size. 12,288
 * is a long enough think to reason over ten images and still leaves the answer
 * room it was promised.
 */
const THINKING_RESERVE_TOKENS: Record<"low" | "medium" | "high", number> = {
  low: 1024,
  medium: 4096,
  high: 12288,
};

export type CloudReasoningPlan = {
  effort: CloudReasoningEffort;
  /** Extra JSON body keys for the request. Empty when the vendor has no switch. */
  body: Record<string, unknown>;
  /**
   * Output tokens the reasoning pass may consume. Add to the answer allowance
   * when sizing `max_tokens`; zero when thinking is off or undecided.
   */
  thinkingReserveTokens: number;
  /**
   * True when the request must be sent as a stream. DashScope rejects
   * `enable_thinking: true` on a non-streaming call for the open-source Qwen
   * editions (`parameter.enable_thinking only support stream call`), and GLM
   * behaves the same way — so enabling thinking switches the transport, not
   * just the body.
   */
  needsStream: boolean;
  /** False when the vendor exposes no documented switch, so nothing was sent. */
  documented: boolean;
  /** Radiologist/operator-readable note for provenance when `documented` is false. */
  note?: string;
};

const NO_REASONING = (
  effort: CloudReasoningEffort,
  note: string,
): CloudReasoningPlan => ({
  effort,
  body: {},
  thinkingReserveTokens: 0,
  needsStream: false,
  documented: false,
  note,
});

/**
 * "Let the model decide" sends nothing extra, so the vendor's own default
 * applies — which for Qwen3 and GLM is thinking ON. That is the point of the
 * option, and it is why the composer must be able to read `finish_reason`.
 */
const AUTO: CloudReasoningPlan = {
  effort: "auto",
  body: {},
  thinkingReserveTokens: 0,
  needsStream: false,
  documented: true,
};

/**
 * @param effort the stored knob. `null`/`undefined`/an unreadable value means
 * CARE has no statement to honour, which is NOT "auto": it resolves to `off`,
 * the request the product shipped before this setting existed. A clinic that
 * never opened the screen must not start paying for a reasoning pass, and the
 * composer's JSON contract was built against a direct answer. `auto` — the
 * vendor decides — is reachable only as an explicit choice in Settings.
 */
export function cloudReasoningBody(
  provider: string,
  effort: CloudReasoningEffort | string | null | undefined,
): CloudReasoningPlan {
  const level: CloudReasoningEffort = isCloudReasoningEffort(effort) ? effort : "off";
  if (level === "auto") return { ...AUTO };

  if (provider === "qwen") {
    if (level === "off") {
      return {
        effort: level,
        body: { enable_thinking: false },
        thinkingReserveTokens: 0,
        needsStream: false,
        documented: true,
      };
    }
    return {
      effort: level,
      body: { enable_thinking: true, thinking_budget: THINKING_RESERVE_TOKENS[level] },
      thinkingReserveTokens: THINKING_RESERVE_TOKENS[level],
      needsStream: true,
      documented: true,
    };
  }

  if (provider === "zai") {
    if (level === "off") {
      return {
        effort: level,
        body: { thinking: { type: "disabled" } },
        thinkingReserveTokens: 0,
        needsStream: false,
        documented: true,
      };
    }
    return {
      effort: level,
      // Z.ai names the level rather than a token budget, so the reserve CARE
      // sizes `max_tokens` with is its own estimate of what "medium" costs.
      body: { thinking: { type: "enabled" }, reasoning_effort: level },
      thinkingReserveTokens: THINKING_RESERVE_TOKENS[level],
      needsStream: true,
      documented: true,
    };
  }

  if (provider === "openai") {
    // `reasoning_effort` is the documented parameter; there is no "off" for a
    // reasoning model, so `off` is reported as unsupported instead of being
    // sent as a value the API would reject with a 400.
    if (level === "off") {
      return NO_REASONING(
        level,
        "OpenAI reasoning models have no switch that turns thinking off — the model decides.",
      );
    }
    return {
      effort: level,
      body: { reasoning_effort: level },
      // OpenAI does not meter reasoning against a budget CARE sets, but the
      // tokens still come out of the answer allowance on the wire.
      thinkingReserveTokens: THINKING_RESERVE_TOKENS[level],
      needsStream: false,
      documented: true,
    };
  }

  return NO_REASONING(
    level,
    `${provider} has no documented thinking switch — CARE sends nothing and the model decides.`,
  );
}

/**
 * The `max_tokens` to ask for, given the answer the caller wants and the
 * reasoning pass it has enabled. Never lowers the answer allowance.
 */
export function maxTokensWithThinking(
  answerTokens: number,
  plan: Pick<CloudReasoningPlan, "thinkingReserveTokens">,
): number {
  const answer = Math.max(0, Math.floor(answerTokens || 0));
  return answer + Math.max(0, Math.floor(plan.thinkingReserveTokens || 0));
}

/**
 * The stored knob for one provider row, from `ai_provider_settings.settings_json`
 * under `cloudReasoning`.
 *
 * `null` means CARE has no statement to honour — no row, no key, unreadable
 * JSON, or a database that would not answer. Every caller treats that as `off`,
 * which is the request the product shipped before this setting existed, so a
 * settings outage changes nothing about what goes to the vendor.
 *
 * Never throws: an unreadable settings table must not turn a drafting path into
 * a 500.
 */
export async function readCloudReasoningSetting(
  provider: string,
): Promise<CloudReasoningEffort | null> {
  try {
    const [row] = await db
      .select({ settingsJson: aiProviderSettingsTable.settingsJson })
      .from(aiProviderSettingsTable)
      .where(eq(aiProviderSettingsTable.provider, provider))
      .limit(1);
    if (!row?.settingsJson) return null;
    const parsed = JSON.parse(row.settingsJson) as { cloudReasoning?: unknown };
    return isCloudReasoningEffort(parsed?.cloudReasoning) ? parsed.cloudReasoning : null;
  } catch {
    return null;
  }
}

