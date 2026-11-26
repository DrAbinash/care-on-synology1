/**
 * @vitest-environment node
 *
 * Source contract: the compose timeout DEFAULT is 90 seconds — in the source AND
 * in the database the clinic actually runs.
 *
 * Owner approval (2026-10-23, deploy-gate recommendation doc): 45 s measured
 * a 3.1 % cold-start timeout rate (LS-1 rep 1, first request) and loses every
 * contended request (second concurrent dictation: 60.4 s; post-eviction
 * reload: 55.7 s) — 90 s covers the worst measured case with ~49 % margin.
 *
 * This file used to assert only the two 90s in runtimeConfig.ts, on the stated
 * premise that "Production runs on the DEFAULT (no clinic_settings override
 * exists)". That premise was false, and the test was green for the whole time it
 * was false. `ollama_composer_timeout_seconds` was created
 * `integer NOT NULL DEFAULT 45`, so the row always carries a materialised 45,
 * `row.ollamaComposerTimeoutSeconds ?? 90` never reaches its right-hand side, and
 * the clinic ran at 45 s. Grepping the source cannot see that: the value lives in
 * the database. The second assertion below reads migrations/ the way
 * docker/db-patch-entrypoint.sh applies it, so the gate now checks the deployed
 * fact rather than one spelling of it.
 *
 * The band itself (now `COMPOSER_TIMEOUT_SECONDS_MIN` / `_MAX`, 10–300) is NOT
 * what this file is for. Asserting a clamp by grepping its source is how the
 * test above stayed green against a database that overrode it, so the band is
 * proven at runtime instead: `runtimeConfig.timeoutBand.test.ts` runs
 * `resolveComposerRuntime` over stored rows, and
 * `routes/clinicSettings.test.ts` posts the same values through the route the
 * Settings screen uses. What belongs here is the one fact no runtime test can
 * see — the DEFAULT that a migrated database materialises into the row.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const source = readFileSync(join(__dirname, "runtimeConfig.ts"), "utf8");
const migrationsDir = resolve(__dirname, "../../../../../migrations");

/**
 * The default a freshly migrated database ends up with, derived by replaying every
 * statement in migrations/ that writes one for this column, in the alphabetical
 * order the deploy entrypoint uses. Returns null if nothing ever set it.
 */
function deployedTimeoutDefault(): string | null {
  let current: string | null = null;
  for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    // Strip `--` comments first: the rollback recipe quoted in a header names
    // SET DEFAULT 45 and must not be read as a statement the deploy will run.
    const sql = readFileSync(join(migrationsDir, file), "utf8").replace(/--.*$/gm, "");
    // Covers both the ADD COLUMN that created the column and a later SET DEFAULT.
    for (const m of sql.matchAll(/ollama_composer_timeout_seconds[\s\S]{0,80}?DEFAULT\s+(\d+)/gi)) {
      current = m[1];
    }
  }
  return current;
}

describe("compose timeout default (source contract)", () => {
  it("declares the approved 90-second default exactly once", () => {
    const declared = source.match(
      /export const COMPOSER_TIMEOUT_SECONDS_DEFAULT = (\d+);/,
    );
    expect(declared?.[1], "COMPOSER_TIMEOUT_SECONDS_DEFAULT not found").toBe("90");
  });

  it("uses that name in both fallback positions instead of re-typing 90", () => {
    // F-10 was two hand-copied 90s that stopped agreeing, plus a 45 living in
    // the schema. `?? 90` on a NOT NULL column is dead code either way, but it
    // is also the value a DB read failure falls back to, so it must not drift.
    const inits = source.match(/let timeoutSeconds = ([A-Za-z_0-9]+);/);
    expect(inits?.[1], "timeout initializer is not the named default").toBe(
      "COMPOSER_TIMEOUT_SECONDS_DEFAULT",
    );
    const fallback = source.match(
      /row\.ollamaComposerTimeoutSeconds \?\? ([A-Za-z_0-9]+)\)/,
    );
    expect(fallback?.[1], "row fallback is not the named default").toBe(
      "COMPOSER_TIMEOUT_SECONDS_DEFAULT",
    );
    expect(source).not.toMatch(/ollamaComposerTimeoutSeconds \?\? \d/);
  });

  it("the DEPLOYED column default is 90, not just the source fallback", () => {
    // The fallback above is unreachable on a NOT NULL column, so the number the
    // clinic runs is whichever migration wrote the default last.
    expect(deployedTimeoutDefault(), "no migration sets this column's default").toBe("90");
  });

  it("the drizzle schema default says 90 too — db:push installs that one, not the migration", () => {
    // The other half of the F-10 near-miss: `pnpm db:push` creates this column
    // from lib/db's schema, while a deployed clinic gets it from migrations/.
    // Two paths, one number, and nothing imports the constant from here.
    const schema = readFileSync(
      resolve(__dirname, "../../../../../lib/db/src/schema/clinicSettings.ts"),
      "utf8",
    );
    const col = schema.match(
      /ollamaComposerTimeoutSeconds:\s*integer\("ollama_composer_timeout_seconds"\)[^;\n]*/
    );
    expect(col?.[0], "column not found in the drizzle schema").toMatch(/default\(90\)/);
  });

  it("the Settings route's DB-failure fallback names the same default", () => {
    // F-10 was this line: `getOrCreate()`'s no-row fallback carried a bare 45,
    // the screen hydrated from it, and the next save persisted 45 over the
    // clinic's real value. The route is where a fallback becomes a stored row,
    // so it is checked here even though the number it must match lives above.
    const route = readFileSync(
      resolve(__dirname, "../../routes/clinicSettings.ts"),
      "utf8"
    );
    const fallback = route.match(
      /ollamaComposerTimeoutSeconds:\s*([A-Za-z_0-9]+),/
    );
    expect(fallback?.[1], "route fallback is not the named default").toBe(
      "COMPOSER_TIMEOUT_SECONDS_DEFAULT"
    );
    expect(route).not.toMatch(/ollamaComposerTimeoutSeconds:\s*\d/);
  });

  it("clamps to the named band, so route and resolver cannot disagree by editing one file", () => {
    expect(source).toMatch(/export const COMPOSER_TIMEOUT_SECONDS_MIN = (\d+);/);
    expect(source).toMatch(/export const COMPOSER_TIMEOUT_SECONDS_MAX = (\d+);/);
    expect(source).toMatch(
      /Math\.max\(\s*COMPOSER_TIMEOUT_SECONDS_MIN,\s*Math\.min\(\s*COMPOSER_TIMEOUT_SECONDS_MAX,\s*Number\(row\.ollamaComposerTimeoutSeconds/,
    );
    // The literal 120 that used to sit here is the whole complaint: the window
    // the same file asks for (COMPOSER_LOCAL_MAX_NUM_CTX) can need 107 s.
    expect(source).not.toMatch(/Math\.min\(120,/);
  });
});
