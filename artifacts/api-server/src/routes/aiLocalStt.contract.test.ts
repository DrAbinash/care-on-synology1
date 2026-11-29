/**
 * Handler-level: POST /api/ai/transcribe/local — the contract the workspace
 * dictation pipeline depends on when the clinic runs its OWN speech server.
 *
 * The mic only produces a Whisper-grade transcript if this proxy hands the
 * self-hosted STT engine the three accuracy levers (vocabulary-biasing prompt,
 * pinned language, greedy decoding) and normalises what comes back. A regression
 * that drops a form field, hits the wrong protocol path, or returns raw engine
 * text would silently degrade every dictation while staying green elsewhere.
 *
 * `@workspace/db` and `@workspace/ai-providers` are stubbed so no socket can open:
 * a test that reached a real STT box would be a false pass, not a proof. The
 * upstream Response is a real `Response`, so `.ok` / `.json()` behave as in prod.
 */
import { describe, expect, it, beforeEach, vi } from "vitest";
import { RADIOLOGY_WHISPER_PROMPT, normalizeDictation } from "../lib/ai/radiologyDictationVocab";

let settingsRows: Array<{ key: string; value: string | null }> = [];
let upstreamCall: (url: string, init?: RequestInit) => Promise<{ response: Response; boundIp: string; originalHost: string }>;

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
  generateAiForTask: vi.fn(),
  hardenedLocalRequest: (url: string, init?: RequestInit) => upstreamCall(url, init),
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

interface Captured { status: number; body: Record<string, unknown>; }

async function transcribe(body: unknown): Promise<Captured> {
  let captured: Captured | undefined;
  const res = {
    status(code: number) { captured = { status: code, body: {} }; return res; },
    json(b: Record<string, unknown>) {
      if (captured) captured.body = b; else captured = { status: 200, body: b };
      return res;
    },
  };
  await handler("/transcribe/local")(
    { body, log: { warn: vi.fn(), error: vi.fn() } },
    res,
  );
  if (!captured) throw new Error("the local-STT route answered nothing — the caller hangs");
  return captured;
}

/** A tiny valid base64 payload (the route only checks size, not audio content). */
const AUDIO = Buffer.from("fake-audio-bytes").toString("base64");

function okResponse(text: string) {
  return {
    response: new Response(JSON.stringify({ text }), { status: 200, headers: { "Content-Type": "application/json" } }),
    boundIp: "127.0.0.1",
    originalHost: "127.0.0.1:8091",
  };
}

beforeEach(() => {
  settingsRows = [
    { key: "voice_local_stt_url", value: "http://127.0.0.1:8091" },
    { key: "voice_local_stt_kind", value: "openai" },
    { key: "voice_language", value: "en-IN" },
  ];
  upstreamCall = vi.fn(async () => okResponse("there is a 3 point 5 millimeter lesion"));
});

describe("configuration gates", () => {
  it("refuses with 503 when no STT URL is configured, and opens no socket", async () => {
    settingsRows = [];
    const call = vi.fn(upstreamCall);
    upstreamCall = call;
    const r = await transcribe({ audioBase64: AUDIO });
    expect(r.status).toBe(503);
    expect(String(r.body.error)).toContain("not configured");
    expect(call).not.toHaveBeenCalled();
  });

  it("refuses a non-http URL as unconfigured", async () => {
    settingsRows = [{ key: "voice_local_stt_url", value: "ftp://127.0.0.1:8091" }];
    const r = await transcribe({ audioBase64: AUDIO });
    expect(r.status).toBe(503);
  });

  it("400s when no audio is supplied", async () => {
    const r = await transcribe({});
    expect(r.status).toBe(400);
    expect(String(r.body.error)).toContain("audioBase64");
  });

  it("413s on an oversized payload without calling the engine", async () => {
    const call = vi.fn(upstreamCall);
    upstreamCall = call;
    const huge = "A".repeat(34_000_000); // ~25.5 MB decoded
    const r = await transcribe({ audioBase64: huge });
    expect(r.status).toBe(413);
    expect(call).not.toHaveBeenCalled();
  });
});

describe("the accuracy levers reach the engine", () => {
  it("posts to the OpenAI-compatible transcriptions path", async () => {
    const call = vi.fn(async (url: string) => { expect(url).toBe("http://127.0.0.1:8091/v1/audio/transcriptions"); return okResponse("ok"); });
    upstreamCall = call;
    await transcribe({ audioBase64: AUDIO });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("posts to whisper.cpp's /inference path when that kind is set", async () => {
    settingsRows.push({ key: "voice_local_stt_kind", value: "whispercpp" });
    const call = vi.fn(async (url: string) => { expect(url).toBe("http://127.0.0.1:8091/inference"); return okResponse("ok"); });
    upstreamCall = call;
    await transcribe({ audioBase64: AUDIO });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("sends the radiology vocabulary prompt, pinned language, greedy decoding and json", async () => {
    let form: FormData | undefined;
    upstreamCall = vi.fn(async (_url: string, init?: RequestInit) => { form = init?.body as FormData; return okResponse("ok"); });
    await transcribe({ audioBase64: AUDIO });
    expect(form).toBeInstanceOf(FormData);
    expect(form!.get("prompt")).toBe(RADIOLOGY_WHISPER_PROMPT);
    expect(form!.get("language")).toBe("en"); // en-IN → primary subtag en
    expect(form!.get("temperature")).toBe("0");
    expect(form!.get("response_format")).toBe("json");
    expect(form!.get("model")).toBe("whisper-1"); // default when unset
    expect(form!.get("file")).toBeTruthy();
  });

  it("honours an admin prompt override and an explicit model", async () => {
    settingsRows.push({ key: "voice_local_stt_prompt", value: "custom vocab" });
    settingsRows.push({ key: "voice_local_stt_model", value: "large-v3" });
    let form: FormData | undefined;
    upstreamCall = vi.fn(async (_url: string, init?: RequestInit) => { form = init?.body as FormData; return okResponse("ok"); });
    await transcribe({ audioBase64: AUDIO });
    expect(form!.get("prompt")).toBe("custom vocab");
    expect(form!.get("model")).toBe("large-v3");
  });

  it("strips a trailing slash from the configured URL before joining the path", async () => {
    settingsRows = [{ key: "voice_local_stt_url", value: "http://127.0.0.1:8091///" }];
    const call = vi.fn(async (url: string) => { expect(url).toBe("http://127.0.0.1:8091/v1/audio/transcriptions"); return okResponse("ok"); });
    upstreamCall = call;
    await transcribe({ audioBase64: AUDIO });
    expect(call).toHaveBeenCalledTimes(1);
  });
});

describe("the transcript comes back normalised", () => {
  it("applies the deterministic radiology normaliser to the engine text", async () => {
    upstreamCall = vi.fn(async () => okResponse("there is a 3 point 5 millimeter lesion in the right lobe"));
    const r = await transcribe({ audioBase64: AUDIO });
    expect(r.status).toBe(200);
    expect(r.body.text).toBe(normalizeDictation("there is a 3 point 5 millimeter lesion in the right lobe"));
    expect(r.body.text).toBe("there is a 3.5 mm lesion in the right lobe");
  });

  it("returns empty text rather than crashing when the engine sends none", async () => {
    upstreamCall = vi.fn(async () => okResponse(""));
    const r = await transcribe({ audioBase64: AUDIO });
    expect(r.status).toBe(200);
    expect(r.body.text).toBe("");
  });
});

describe("an engine that did not answer", () => {
  it("502s on a non-ok upstream and names the status", async () => {
    upstreamCall = vi.fn(async () => ({
      response: new Response("boom", { status: 500 }), boundIp: "127.0.0.1", originalHost: "127.0.0.1:8091",
    }));
    const r = await transcribe({ audioBase64: AUDIO });
    expect(r.status).toBe(502);
    expect(String(r.body.error)).toContain("500");
  });

  it("502s on a thrown transport error instead of hanging the mic", async () => {
    upstreamCall = vi.fn(async () => { throw new Error("ECONNREFUSED"); });
    const r = await transcribe({ audioBase64: AUDIO });
    expect(r.status).toBe(502);
    expect(String(r.body.error)).toContain("unreachable");
  });
});