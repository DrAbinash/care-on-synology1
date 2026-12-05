/**
 * The streaming half of the shared OpenAI-compatible transport.
 *
 * A thinking request has to be streamed (DashScope refuses `enable_thinking: true`
 * on a non-streaming call), which makes SSE reassembly part of the composer's
 * critical path rather than a performance option — and it puts two new ways to
 * lie about a draft within reach:
 *
 * 1. `delta.reasoning_content` is the model's working, not its answer. Appending
 *    it would paste chain-of-thought into a Findings field, so it is dropped.
 * 2. `finish_reason` is the only signal that a 200 answer is COMPLETE. Before it
 *    was read, a draft truncated at `max_tokens` — the normal outcome when a think
 *    ate the budget — returned `ok: true`, failed JSON parsing upstream, and was
 *    filed as a successful send. `length` is now its own failure code, the same
 *    rule the Ollama lane applies to `done_reason: "length"`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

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

import { openAiCompatibleChat } from "./openAiCompatible";

const REQ = {
  provider: "qwen",
  baseURL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
  apiKey: "sk-test-secret",
  model: "qwen4-35b-a3b",
  userPrompt: "Draft the lumbar spine report.",
  timeoutMs: 60_000,
} as const;

/** A server-sent event stream, as the SDK hands one to the caller. */
function sse(chunks: Array<Record<string, unknown>>) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield c;
    },
  };
}

afterEach(() => createMock.mockReset());

describe("openAiCompatibleChat — finish_reason is read, not assumed", () => {
  it("returns the vendor's own finish reason on a complete non-streaming answer", async () => {
    createMock.mockResolvedValue({
      choices: [{ message: { content: "L4-5 disc desiccation." }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });

    const r = await openAiCompatibleChat({ ...REQ });

    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.finishReason).toBe("stop");
      expect(r.text).toBe("L4-5 disc desiccation.");
    }
  });

  it("fails a non-streaming answer the vendor ran out of room to finish", async () => {
    createMock.mockResolvedValue({
      choices: [{ message: { content: "L4-5 disc desicca" }, finish_reason: "length" }],
    });

    const r = await openAiCompatibleChat({ ...REQ });

    // Not ok:true with half a report. The caller retries wider or says so.
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.safeError).toBe("cloud_output_truncated");
      expect(r.finishReason).toBe("length");
    }
  });

  it("reports no finish reason rather than inventing one when the server omits it", async () => {
    createMock.mockResolvedValue({ choices: [{ message: { content: "ok" } }] });

    const r = await openAiCompatibleChat({ ...REQ });

    expect(r.ok).toBe(true);
    if (r.ok) expect(r.finishReason).toBe(null);
  });
});

describe("openAiCompatibleChat — streamed answer", () => {
  it("reassembles deltas and never puts the chain of thought in the answer", async () => {
    createMock.mockResolvedValue(
      sse([
        { choices: [{ delta: { reasoning_content: "Let me think about L5-S1 first." } }] },
        { choices: [{ delta: { content: "L4-5 disc " } }] },
        { choices: [{ delta: { content: "desiccation." }, finish_reason: "stop" }] },
      ]),
    );

    const r = await openAiCompatibleChat({ ...REQ, stream: true });

    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.text).toBe("L4-5 disc desiccation.");
      expect(r.text).not.toMatch("L5-S1");
      expect(r.finishReason).toBe("stop");
    }
  });

  it("asks for usage, because an unasked-for stream reports no token counts", async () => {
    createMock.mockResolvedValue(
      sse([
        { choices: [{ delta: { content: "x" }, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } },
      ]),
    );

    const r = await openAiCompatibleChat({ ...REQ, stream: true });

    expect(createMock.mock.calls[0][0]).toMatchObject({ stream: true });
    expect(createMock.mock.calls[0][0].stream_options).toEqual({ include_usage: true });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.usage.totalTokens).toBe(150);
  });

  it("fails a stream the vendor cut off at the output limit", async () => {
    createMock.mockResolvedValue(
      sse([
        { choices: [{ delta: { content: "half a " } }] },
        { choices: [{ delta: { content: "report" }, finish_reason: "length" }] },
      ]),
    );

    const r = await openAiCompatibleChat({ ...REQ, stream: true });

    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.safeError).toBe("cloud_output_truncated");
  });

  it("fails closed on a stream that carried only reasoning", async () => {
    createMock.mockResolvedValue(
      sse([
        { choices: [{ delta: { reasoning_content: "thinking at length" } }] },
        { choices: [{ delta: {}, finish_reason: "length" }] },
      ]),
    );

    const r = await openAiCompatibleChat({ ...REQ, stream: true });

    // The answer field is empty once reasoning is dropped, so there is no draft.
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.safeError).toBe("empty_final_content");
  });

  it("retries once without stream_options when a server rejects that parameter", async () => {
    createMock
      .mockRejectedValueOnce(
        Object.assign(new Error("400 unsupported parameter: stream_options"), { status: 400 }),
      )
      .mockResolvedValueOnce(sse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]));

    const r = await openAiCompatibleChat({ ...REQ, stream: true });

    expect(createMock).toHaveBeenCalledTimes(2);
    expect(createMock.mock.calls[1][0]).not.toHaveProperty("stream_options");
    // The answer survives the usage loss — a rejected telemetry knob is not a failed draft.
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.text).toBe("ok");
  });

  it("does not swallow an unrelated 400 into a pointless retry", async () => {
    createMock.mockRejectedValue(
      Object.assign(new Error("400 invalid model"), { status: 400 }),
    );

    const r = await openAiCompatibleChat({ ...REQ, stream: true });

    expect(createMock).toHaveBeenCalledTimes(1);
    expect(r.ok).toBe(false);
  });

  it("sends stream only when asked — a normal call stays one JSON response", async () => {
    createMock.mockResolvedValue({
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
    });

    await openAiCompatibleChat({ ...REQ });

    expect(createMock.mock.calls[0][0]).not.toHaveProperty("stream");
  });
});
