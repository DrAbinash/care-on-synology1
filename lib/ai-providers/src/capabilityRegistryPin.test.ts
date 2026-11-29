/**
 * `resolveModelPin` is the gateway's last-resort digest source: `gateway.ts:65` wires it
 * as `resolveDigest`, and `gateway.ts:132` calls it whenever the selected chain entry
 * carries no digest of its own. It used to filter on the provider alone with `limit(1)`,
 * while the table's own unique index is on `(provider, model)`
 * (`lib/db/src/schema/aiModelCapabilities.ts:35`) — so with two models registered under
 * one provider, every pin lookup returned whichever row came back first.
 *
 * That is worse than returning nothing. The value lands in `ai_shadow_drafts.model_digest`
 * and in the processing manifest as THE binary a study was drawn with, and the audit signal
 * built on it (`aiComparison`'s `modelChanged`) would then report a model swap that never
 * happened, or hide one that did — while looking like provenance.
 *
 * The `@workspace/db` module is faked, in the shape this package already uses for DB-backed
 * helpers (`defaultProviderOrder.test.ts:15`), and the fake answers a WHERE clause the way
 * Postgres would: unconstrained on `model`, it happily returns the first provider row. So
 * the assertions below fail on the old filter instead of merely describing it.
 */
import { describe, it, expect, vi } from "vitest";

type Row = { provider: string; model: string; modelDigest: string | null };

const DIGEST_GEMMA = "sha256:7f3ac1e0d2b44c9a8e5b1102c4d6f0aa";
const DIGEST_QWEN = "sha256:00112233445566778899aabbccddeeff";

// Insertion order is the order an unordered `limit(1)` reads: `gemma3:12b` first, so a
// provider-only filter answers for `qwen3-vl:8b` with gemma's binary.
const ROWS: Row[] = [
  { provider: "ollama", model: "gemma3:12b", modelDigest: DIGEST_GEMMA },
  { provider: "ollama", model: "qwen3-vl:8b", modelDigest: DIGEST_QWEN },
  { provider: "openai", model: "gpt-4o", modelDigest: null },
];

const COLS = ["provider", "model", "modelDigest", "isEnabled"];

vi.mock("drizzle-orm", () => ({
  eq: (col: unknown, value: unknown) => ({ __cond: true, col, value }),
  and: (...parts: unknown[]) => parts,
}));

vi.mock("@workspace/db", () => {
  const table = Object.fromEntries(COLS.map((c) => [c, c]));
  const db = {
    // `select({ digest: table.modelDigest })` is a PROJECTION: the caller reads
    // `row.digest`, so the fake has to rename columns exactly as drizzle does.
    select: (shape?: Record<string, string>) => ({
      from: () => ({
        where: (cond: unknown) => {
          const flat = (Array.isArray(cond) ? cond : [cond]).filter(
            (c) => (c as { __cond?: boolean })?.__cond,
          ) as { col: string; value: unknown }[];
          // A projection selects columns, not rows; only `where` narrows.
          const matches = ROWS.filter((r) =>
            flat.every((c) => String((r as Record<string, unknown>)[c.col]) === String(c.value)),
          ).map((r) =>
            shape
              ? Object.fromEntries(
                  Object.entries(shape).map(([out, col]) => [out, (r as Record<string, unknown>)[col]]),
                )
              : r,
          );
          return {
            limit: async (n: number) => matches.slice(0, n),
          };
        },
      }),
    }),
  };
  return { db, aiModelCapabilitiesTable: table };
});

const { resolveModelPin } = await import("./capabilityRegistry");

describe("a model pin is read for the model that was asked about", () => {
  it("returns the pin of the model named, not of the provider", async () => {
    expect(await resolveModelPin("ollama", "gemma3:12b")).toBe(DIGEST_GEMMA);
  });

  it("does not answer the second model with the first one's binary", async () => {
    // The defect: `where(eq(provider, …)).limit(1)` had no model term at all, so this
    // returned gemma's digest and the caller recorded it as qwen's.
    expect(await resolveModelPin("ollama", "qwen3-vl:8b")).toBe(DIGEST_QWEN);
  });

  it("says unpinned for a model the provider has not registered", async () => {
    // "No pin" is an answer the gateway can flag as non-reproducible. Someone else's
    // pin is a fabricated provenance record that nothing downstream can detect.
    expect(await resolveModelPin("ollama", "llama3.2-vision:11b")).toBeNull();
  });

  it("says unpinned for a provider with no rows", async () => {
    expect(await resolveModelPin("deepseek", "deepseek-v4-flash-vision-exp")).toBeNull();
  });

  it("reports an unpinned row as unpinned instead of falling through to a neighbour", async () => {
    // `openai/gpt-4o` exists with a NULL digest: the lookup must find THAT row and
    // return null, not skip it and hand back an ollama digest.
    expect(await resolveModelPin("openai", "gpt-4o")).toBeNull();
  });
});
