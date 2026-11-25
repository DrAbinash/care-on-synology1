import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  classifyContextBudgetCheck,
  estimateVisionPromptTokens,
  maxImagesForContextBudget,
  parseOllamaContextExceeded,
  resolveInteractiveDraftNumCtx,
  resolveOcrNumCtx,
  EMPIRICAL_TOKENS_PER_VISION_IMAGE,
  MEASURED_DOCUMENT_SCAN_INPUT_TOKENS,
  OLLAMA_DEFAULT_CTX_WHEN_UNSET,
  PREFERRED_MULTI_IMAGE_DRAFT_NUM_CTX,
} from "./contextBudget";
import { deriveSelfTestFinal } from "./aiPipelineSelfTestLogic";
import { buildOllamaChatPayload } from "@workspace/ai-providers";

const here = dirname(fileURLToPath(import.meta.url));
/** Normalised so a CRLF Windows checkout pins the same source as Linux CI. */
function readSrc(rel: string): string {
  return readFileSync(join(here, rel), "utf8").replace(/\r\n/g, "\n");
}

describe("contextBudget", () => {
  it("proves buildOllamaChatPayload omits num_ctx when not provided (root cause)", () => {
    const body = buildOllamaChatPayload({
      model: "qwen3-vl:8b",
      prompt: "x",
      images: ["aaaa"],
    });
    expect(body.options).toBeUndefined();
  });

  it("proves buildOllamaChatPayload sends options.num_ctx when provided", () => {
    const body = buildOllamaChatPayload({
      model: "qwen3-vl:8b",
      prompt: "x",
      images: ["aaaa"],
      numCtx: 8192,
    });
    expect((body.options as { num_ctx: number }).num_ctx).toBe(8192);
  });

  it("parses live Ollama exceed_context_size_error", () => {
    const err =
      'Ollama /api/chat 400: {"error":"{\\"error\\":{\\"code\\":400,\\"message\\":\\"request (6453 tokens) exceeds the available context size (4096 tokens), try increasing it\\",\\"type\\":\\"exceed_context_size_error\\"}}"}';
    const parsed = parseOllamaContextExceeded(err);
    expect(parsed?.code).toBe("CONTEXT_BUDGET_EXCEEDED");
    expect(parsed?.requestTokens).toBe(6453);
    expect(parsed?.availableContext).toBe(4096);
  });

  it("prefers 8192 for multi-image over configured 16384", () => {
    const r = resolveInteractiveDraftNumCtx({
      configuredNumCtx: 16384,
      imageCount: 6,
    });
    expect(r.requestedNumCtx).toBe(PREFERRED_MULTI_IMAGE_DRAFT_NUM_CTX);
    expect(r.configuredNumCtx).toBe(16384);
  });

  it("honors OLLAMA_DRAFT_NUM_CTX override", () => {
    const r = resolveInteractiveDraftNumCtx({
      configuredNumCtx: 16384,
      imageCount: 6,
      draftNumCtxOverride: 12288,
    });
    expect(r.requestedNumCtx).toBe(12288);
  });

  it("caps overnight images by context budget (20 would overshoot)", () => {
    const at16k = maxImagesForContextBudget({ numCtx: 16384, hardCap: 20 });
    expect(at16k.maxImages).toBeLessThan(20);
    expect(at16k.maxImages).toBeGreaterThanOrEqual(6);
    const est20 = estimateVisionPromptTokens({ imageCount: 20 });
    expect(est20).toBeGreaterThan(16384);
  });

  it("classifyContextBudgetCheck flags NUM_CTX_NOT_SENT", () => {
    const c = classifyContextBudgetCheck({
      configuredNumCtx: 16384,
      requestedNumCtx: null,
      availableContext: 4096,
      requestTokens: 6453,
    });
    expect(c.ok).toBe(false);
    expect(c.code).toBe("NUM_CTX_NOT_SENT");
  });

  it("deriveSelfTestFinal surfaces CONTEXT_BUDGET_EXCEEDED", () => {
    const r = deriveSelfTestFinal({
      noMri: false,
      directGeneratePass: true,
      directChatPass: true,
      providerOnly1Pass: true,
      providerOnly6Pass: false,
      fullCare1Pass: true,
      fullCare6Pass: false,
      contextProbe8192Pass: true,
      contextProbe16384Pass: true,
      contextBudgetExceeded: true,
    });
    expect(r.final).toBe("PARTIAL");
    expect(r.summary).toMatch(/CONTEXT_BUDGET_EXCEEDED/);
    expect(r.summary).toMatch(/8192/);
  });
});

/**
 * Document OCR (bill / bank statement / invoice / ID card / the burned-in
 * privacy check) sent no num_ctx at all, so it inherited the 4,096 default that
 * this module's own header documents as a live failure. Measured on the clinic
 * box 2026-11-25: one photographed bill at the app's own 2,400 px preprocess
 * costed 4,491 input tokens and Ollama rejected it in ~5 s — the bill scanner
 * had never worked with qwen3-vl:8b.
 */
describe("resolveOcrNumCtx — the document OCR request budget", () => {
  it("covers the measured bill scan, which the 4,096 default cannot", () => {
    const billPromptLen = 1427; // BILL_PROMPT, measured from the shipped bytes
    const r = resolveOcrNumCtx({ promptLength: billPromptLen, imageCount: 1, maxOutputTokens: 1024 });
    expect(r.estimatedRequestTokens).toBeGreaterThan(4096);
    expect(r.numCtx).toBeGreaterThan(r.estimatedRequestTokens);
    expect(r.numCtx).toBe(8192);
  });

  it("never falls back to the silent Ollama default", () => {
    const tiny = resolveOcrNumCtx({ promptLength: 12, imageCount: 0, maxOutputTokens: 8 });
    expect(tiny.numCtx).toBe(OLLAMA_DEFAULT_CTX_WHEN_UNSET * 2);
    expect(tiny.numCtx).toBeGreaterThan(OLLAMA_DEFAULT_CTX_WHEN_UNSET);
  });

  it("grows for a pasted statement instead of capping at the floor", () => {
    // 60 KB of statement text: ceil(60000/4)=15000 + 4096 output + 512 slack.
    const big = resolveOcrNumCtx({ promptLength: 60_000, imageCount: 0, maxOutputTokens: 4096 });
    expect(big.numCtx).toBeGreaterThan(8192);
    expect(big.numCtx).toBeLessThanOrEqual(16384);
    const bigger = resolveOcrNumCtx({ promptLength: 400_000, imageCount: 0, maxOutputTokens: 4096 });
    expect(bigger.numCtx).toBe(16384); // ceiling: chunk the statement, do not answer slower
  });

  it("charges the document scan per image, and nothing when there is no image", () => {
    const one = resolveOcrNumCtx({ promptLength: 0, imageCount: 1, maxOutputTokens: 0 });
    const two = resolveOcrNumCtx({ promptLength: 0, imageCount: 2, maxOutputTokens: 0 });
    expect(two.estimatedRequestTokens).toBe(one.estimatedRequestTokens * 2);
    expect(one.estimatedRequestTokens).toBe(MEASURED_DOCUMENT_SCAN_INPUT_TOKENS);
    // The per-image figure is the document cost, not the amortized MRI draft one.
    expect(MEASURED_DOCUMENT_SCAN_INPUT_TOKENS).toBeGreaterThan(EMPIRICAL_TOKENS_PER_VISION_IMAGE);
    expect(resolveOcrNumCtx({ promptLength: 0, imageCount: 0, maxOutputTokens: 0 }).estimatedRequestTokens).toBe(0);
  });

  it("is PHI-safe: prompt length in, prompt content nowhere out", () => {
    const secret = "ACME PHARMA LTD — invoice for Mr Sharma — 42,000 rupees";
    const r = resolveOcrNumCtx({ promptLength: secret.length, imageCount: 1, maxOutputTokens: 1024 });
    expect(r.reason).not.toMatch(/Sharma|ACME|rupees/);
    expect(r.reason).not.toContain(secret);
  });

  it("lands in the wire body when the OCR lane passes it", () => {
    const r = resolveOcrNumCtx({ promptLength: 1427, imageCount: 1, maxOutputTokens: 1024 });
    const body = buildOllamaChatPayload({
      model: "gemma3:12b",
      prompt: "x",
      images: ["aaaa"],
      numCtx: r.numCtx,
      think: false,
    });
    expect((body.options as { num_ctx: number }).num_ctx).toBe(r.numCtx);
    expect(body.think).toBe(false);
  });

  // Pins the call sites, not just the helper: every document-OCR leg must ask for
  // a budget. A source pin is the weakest test in this file and it is here only
  // because the alternative is a live Ollama call in CI.
  it("every document OCR call site passes numCtx and think:false", () => {
    for (const rel of [
      "../ocr/localDocumentOcr.ts",
      "../ocr/idCardOcrOllama.ts",
      "./localBurnedInOcr.ts",
    ]) {
      const src = readSrc(rel);
      expect(src, `${rel} must resolve a num_ctx`).toContain("resolveOcrNumCtx");
      expect(src, `${rel} must pass numCtx`).toMatch(/numCtx:/);
      expect(src, `${rel} must not let the model spend the ceiling thinking`).toContain("think: false");
    }
  });
});
