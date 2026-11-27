import type { VoicePolishOutcome } from "@/lib/voiceDictationPolish";

/**
 * One line telling the radiologist what the optional AI cleanup did to the text
 * they are about to insert. Kept pure so a test can pin every branch, and so the
 * bar renders the same words for a field microphone and for hands-free.
 *
 * The cloud case is the one that matters: the clinic's finding is that text
 * leaving the building must be visible in the surface that shows it, never only
 * in a settings page somewhere else.
 */
export function describePolishOutcome(
  polish: VoicePolishOutcome,
): { text: string; tone: "info" | "warn" } {
  const engine = polish.engine
    ? `${polish.engine.provider}${polish.engine.model ? ` · ${polish.engine.model}` : ""}`
    : "the configured model";

  if (polish.polished) {
    return polish.engine?.locality === "cloud"
      ? { text: `AI cleanup by ${engine} — these words left the clinic`, tone: "warn" }
      : { text: `AI cleanup by ${engine} — on-premises`, tone: "info" };
  }
  switch (polish.reason) {
    case "safety_gate":
      return {
        text: "AI cleanup refused: the rewrite changed a number, a side or a negation",
        tone: "warn",
      };
    case "timeout":
      return { text: "AI cleanup timed out — deterministic text used", tone: "info" };
    case "provider_error":
      return { text: "AI cleanup unavailable — deterministic text used", tone: "info" };
    case "disabled":
      return { text: "AI cleanup is off for this clinic", tone: "info" };
    case "empty":
      return { text: "Nothing was dictated", tone: "info" };
    default:
      return { text: "Deterministic text only", tone: "info" };
  }
}
