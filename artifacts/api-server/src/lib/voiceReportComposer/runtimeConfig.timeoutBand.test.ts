/**
 * Runtime proof of the Report Composer's timeout band — written because the
 * source-contract file next door explains, in its own header, that grepping this
 * module's numbers cannot see what the clinic runs.
 *
 * The defect this closes: the composer asks for up to `COMPOSER_LOCAL_MAX_NUM_CTX`
 * (16,384) tokens, and #1442 measured that request on the clinic's own box at
 * **107 s** cold (4 images + a full-length typed lumbar report). The band stopped
 * at 120 s, so an operator who configured the largest window CARE will draw could
 * give it a 13 % margin — and the only way to ask for more time was refused by the
 * Settings route as invalid. A ceiling that makes the slowest legitimate request
 * nearly-unsupported is not a budget; when it trips, the model is still writing
 * and the radiologist sees a timeout.
 *
 * These cases run `resolveComposerRuntime` over stored rows, so they check the
 * clamp that reaches `timeoutMs`, not a comment about it. The matching route
 * cases live in `routes/clinicSettings.test.ts`: the two must agree, or a value
 * the Settings screen accepts is silently rewritten by the resolver.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
}));

vi.mock("@workspace/db", () => ({
  clinicSettingsTable: {
    id: "id",
    ollamaComposerModel: "ollamaComposerModel",
    ollamaComposerFallbackModel: "ollamaComposerFallbackModel",
    ollamaComposerNumCtx: "ollamaComposerNumCtx",
    ollamaComposerTemperature: "ollamaComposerTemperature",
    ollamaComposerTimeoutSeconds: "ollamaComposerTimeoutSeconds",
    ollamaLocalOnly: "ollamaLocalOnly",
  },
  db: {
    select: () => ({
      from: () => ({
        orderBy: () => ({ limit: () => Promise.resolve(h.row ? [h.row] : []) }),
      }),
    }),
  },
}));

vi.mock("../aiPipeline/runtimeConfig", () => ({
  resolveLocalAiRuntime: async () => ({
    ollamaEnabled: true,
    ollamaBaseUrl: "http://127.0.0.1:11434",
    ollamaUrlSource: "test",
    localChatVisionModel: "qwen3-vl:8b",
  }),
}));

async function resolveWith(row: Record<string, unknown> | null) {
  h.row = row;
  const { resolveComposerRuntime, invalidateComposerRuntimeCache } = await import(
    "./runtimeConfig"
  );
  invalidateComposerRuntimeCache();
  return resolveComposerRuntime(true);
}

describe("resolveComposerRuntime — the timeout band it actually applies", () => {
  beforeEach(() => {
    h.row = null;
  });

  it("carries the ceiling through to timeoutMs, unchanged", async () => {
    const { COMPOSER_TIMEOUT_SECONDS_MAX } = await import("./runtimeConfig");
    const r = await resolveWith({
      ollamaComposerModel: "qwen3:14b",
      ollamaComposerTimeoutSeconds: COMPOSER_TIMEOUT_SECONDS_MAX,
    });
    expect(r.timeoutMs).toBe(COMPOSER_TIMEOUT_SECONDS_MAX * 1000);
  });

  it("leaves room for the 16k-window draft that measured 107 s on the clinic box", async () => {
    // The absolute half of the claim: a band whose ceiling sat near 107 s would
    // pass every relative test above and still make the largest legal request a
    // coin-flip. Checked as a number, not as agreement between two constants.
    const { COMPOSER_TIMEOUT_SECONDS_MAX } = await import("./runtimeConfig");
    const MEASURED_SLOWEST_LEGITIMATE_COMPOSE_SECONDS = 107;
    expect(COMPOSER_TIMEOUT_SECONDS_MAX).toBeGreaterThan(
      MEASURED_SLOWEST_LEGITIMATE_COMPOSE_SECONDS,
    );
    // …and at the ceiling the request gets a real margin, not a rounding error.
    const r = await resolveWith({
      ollamaComposerModel: "qwen3:14b",
      ollamaComposerTimeoutSeconds: COMPOSER_TIMEOUT_SECONDS_MAX,
    });
    expect(r.timeoutMs / MEASURED_SLOWEST_LEGITIMATE_COMPOSE_SECONDS / 1000).toBeGreaterThanOrEqual(
      1.5,
    );
  });

  it("clamps a value above the ceiling instead of waiting on it", async () => {
    const { COMPOSER_TIMEOUT_SECONDS_MAX } = await import("./runtimeConfig");
    const r = await resolveWith({
      ollamaComposerModel: "qwen3:14b",
      ollamaComposerTimeoutSeconds: COMPOSER_TIMEOUT_SECONDS_MAX + 1,
    });
    expect(r.timeoutMs).toBe(COMPOSER_TIMEOUT_SECONDS_MAX * 1000);
  });

  it("clamps a value below the floor, so no compose is given zero seconds", async () => {
    const { COMPOSER_TIMEOUT_SECONDS_MIN } = await import("./runtimeConfig");
    const r = await resolveWith({
      ollamaComposerModel: "qwen3:14b",
      ollamaComposerTimeoutSeconds: 1,
    });
    expect(r.timeoutMs).toBe(COMPOSER_TIMEOUT_SECONDS_MIN * 1000);
  });

  it("falls back to the approved default when the column is null", async () => {
    const { COMPOSER_TIMEOUT_SECONDS_DEFAULT } = await import("./runtimeConfig");
    expect(COMPOSER_TIMEOUT_SECONDS_DEFAULT).toBe(90);
    const r = await resolveWith({
      ollamaComposerModel: "qwen3:14b",
      ollamaComposerTimeoutSeconds: null,
    });
    expect(r.timeoutMs).toBe(90_000);
  });

  it("keeps the default when there is no clinic_settings row at all", async () => {
    const r = await resolveWith(null);
    expect(r.timeoutMs).toBe(90_000);
  });

  it("does not hand the composer more time than CARE already grants a draft", async () => {
    // 300 s is justified as `AI_REQUEST_TIMEOUT_DEFAULT_SECONDS` in
    // lib/ai-providers — the deadline an interactive six-image draft already
    // runs to. That file keeps the constant private, so the pairing is checked
    // against its declaration rather than an import, and the number still has
    // to stay under the provider's own ceiling.
    const [{ COMPOSER_TIMEOUT_SECONDS_MAX }, { readFileSync }] = await Promise.all([
      import("./runtimeConfig"),
      import("node:fs"),
    ]);
    const { join, resolve } = await import("node:path");
    const providers = readFileSync(
      resolve(__dirname, "../../../../../lib/ai-providers/src/index.ts"),
      "utf8",
    );
    const declared = providers.match(/const AI_REQUEST_TIMEOUT_DEFAULT_SECONDS = (\d+);/);
    expect(declared?.[1], "the provider default moved; the ceiling's justification did not").toBe(
      String(COMPOSER_TIMEOUT_SECONDS_MAX),
    );
  });
});
