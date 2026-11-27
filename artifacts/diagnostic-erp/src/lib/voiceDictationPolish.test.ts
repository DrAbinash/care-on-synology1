/**
 * The client half of the optional AI dictation cleanup (#46), tested with a stub
 * POST and no React. Every branch here decides what text the radiologist is
 * offered, so the two that matter most are pinned hardest: a request that never
 * answers must still yield the deterministic text, and a response that claims a
 * polish must be reported with the engine that produced it — because the clinic's
 * finding is that a rewrite of clinical wording is only checkable if the surface
 * says who did it and whether the words left the building.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  requestDictationPolish, VOICE_POLISH_DEADLINE_MS,
} from "./voiceDictationPolish";

/** `window` does not exist in the node test environment; the module only needs
 *  the two timer functions off it. */
function stubWindow() {
  vi.stubGlobal("window", {
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>),
  });
}

const RAW = "There is cerebral edema around the tumor.";

beforeEach(() => { stubWindow(); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("a answered polish request", () => {
  it("keeps the polished text and names the local engine", async () => {
    const post = vi.fn(async () => ({
      text: "There is cerebral oedema around the tumour.",
      polished: true,
      engine: { provider: "ollama", model: "qwen2.5:7b", locality: "local" },
      reason: "polished",
    }));
    const out = await requestDictationPolish(RAW, post);

    expect(out.text).toBe("There is cerebral oedema around the tumour.");
    expect(out.polished).toBe(true);
    expect(out.reason).toBe("polished");
    expect(out.engine).toEqual({ provider: "ollama", model: "qwen2.5:7b", locality: "local" });
    expect(post).toHaveBeenCalledWith({ text: RAW });
  });

  it("carries a cloud locality through instead of relabelling it local", async () => {
    const out = await requestDictationPolish(RAW, async () => ({
      text: "Rewritten.", polished: true, reason: "polished",
      engine: { provider: "gemini", model: "gemini-2.5-flash", locality: "cloud" },
    }));

    // This is the field the preview warns on. A client that defaulted locality to
    // "local" whenever the server said anything unexpected would hide the cloud
    // call from the radiologist, which is the whole point of the notice.
    expect(out.engine?.locality).toBe("cloud");
    expect(out.engine?.provider).toBe("gemini");
  });

  it("reports a safety-gate refusal as a refusal, with the engine that made it", async () => {
    const out = await requestDictationPolish(RAW, async () => ({
      text: "There is cerebral edema around the tumor.",
      polished: false,
      engine: { provider: "ollama", model: "qwen2.5:7b", locality: "local" },
      reason: "safety_gate",
    }));

    expect(out.polished).toBe(false);
    expect(out.reason).toBe("safety_gate");
    expect(out.engine?.provider).toBe("ollama");
  });

  it("reports the clinic-level switch as disabled rather than a failure", async () => {
    const out = await requestDictationPolish(RAW, async () => ({
      text: "There is cerebral edema around the tumor.", polished: false, engine: null, reason: "disabled",
    }));
    expect(out.reason).toBe("disabled");
    expect(out.engine).toBeNull();
  });

  it("labels a blank-input answer empty, not a provider error", async () => {
    const out = await requestDictationPolish(RAW, async () => ({
      text: "", polished: false, engine: null, reason: "empty",
    }));
    expect(out.reason).toBe("empty");
  });
});

describe("a polish request that cannot be trusted", () => {
  it("hits its own deadline and returns the caller's text", async () => {
    vi.useFakeTimers();
    const post = vi.fn(() => new Promise<unknown>(() => {}));
    let settled = false;
    const p = requestDictationPolish(RAW, post).then((o) => { settled = true; return o; });

    await vi.advanceTimersByTimeAsync(VOICE_POLISH_DEADLINE_MS - 1);
    expect(settled, "must not answer before the deadline").toBe(false);
    await vi.advanceTimersByTimeAsync(2);

    const out = await p;
    expect(out.text).toBe(RAW);
    expect(out.polished).toBe(false);
    expect(out.reason).toBe("timeout");
    expect(out.engine).toBeNull();
  });

  it("clears its timer when the answer arrives first", async () => {
    vi.useFakeTimers();
    const clear = vi.spyOn(globalThis, "clearTimeout");
    await requestDictationPolish(RAW, async () => ({ text: "X", polished: true, reason: "polished" }));
    expect(clear, "an abandoned 4 s timer would keep firing into a closed preview").toHaveBeenCalled();
  });

  it("turns a rejected request into provider_error with the original text", async () => {
    const out = await requestDictationPolish(RAW, () => Promise.reject(new Error("503")));
    expect(out).toEqual({ text: RAW, polished: false, engine: null, reason: "provider_error" });
  });

  it("treats a throw as provider_error, never a blank preview", async () => {
    const out = await requestDictationPolish(RAW, () => { throw new Error("offline"); });
    expect(out.text).toBe(RAW);
    expect(out.reason).toBe("provider_error");
  });

  it("refuses a non-string text instead of offering undefined to the field", async () => {
    const out = await requestDictationPolish(RAW, async () => ({ text: null, polished: true, reason: "polished" }));
    expect(out.text).toBe(RAW);
  });

  it("does not invent an engine for a response that names none", async () => {
    const out = await requestDictationPolish(RAW, async () => ({
      text: "Rewritten.", polished: true, reason: "polished", engine: { model: "m" },
    }));
    expect(out.engine).toBeNull();
  });

  it("downgrades an unknown reason plus polished:false to a failure", async () => {
    const out = await requestDictationPolish(RAW, async () => ({
      text: "Whatever.", polished: false, reason: "brand_new_reason",
    }));
    expect(out.reason).toBe("provider_error");
    expect(out.polished).toBe(false);
  });

  it("reads polished:true with no reason as polished", async () => {
    const out = await requestDictationPolish(RAW, async () => ({ text: "Rewritten.", polished: true }));
    expect(out.reason).toBe("polished");
  });

  it("only trusts polished===true, not a truthy string", async () => {
    const out = await requestDictationPolish(RAW, async () => ({ text: "Rewritten.", polished: "yes" }));
    expect(out.polished).toBe(false);
    expect(out.reason).toBe("provider_error");
  });

  it("survives a non-object body", async () => {
    const out = await requestDictationPolish(RAW, async () => "oops");
    expect(out.text).toBe(RAW);
    expect(out.reason).toBe("provider_error");
  });
});

describe("the deadline itself", () => {
  it("is bounded, because the preview must open with or without the model", () => {
    // A 30 s default would make the field mic look broken against a 4.3 tok/s
    // model on the clinic box; the number is a product decision, so pin it.
    expect(VOICE_POLISH_DEADLINE_MS).toBeLessThanOrEqual(5000);
    expect(VOICE_POLISH_DEADLINE_MS).toBeGreaterThan(0);
  });

  it("honours a caller-supplied deadline", async () => {
    vi.useFakeTimers();
    const p = requestDictationPolish(RAW, () => new Promise<unknown>(() => {}), 250);
    await vi.advanceTimersByTimeAsync(260);
    expect((await p).reason).toBe("timeout");
  });
});
