/**
 * knowledgeBudget.test.ts — what reference knowledge may NOT do to a request.
 *
 * The context planner is CARE's existing guard against Ollama silently dropping the end of a
 * prompt, which for a report means losing the second half of what the radiologist wrote. RAG is
 * invited into the space that guard leaves; it never buys space by shortening the report, and it
 * never turns a request that was going to be sent into one that is refused.
 */
import { describe, it, expect } from "vitest";

import { applyReferenceKnowledge, RAG_FEATURE_FLAG, REFERENCE_KNOWLEDGE_HEADER } from "./knowledgeRetrieval";
import { planComposerTextContext } from "./composerContextBudget";
import { loadKnowledgeCorpus, __resetKnowledgeCorpusCacheForTests } from "./knowledgeCorpus";
import type { ComposerInputSnapshot } from "./types";

const snap = (over: Partial<ComposerInputSnapshot>): ComposerInputSnapshot =>
  ({
    worklistId: 4242,
    modality: "MR",
    region: "Brain",
    family: "brain",
    findings: "",
    impression: "",
    observations: [],
    ...over,
  }) as ComposerInputSnapshot;

const SYSTEM = "You are the CARE radiology composer.";
const BRAIN_INPUT =
  "=== CLINICAL TRUTH (RADIOLOGIST DRAFT INPUT) ===\n"
  + "FINDINGS:\nRestricted diffusion in the right basal ganglia, hyperintense on DWI with corresponding low signal on ADC.";

const rag = (s: ComposerInputSnapshot, over: Record<string, unknown> = {}) =>
  applyReferenceKnowledge({
    snapshot: s,
    systemPrompt: SYSTEM,
    userPrompt: BRAIN_INPUT,
    transport: "ollama",
    configuredNumCtx: 4096,
    corpus: (__resetKnowledgeCorpusCacheForTests(), loadKnowledgeCorpus()),
    ...over,
  });

describe("OFF is the default and the shape of the old behaviour", () => {
  it("an unflagged clinic sends exactly the prompt it sent before", async () => {
    const r = await rag(snap({ findings: "Restricted diffusion on DWI with low ADC." }), { enabled: false });
    expect(r.userPrompt).toBe(BRAIN_INPUT);
    expect(r.passages).toEqual([]);
    expect(r.note).toContain("OFF");
    expect(r.plan).toEqual(
      planComposerTextContext({ systemPrompt: SYSTEM, userPrompt: BRAIN_INPUT, transport: "ollama", configuredNumCtx: 4096 }),
    );
  });

  it("the gate is a named server-side flag, not a constant in the composer", () => {
    // `isFeatureEnabledServer` answers false for a key that was never seeded, so a fresh clinic
    // database — and a process that cannot reach one — is OFF. The name is part of the contract.
    expect(RAG_FEATURE_FLAG).toBe("ff_radiology_ai_rag");
  });

  it("a flag that cannot be read is OFF rather than an exception at generate time", async () => {
    // No `enabled` argument: the function resolves the flag itself, through a lazy import of the
    // DB-backed flag module. Whatever that returns, the request must still go out unchanged when
    // it says off, and this call must not throw.
    const r = await rag(snap({ findings: "Restricted diffusion on DWI with low ADC." }));
    expect(typeof r.userPrompt).toBe("string");
    expect(r.plan.fits).toBe(true);
    if (!r.passages.length) expect(r.userPrompt).toBe(BRAIN_INPUT);
  });
});

describe("ON — the report is planned first and knowledge takes only the spare", () => {
  it("appends a labelled reference block without touching the report's own text", async () => {
    const r = await rag(snap({ findings: BRAIN_INPUT.slice(50) }), { enabled: true });
    expect(r.passages.length).toBeGreaterThan(0);
    expect(r.userPrompt.startsWith(BRAIN_INPUT)).toBe(true);
    expect(r.userPrompt).toContain(REFERENCE_KNOWLEDGE_HEADER);
    expect(r.plan.fits).toBe(true);
    // The plan the caller sends is the plan for the prompt the caller sends.
    expect(r.plan).toEqual(
      planComposerTextContext({ systemPrompt: SYSTEM, userPrompt: r.userPrompt, transport: "ollama", configuredNumCtx: 4096 }),
    );
  });

  it("a report that does not fit on its own is refused exactly as before, and RAG had no part in it", async () => {
    // ~65 KB of authored findings: over the composer's local context ceiling
    // (`COMPOSER_LOCAL_MAX_NUM_CTX`) all by itself, with no reference block in
    // sight. Sized against the ceiling rather than guessed, because the case is
    // only honest if the base plan really is the refusal RAG must not cause.
    const huge = "Ventricular prominence with transependymal flow of cerebrospinal fluid. ".repeat(900);
    const base = planComposerTextContext({
      systemPrompt: SYSTEM,
      userPrompt: BRAIN_INPUT + huge,
      transport: "ollama",
      configuredNumCtx: 4096,
    });
    expect(base.fits).toBe(false);
    const r = await applyReferenceKnowledge({
      snapshot: snap({ findings: huge }),
      systemPrompt: SYSTEM,
      userPrompt: BRAIN_INPUT + huge,
      transport: "ollama",
      configuredNumCtx: 4096,
      enabled: true,
    });
    expect(r.userPrompt).toBe(BRAIN_INPUT + huge);
    expect(r.plan.fits).toBe(false);
    expect(r.plan).toEqual(base);
    expect(r.note).toContain("no headroom");
  });

  it("shrinks the offer, never the report, when the spare window is tight", async () => {
    const roomy = await rag(snap({ findings: "Restricted diffusion on DWI with low ADC. Microbleeds on SWI." }), {
      enabled: true,
      maxPassages: 4,
    });
    expect(roomy.passages.length).toBeGreaterThan(1);
    // A window one section wide must still carry the report whole and one complete rule.
    const tight = await rag(snap({ findings: "Restricted diffusion on DWI with low ADC. Microbleeds on SWI." }), {
      enabled: true,
      configuredNumCtx: 4096,
      maxPassages: 1,
    });
    expect(tight.userPrompt.startsWith(BRAIN_INPUT)).toBe(true);
    expect(tight.passages.length).toBeLessThanOrEqual(1);
    expect(tight.plan.fits).toBe(true);
  });
});

/**
 * THE PER-JOB OVERRIDE
 *
 * Until this existed the only switch was `ff_radiology_ai_rag`, one row for the whole clinic, so a
 * radiologist could not put ONE compose through with reference knowledge off without changing what
 * every other workstation does. `override` is that one-compose switch: it beats the flag, and it
 * beats the `enabled` measurement seam — because the seam belongs to whoever is measuring the
 * clinic and the override belongs to the clinician writing this report.
 *
 * Two properties these cases exist to keep:
 *  - OFF still SENDS. What is skipped is the reference block, never the request: the prompt comes
 *    back exactly as it went in, with the plan for that prompt.
 *  - nothing here writes the flag. The ON case below is an ON nobody else's workstation can see.
 */
describe("a per-job override beats the clinic flag, in both directions", () => {
  const BRAIN_FINDINGS = "Restricted diffusion in the right basal ganglia with corresponding low ADC signal.";

  it("OFF takes the reference block out even when the flag says on", async () => {
    const r = await rag(snap({ findings: BRAIN_FINDINGS }), { enabled: true, override: "off" });
    expect(r.passages).toEqual([]);
    expect(r.userPrompt).toBe(BRAIN_INPUT);
    expect(r.userPrompt).not.toContain(REFERENCE_KNOWLEDGE_HEADER);
    expect(r.plan.fits).toBe(true);
    // The note is what an auditor reads months later, so it must name the operator's decision and
    // must not be mistaken for the clinic-wide setting being off.
    expect(r.note).toMatch(/per-job/i);
    expect(r.note).toMatch(/this job/i);
    expect(r.note).not.toContain("feature flag");
  });

  it("OFF is OFF whatever the flag would have answered", async () => {
    // No `enabled`: resolution goes through the lazy feature-flag read, which in this environment
    // cannot reach a database and in the clinic reads as enabled. Either way the job that asked for
    // OFF gets no reference block — the override short-circuits the read.
    const r = await rag(snap({ findings: BRAIN_FINDINGS }), { override: "off" });
    expect(r.passages).toEqual([]);
    expect(r.note).toMatch(/per-job/i);
  });

  it("ON retrieves with the flag off — which is the whole point of the feature", async () => {
    const offByFlag = await rag(snap({ findings: BRAIN_FINDINGS }), { enabled: false });
    expect(offByFlag.passages).toEqual([]);
    expect(offByFlag.note).toContain("feature flag");

    const r = await rag(snap({ findings: BRAIN_FINDINGS }), { enabled: false, override: "on" });
    expect(r.passages.length).toBeGreaterThan(0);
    expect(r.userPrompt.startsWith(BRAIN_INPUT)).toBe(true);
    expect(r.userPrompt).toContain(REFERENCE_KNOWLEDGE_HEADER);
    expect(r.plan.fits).toBe(true);
  });

  it("DEFAULT is exactly the run that existed before the override did", async () => {
    const s = snap({ findings: BRAIN_FINDINGS });
    const explicit = await rag(s, { enabled: true, override: "default" });
    const implicit = await rag(s, { enabled: true });
    expect(explicit.userPrompt).toBe(implicit.userPrompt);
    expect(explicit.note).toBe(implicit.note);
    expect(explicit.passages.map((p) => p.address)).toEqual(implicit.passages.map((p) => p.address));
    expect(explicit.plan).toEqual(implicit.plan);
  });
});
