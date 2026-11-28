/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The render test proves the panel prints a yield when the payload carries one. It
 * cannot prove the payload carries one: the diagnostics call can return before the
 * field is set, the route can answer with a whitelist that drops it, or the aggregate
 * can read `attestation.validationRun` while the pipeline writes `validationRan`. In
 * every one of those states the badge renders an em dash forever and both suites stay
 * green — which is the same dead-wire shape the out-of-window count was built to catch,
 * one layer up. So all four ends are bound here instead.
 */
describe("overnight draft-yield wire (source contract)", () => {
  const component = readFileSync(join(__dirname, "OvernightAiSettings.tsx"), "utf8");
  const apiSrc = join(__dirname, "..", "..", "..", "..", "api-server", "src");
  const scheduler = readFileSync(join(apiSrc, "lib", "ai", "schedulerService.ts"), "utf8");
  const routes = readFileSync(join(apiSrc, "routes", "aiClinical.ts"), "utf8");
  const pipeline = readFileSync(join(apiSrc, "lib", "ai", "shadowPipeline.ts"), "utf8");
  const client = readFileSync(join(__dirname, "..", "..", "lib", "aiClient.ts"), "utf8");

  const diagnostics = scheduler.slice(scheduler.indexOf("export async function getOvernightDiagnostics"));

  it("sends the yield through the route and client the panel calls", () => {
    expect(diagnostics).toMatch(/draftYield = await readOvernightDraftYield\(24\)/);
    expect(diagnostics, "draftYield must be in the returned object, not only computed").toMatch(/\r?\n {4}draftYield,/);
    // The route hands back the whole object; a projected subset would silently drop it.
    expect(routes).toMatch(
      /get\("\/overnight-diagnostics"[\s\S]{0,160}res\.json\(await getOvernightDiagnostics\(\)\)/,
    );
    expect(client).toMatch(/getOvernightDiagnostics: \(\) => api\.get[\s\S]{0,80}`\/api\/ai\/overnight-diagnostics`/);
  });

  it("reads the yield off the cache every action refreshes", () => {
    expect(component).toMatch(
      /queryKey: \["ai-overnight-diagnostics"\],\s*\r?\n\s*queryFn: \(\) => aiClient\.getOvernightDiagnostics\(\)/,
    );
    expect(component).toMatch(/const draftYield = \(diagnostics\?\.draftYield \?\? null\)/);
    // One invalidation per action that can change drafts — automation save, run,
    // vision controls, legacy backlog. Without one of them the operator reads last
    // night's verdict for up to a poll interval after tonight's run.
    const invalidations = (
      component.match(/invalidateQueries\(\{ queryKey: \["ai-overnight-diagnostics"\] \}\)/g) ?? []
    ).length;
    expect(
      invalidations,
      "every action that can change the draft yield must invalidate its query key",
    ).toBeGreaterThanOrEqual(4);
  });

  it("counts the attestation keys the pipeline actually writes", () => {
    const written = pipeline.match(/const attestation = \{([\s\S]*?)\r?\n {4}\};/)?.[1] ?? "";
    expect(written, "no attestation block was found in shadowPipeline").not.toBe("");
    expect(pipeline).toMatch(/\r?\n {6}attestation,/);

    const aggregate = scheduler.match(/const \[row\] = await db\s*\r?\n\s*\.select\(\{([\s\S]*?)\}\)\s*\r?\n\s*\.from\(aiShadowDraftsTable\)/)?.[1] ?? "";
    expect(aggregate, "no draft-yield aggregate was found").not.toBe("");

    const read = [...aggregate.matchAll(/->>\s*'([A-Za-z]+)'/g)].map((m) => m[1]);
    expect(read.length, "the aggregate must read the attestation fields, not guess them").toBeGreaterThanOrEqual(3);
    for (const key of new Set(read)) {
      // `usableDraft,` is shorthand for `usableDraft: usableDraft` and writes the
      // same jsonb key, so both spellings count.
      expect(written, `the count reads attestation.${key}, which nothing writes`).toMatch(
        new RegExp(`\\b${key}\\s*[:,]`),
      );
    }
    // The existence operator is the NOT_ATTESTED verdict's whole basis: a name that
    // does not match the draft_json key reads every post-fix row as pre-fix.
    expect([...aggregate.matchAll(/\?\s*'([A-Za-z]+)'/g)].map((m) => m[1])).toContain("attestation");
  });
});
