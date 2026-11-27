/**
 * The client half of the optional AI dictation cleanup (ticket #46).
 *
 * Kept free of imports so a test can call `requestDictationPolish` with a stub
 * POST and no React, store or API-client graph. The server counterpart lives at
 * `POST /api/ai/transcribe/polish` and refuses every call until the clinic turns
 * `voice_ai_polish_enabled` on.
 */

export type VoicePolishEngine = { provider: string; model: string | null; locality: "local" | "cloud" };

/** What the optional AI cleanup pass did to one utterance. `reason` is carried
 *  all the way to the preview: "polished: false" on its own cannot tell the
 *  radiologist that the safety gate refused a rewrite from the one where the
 *  provider never answered. */
export type VoicePolishOutcome = {
  text: string;
  polished: boolean;
  engine: VoicePolishEngine | null;
  /** The reason strings `POST /api/ai/transcribe/polish` emits, plus the client's
   *  own `timeout`, which the server can never report. */
  reason: "polished" | "safety_gate" | "provider_error" | "disabled" | "empty" | "timeout";
};

export const VOICE_POLISH_DEADLINE_MS = 4000;

const POLISH_REASONS = ["polished", "safety_gate", "provider_error", "disabled", "empty", "timeout"] as const;

/**
 * One POST per utterance, raced against a deadline. `api.post` takes no signal,
 * so an abandoned request can still land — it is simply ignored, and nothing is
 * inserted twice because only the text in the preview is ever inserted, on one
 * click. Every failure path returns the caller's own text, never an empty one.
 */
export async function requestDictationPolish(
  raw: string,
  post: (body: { text: string }) => Promise<unknown>,
  deadlineMs = VOICE_POLISH_DEADLINE_MS,
): Promise<VoicePolishOutcome> {
  let timer = 0;
  try {
    const raced = await Promise.race([
      post({ text: raw }),
      new Promise<null>((resolve) => { timer = window.setTimeout(() => resolve(null), deadlineMs); }),
    ]);
    if (raced == null) return { text: raw, polished: false, engine: null, reason: "timeout" };
    const r = raced as Record<string, unknown>;
    const engineRow = r.engine as Record<string, unknown> | null | undefined;
    const engine = engineRow && typeof engineRow.provider === "string"
      ? {
          provider: engineRow.provider,
          model: typeof engineRow.model === "string" ? engineRow.model : null,
          locality: engineRow.locality === "cloud" ? "cloud" as const : "local" as const,
        }
      : null;
    const polished = r.polished === true;
    const reason = (POLISH_REASONS as readonly string[]).includes(String(r.reason))
      ? r.reason as VoicePolishOutcome["reason"]
      : polished ? "polished" as const : "provider_error" as const;
    return {
      text: typeof r.text === "string" ? r.text : raw,
      polished,
      engine,
      reason,
    };
  } catch {
    return { text: raw, polished: false, engine: null, reason: "provider_error" };
  } finally {
    if (timer) window.clearTimeout(timer);
  }
}
