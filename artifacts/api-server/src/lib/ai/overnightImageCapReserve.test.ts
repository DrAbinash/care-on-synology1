/**
 * The overnight lane capped itself at 13 films because the guard that sizes the films
 * reserved 1,024 tokens for the answer while the request it guards asks for 4,096. 13 x
 * 1,076 ≈ 14,000 of a 16,384 window, so Ollama stopped at the window edge with a few
 * hundred of its 4,096 answer tokens used, and the lane filed HTTP 200 with no content as
 * a usable draft — 709 rows of it, on the clinic's own records, all printing "preflight no
 * reduction". These cases pin the one rule the fix rests on: the reserve is the request's
 * own num_predict, so the cap falls out of the arithmetic instead of being typed in.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_OVERNIGHT_OPS } from "./overnightOpsControls";
import { EMPIRICAL_TOKENS_PER_VISION_IMAGE, maxImagesForContextBudget } from "./contextBudget";
import { buildProductionVisionPolicy, preflightReduceImagesForContext } from "./productionVisionPolicy";

function policy(overrides: Record<string, unknown> = {}) {
  return buildProductionVisionPolicy({
    model: "qwen3-vl:8b",
    endpointUrl: "http://127.0.0.1:11434",
    configuredNumCtx: 16384,
    think: false,
    temperature: 0.1,
    ops: { ...DEFAULT_OVERNIGHT_OPS, ...overrides },
  });
}

describe("the overnight image cap reserves the answer its own request asks for", () => {
  it("caps at 10 films in a 16,384 window, where a 1,024 reserve certified 13", () => {
    const p = policy();
    expect(p.maxTokens).toBe(4096);
    expect(p.maxImages).toBe(10);

    // The number this replaces, kept as a measurement rather than a memory: the same
    // window with the old 1,024 reserve. 16,384 − 800 − 1,024 = 14,560 ÷ 1,076 → 13.
    expect(maxImagesForContextBudget({ numCtx: 16384, hardCap: 20 }).maxImages).toBe(13);
    expect(
      maxImagesForContextBudget({ numCtx: 16384, hardCap: 20, outputReserveTokens: 4096 }).maxImages,
    ).toBe(10);
  });

  it("shrinks the cap on a smaller window instead of filling it", () => {
    const p = policy({ visionCtx: "8192" });
    expect(p.numCtx).toBe(8192);
    // 8,192 − 800 − 4,096 = 3,296 ÷ 1,076 → 3. Under the old reserve this lane sent 13.
    expect(p.maxImages).toBe(3);
    expect(p.maxImages * EMPIRICAL_TOKENS_PER_VISION_IMAGE).toBeLessThan(p.numCtx - p.maxTokens);
  });

  it("Safe Mode reserves its shorter answer and still sends exactly one film", () => {
    const p = policy({ safeMode: true });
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
    });
    expect(pre.selectedImages).toBe(p.maxImages);
    expect(pre.fits).toBe(true);
  });
});

describe("the preflight itself", () => {
  it("reduces 13 films to 10 when the reserve is the request's own 4,096", () => {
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
    }
  });

  it("every context-budget cap passes a reserve instead of inheriting one", () => {
    const calls = callSites("maxImagesForContextBudget");
    // The composer learned this rule first — its allowance grows with the report it is
    // writing. The overnight lane and the self-test readout are the two that did not, and
    // this is what made the two of them disagree about how many films get sent.
    expect(named(calls)).toEqual(
      expect.arrayContaining(["aiPipelineSelfTest.ts", "composerContextBudget.ts", "productionVisionPolicy.ts"]),
    );
    expect(calls).toHaveLength(3);
    for (const c of calls) {
      expect(c.call, c.file).toContain("outputReserveTokens");
    }
  });
});
