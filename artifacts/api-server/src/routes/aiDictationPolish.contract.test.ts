/**
 * Handler-level: POST /api/ai/transcribe/polish — the contract the dictation
 * preview renders (#46).
 *
 * The endpoint already existed and already refused unsafe rewrites. What it did
 * NOT say was WHO answered, whether the words left the clinic, or WHY a rewrite
 * was refused: every branch returned only `{ text, polished }`. A radiologist
 * cannot check a claim of "the AI cleaned my dictation" against a response that
 * names nobody, so each branch now also answers `engine` and `reason`.
 *
 * The two assertions that carry the safety weight:
 *   - `engine` is present on the REFUSAL too. The model was still asked, so a
 *     cloud route is still a cloud route even when its answer was thrown away.
 *   - the identity comes from the execution identity the call returned, not from
 *     what this route hoped the task route would resolve to.
 *
 * `@workspace/db` and `@workspace/ai-providers` are stubbed so no socket can open:
 * a test that reached the clinic's Ollama box would be a false pass, not a proof.
 */
import { describe, expect, it, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeDictation } from "../lib/ai/radiologyDictationVocab";

let settingsRows: Array<{ key: string; value: string | null }> = [];
let polishCall: (task: string, prompt: string, images: unknown[], options?: Record<string, unknown>) => Promise<unknown>;

vi.mock("@workspace/db", () => {
  const db = {
    select: () => ({ from: () => ({ where: () => Promise.resolve(settingsRows) }) }),
  };
  return {
    db,
    patientsTable: {}, ordersTable: {}, orderTestsTable: {}, testsTable: {},
    billsTable: {}, paymentsTable: {}, pacsSettingsTable: {},
  };
});

vi.mock("../middleware/requireStaffAuth", () => ({
  requireStaffAuth: (_req: unknown, _res: unknown, next: () => void) => next(),
  requireStaffPermission: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  // ai.ts mounts the learned-terms list behind it; a mock that omits an export the
  // module under test imports fails the whole file at collection, before any assert.
  requireAdminRole: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

vi.mock("@workspace/integrations-gemini-ai", () => ({
  geminiTranscribe: vi.fn(),
  buildClinicalNotePrompt: vi.fn(),
  buildBillingInsightsPrompt: vi.fn(),
  buildPatientMessagePrompt: vi.fn(),
  buildRadiologyFindingsPrompt: vi.fn(),
  buildRadiologyImpressionPrompt: vi.fn(),
}));

vi.mock("@workspace/ai-providers", () => ({
  generateAiForTask: (task: string, prompt: string, images: unknown[], options?: Record<string, unknown>) =>
    polishCall(task, prompt, images, options),
  hardenedLocalRequest: vi.fn(),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
import aiRouter from "./ai";

function handler(path: string) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const layer = (aiRouter as any).stack.find((l: any) => l.route && l.route.path === path);
  if (!layer) throw new Error(`POST ${path} handler not found`);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle;
}

type PolishBody = {
  text: string; polished: boolean;
  engine: { provider: string; model: string | null; locality: string } | null;
  reason: string;
};

async function polish(body: unknown): Promise<PolishBody> {
  let sent: PolishBody | undefined;
  await handler("/transcribe/polish")(
    { body, log: { warn: vi.fn() } },
    { json: (b: PolishBody) => { sent = b; } },
  );
  if (!sent) throw new Error("the polish route answered nothing — the caller hangs");
  return sent;
}

const LOCAL_EXECUTION = { provider: "ollama", model: "qwen2.5:7b", locality: "local" as const, timeoutMs: 30_000, attempted: true };
const CLOUD_EXECUTION = { provider: "gemini", model: "gemini-2.5-flash", locality: "cloud" as const, timeoutMs: 20_000, attempted: true };

/** Spoken input the deterministic normaliser measurably changes (3 point 5
 *  millimeter → 3.5 mm), so "deterministic text" below is a real assertion. */
const SPOKEN = "there is a 3 point 5 millimeter lesion in the right lobe of the liver";
const DETERMINISTIC = "there is a 3.5 mm lesion in the right lobe of the liver";
const CLEAN = "There is a 3.5 mm lesion in the right lobe of the liver.";

beforeEach(() => {
  settingsRows = [{ key: "voice_ai_polish_enabled", value: "true" }];
  polishCall = vi.fn(async () => ({ success: true, text: CLEAN, execution: LOCAL_EXECUTION }));
});

describe("the deterministic normalisation is what it says it is", () => {
  it("the route's fallback text really is normalizeDictation's output", () => {
    // Pinned rather than hardcoded, because three branches promise it.
    expect(normalizeDictation(SPOKEN)).toBe(DETERMINISTIC);
  });
});

describe("the opt-in gate is still closed by default", () => {
  it("answers disabled with the deterministic text and asks no model", async () => {
    settingsRows = [{ key: "voice_ai_polish_enabled", value: "false" }];
    const body = await polish({ text: SPOKEN });

    expect(body.reason).toBe("disabled");
    expect(body.polished).toBe(false);
    expect(body.engine).toBeNull();
    expect(body.text).toBe(DETERMINISTIC);
    expect(polishCall).not.toHaveBeenCalled();
  });

  it("treats a missing settings row as off, never as on", async () => {
    settingsRows = [];
    const body = await polish({ text: SPOKEN });
    expect(body.reason).toBe("disabled");
    expect(polishCall).not.toHaveBeenCalled();
  });

  it("returns an empty answer for blank input without touching a model", async () => {
    const body = await polish({ text: "   " });
    expect(body).toEqual({ text: "", polished: false, engine: null, reason: "empty" });
    expect(polishCall).not.toHaveBeenCalled();
  });
});

describe("a polish that happened", () => {
  it("names the engine that answered", async () => {
    const body = await polish({ text: SPOKEN });

    expect(body.polished).toBe(true);
    expect(body.reason).toBe("polished");
    expect(body.text).toBe(CLEAN);
    expect(body.engine).toEqual({ provider: "ollama", model: "qwen2.5:7b", locality: "local" });
  });

  it("reports a cloud engine truthfully instead of relabelling it", async () => {
    polishCall = vi.fn(async () => ({ success: true, text: CLEAN, execution: CLOUD_EXECUTION }));
    const body = await polish({ text: SPOKEN });
    expect(body.engine).toEqual({ provider: "gemini", model: "gemini-2.5-flash", locality: "cloud" });
    expect(body.polished).toBe(true);
  });

  it("asks the dictation_polish task, which is what the routing page governs", async () => {
    const call = vi.fn(polishCall);
    polishCall = call;
    await polish({ text: SPOKEN });

    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0]?.[0]).toBe("dictation_polish");
    // The prompt must carry the deterministic text, not the raw utterance, so the
    // model never sees "3 point 5" and has to guess what was dictated.
    expect(String(call.mock.calls[0]?.[1])).toContain(DETERMINISTIC);
  });

  it("strips the quotation fences the prompt asks the model to wrap the answer in", async () => {
    polishCall = vi.fn(async () => ({ success: true, text: `"""\n${CLEAN}\n"""`, execution: LOCAL_EXECUTION }));
    const body = await polish({ text: SPOKEN });
    expect(body.text).toBe(CLEAN);
    expect(body.polished).toBe(true);
  });
});

describe("a polish the safety gate refused", () => {
  it("returns the deterministic original, says safety_gate, and STILL names the engine", async () => {
    // "4.5 mm" moves a measurement, so isPolishSafe refuses. The rewrite is
    // dropped — but the call happened, so the locality it happened at stays shown.
    polishCall = vi.fn(async () => ({
      success: true, text: "There is a 4.5 mm lesion in the right lobe of the liver.", execution: LOCAL_EXECUTION,
    }));
    const body = await polish({ text: SPOKEN });

    expect(body.polished).toBe(false);
    expect(body.reason).toBe("safety_gate");
    expect(body.text).toBe(DETERMINISTIC);
    expect(body.text).not.toContain("4.5");
    expect(body.engine).toEqual({ provider: "ollama", model: "qwen2.5:7b", locality: "local" });
  });

  it("refuses a cloud rewrite the same way, and does not hide that it was cloud", async () => {
    polishCall = vi.fn(async () => ({
      success: true,
      text: "The right lobe is normal, with no lesion, and the remainder of the liver and the whole abdomen are unremarkable.",
      execution: CLOUD_EXECUTION,
    }));
    const body = await polish({ text: SPOKEN });

    expect(body.polished).toBe(false);
    expect(body.reason).toBe("safety_gate");
    expect(body.engine?.locality).toBe("cloud");
  });
});

describe("a provider that did not answer", () => {
  it("reports provider_error and still names the engine it tried", async () => {
    polishCall = vi.fn(async () => ({ success: false, error: "connection refused", text: "", execution: LOCAL_EXECUTION }));
    const body = await polish({ text: SPOKEN });

    expect(body).toMatchObject({ polished: false, reason: "provider_error" });
    expect(body.text).toBe(DETERMINISTIC);
    expect(body.engine).toEqual({ provider: "ollama", model: "qwen2.5:7b", locality: "local" });
  });

  it("survives a thrown provider with usable text and no invented engine", async () => {
    polishCall = vi.fn(async () => { throw new Error("boom"); });
    const body = await polish({ text: SPOKEN });

    expect(body.polished).toBe(false);
    expect(body.reason).toBe("provider_error");
    expect(body.engine).toBeNull();
    expect(body.text).toBe(DETERMINISTIC);
  });

  it("answers a result with no execution identity instead of hanging the preview", async () => {
    polishCall = vi.fn(async () => ({ success: true, text: CLEAN }));
    const body = await polish({ text: SPOKEN });

    expect(body.polished).toBe(true);
    expect(body.engine).toBeNull();
  });
});

describe("the route never fails the caller", () => {
  it("answers a body with no text field as empty", async () => {
    const body = await polish({ notText: 1 });
    expect(body.reason).toBe("empty");
    expect(body.text).toBe("");
  });

  it("answers a null body with the empty contract", async () => {
    const body = await polish(null);
    expect(body.reason).toBe("empty");
  });
});

/**
 * A guard the endpoint can silently regress into: one res.json left out of the
 * contract would make the preview say nothing about that case, which is the exact
 * defect #46 exists to close. Counted over the route's own body, not the file.
 */
describe("every response of the polish route carries the contract", () => {
  it("emits engine and reason on every branch", () => {
    const src = readFileSync(join(__dirname, "ai.ts"), "utf8").replace(/\r\n/g, "\n");
    const start = src.indexOf('router.post("/transcribe/polish"');
    const end = src.indexOf("router.post(", start + 10);
    const route = src.slice(start, end === -1 ? undefined : end);
    const jsons = route.match(/res\.json\(/g) ?? [];
    const withContract = route.match(/res\.json\(\{[^}]*\bengine\b[^}]*\breason\s*:/gs) ?? [];

    expect(start).toBeGreaterThan(-1);
    expect(jsons.length).toBeGreaterThanOrEqual(6);
    // A branch that answers without the contract is the whole defect back again.
    expect(withContract.length).toBe(jsons.length);
  });
});
