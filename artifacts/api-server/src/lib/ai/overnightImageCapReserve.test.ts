/**
 * The overnight lane capped itself at 13 films because the guard that sizes the films
 * reserved 1,024 tokens for the answer while the request it guards asks for 4,096. 13 x
 * 1,076 ≈ 14,000 of a 16,384 window, so Ollama stopped at the window edge with a few
 * hundred of its 4,096 answer tokens used, and the lane filed HTTP 200 with no content as
 * a usable draft — 709 rows of it, on the clinic's own records, all printing "preflight no
 * reduction". These cases pin the one rule the fix rests on: the reserve is the request's
 * own num_predict, so the cap falls out of the arithmetic instead of being typed in.
 *
 * The same arithmetic has a second input, and it was model-blind too. 1,076 tokens per film
 * is one April 2026 gemma payload; measured on the clinic AI PC 2026-11-30 with the same
 * study and the same rendered sheets, `qwen3-vl:8b` priced a sheet at ~4,161 (4 sheets
 * refused at 17,359 against a 16,384 window), while `gemma3:12b` and `medgemma1.5:4b` both
 * costed 10 sheets at `prompt_eval` 4,482. So the reserve rule alone certified 10 qwen films
 * into a window that holds 2 — and the lane's one recovery halves the rendered set once
 * (10 → 5), which cannot land under 2 either. The cap now takes its per-film price from the
 * model it is about to call, which is what these cases pin: the SAME window must yield 10
 * gemma films and 2 qwen ones.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_OVERNIGHT_OPS } from "./overnightOpsControls";
import {
  EMPIRICAL_TOKENS_PER_VISION_IMAGE,
  QWEN3_VL_TOKENS_PER_VISION_IMAGE,
  maxImagesForContextBudget,
  visionTokensPerImageForModel,
} from "./contextBudget";
import { buildProductionVisionPolicy, preflightReduceImagesForContext } from "./productionVisionPolicy";

function policy(model = "qwen3-vl:8b", overrides: Record<string, unknown> = {}) {
  return buildProductionVisionPolicy({
    model,
    endpointUrl: "http://127.0.0.1:11434",
    configuredNumCtx: 16384,
    think: false,
    temperature: 0.1,
    ops: { ...DEFAULT_OVERNIGHT_OPS, ...overrides },
  });
}

describe("what one rendered film costs", () => {
  it("is a property of the model, read from the model string the request will send", () => {
    expect(visionTokensPerImageForModel("qwen3-vl:8b")).toBe(QWEN3_VL_TOKENS_PER_VISION_IMAGE);
    expect(visionTokensPerImageForModel("Qwen3-VL:8B")).toBe(QWEN3_VL_TOKENS_PER_VISION_IMAGE);
    expect(visionTokensPerImageForModel("  qwen3-vl:8b  ")).toBe(QWEN3_VL_TOKENS_PER_VISION_IMAGE);
    expect(visionTokensPerImageForModel("gemma3:12b")).toBe(EMPIRICAL_TOKENS_PER_VISION_IMAGE);
    expect(visionTokensPerImageForModel("medgemma1.5:4b")).toBe(EMPIRICAL_TOKENS_PER_VISION_IMAGE);
    // An unset model must not fall into the qwen price: 4,161 on a gemma study would send
    // two sheets where ten fit, quietly halving what the lane looks at.
    expect(visionTokensPerImageForModel(null)).toBe(EMPIRICAL_TOKENS_PER_VISION_IMAGE);
    expect(visionTokensPerImageForModel(undefined)).toBe(EMPIRICAL_TOKENS_PER_VISION_IMAGE);
    expect(visionTokensPerImageForModel("")).toBe(EMPIRICAL_TOKENS_PER_VISION_IMAGE);
  });

  it("is 3.9x the gemma figure, which is the whole defect", () => {
    expect(QWEN3_VL_TOKENS_PER_VISION_IMAGE / EMPIRICAL_TOKENS_PER_VISION_IMAGE).toBeGreaterThan(3.8);
  });

  it("carries the measurement, derived the way the 1,076 gemma figure is", () => {
    // The refusal's own numbers: 17,359 total against a 16,384 window at 4 sheets, of which
    // ~715 were the prompt's billable text. Deriving the constant (as 1,076 = 6453/6 does)
    // means a hand-edited price no longer compiles as a "tweak" — it has to rewrite the
    // measurement it claims to rest on.
    expect(QWEN3_VL_TOKENS_PER_VISION_IMAGE).toBe(4161);
    expect(Math.ceil((17_359 - 715) / 4)).toBe(QWEN3_VL_TOKENS_PER_VISION_IMAGE);
  });
});

describe("the overnight image cap reserves the answer its own request asks for", () => {
  it("caps a gemma-class film at 10 in a 16,384 window, where a 1,024 reserve certified 13", () => {
    const p = policy("gemma3:12b");
    expect(p.maxTokens).toBe(4096);
    expect(p.tokensPerImage).toBe(EMPIRICAL_TOKENS_PER_VISION_IMAGE);
    expect(p.maxImages).toBe(10);

    // The number this replaces, kept as a measurement rather than a memory: the same
    // window with the old 1,024 reserve. 16,384 − 800 − 1,024 = 14,560 ÷ 1,076 → 13.
    expect(maxImagesForContextBudget({ numCtx: 16384, hardCap: 20 }).maxImages).toBe(13);
    expect(
      maxImagesForContextBudget({ numCtx: 16384, hardCap: 20, outputReserveTokens: 4096 }).maxImages,
    ).toBe(10);
  });

  it("caps the SAME window at 2 films when the model is qwen3-vl, because 10 get refused", () => {
    const p = policy("qwen3-vl:8b");
    expect(p.numCtx).toBe(16384);
    expect(p.tokensPerImage).toBe(QWEN3_VL_TOKENS_PER_VISION_IMAGE);
    // 16,384 − 800 − 4,096 = 11,488 ÷ 4,161 → 2. The refusal this prevents is arithmetic,
    // not chance: 3 sheets = 12,483 image tokens + 4,096 answer + prompt > 16,384.
    expect(p.maxImages).toBe(2);
    // And the recovery the lane already has cannot rescue a higher number: one halving of
    // 10 is 5, which is above this ceiling. Proving the ceiling is what makes 5 too many.
    expect(Math.floor(p.maxImages / 2)).toBeLessThan(p.maxImages);
    expect(5 * QWEN3_VL_TOKENS_PER_VISION_IMAGE + 4096).toBeGreaterThan(p.numCtx);
  });

  it("shrinks the cap on a smaller window instead of filling it", () => {
    const gemma = policy("gemma3:12b", { visionCtx: "8192" });
    expect(gemma.numCtx).toBe(8192);
    // 8,192 − 800 − 4,096 = 3,296 ÷ 1,076 → 3. Under the old reserve this lane sent 13.
    expect(gemma.maxImages).toBe(3);
    expect(gemma.maxImages * gemma.tokensPerImage).toBeLessThan(gemma.numCtx - gemma.maxTokens);

    // The same 8,192 window cannot hold even one qwen sheet plus this request's own 4,096
    // answer (4,161 + 675 > 4,096), so the cap stops at its floor of 1 and the preflight
    // says so out loud instead of certifying a study that HTTP 400s. A narrowed window on a
    // qwen model is an unsupported configuration, and the honest reading of that is a
    // refusal the operator can see — not 709 more empty drafts.
    const qwen = policy("qwen3-vl:8b", { visionCtx: "8192" });
    expect(qwen.maxImages).toBe(1);
    const tight = preflightReduceImagesForContext({
      requestedImages: 20,
      numCtx: qwen.numCtx,
      promptLength: 3500,
      outputReserveTokens: qwen.maxTokens,
      tokensPerImage: qwen.tokensPerImage,
    });
    expect(tight.selectedImages).toBe(1);
    expect(tight.fits).toBe(false);
    expect(tight.reasonForReduction).toContain("exceed usable context");
  });

  it("Safe Mode reserves its shorter answer and still sends exactly one film", () => {
    const p = policy("qwen3-vl:8b", { safeMode: true });
    expect(p.maxTokens).toBe(1024);
    expect(p.maxImages).toBe(1);
  });

  it("the preflight and the cap agree, so nothing is rendered and then thrown away", () => {
    const p = policy();
    const pre = preflightReduceImagesForContext({
      requestedImages: 20,
      numCtx: p.numCtx,
      promptLength: 3500,
      outputReserveTokens: p.maxTokens,
      tokensPerImage: p.tokensPerImage,
    });
    expect(pre.selectedImages).toBe(p.maxImages);
    expect(pre.fits).toBe(true);
    // Without the model price the two readers disagree by 5x on the same window — the cap
    // says 2, the preflight waves 10 through, and the box refuses all ten.
    const blind = preflightReduceImagesForContext({
      requestedImages: 20,
      numCtx: p.numCtx,
      promptLength: 3500,
      outputReserveTokens: p.maxTokens,
    });
    expect(blind.selectedImages).toBe(10);
    expect(blind.selectedImages).not.toBe(p.maxImages);
  });
});

describe("the preflight itself", () => {
  it("reduces 13 gemma-class films to 10 when the reserve is the request's own 4,096", () => {
    const pre = preflightReduceImagesForContext({
      requestedImages: 13,
      numCtx: 16384,
      promptLength: 3500,
      outputReserveTokens: 4096,
    });
    expect(pre.selectedImages).toBe(10);
    expect(pre.reduced).toBe(true);
    expect(pre.fits).toBe(true);
    // 13 at the old reserve passed this guard unchanged — the row's own "no reduction".
    const oldReserve = preflightReduceImagesForContext({
      requestedImages: 13,
      numCtx: 16384,
      promptLength: 3500,
      outputReserveTokens: 1024,
    });
    expect(oldReserve.selectedImages).toBe(13);
    expect(oldReserve.reduced).toBe(false);
  });

  it("reduces the same 13 films to 2 for a qwen3-vl study", () => {
    const pre = preflightReduceImagesForContext({
      requestedImages: 13,
      numCtx: 16384,
      promptLength: 3500,
      outputReserveTokens: 4096,
      tokensPerImage: visionTokensPerImageForModel("qwen3-vl:8b"),
    });
    expect(pre.selectedImages).toBe(2);
    expect(pre.reduced).toBe(true);
    expect(pre.fits).toBe(true);
    // 3 sheets is the first count that fails, so 2 is not an arbitrary margin.
    expect(3 * QWEN3_VL_TOKENS_PER_VISION_IMAGE + Math.ceil(3500 / 4) - 200).toBeGreaterThan(
      16384 - 4096,
    );
  });
});

describe("no production caller gets to choose the reserve by default", () => {
  const srcRoot = join(__dirname, "..", "..");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) files.push(full);
    }
  };
  walk(srcRoot);

  /** Every `name({ … })` in a non-test api-server source file, minus its own definition. */
  function callSites(name: string): Array<{ file: string; call: string }> {
    const out: Array<{ file: string; call: string }> = [];
    for (const file of files) {
      const src = readFileSync(file, "utf8");
      if (src.includes(`export function ${name}`)) continue;
      const at = src.indexOf(`${name}({`);
      if (at === -1) continue;
      const open = src.indexOf("{", src.indexOf("(", at));
      let depth = 0;
      let i = open;
      for (; i < src.length; i++) {
        if (src[i] === "{") depth++;
        else if (src[i] === "}") {
          depth--;
          if (depth === 0) break;
        }
      }
      out.push({ file, call: src.slice(open, i + 1) });
    }
    return out;
  }

  const named = (calls: Array<{ file: string }>) =>
    calls.map((c) => c.file.replace(/\\/g, "/").split("/").slice(-1)[0]).sort();

  it("every image-count guard states the answer room it is guarding", () => {
    const calls = callSites("preflightReduceImagesForContext");
    // shadowPipeline is the overnight lane; aiPipelineSelfTest is the probe whose whole
    // point is resolving the policy identically to it.
    expect(named(calls)).toEqual(["aiPipelineSelfTest.ts", "shadowPipeline.ts"]);
    for (const c of calls) {
      expect(c.call, c.file).toContain("outputReserveTokens: policy.maxTokens");
      // Both read the price off the SAME policy object, so the guard cannot fall back to
      // the gemma constant while the cap that sized the request used the model's own.
      expect(c.call, c.file).toContain("tokensPerImage: policy.tokensPerImage");
    }
  });

  it("every context-budget cap passes a reserve instead of inheriting one", () => {
    const calls = callSites("maxImagesForContextBudget");
    // The composer learned the reserve rule first — its allowance grows with the report it
    // is writing. The overnight lane and the self-test readout are the two that did not, and
    // this is what made the two of them disagree about how many films get sent.
    expect(named(calls)).toEqual(
      expect.arrayContaining(["aiPipelineSelfTest.ts", "composerContextBudget.ts", "productionVisionPolicy.ts"]),
    );
    expect(calls).toHaveLength(3);
    for (const c of calls) {
      expect(c.call, c.file).toContain("outputReserveTokens");
    }
    // The film price, same rule one input later. The two sites that know which model they
    // are about to call must use it; composerContextBudget is the one that cannot, because
    // planComposerVisionContext is never told the model. That is a real open gap, not a
    // passing case, so it is named here rather than left for someone to discover.
    for (const c of calls.filter((x) => !x.file.endsWith("composerContextBudget.ts"))) {
      expect(c.call, c.file).toContain("tokensPerImage");
    }
  });

  it("every film-token estimate the overnight path reads prices the film the way the cap does", () => {
    // estimateVisionPromptTokens defaults to the gemma figure, so omitting the argument is
    // silent. `callSites` above reads only the first call in a file; these lanes estimate in
    // more than one place, so every occurrence is scanned, not the first. Two src sites are
    // deliberately outside this list because they were never told the model and cannot pass
    // a price they do not have: resolveInteractiveDraftNumCtx (contextBudget.ts) and
    // planComposerVisionContext (composerContextBudget.ts) — the interactive/composer lanes
    // remain priced at the gemma figure, an open gap, not a passing case.
    const targets = ["productionVisionPolicy.ts", "aiPipelineSelfTest.ts"];
    const seen: Array<{ file: string; at: string }> = [];
    for (const file of files) {
      const base = file.replace(/\\/g, "/").split("/").slice(-1)[0];
      if (!targets.includes(base)) continue;
      const src = readFileSync(file, "utf8");
      let at = src.indexOf("estimateVisionPromptTokens({");
      while (at !== -1) {
        const open = src.indexOf("{", at);
        let depth = 0;
        let i = open;
        for (; i < src.length; i++) {
          if (src[i] === "{") depth++;
          else if (src[i] === "}") {
            depth--;
            if (depth === 0) break;
          }
        }
        const call = src.slice(open, i + 1);
        seen.push({ file: base, at: call.replace(/\s+/g, " ") });
        at = src.indexOf("estimateVisionPromptTokens({", i);
      }
    }
    // Non-degenerate: the overnight path really does estimate in several places (the cap's
    // fit test, the preflight loop, and the panel's "what would 20 cost" readout).
    expect(seen.length).toBeGreaterThanOrEqual(3);
    for (const c of seen) {
      expect(c.at, `${c.file}: ${c.at}`).toContain("tokensPerImage");
    }
  });
});
