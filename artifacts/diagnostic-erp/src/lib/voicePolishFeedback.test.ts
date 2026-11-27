/**
 * The one line under a dictation preview that says what the optional AI cleanup
 * did (#46). Pure, so every reason string the endpoint can emit has a pinned
 * sentence — and so the cloud case, the one the owner cares about, cannot silently
 * become an "info" line that reads like a local operation.
 */
import { describe, expect, it } from "vitest";
import { describePolishOutcome } from "./voicePolishFeedback";
import type { VoicePolishOutcome } from "./voiceDictationPolish";

function outcome(over: Partial<VoicePolishOutcome> = {}): VoicePolishOutcome {
  return {
    text: "There is cerebral oedema around the tumour.",
    polished: false,
    engine: null,
    reason: "polished",
    ...over,
  };
}

describe("a cleanup that happened", () => {
  it("names provider and model, and says the words stayed on-premises", () => {
    const note = describePolishOutcome(outcome({
      polished: true,
      engine: { provider: "ollama", model: "qwen2.5:7b", locality: "local" },
    }));
    expect(note.text).toContain("ollama");
    expect(note.text).toContain("qwen2.5:7b");
    expect(note.text).toMatch(/on-premises/);
    expect(note.tone).toBe("info");
  });

  it("warns, in a loud tone, when the rewrite came from a cloud model", () => {
    const note = describePolishOutcome(outcome({
      polished: true,
      engine: { provider: "gemini", model: "gemini-2.5-flash", locality: "cloud" },
    }));
    expect(note.tone).toBe("warn");
    expect(note.text.toLowerCase()).toContain("left the clinic");
    // It must not read like a local operation.
    expect(note.text).not.toMatch(/on-premises/);
  });

  it("still names the provider when the model is unknown", () => {
    const note = describePolishOutcome(outcome({
      polished: true, engine: { provider: "ollama", model: null, locality: "local" },
    }));
    expect(note.text).toContain("ollama");
    expect(note.text).not.toContain("null");
  });
});

describe("a cleanup that did not happen", () => {
  it("says the safety gate refused, and what it looks for", () => {
    const note = describePolishOutcome(outcome({ polished: false, reason: "safety_gate" }));
    expect(note.tone).toBe("warn");
    expect(note.text).toMatch(/number/i);
    expect(note.text).toMatch(/side/i);
    expect(note.text).toMatch(/negation/i);
  });

  it("says a timeout used the deterministic text", () => {
    const note = describePolishOutcome(outcome({ polished: false, reason: "timeout" }));
    expect(note.text).toMatch(/timed out/);
    expect(note.text).toMatch(/deterministic/);
  });

  it("says an unavailable provider used the deterministic text", () => {
    const note = describePolishOutcome(outcome({ polished: false, reason: "provider_error" }));
    expect(note.text).toMatch(/unavailable/);
    expect(note.text).toMatch(/deterministic/);
  });

  it("says the clinic has it switched off", () => {
    const note = describePolishOutcome(outcome({ polished: false, reason: "disabled" }));
    expect(note.text).toMatch(/off for this clinic/);
  });

  it("says nothing was dictated for a blank answer", () => {
    const note = describePolishOutcome(outcome({ polished: false, reason: "empty", text: "" }));
    expect(note.text).toMatch(/nothing was dictated/i);
  });

  it("falls back honestly when a future server adds a reason it has never seen", () => {
    const note = describePolishOutcome(outcome({ polished: false, reason: "brand_new_reason" as VoicePolishOutcome["reason"] }));
    expect(note.text).toBe("Deterministic text only");
  });

  it("never claims an AI cleanup on a polished:false answer", () => {
    for (const reason of ["safety_gate", "provider_error", "disabled", "empty", "timeout"] as const) {
      expect(describePolishOutcome(outcome({ polished: false, reason })).text).not.toMatch(/AI cleanup by/);
    }
  });
});

describe("the engine row", () => {
  it("says which model when the server told us, and a neutral phrase when it did not", () => {
    expect(describePolishOutcome(outcome({ polished: true, engine: null })).text)
      .toContain("the configured model");
  });
});
