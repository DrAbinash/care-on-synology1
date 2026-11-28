import { describe, it, expect } from "vitest";
import { requestStructuredReport, type GatewayDeps } from "./gateway";
import type { ProviderChoice } from "./capabilityLogic";

const validJson = (uid: string) => JSON.stringify({
  studyContext: { studyInstanceUid: uid, imageCount: 1 },
  findings: [], measurements: [], impression: [],
});

function choice(provider: string, isLocal = true): ProviderChoice {
  return { provider, model: `${provider}-m`, modelDigest: `${provider}-d`, isLocal, phiEligible: true };
}

function deps(overrides: Partial<GatewayDeps>): Partial<GatewayDeps> {
  return {
    circuitState: async () => "closed",
    recordHealth: async () => {},
    resolveDigest: async () => null,
    now: () => 0,
    ...overrides,
  };
}

const baseReq = { taskKey: "radiology_draft", studyInstanceUid: "ST1", prompt: "p", promptVersion: "v1" };

describe("AI Gateway orchestration (G7)", () => {
  it("returns a validated report on success", async () => {
    const r = await requestStructuredReport(baseReq, deps({
      selectChain: async () => [choice("ollama")],
      call: async () => ({ success: true, text: validJson("ST1") }),
    }));
    expect(r.degraded).toBe(false);
    expect(r.provider).toBe("ollama");
    expect(r.modelDigest).toBe("ollama-d");
  });

  it("degrades (never throws) when there is no eligible provider", async () => {
    const r = await requestStructuredReport(baseReq, deps({ selectChain: async () => [] }));
    expect(r.degraded).toBe(true);
    expect(r.report.findings).toEqual([]);
    expect(r.detail).toMatch(/no eligible provider/);
  });

  it("skips a provider whose breaker is open and falls back to the next", async () => {
    const calls: string[] = [];
    const r = await requestStructuredReport(baseReq, deps({
      selectChain: async () => [choice("ollama"), choice("gemini", false)],
      circuitState: async (p) => (p === "ollama" ? "open" : "closed"),
      call: async ({ provider }) => { calls.push(provider); return { success: true, text: validJson("ST1") }; },
    }));
    expect(calls).toEqual(["gemini"]); // ollama skipped (breaker open)
    expect(r.provider).toBe("gemini");
  });

  it("falls back to the next provider when the first fails", async () => {
    const calls: string[] = [];
    const r = await requestStructuredReport(baseReq, deps({
      selectChain: async () => [choice("ollama"), choice("gemini", false)],
      call: async ({ provider }) => {
        calls.push(provider);
        return provider === "ollama" ? { success: false, text: "", error: "boom" } : { success: true, text: validJson("ST1") };
      },
      maxAttempts: 1,
    } as Partial<GatewayDeps>));
    expect(r.provider).toBe("gemini");
    expect(calls).toContain("ollama");
  });

  it("degrades when every provider returns invalid contract JSON", async () => {
    const r = await requestStructuredReport(baseReq, deps({
      selectChain: async () => [choice("ollama")],
      call: async () => ({ success: true, text: "totally not json" }),
    }));
    expect(r.degraded).toBe(true);
    expect(r.detail).toMatch(/deterministic-only/);
  });

  it("names the rule the answer broke, not just that it broke", async () => {
    // Both of these used to produce the identical sentence, so the clinic could
    // not tell "the model answered in prose" from "the model answered in JSON
    // with a number where a string belongs" — and only the second one is a
    // schema problem.
    const prose = await requestStructuredReport(baseReq, deps({
      selectChain: async () => [choice("ollama")],
      call: async () => ({ success: true, text: "The study is unremarkable." }),
    }));
    expect(prose.detail).toContain("last contract failure — ollama/ollama-m: model output is not valid JSON");

    const mistyped = await requestStructuredReport(baseReq, deps({
      selectChain: async () => [choice("ollama")],
      // A measurements array survives the repair pass untouched, so this is the
      // shape that reaches the final rejection instead of being quietly dropped.
      call: async () => ({
        success: true,
        text: JSON.stringify({
          studyContext: { studyInstanceUid: "ST1" },
          findings: [],
          measurements: [{ id: 7, value: 1, unit: true }],
          impression: [],
        }),
      }),
    }));
    expect(mistyped.degraded).toBe(true);
    expect(mistyped.detail).toContain("last contract failure — ollama/ollama-m: measurements.0.id: Expected string, received number");
    // The message names the received TYPE. If a zod version ever starts echoing
    // the received value, this is where a model-written sentence could leak into
    // a pointer the radiologist reads, so it is pinned rather than assumed.
    expect(mistyped.detail).not.toMatch(/received (7|true)/);
  });

  it("keeps the bare sentence when no provider ever returned parseable text", async () => {
    // A lane that died on transport has no contract verdict to report, and
    // inventing one would point the fix at the schema.
    const r = await requestStructuredReport(baseReq, deps({
      selectChain: async () => [choice("ollama")],
      call: async () => ({ success: false, text: "", error: "ECONNREFUSED" }),
    }));
    expect(r.detail).toBe("all providers failed/invalid — deterministic-only");
  });

  it("reports no contract verdict when an open breaker skips the only entry", async () => {
    // The clinic's state for 100 days: the overnight provider supplied an answer it had already
    // received, the breaker — derived from four stale failure rows — skipped the single chain
    // entry, and the study was recorded PARSE_FAILED though the model had answered in full.
    // attempts=0 is the tell: the contract never ran, so no rule can be named.
    let called = 0;
    const r = await requestStructuredReport(baseReq, deps({
      selectChain: async () => [choice("ollama")],
      circuitState: async () => "open",
      call: async () => { called++; return { success: true, text: validJson("ST1") }; },
    }));
    expect(called).toBe(0);
    expect(r.attempts).toBe(0);
    expect(r.degraded).toBe(true);
    expect(r.detail).toBe("all providers failed/invalid — deterministic-only");
  });

  it("passes phiPresent=true to the chain selector when images are present", async () => {
    let sawPhi: boolean | undefined;
    await requestStructuredReport({ ...baseReq, images: ["base64data"] }, deps({
      selectChain: async (_t, _r, phi) => { sawPhi = phi; return [choice("ollama")]; },
      call: async () => ({ success: true, text: validJson("ST1") }),
    }));
    expect(sawPhi).toBe(true);
  });
});
