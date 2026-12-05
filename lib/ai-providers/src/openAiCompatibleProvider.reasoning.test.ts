/**
 * The interactive and overnight lanes, on the wire.
 *
 * `cloudReasoning.test.ts` proves the plan is computed correctly and
 * `openAiCompatible.stream.test.ts` proves the transport reads `finish_reason`.
 * Neither proves the two are connected: the composer builds its own request and
 * was already covered, while `OpenAiCompatibleProvider.query()` — what the chat
 * panel and the overnight job actually call — had no test naming the thinking
 * knob at all. That is the lane an administrator's Settings change reaches, and
 * the lane where a wrong `max_tokens` silently shortens a report.
 *
 * The assertions are on the JSON body handed to the vendor SDK, because that is
 * the only thing the clinic's endpoint can react to.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const createMock = vi.fn();

vi.mock("openai", () => ({
  default: class {
    chat = {
      completions: {
        create: (...args: unknown[]) => createMock(...args),
      },
    };
  },
}));

let mockSettingsJson: string | null = null;

vi.mock("@workspace/db", () => ({
  aiProviderSettingsTable: { settingsJson: "settings_json", provider: "provider", id: "id" },
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () =>
            Promise.resolve(mockSettingsJson == null ? [] : [{ settingsJson: mockSettingsJson }]),
        }),
      }),
    }),
  },
}));

import { OpenAiCompatibleProvider } from "./openAiCompatibleProvider";
import { BUILTIN_PROVIDER_CONFIGS } from "./index";

const ANSWER_TOKENS = 4096;

function provider(name: "qwen" | "zai" | "openai" | "deepseek", cloudReasoning?: string) {
  return new OpenAiCompatibleProvider(
    name,
    "sk-test-secret",
    "https://compatible.example/v1",
    BUILTIN_PROVIDER_CONFIGS[name]!,
    cloudReasoning === undefined ? {} : { cloudReasoning: cloudReasoning as never },
  );
}

async function ask(p: OpenAiCompatibleProvider) {
  createMock.mockResolvedValue({
    choices: [{ message: { content: "L4-5 disc desiccation." }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
  const r = await p.query({
    model: "some-model",
    prompt: "Draft the lumbar spine report.",
    images: [],
    temperature: 0.1,
    maxTokens: ANSWER_TOKENS,
    timeoutMs: 60_000,
  });
  // The stream reader is reached through the same `create()`, so the body is the
  // first positional argument either way.
  return { result: r, body: createMock.mock.calls[0]?.[0] as Record<string, unknown> };
}

beforeEach(() => {
  mockSettingsJson = null;
});

afterEach(() => {
  createMock.mockReset();
});

describe("OpenAiCompatibleProvider — an unset knob is byte-compatible with the old request", () => {
  it("sends enable_thinking:false and the plain answer allowance for qwen", async () => {
    const { body } = await ask(provider("qwen"));

    // This is the whole safety argument for the feature: a clinic that never
    // opened the screen gets the request it got yesterday.
    expect(body.enable_thinking).toBe(false);
    expect(body.thinking_budget).toBeUndefined();
    expect(body.max_tokens).toBe(ANSWER_TOKENS);
    expect(body.stream).toBeUndefined();
    expect(body.stream_options).toBeUndefined();
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.thinking).toBeUndefined();
  });

  it("sends thinking:disabled and no budget for zai", async () => {
    const { body } = await ask(provider("zai"));

    expect(body.thinking).toEqual({ type: "disabled" });
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.max_tokens).toBe(ANSWER_TOKENS);
    expect(body.stream).toBeUndefined();
  });

  it("adds nothing at all for openai and deepseek, whose switches CARE has not verified", async () => {
    const openai = await ask(provider("openai"));
    expect(openai.body.reasoning_effort).toBeUndefined();
    expect(openai.body.max_tokens).toBe(ANSWER_TOKENS);
    expect(openai.body.stream).toBeUndefined();

    const deepseek = await ask(provider("deepseek"));
    expect(deepseek.body.reasoning_effort).toBeUndefined();
    expect(deepseek.body.enable_thinking).toBeUndefined();
    expect(deepseek.body.max_tokens).toBe(ANSWER_TOKENS);
  });

  it("treats a settings_json row it cannot read as no knob", async () => {
    mockSettingsJson = "not json";
    const { body } = await ask(provider("qwen"));
    expect(body.enable_thinking).toBe(false);
    expect(body.max_tokens).toBe(ANSWER_TOKENS);
  });

  it("treats a foreign key in the row as no knob", async () => {
    mockSettingsJson = JSON.stringify({ temperatureOverride: 0.4 });
    const { body } = await ask(provider("qwen"));
    expect(body.enable_thinking).toBe(false);
  });
});

describe("OpenAiCompatibleProvider — the stored knob reaches the wire", () => {
  it("turns thinking on for qwen, pays for the think, and switches to a stream", async () => {
    mockSettingsJson = JSON.stringify({ cloudReasoning: "high" });
    const { body } = await ask(provider("qwen"));

    expect(body.enable_thinking).toBe(true);
    expect(body.thinking_budget).toBe(12_288);
    // The answer was promised 4,096 tokens; thinking must not be allowed to eat
    // them, which is the silent truncation this setting would otherwise cause.
    expect(body.max_tokens).toBe(ANSWER_TOKENS + 12_288);
    expect(body.stream).toBe(true);
  });

  it("keeps a foreign settings key beside the knob it does read", async () => {
    mockSettingsJson = JSON.stringify({ cloudReasoning: "low", other: 1 });
    const { body } = await ask(provider("qwen"));
    expect(body.thinking_budget).toBe(1024);
    expect(body.max_tokens).toBe(ANSWER_TOKENS + 1024);
  });

  it("names the level for zai instead of a budget", async () => {
    mockSettingsJson = JSON.stringify({ cloudReasoning: "medium" });
    const { body } = await ask(provider("zai"));

    expect(body.thinking).toEqual({ type: "enabled" });
    expect(body.reasoning_effort).toBe("medium");
    expect(body.max_tokens).toBe(ANSWER_TOKENS + 4096);
    expect(body.stream).toBe(true);
  });

  it("sends auto as nothing extra, so the vendor default holds", async () => {
    mockSettingsJson = JSON.stringify({ cloudReasoning: "auto" });
    const { body } = await ask(provider("qwen"));

    expect(body.enable_thinking).toBeUndefined();
    expect(body.thinking_budget).toBeUndefined();
    expect(body.max_tokens).toBe(ANSWER_TOKENS);
    expect(body.stream).toBeUndefined();
  });

  it("sends reasoning_effort for openai without switching the transport", async () => {
    mockSettingsJson = JSON.stringify({ cloudReasoning: "high" });
    const { body } = await ask(provider("openai"));

    expect(body.reasoning_effort).toBe("high");
    expect(body.max_tokens).toBe(ANSWER_TOKENS + 12_288);
    expect(body.stream).toBeUndefined();
  });

  it("sends nothing for deepseek at every level, because the switch is not documented", async () => {
    for (const level of ["low", "medium", "high", "off"]) {
      createMock.mockReset();
      mockSettingsJson = JSON.stringify({ cloudReasoning: level });
      const { body } = await ask(provider("deepseek"));
      expect(body.enable_thinking).toBeUndefined();
      expect(body.reasoning_effort).toBeUndefined();
      expect(body.thinking).toBeUndefined();
      expect(body.max_tokens).toBe(ANSWER_TOKENS);
    }
  });

  it("lets an explicit instance knob win over the stored row", async () => {
    mockSettingsJson = JSON.stringify({ cloudReasoning: "off" });
    const { body } = await ask(provider("qwen", "medium"));
    expect(body.enable_thinking).toBe(true);
    expect(body.thinking_budget).toBe(4096);
  });
});

describe("OpenAiCompatibleProvider — the answer is reported as the vendor finished it", () => {
  it("reports a truncated cloud answer as its own failure, not an empty success", async () => {
    createMock.mockResolvedValue({
      choices: [{ message: { content: "L4-5 disc desicca" }, finish_reason: "length" }],
    });

    const r = await provider("qwen").query({
      model: "some-model",
      prompt: "Draft the report.",
      images: [],
      maxTokens: ANSWER_TOKENS,
      timeoutMs: 60_000,
    });

    expect(r.success).toBe(false);
    expect(r.error).toBe("cloud_output_truncated");
    expect(r.diagnostics?.finishReason).toBe("length");
  });

  it("records the real finish reason on a good answer", async () => {
    createMock.mockResolvedValue({
      choices: [{ message: { content: "No fracture." }, finish_reason: "stop" }],
    });

    const r = await provider("qwen").query({
      model: "some-model",
      prompt: "Draft the report.",
      images: [],
      maxTokens: ANSWER_TOKENS,
      timeoutMs: 60_000,
    });

    expect(r.success).toBe(true);
    expect(r.diagnostics?.finishReason).toBe("stop");
  });
});
