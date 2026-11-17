/**
 * V2 — what the model picker is allowed to claim.
 *
 * The composer refuses to run on a model that cannot read images, so the picker is
 * the only place a radiologist learns WHICH one to choose. Two failure modes this
 * file holds shut:
 *
 *  - a row that says "reads images" when nothing confirmed it, or
 *  - a row that is missing, which is how a clinic's own working model becomes
 *    unselectable and the operator concludes the feature is broken.
 *
 * So nothing is filtered here. Every candidate is returned with one of three
 * states, and the surface explains why a row cannot be used instead of deleting
 * the evidence.
 */
import { describe, expect, it, vi } from "vitest";

// `@workspace/ai-providers` imports `@workspace/db`, which throws at module scope
// when DATABASE_URL is unset. This file runs no query — the registry is a name
// table — so the real module is loaded with a placeholder URL and never connected.
vi.mock("@workspace/db", async () => {
  if (!process.env.DATABASE_URL) process.env.DATABASE_URL = "postgresql://fake";
  return vi.importActual<typeof import("@workspace/db")>("@workspace/db");
});

const { composerModelOptions } = await import("./modelRegistry");

const ids = (rows: ReturnType<typeof composerModelOptions>) => rows.map((r) => r.modelId);

describe("composerModelOptions for a local Ollama", () => {
  it("offers the registry rows with the vision state each one actually has", () => {
    const rows = composerModelOptions("ollama");
    expect(rows.length).toBeGreaterThan(1);
    const vision = rows.find((r) => r.modelId === "qwen3-vl:8b");
    expect(vision?.vision).toBe("yes");
    const text = rows.find((r) => r.modelId === "qwen3:14b");
    expect(text?.vision).toBe("no");
    // Every row of a local provider is local: the cloud label is what the egress
    // policy reads, and a picker that got it wrong would be a privacy defect.
    for (const r of rows) expect(r.local).toBe(true);
  });

  it("marks the configured model, whichever spelling the settings used", () => {
    const rows = composerModelOptions("ollama", "QWEN3-VL:8B");
    const marked = rows.filter((r) => r.configured);
    expect(marked.map((r) => r.modelId)).toEqual(["qwen3-vl:8b"]);
  });

  it("keeps a configured model CARE has never heard of, instead of dropping the setting", () => {
    // A technician pulls a tag and types it into Settings. If the picker showed
    // only registry rows, the configured model would vanish from the surface that
    // is supposed to say which model is running.
    const rows = composerModelOptions("ollama", "somevisionmodel:latest");
    const row = rows.find((r) => r.configured);
    expect(row?.modelId).toBe("somevisionmodel:latest");
    // Unrecognised is not confirmed. It is the third state, and send-time
    // verification still refuses it until Ollama's own /api/show agrees.
    expect(row?.vision).toBe("unconfirmed");
    expect(row?.local).toBe(true);
  });

  it("adds the tags this machine reported to the Local AI page", () => {
    const rows = composerModelOptions("ollama", null, [
      "llava:13b",
      "mistral:7b",
      "qwen3-vl:8b", // already a registry row
      "  ",
      "somethingnew:2b",
    ]);
    expect(ids(rows)).toContain("llava:13b");
    expect(ids(rows)).toContain("mistral:7b");
    expect(ids(rows)).toContain("somethingnew:2b");
    // No duplicate rows: two entries for one tag is how a picker ends up running
    // a model the operator did not pick.
    expect(ids(rows).filter((id) => id === "qwen3-vl:8b")).toHaveLength(1);
    expect(rows.filter((r) => r.configured)).toHaveLength(0);

    const byId = new Map(rows.map((r) => [r.modelId, r]));
    expect(byId.get("llava:13b")?.vision).toBe("yes");
    expect(byId.get("mistral:7b")?.vision).toBe("no");
    expect(byId.get("somethingnew:2b")?.vision).toBe("unconfirmed");
    expect(byId.get("llava:13b")?.local).toBe(true);
  });

  it("never presents an unverified tag as usable, and never hides a text-only one", () => {
    const rows = composerModelOptions("ollama", null, ["llava:7b", "mistral:7b", "mystery:1x"]);
    expect(new Set(ids(rows)).size).toBe(rows.length);
    expect(rows.filter((r) => r.modelId === "llava:7b")).toHaveLength(1);
    expect(rows.filter((r) => r.modelId === "mystery:1x")).toHaveLength(1);
    expect(rows.some((r) => r.vision === "yes")).toBe(true);
    expect(rows.some((r) => r.vision === "no")).toBe(true);
    expect(rows.some((r) => r.vision === "unconfirmed")).toBe(true);
    // The text-only row is still in the list. A picker that deleted it would leave
    // the operator with a model they cannot select and no sentence explaining why.
    expect(rows.some((r) => r.modelId === "mistral:7b" && r.vision === "no")).toBe(true);
  });

  it("treats a blank or absent configuration as no configured row", () => {
    for (const value of [undefined, null, "", "   "]) {
      expect(composerModelOptions("ollama", value).filter((r) => r.configured)).toEqual([]);
    }
  });
});

describe("composerModelOptions for a cloud provider", () => {
  it("marks a model CARE cannot confirm as unable to read images, never unconfirmed", () => {
    // `unconfirmed` means "the machine itself can be asked". Nothing can ask a
    // cloud vendor for its capability table, so an unknown cloud id stays a `no` —
    // an unverified remote model must never be offered as a possible image reader.
    const rows = composerModelOptions("openai", "gpt-9-vision-preview-2");
    const row = rows.find((r) => r.configured);
    expect(row?.modelId).toBe("gpt-9-vision-preview-2");
    expect(row?.vision).toBe("no");
    expect(row?.local).toBe(false);
  });

  it("carries the registry's own vision flags for the ids it knows", () => {
    const rows = composerModelOptions("openai");
    const vision = rows.filter((r) => r.vision === "yes");
    expect(vision.length).toBeGreaterThan(0);
    for (const r of vision) expect(r.local).toBe(false);
  });

  it("does not merge machine tags into a cloud list", () => {
    // `ollamaKnownModels` describes one machine. Offering those tags under a cloud
    // provider would put a local tag name in front of a remote endpoint.
    const rows = composerModelOptions("openai", null, ["llava:13b"]);
    expect(ids(rows)).not.toContain("llava:13b");
  });
});
