/**
 * The cloud thinking knob, and the one rule that decides whether shipping it is
 * safe: a clinic that never opened the screen must get the request it got
 * yesterday.
 *
 * `cloudReasoningBody` is the only place a thinking parameter is chosen, so the
 * whole product — the Composer's two cloud adapters, the interactive lane and the
 * overnight lane — inherits this mapping. Three contracts are pinned here:
 *
 * 1. UNSET IS "off", not "auto". Every cloud vendor now defaults to a reasoning
 *    pass (Qwen3 and GLM both), so mapping an absent setting to "let the model
 *    decide" would have silently made every existing clinic pay for thinking and
 *    wait for it. `cloudVisionComposerPath.test.ts` and
 *    `cloudVisionConsent.contract.test.ts` pin the same rule from the other end.
 *
 * 2. No invented switches. DeepSeek's OpenAI-compatible endpoint has no thinking
 *    parameter CARE can name from its docs, so `documented: false` and an empty
 *    body — the settings screen will not offer a knob that the vendor ignores.
 *
 * 3. The answer allowance is never lowered to make room for the think, and never
 *    left too small to hold it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

// lib/db throws at import without DATABASE_URL, so the settings read is faked.
let mockSettingsJson: string | null | undefined = undefined;
let mockThrows = false;

vi.mock("@workspace/db", () => ({
  aiProviderSettingsTable: { settingsJson: "settings_json", provider: "provider", id: "id" },
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => {
            if (mockThrows) throw new Error("database unreachable");
            return Promise.resolve(mockSettingsJson == null ? [] : [{ settingsJson: mockSettingsJson }]);
          },
        }),
      }),
    }),
  },
}));

import {
  cloudReasoningBody,
  CLOUD_REASONING_PROVIDERS,
  isCloudReasoningEffort,
  maxTokensWithThinking,
  readCloudReasoningSetting,
} from "./cloudReasoning";

afterEach(() => {
  mockSettingsJson = undefined;
  mockThrows = false;
});

describe("cloudReasoningBody — an unset knob reproduces yesterday's request", () => {
  for (const unset of [null, undefined, "", "  ", "nonsense", 7, {}, [], true]) {
    it(`qwen with ${JSON.stringify(unset)} sends enable_thinking:false and no stream`, () => {
      const p = cloudReasoningBody("qwen", unset as unknown as null);
      expect(p.body).toEqual({ enable_thinking: false });
      expect(p.thinkingReserveTokens).toBe(0);
      expect(p.needsStream).toBe(false);
      expect(p.documented).toBe(true);
    });
  }

  it("zai unset sends its documented disabled switch, which is what the Composer sent before", () => {
    expect(cloudReasoningBody("zai", null).body).toEqual({ thinking: { type: "disabled" } });
  });

  it("openai and deepseek unset send no extra keys at all", () => {
    // The pre-change code passed `undefined` for these two; an empty object is the
    // same wire body, and a non-empty one would be a new parameter on the wire.
    expect(cloudReasoningBody("openai", null).body).toEqual({});
    expect(cloudReasoningBody("deepseek", null).body).toEqual({});
  });

  it("every unset path leaves the output allowance exactly where the caller put it", () => {
    for (const provider of CLOUD_REASONING_PROVIDERS) {
      const plan = cloudReasoningBody(provider, null);
      expect(maxTokensWithThinking(4096, plan)).toBe(4096);
    }
  });
});

describe("cloudReasoningBody — an explicit level is honoured, with its budget", () => {
  it("qwen high asks for a 12,288-token think and must stream", () => {
    const p = cloudReasoningBody("qwen", "high");
    expect(p.body).toEqual({ enable_thinking: true, thinking_budget: 12_288 });
    expect(p.thinkingReserveTokens).toBe(12_288);
    // DashScope rejects enable_thinking:true on a non-streaming call, so a level
    // that does not switch the transport would fail every draft it enables.
    expect(p.needsStream).toBe(true);
  });

  it("qwen low/medium scale the budget instead of leaving it uncapped", () => {
    expect(cloudReasoningBody("qwen", "low").body).toEqual({
      enable_thinking: true,
      thinking_budget: 1024,
    });
    expect(cloudReasoningBody("qwen", "medium").body).toEqual({
      enable_thinking: true,
      thinking_budget: 4096,
    });
  });

  it("zai names the level rather than a token count, and still streams", () => {
    const p = cloudReasoningBody("zai", "medium");
    expect(p.body).toEqual({ thinking: { type: "enabled" }, reasoning_effort: "medium" });
    expect(p.needsStream).toBe(true);
    expect(p.thinkingReserveTokens).toBe(4096);
  });

  it("openai sends reasoning_effort and needs no stream", () => {
    const p = cloudReasoningBody("openai", "high");
    expect(p.body).toEqual({ reasoning_effort: "high" });
    expect(p.needsStream).toBe(false);
    expect(p.documented).toBe(true);
  });

  it("openai off is reported as unsupported, not sent as a value the API rejects", () => {
    const p = cloudReasoningBody("openai", "off");
    expect(p.body).toEqual({});
    expect(p.documented).toBe(false);
    expect(p.note).toMatch(/no switch/i);
  });

  it("deepseek has no documented switch, so an explicit level sends nothing", () => {
    for (const level of ["low", "medium", "high", "off"] as const) {
      const p = cloudReasoningBody("deepseek", level);
      expect(p.body).toEqual({});
      expect(p.thinkingReserveTokens).toBe(0);
      expect(p.needsStream).toBe(false);
      expect(p.documented).toBe(false);
      expect(p.note).toMatch(/no documented thinking switch/i);
    }
  });

  it("auto is the only level that sends nothing while claiming the vendor's default", () => {
    const p = cloudReasoningBody("qwen", "auto");
    expect(p.body).toEqual({});
    expect(p.documented).toBe(true);
    expect(p.effort).toBe("auto");
  });
});

describe("maxTokensWithThinking", () => {
  it("adds the think on top of the answer allowance", () => {
    expect(maxTokensWithThinking(4096, cloudReasoningBody("qwen", "medium"))).toBe(8192);
  });

  it("never lowers what the caller asked for", () => {
    expect(maxTokensWithThinking(0, cloudReasoningBody("qwen", "off"))).toBe(0);
    expect(maxTokensWithThinking(2048, { thinkingReserveTokens: -500 })).toBe(2048);
  });

  it("survives a nonsense answer allowance", () => {
    expect(maxTokensWithThinking(Number.NaN, { thinkingReserveTokens: 0 })).toBe(0);
  });
});

describe("isCloudReasoningEffort", () => {
  it("accepts exactly the five values the screen offers", () => {
    for (const v of ["auto", "off", "low", "medium", "high"]) expect(isCloudReasoningEffort(v)).toBe(true);
    for (const v of ["OFF", "highest", "never", "", null, undefined, 0]) {
      expect(isCloudReasoningEffort(v)).toBe(false);
    }
  });
});

describe("readCloudReasoningSetting", () => {
  it("returns the stored level", async () => {
    mockSettingsJson = JSON.stringify({ cloudReasoning: "medium" });
    expect(await readCloudReasoningSetting("qwen")).toBe("medium");
  });

  it("returns null for a missing row, a missing key, an unknown value and broken JSON", async () => {
    mockSettingsJson = undefined;
    expect(await readCloudReasoningSetting("qwen")).toBe(null);
    mockSettingsJson = JSON.stringify({ somethingElse: 1 });
    expect(await readCloudReasoningSetting("qwen")).toBe(null);
    mockSettingsJson = JSON.stringify({ cloudReasoning: "extreme" });
    expect(await readCloudReasoningSetting("qwen")).toBe(null);
    mockSettingsJson = "{not json";
    expect(await readCloudReasoningSetting("qwen")).toBe(null);
  });

  it("never throws when the settings table is unreachable", async () => {
    // A drafting path must not turn into a 500 because a settings read failed.
    mockThrows = true;
    expect(await readCloudReasoningSetting("qwen")).toBe(null);
  });

  it("reads only the cloud providers the screen offers the knob for", () => {
    expect(CLOUD_REASONING_PROVIDERS).toEqual(["qwen", "zai", "openai", "deepseek"]);
    // Ollama is Local AI and owns its own `think` flag; offering the cloud knob
    // there would be a second dial for one behaviour.
    expect(CLOUD_REASONING_PROVIDERS).not.toContain("ollama");
    expect(CLOUD_REASONING_PROVIDERS).not.toContain("local_openai_compatible");
  });
});
