/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The render test proves the panel prints a provenance line when the payload carries
 * one. It cannot prove the payload carries one, nor that the column it counts has a
 * writer. Every one of those states leaves both suites green:
 *
 * - diagnostics computes the object and never returns it;
 * - the reader probes `OLLAMA_BASE_URL` while the lane drafts against the resolved
 *   inference endpoint, so the sentence is about a machine nobody used;
 * - the aggregate counts `model_digest`, which was NULL on all 634 rows in the
 *   clinic's database before #1507 — a reader pointed at a column nothing writes is
 *     the dead-wire shape this lane keeps hitting, one layer up from the last time.
 *
 * So all four ends are bound here: writer → column → reader → payload → component.
 */
describe("overnight model-provenance wire (source contract)", () => {
  const component = readFileSync(join(__dirname, "OvernightAiSettings.tsx"), "utf8");
  const apiSrc = join(__dirname, "..", "..", "..", "..", "api-server", "src");
  const scheduler = readFileSync(join(apiSrc, "lib", "ai", "schedulerService.ts"), "utf8");
  const pipeline = readFileSync(join(apiSrc, "lib", "ai", "shadowPipeline.ts"), "utf8");
  const gateway = readFileSync(join(apiSrc, "lib", "ai", "gatewayInferenceProvider.ts"), "utf8");
  const routes = readFileSync(join(apiSrc, "routes", "aiClinical.ts"), "utf8");

  const diagnostics = scheduler.slice(scheduler.indexOf("export async function getOvernightDiagnostics"));
  const reader = scheduler.slice(
    scheduler.indexOf("export async function readOvernightModelProvenance"),
    scheduler.indexOf("export async function getOvernightDiagnostics"),
  );

  it("computes the provenance and returns it on the payload the panel reads", () => {
    expect(scheduler).toMatch(/classifyOvernightModelProvenance, type ModelProvenance \} from "\.\/overnightModelProvenance"/);
    // The verdict is the pure module's, so the sentence the operator reads is the one
    // its unit tests prove — not a second copy assembled in the SQL layer.
    expect(reader).toMatch(/return classifyOvernightModelProvenance\(/);
    expect(diagnostics).toMatch(/modelProvenance = await readOvernightModelProvenance\(\{/);
    expect(diagnostics, "modelProvenance must be in the returned object, not only computed").toMatch(
      /\r?\n {4}modelProvenance,/,
    );
    // The route hands back the whole object; a projected subset would drop the field.
    expect(routes).toMatch(
      /get\("\/overnight-diagnostics"[\s\S]{0,160}res\.json\(await getOvernightDiagnostics\(\)\)/,
    );
  });

  it("asks the endpoint the lane actually drafts against, not the container default", () => {
    const call = diagnostics.match(/readOvernightModelProvenance\(\{([\s\S]*?)\}\)/)?.[1] ?? "";
    expect(call, "no readOvernightModelProvenance call was found").not.toBe("");
    expect(call).toMatch(/tag: model,/);
    expect(call).toMatch(/endpointUrl: effectiveInferenceEndpoint,/);
    // The panel prints "(24 h)" next to these counts, so the window is pinned on both
    // sides of the wire rather than defaulted on one.
    expect(call).toMatch(/windowHours: 24/);
    expect(call).not.toMatch(/OLLAMA_BASE_URL/);

    // Same resolver feeds the writer, so "what the box runs now" and "what the box ran
    // for that draft" are answers about one machine.
    expect(scheduler).toMatch(/effectiveInferenceEndpoint = effective\.endpointUrl/);
    expect(scheduler).toMatch(/const effective = await resolveOllamaInferenceEndpoint\(\)/);
    expect(gateway).toMatch(/cachedOllamaModelDigest\(vision\.endpointUrl, authoritativeModel\)/);
  });

  it("counts the column the pipeline writes, through one name", () => {
    expect(reader).toMatch(/const digestCol = aiShadowDraftsTable\.modelDigest;/);
    for (const field of ["rowsWithDigest", "distinctDigests"]) {
      expect(reader, `the aggregate must compute ${field}`).toMatch(new RegExp(`${field}: sql`));
    }
    expect(reader).toMatch(/modelDigest: digestCol/);
    // The producer half: without this line the reader counts a column nothing fills.
    expect(pipeline).toMatch(/\r?\n {10}modelDigest: provenance\.modelDigest \?\? null,/);
    expect(gateway).toMatch(/\r?\n {12}modelDigest: answeredDigest,/);
    // A NULL digest must not read as a digest: `is not null` alone lets '' through and
    // a row of empty strings counts as fully attributed.
    expect(reader).toMatch(/digestCol\} <> ''/);
  });

  it("binds the newest draft by time and id, not by whichever row has a digest", () => {
    // The DIGEST_LOST verdict only exists if the newest row is read even when its
    // digest is NULL. Filtering it out silently turns an outage back into UNCHANGED.
    const order = reader.match(/\.orderBy\(([\s\S]*?)\)\s*\r?\n\s*\.limit/)?.[1] ?? "";
    expect(order, "no ordering was found on the newest-draft read").not.toBe("");
    expect(order).toMatch(/desc\(aiShadowDraftsTable\.createdAt\), desc\(aiShadowDraftsTable\.id\)/);
    expect(order).not.toMatch(/modelDigest/);
    expect(reader).toMatch(/\.limit\(1\)/);
  });

  it("renders the counts and the sentence the classifier produces", () => {
    expect(component).toMatch(
      /const modelProvenance = \(diagnostics\?\.modelProvenance \?\? null\) as ModelProvenanceView \| null;/,
    );
    expect(component).toMatch(/data-testid="diagnostics-model-provenance"/);
    expect(component).toMatch(/data-testid="diagnostics-model-provenance-detail"/);
    expect(component).toMatch(/\$\{modelProvenance\.rowsWithDigest\}\/\$\{modelProvenance\.drafts\}/);
    expect(component).toMatch(/\{String\(modelProvenance\.verdictLabel\)\}/);
    // Both alarm verdicts must be red, or the panel greets a re-pull in grey.
    const tone = component.match(/data-testid="diagnostics-model-provenance-detail"[\s\S]{0,320}/)?.[0] ?? "";
    expect(tone).toMatch(/"CHANGED"/);
    expect(tone).toMatch(/"DIGEST_LOST"/);
    expect(tone).toMatch(/text-red-700/);
  });
});
