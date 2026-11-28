import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// These pins hold the two halves of this fix together: the column default (Drizzle
// schema + SQL migration must agree, since CI's database is built by the migrations
// and a developer's by db:push) and the shape of the callers (both exports must
// refuse before they write, and the routes must tell an operator about a refusal).
// Behaviour lives in interopExportGate.test.ts and interopExportGate.behaviour.test.ts.

const here = dirname(fileURLToPath(import.meta.url));
/** Normalised so a CRLF Windows checkout pins the same source as Linux CI. */
function readSrc(rel: string): string {
  return readFileSync(join(here, rel), "utf8").replace(/\r\n/g, "\n");
}

const MIGRATION = readSrc("../../../../../../migrations/add_ai_shadow_drafts_validated_fail_closed.sql");
const SCHEMA = readSrc("../../../../../../lib/db/src/schema/aiExecution.ts");
const SERVICE = readSrc("./interopService.ts");
const GATE = readSrc("./interopExportGate.ts");
const IDEMPOTENCY = readSrc("./interopExportIdempotency.ts");
const PIPELINE = readSrc("../shadowPipeline.ts");
const ROUTES = readSrc("../../../routes/aiInterop.ts");

/** One exported function's source, so a pin cannot be satisfied by a different
 *  function that happens to contain the same line. */
function fnBody(name: string, src: string): string {
  const start = src.indexOf(`export async function ${name}`);
  if (start === -1) throw new Error(`${name} is no longer an exported async function`);
  const next = src.indexOf("\nexport ", start + 1);
  return src.slice(start, next === -1 ? src.length : next);
}

describe("the fail-closed default is the same default in both schema builders", () => {
  it("makes an omitted attestation false in the Drizzle schema", () => {
    const col = SCHEMA.match(/^\s*validated:\s*boolean\("validated"\)\.notNull\(\)([^,]*),$/m);
    expect(col, "`validated` must stay a NOT NULL boolean column").not.toBeNull();
    expect(col![1]).toContain(".default(false)");
  });

  it("never leaves the fail-open default on the attestation column", () => {
    // Scoped to the column: other columns in this file may default to true, and a
    // whole-file pin would have failed on `is_current` instead of protecting this one.
    expect(SCHEMA).not.toMatch(/validated:\s*boolean\("validated"\)[^\n]*default\(true\)/);
  });

  it("carries the same change in the migration the clinic actually runs", () => {
    expect(MIGRATION).toMatch(/ALTER TABLE\s+ai_shadow_drafts\s+ALTER COLUMN\s+validated\s+SET DEFAULT false/);
  });

  it("stays a non-destructive change so the deploy gate does not ask for a backup it does not need", () => {
    // deploy-synology/deploy.sh classifies migrations by SQL verbs. A later edit
    // that adds a backfill UPDATE or a DROP would silently change the release path,
    // so the absence is pinned, not assumed.
    expect(MIGRATION).not.toMatch(/\b(DROP|TRUNCATE|DELETE\s+FROM|UPDATE\s+ai_shadow_drafts)\b/i);
  });

  it("is registered in the migrations list the API verifies against", () => {
    // apply-all-migrations.mjs discovers *.sql in migrations/ alphabetically; a file
    // outside that directory would never reach the clinic database.
    expect(MIGRATION.startsWith("--"), "migration must start with its evidence header").toBe(true);
    expect(MIGRATION).toContain("ai_shadow_drafts");
  });
});

describe("the writers name the attestation instead of inheriting it", () => {
  it("has exactly one writer of a draft row outside the tests", () => {
    expect((PIPELINE.match(/insert\(aiShadowDraftsTable\)/g) ?? []).length).toBe(1);
  });

  it("makes that writer state `validated` explicitly", () => {
    // Branch-agnostic on purpose: it holds whether the value is the constant or the
    // a computed attestation. What must not happen is the field going
    // missing, because after this change a missing field means "not validated".
    expect(PIPELINE).toMatch(/\n\s{10}validated:\s*[A-Za-z_][A-Za-z0-9_.]*,\n/);
  });
});

describe("both export lanes run the gate before they write anything", () => {
  it("funnels every export read of a draft through the one decision", () => {
    // buildInteropReport is the only way an export sees the drafts table; a lane
    // that queried it directly would bypass everything the gate decides.
    expect((SERVICE.match(/await buildInteropReport\(/g) ?? []).length).toBe(2);
    expect(fnBody("exportStructuredReport", SERVICE)).not.toContain(".from(aiShadowDraftsTable)");
    expect(fnBody("exportFhir", SERVICE)).not.toContain(".from(aiShadowDraftsTable)");
  });

  it("keeps the version history visible even when an export is refused", () => {
    // The gate guards exports, not the record: hiding an empty draft would erase
    // the evidence that the lane produced one.
    expect(fnBody("listVersions", SERVICE)).toContain(".from(aiShadowDraftsTable)");
  });

  it("imports the decision rather than re-deriving it", () => {
    expect(SERVICE).toMatch(/import \{ decideInteropExport, draftCarriesContent, type ExportRefusalReason \} from "\.\/interopExportGate"/);
    expect(SERVICE).not.toMatch(/\.validated\s*===?\s*true/);
  });

  it("returns the refusal before the SR document insert", () => {
    const fn = fnBody("exportStructuredReport", SERVICE);
    const refused = fn.indexOf("if (!built.exportable) return");
    const wrote = fn.indexOf(".insert(dicomSrDocumentsTable)");
    const queued = fn.indexOf(".insert(dicomSrExportQueueTable)");
    expect(refused).toBeGreaterThan(-1);
    expect(wrote).toBeGreaterThan(-1);
    expect(refused).toBeLessThan(wrote);
    // The DIMSE hand-off is the second write; a refusal must leave no queue row
    // either, or the worker would ship a document the gate refused to build.
    expect(queued).toBeGreaterThan(wrote);
    expect(refused).toBeLessThan(queued);
  });

  it("returns the refusal before the FHIR log insert", () => {
    const fn = fnBody("exportFhir", SERVICE);
    const refused = fn.indexOf("if (!built.exportable) return");
    const wrote = fn.indexOf(".insert(fhirExportLogTable)");
    expect(refused).toBeGreaterThan(-1);
    expect(wrote).toBeGreaterThan(-1);
    expect(refused).toBeLessThan(wrote);
  });

  it("says which version it exported, so the record is attributable", () => {
    // The sentence moved into `interopExportIdempotency` when a press that reused a row
    // had to stop reading like a press that wrote one, so the pin follows it. What must
    // stay true is that the version is named, that the service hands it over rather than
    // composing a competing string, and that this file is the only place the SR wording
    // exists.
    expect(IDEMPOTENCY).toMatch(/SR content from validated version v\$\{version\}/);
    expect(SERVICE).toContain("srClause(built.version, docDecision, srDocumentId)");
    expect(SERVICE).not.toContain("SR content from validated version");
  });
});

describe("the gate stays pure", () => {
  it("imports only the shared usability rule", () => {
    const imports = GATE.match(/^import .*$/gm) ?? [];
    expect(imports.length).toBe(1);
    expect(imports[0]).toContain("../shadowDraftUsability");
  });

  it("touches no database handle", () => {
    expect(GATE).not.toMatch(/\bdb\b/);
    expect(GATE).not.toContain("from \"@workspace/db\"");
  });
});

describe("a refusal is visible over HTTP", () => {
  it("maps both export results through ok, not through absence", () => {
    // The old shape returned a null report with status 200, which read as success.
    expect((ROUTES.match(/res\.status\(result\.ok \? 200 : 422\)\.json\(result\)/g) ?? []).length).toBe(2);
  });

  it("still calls the two gated functions", () => {
    expect(ROUTES).toContain("await exportStructuredReport(");
    expect(ROUTES).toContain("await exportFhir(");
  });
});
