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
  LOCAL_AI_MAX_NUM_CTX,
  MEASURED_DOCUMENT_SCAN_INPUT_TOKENS,
  OLLAMA_DEFAULT_CTX_WHEN_UNSET,
  PREFERRED_MULTI_IMAGE_DRAFT_NUM_CTX,
} from "./contextBudget";
import { COMPOSER_LOCAL_MAX_NUM_CTX } from "../reportComposer/composerContextBudget";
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
 * The interactive draft lane appends the radiologist's OWN report text to the
 * prompt (`aiReporting.ts`: Current Findings, Current Impression, Clinical
 * History, Study, Modality) and then sized its window from the image count
 * alone. `PREFERRED_MULTI_IMAGE_DRAFT_NUM_CTX` was a floor and a ceiling at once,
 * so a request that the estimator says does not fit was sent anyway — the one
 * outcome the sibling composer refuses out loud, this lane did silently.
 *
 * Measured on the clinic database 2026-11-26 (`tmp/draft-ctx-census.log`, 45
 * days, prompt LENGTH and image COUNT only — no content, no names): all 167
 * interactive rows carried `num_images = 0` and a prompt of at most 2,000
 * characters, because the image-attached draft path (#1448) is merged but not
 * deployed yet. So this sizing rule is ahead of the traffic, not chasing it: the
 * first draft that ships films AND the typed report is the first that can
 * overflow 8192, and it will be sized instead of sent. What 13 images really
 * cost is on the record from the overnight lane (a different planner, which
 * already reads `configuredNumCtx`): 586 of 631 local image rows estimate above
 * 8192 tokens, 13 x 1076 = 13,988 at the cap.
 */
describe("resolveInteractiveDraftNumCtx — sized from the whole request", () => {
  it("keeps asking for 8192 for the 6-image MRI payload that always worked", () => {
    const r = resolveInteractiveDraftNumCtx({ configuredNumCtx: 16384, imageCount: 6 });
    expect(r.requestedNumCtx).toBe(PREFERRED_MULTI_IMAGE_DRAFT_NUM_CTX);
  });

  it("grows the window when the typed report text pushes the request past it", () => {
    // 6 x 1076 = 6456 image tokens + (8000/4 − 200) = 1800 text tokens + 1024 answer.
    const r = resolveInteractiveDraftNumCtx({
      configuredNumCtx: 16384,
      imageCount: 6,
      promptLength: 8000,
    });
    expect(r.estimatedInputTokens).toBe(8256);
    expect(r.requiredTokens).toBe(9280);
    expect(r.requestedNumCtx).toBe(9280);
    expect(r.requestedNumCtx).toBeGreaterThan(PREFERRED_MULTI_IMAGE_DRAFT_NUM_CTX);
    expect(r.reason).toMatch(/would not hold this request/);
  });

  it("grows for a single film carrying a long report too", () => {
    const r = resolveInteractiveDraftNumCtx({
      configuredNumCtx: 16384,
      imageCount: 1,
      promptLength: 40000,
    });
    // 1 x 1076 + (40000/4 − 200) = 9800 text = 10876 input, + 1024 answer.
    expect(r.estimatedInputTokens).toBe(10876);
    expect(r.requestedNumCtx).toBe(11900);
  });

  it("never sizes a working request DOWN", () => {
    const short = resolveInteractiveDraftNumCtx({
      configuredNumCtx: 16384,
      imageCount: 1,
      promptLength: 200,
    });
    expect(short.requestedNumCtx).toBe(Math.min(16384, PREFERRED_MULTI_IMAGE_DRAFT_NUM_CTX));
  });

  it("stops at CARE's local ceiling and names it", () => {
    const r = resolveInteractiveDraftNumCtx({
      configuredNumCtx: 16384,
      imageCount: 6,
      promptLength: 400000,
    });
    expect(r.requiredTokens > LOCAL_AI_MAX_NUM_CTX).toBe(true);
    expect(r.requestedNumCtx).toBe(LOCAL_AI_MAX_NUM_CTX);
    expect(r.reason).toMatch(/ceiling 16384/);
  });

  it("still honours an admin value above the ceiling, as the composer does", () => {
    const r = resolveInteractiveDraftNumCtx({
      configuredNumCtx: 32768,
      imageCount: 6,
      promptLength: 400000,
    });
    expect(r.requestedNumCtx).toBe(32768);
  });

  it("the override outranks the estimator, unchanged", () => {
    const r = resolveInteractiveDraftNumCtx({
      configuredNumCtx: 16384,
      imageCount: 6,
      promptLength: 400000,
      draftNumCtxOverride: 12288,
    });
    expect(r.requestedNumCtx).toBe(12288);
  });

  it("is PHI-safe: prompt length in, prompt content nowhere in the reason", () => {
    const secret = "FINDINGS: 3 cm right parietal mass in Mr Sharma, midline shift 6 mm.";
    const r = resolveInteractiveDraftNumCtx({
      configuredNumCtx: 16384,
      imageCount: 6,
      promptLength: secret.length,
    });
    expect(r.reason).not.toMatch(/Sharma|parietal|midline|FINDINGS/);
    expect(r.reason).not.toContain(secret);
  });

  it("one local ceiling, shared with the Report Composer — two copies drift", () => {
    expect(COMPOSER_LOCAL_MAX_NUM_CTX).toBe(LOCAL_AI_MAX_NUM_CTX);
    expect(LOCAL_AI_MAX_NUM_CTX).toBe(16384);
  });

  // The call-site pin, in this file's established style: the defect was the
  // route never handing the prompt's size to the planner, so a planner-only fix
  // would not have fixed the draft.
  it("the draft route passes the prompt's own size to the planner", () => {
    const src = readSrc("../../routes/aiReporting.ts");
    const call = src.slice(
      src.indexOf("resolveInteractiveDraftNumCtx({"),
      src.indexOf("resolveInteractiveDraftNumCtx({") + 400,
    );
    expect(call).toContain("promptLength: finalPrompt.length");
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
