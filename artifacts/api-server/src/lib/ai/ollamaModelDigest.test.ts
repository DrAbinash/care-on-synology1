/**
 * The digest is a fact about the clinic's machine, not about a study, so it is read
 * once per (endpoint, tag) and reused — an overnight lane of 30 studies must not open
 * 30 probes, and a stalled Ollama must not be re-asked by every one of them.
 *
 * Mocked at the probe seam (not the transport) so the HTTP behaviour is
 * `ollamaModelDigest.test.ts` in lib/ai-providers and what is proven here is only the
 * caching: what is stored, for how long, and what is never stored.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => ({ probe: vi.fn() }));

vi.mock("@workspace/ai-providers", () => ({
  probeOllamaModelDigest: (...args: unknown[]) => h.probe(...args),
}));

const { cachedOllamaModelDigest, __resetModelDigestCacheForTests } = await import("./ollamaModelDigest");

const ENDPOINT = "http://172.16.1.140:11434";
const DIGEST = "sha256:aaaaaaaaaaaaaaaa";

beforeEach(() => {
  vi.useFakeTimers();
  __resetModelDigestCacheForTests();
  h.probe.mockReset();
  h.probe.mockResolvedValue({ status: "pinned", digest: DIGEST });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("cachedOllamaModelDigest", () => {
  it("probes once and serves the rest of the night from the cache", async () => {
    for (let i = 0; i < 5; i++) {
      expect(await cachedOllamaModelDigest(ENDPOINT, "gemma3:12b")).toBe(DIGEST);
    }
    expect(h.probe).toHaveBeenCalledTimes(1);
    expect(h.probe).toHaveBeenCalledWith(ENDPOINT, "gemma3:12b", 3000);
  });

  it("keeps a pinned digest across the window a re-pull would show up in", async () => {
    await cachedOllamaModelDigest(ENDPOINT, "gemma3:12b");
    vi.advanceTimersByTime(60_000);
    await cachedOllamaModelDigest(ENDPOINT, "gemma3:12b");
    expect(h.probe).toHaveBeenCalledTimes(1);
    // Past 15 minutes the tag is re-read, because `ollama pull` changes what it means.
    vi.advanceTimersByTime(15 * 60_000);
    await cachedOllamaModelDigest(ENDPOINT, "gemma3:12b");
    expect(h.probe).toHaveBeenCalledTimes(2);
  });

  it("re-asks sooner when the box had nothing to say", async () => {
    h.probe.mockResolvedValue({ status: "not_reported", reason: "the server reported no digest" });
    expect(await cachedOllamaModelDigest(ENDPOINT, "gemma3:12b")).toBeNull();
    // Absence is cached too — a wedged Ollama is not re-probed per study...
    expect(await cachedOllamaModelDigest(ENDPOINT, "gemma3:12b")).toBeNull();
    expect(h.probe).toHaveBeenCalledTimes(1);
    // ...but it is not cached for a quarter of an hour, or a box that comes back
    // would keep reporting no digest through the rest of the night.
    vi.advanceTimersByTime(61_000);
    h.probe.mockResolvedValue({ status: "pinned", digest: DIGEST });
    expect(await cachedOllamaModelDigest(ENDPOINT, "gemma3:12b")).toBe(DIGEST);
    expect(h.probe).toHaveBeenCalledTimes(2);
  });

  it("treats a probe that throws as no digest, never as a failed draft", async () => {
    h.probe.mockRejectedValue(new Error("socket hang up"));
    expect(await cachedOllamaModelDigest(ENDPOINT, "gemma3:12b")).toBeNull();
    // The rejection is an answer and is cached as one. Without this a box that hangs
    // on every connect is probed once per study all night, which is how a stalled
    // model becomes a stalled clinic — and it is the difference between `digest = null`
    // inside the try and a bare `return null` in the catch.
    expect(await cachedOllamaModelDigest(ENDPOINT, "gemma3:12b")).toBeNull();
    expect(h.probe).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(61_000);
    h.probe.mockResolvedValue({ status: "pinned", digest: DIGEST });
    expect(await cachedOllamaModelDigest(ENDPOINT, "gemma3:12b")).toBe(DIGEST);
    expect(h.probe).toHaveBeenCalledTimes(2);
  });

  it("keys by endpoint and tag, and normalises the endpoint only", async () => {
    await cachedOllamaModelDigest(ENDPOINT, "gemma3:12b");
    await cachedOllamaModelDigest(`${ENDPOINT}/`, "gemma3:12b");
    expect(h.probe).toHaveBeenCalledTimes(1);

    await cachedOllamaModelDigest(ENDPOINT, "qwen3-vl:8b");
    expect(h.probe).toHaveBeenCalledTimes(2);
    // The cached value must not leak across models — that is the mis-attribution the
    // registry-side pin lookup was guilty of.
    expect(h.probe.mock.calls[1][1]).toBe("qwen3-vl:8b");

    await cachedOllamaModelDigest("http://172.16.1.141:11434", "gemma3:12b");
    expect(h.probe).toHaveBeenCalledTimes(3);
  });

  it("asks nothing when there is no endpoint or no model", async () => {
    expect(await cachedOllamaModelDigest(null, "gemma3:12b")).toBeNull();
    expect(await cachedOllamaModelDigest("", "gemma3:12b")).toBeNull();
    expect(await cachedOllamaModelDigest(ENDPOINT, undefined)).toBeNull();
    expect(await cachedOllamaModelDigest(ENDPOINT, "  ")).toBeNull();
    expect(h.probe).not.toHaveBeenCalled();
  });
});
