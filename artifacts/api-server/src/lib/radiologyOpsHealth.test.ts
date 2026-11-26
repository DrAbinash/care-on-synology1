import { describe, expect, it } from "vitest";
import {
  worstStatus, statusFromPersistedCheck, jobsComponentStatus, migrationsComponentStatus,
  featureFlagsComponentStatus, type OpsStatus,
} from "./radiologyOpsHealth";
import { startupHealth, type StartupState } from "./startupState";
import { classifyRecipeRows } from "./auditVerification";
import { evaluateBackupFile } from "./restoreVerification";
import {
  RADIOLOGY_FLAG_REGISTRY, validateFlagDependencies, safeEnableOrder, flagSeedDrift,
} from "./radiologyFeatureFlagRegistry";

// Ticket BEND-1 Phases 4/7/8/9/10 — the pure derivations behind the ops
// surface. (Database-backed behavior is proven by the PG verification run.)

const NOW = new Date("2026-07-11T10:00:00Z");

describe("Phase 4 — health status derivation", () => {
  it("overall = worst component; UNKNOWN never masquerades as HEALTHY", () => {
    expect(worstStatus(["HEALTHY", "HEALTHY"])).toBe("HEALTHY");
    expect(worstStatus(["HEALTHY", "UNKNOWN"])).toBe("UNKNOWN");
    expect(worstStatus(["UNKNOWN", "DEGRADED"])).toBe("DEGRADED");
    expect(worstStatus(["DEGRADED", "UNHEALTHY", "HEALTHY"])).toBe("UNHEALTHY");
    expect(worstStatus([])).toBe("HEALTHY");
  });

  it("persisted checks: pass/warn/fail map to statuses; stale or missing → UNKNOWN", () => {
    expect(statusFromPersistedCheck({ status: "pass", ranAt: NOW }, NOW, 48)).toBe("HEALTHY");
    expect(statusFromPersistedCheck({ status: "warn", ranAt: NOW }, NOW, 48)).toBe("DEGRADED");
    expect(statusFromPersistedCheck({ status: "fail", ranAt: NOW }, NOW, 48)).toBe("UNHEALTHY");
    expect(statusFromPersistedCheck(null, NOW, 48)).toBe("UNKNOWN");
    const old = new Date(NOW.getTime() - 49 * 3600_000);
    expect(statusFromPersistedCheck({ status: "pass", ranAt: old }, NOW, 48)).toBe("UNKNOWN"); // stale pass ≠ healthy
  });

  it("job backlog: dead-letters or a large due backlog degrade", () => {
    expect(jobsComponentStatus({ pending: 0, running: 1, deadLetter: 0 })).toBe("HEALTHY");
    expect(jobsComponentStatus({ pending: 5, running: 0, deadLetter: 1 })).toBe("DEGRADED");
    expect(jobsComponentStatus({ pending: 500, running: 0, deadLetter: 0 })).toBe("DEGRADED");
  });
});

describe("migrationsComponentStatus — schema_verify_status → OpsStatus", () => {
  it("full_pass (patch ok, sql fully verified): HEALTHY, detail carries no warning", () => {
    const c = migrationsComponentStatus(true, "full_pass");
    expect(c.status).toBe("HEALTHY");
    expect(c.detail).not.toMatch(/warn|fail/i);
    expect(c.detail).toContain("schema_verify_status=full_pass");
  });

  it("sql_pass (earlier-stage pass value) is also HEALTHY", () => {
    expect(migrationsComponentStatus(true, "sql_pass").status).toBe("HEALTHY");
  });

  it("pass_with_warnings: non-fatal (DEGRADED, not UNHEALTHY) and the warning is clearly exposed in detail", () => {
    const c = migrationsComponentStatus(true, "pass_with_warnings");
    expect(c.status).toBe("DEGRADED");
    expect(c.status).not.toBe("UNHEALTHY");
    expect(c.detail).toContain("schema_verify_status=pass_with_warnings");
    // Confirm non-fatal at the overall-health rollup too: with every other
    // component HEALTHY, a lone pass_with_warnings pulls overall to
    // DEGRADED, never UNHEALTHY — it cannot masquerade as fatal.
    expect(worstStatus(["HEALTHY", "HEALTHY", c.status])).toBe("DEGRADED");
  });

  it("failed: reported as a genuine problem, not HEALTHY (current 'failed' and legacy 'full_fail' both covered)", () => {
    for (const verify of ["failed", "full_fail"]) {
      const c = migrationsComponentStatus(true, verify);
      expect(c.status).not.toBe("HEALTHY");
      expect(c.status).toBe("DEGRADED");
      expect(c.detail).toContain(`schema_verify_status=${verify}`);
    }
  });

  it("db-patch-v2 itself not completing is UNHEALTHY regardless of schema_verify_status", () => {
    expect(migrationsComponentStatus(false, "full_pass").status).toBe("UNHEALTHY");
    expect(migrationsComponentStatus(false, undefined).status).toBe("UNHEALTHY");
  });

  it("missing, undefined, null-as-string, or unrecognized schema_verify_status is UNKNOWN — never silently HEALTHY", () => {
    expect(migrationsComponentStatus(true, undefined).status).toBe("UNKNOWN");
    expect(migrationsComponentStatus(true, "").status).toBe("UNKNOWN");
    expect(migrationsComponentStatus(true, "null").status).toBe("UNKNOWN");
    expect(migrationsComponentStatus(true, "some_garbage_value").status).toBe("UNKNOWN");
    // Never masquerades as a pass — this is the actual safety property.
    for (const verify of [undefined, "", "null", "some_garbage_value"]) {
      expect(migrationsComponentStatus(true, verify).status).not.toBe("HEALTHY");
    }
  });

  it("missing schema_verify_status still names it 'missing' in the detail (not a blank/undefined string)", () => {
    expect(migrationsComponentStatus(true, undefined).detail).toContain("schema_verify_status=missing");
  });
});

describe("Phase 9 — startup readiness truth", () => {
  const base: StartupState = {
    phase: "starting", startedAt: NOW.toISOString(),
    startupMigrationsOk: null, startupMigrationError: null, readyAt: null,
  };

  it("STARTING is UNKNOWN — never HEALTHY before startup settles", () => {
    expect(startupHealth(base).status).toBe("UNKNOWN");
  });

  it("migration failure is RECORDED and DEGRADED, not swallowed", () => {
    const failed: StartupState = { ...base, phase: "ready", startupMigrationsOk: false, startupMigrationError: "relation x does not exist", readyAt: NOW.toISOString() };
    const h = startupHealth(failed);
    expect(h.status).toBe("DEGRADED");
    expect(h.detail).toContain("relation x does not exist");
  });

  it("clean startup is HEALTHY", () => {
    const ok: StartupState = { ...base, phase: "ready", startupMigrationsOk: true, readyAt: NOW.toISOString() };
    expect(startupHealth(ok).status).toBe("HEALTHY");
  });
});

describe("Phase 7 — audit recipe classification", () => {
  it("valid app-recipe rows verify; leading mismatches classify as legacy backfill", () => {
    const c = classifyRecipeRows([
      { id: 1, recomputeMatches: false }, // SQL backfill era
      { id: 2, recomputeMatches: false },
      { id: 3, recomputeMatches: true },  // app-written era begins
      { id: 4, recomputeMatches: true },
    ]);
    expect(c).toEqual({ appRecipeVerified: 2, legacyRecipeRows: 2, suspicious: 0, suspiciousIds: [] });
  });

  it("a recompute mismatch AFTER app-recipe rows is SUSPICIOUS — never silently legacy", () => {
    const c = classifyRecipeRows([
      { id: 1, recomputeMatches: false },
      { id: 2, recomputeMatches: true },
      { id: 3, recomputeMatches: false }, // app-era row that no longer recomputes
    ]);
    expect(c.suspicious).toBe(1);
    expect(c.suspiciousIds).toEqual([3]);
    expect(c.legacyRecipeRows).toBe(1);
  });

  it("all-legacy and all-app chains classify cleanly", () => {
    expect(classifyRecipeRows([{ id: 1, recomputeMatches: false }]).legacyRecipeRows).toBe(1);
    expect(classifyRecipeRows([{ id: 1, recomputeMatches: true }]).appRecipeVerified).toBe(1);
    expect(classifyRecipeRows([]).suspicious).toBe(0);
  });
});

describe("Phase 8 — backup file preconditions", () => {
  it("missing and zero-byte archives fail before any restore is attempted", () => {
    expect(evaluateBackupFile({ exists: false, sizeBytes: 0 }).some((s) => !s.ok)).toBe(true);
    expect(evaluateBackupFile({ exists: true, sizeBytes: 0 }).find((s) => s.name === "backup_file_nonempty")?.ok).toBe(false);
    expect(evaluateBackupFile({ exists: true, sizeBytes: 1024 }).every((s) => s.ok)).toBe(true);
  });
});

describe("Phase 10 — feature-flag registry", () => {
  // Written out rather than derived from the registry: a list computed from the data it is supposed
  // to police could not fail. Adding a second default-ON radiology flag without changing this line
  // (and the owner decision it stands for) is what breaks here.
  const SHIPPED_ENABLED_BY_DEFAULT = ["ff_radiology_ai_rag"];

  it("radiology flags default OFF unless they name who decided otherwise", () => {
    const keys = new Set(RADIOLOGY_FLAG_REGISTRY.map((e) => e.key));
    for (const entry of RADIOLOGY_FLAG_REGISTRY) {
      if (entry.defaultValue) {
        // A default-ON radiology flag is a clinical-safety decision, so the registry has to carry
        // the decision with it: what authorises the default and what keeps the feature inert.
        expect(entry.defaultOnRationale, `${entry.key} defaults ON with no rationale`).toBeTruthy();
        expect(SHIPPED_ENABLED_BY_DEFAULT, entry.key).toContain(entry.key);
      } else {
        expect(entry.defaultValue, entry.key).toBe(false);
      }
      for (const dep of entry.dependsOn) expect(keys.has(dep), `${entry.key} → ${dep}`).toBe(true);
    }
    expect(RADIOLOGY_FLAG_REGISTRY.filter((e) => e.defaultValue).map((e) => e.key).sort())
      .toEqual([...SHIPPED_ENABLED_BY_DEFAULT].sort());
  });

  it("the default-ON set is exactly the one the migration seeds enabled", async () => {
    // The registry's defaultValue is a claim about the database. This pins it against the SQL that
    // writes the row, so a flag cannot read "on by default" on the Flight Deck while every deployed
    // database still has it false (or the reverse).
    const { readFileSync } = await import("node:fs");
    const { resolve, dirname } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const here = dirname(fileURLToPath(import.meta.url));
    const sql = readFileSync(
      resolve(here, "../../../../migrations/add_radiology_ai_rag_flag.sql"),
      "utf8",
    ).replace(/\r\n/g, "\n");
    expect(sql).toMatch(/INSERT INTO feature_flags[\s\S]*'ff_radiology_ai_rag',\s*\n\s*true,/);
    expect(sql).toMatch(/ON CONFLICT \(key\) DO NOTHING/);
    // DO UPDATE would silently switch the feature back on under an operator who turned it off.
    expect(sql).not.toMatch(/DO UPDATE\s+SET enabled = true/i);
  });

  it("safe enable order never places a flag before its dependencies", () => {
    const order = safeEnableOrder();
    for (const entry of RADIOLOGY_FLAG_REGISTRY) {
      for (const dep of entry.dependsOn) {
        expect(order.indexOf(dep), `${dep} before ${entry.key}`).toBeLessThan(order.indexOf(entry.key));
      }
    }
  });

  it("dependency validation flags enabled-without-dependency states", () => {
    expect(validateFlagDependencies({ ff_radiology_structured_final: true })).toEqual([
      { key: "ff_radiology_structured_final", missingDependencies: ["ff_radiology_structured_d1_draft"] },
    ]);
    expect(validateFlagDependencies({
      ff_radiology_structured_core: true,
      ff_radiology_catalog: true,
      ff_radiology_structured_d1_draft: true,
      ff_radiology_structured_final: true,
    })).toEqual([]);
    expect(validateFlagDependencies({})).toEqual([]); // all off = valid
  });
});

describe("Phase 10 — the registry against the rows that exist", () => {
  /** Every declared key present and disabled: the state a correctly seeded database is in. */
  function liveAllSeeded(): Record<string, boolean> {
    return Object.fromEntries(RADIOLOGY_FLAG_REGISTRY.map((e) => [e.key, false]));
  }

  it("a complete table drifts in neither direction", () => {
    const drift = flagSeedDrift(RADIOLOGY_FLAG_REGISTRY.map((e) => e.key));
    expect(drift.notSeeded).toEqual([]);
    expect(drift.unregistered).toEqual([]);
  });

  it("a declared key with no row is notSeeded and an unknown row is unregistered", () => {
    // ff_radiology_catalog is the real case: declared, wired, and measured with no row in
    // production on 2026-11-26 even though add_radiology_feature_flags.sql:23 inserts it — a
    // file the ledger has recorded as "current" never runs again. ff_radiology_ai is the
    // reverse: a row that exists, gates every AI path, and has no registry entry.
    const keys = RADIOLOGY_FLAG_REGISTRY.map((e) => e.key).filter((k) => k !== "ff_radiology_catalog");
    const drift = flagSeedDrift([...keys, "ff_radiology_ai"]);
    expect(drift.notSeeded.map((d) => d.key)).toEqual(["ff_radiology_catalog"]);
    expect(drift.unregistered).toEqual(["ff_radiology_ai"]);
  });

  it("notSeeded carries the wired fact, because that is what decides the status", () => {
    const empty = flagSeedDrift([]);
    expect(empty.notSeeded).toHaveLength(RADIOLOGY_FLAG_REGISTRY.length);
    const byKey = Object.fromEntries(empty.notSeeded.map((d) => [d.key, d.wired]));
    expect(byKey.ff_radiology_catalog).toBe(true); // PATCH 404s — no switch to turn on
    expect(byKey.ff_radiology_render_v2).toBe(false); // inert — nothing reaches it anyway
  });

  it("a wired flag with no row degrades the component and names itself", () => {
    const live = liveAllSeeded();
    delete live.ff_radiology_usg_cine; // wired, and no other flag depends on it
    const c = featureFlagsComponentStatus(live);
    expect(c.status).toBe("DEGRADED");
    expect(c.detail).toMatch(/cannot be turned on/);
    expect(c.detail).toContain("ff_radiology_usg_cine");
    expect((c.data?.notSeeded as Array<{ key: string }>).map((d) => d.key)).toEqual(["ff_radiology_usg_cine"]);
  });

  it("an inert flag with no row is named, not treated as a fault", () => {
    const live = liveAllSeeded();
    delete live.ff_radiology_render_v2;
    const c = featureFlagsComponentStatus(live);
    expect(c.status).toBe("HEALTHY");
    expect(c.detail).toMatch(/not seeded and not wired: ff_radiology_render_v2/);
  });

  it("both kinds of missing row are reported at once, so neither hides the other", () => {
    const live = liveAllSeeded();
    delete live.ff_radiology_usg_cine;
    delete live.ff_radiology_render_v2;
    const detail = featureFlagsComponentStatus(live).detail;
    expect(detail).toMatch(/1 wired flag\(s\) have no row.*ff_radiology_usg_cine/);
    expect(detail).toMatch(/1 declared flag\(s\) not seeded and not wired: ff_radiology_render_v2/);
  });

  it("a row the registry does not describe is named, and stays a fact not a fault", () => {
    // ff_radiology_ai is gated through a named constant (clinicalConfigService.ts:37), which
    // the literal-only source pin does not see — so the Flight Deck is the only place it can
    // be surfaced at all.
    const c = featureFlagsComponentStatus({ ...liveAllSeeded(), ff_radiology_ai: true });
    expect(c.status).toBe("HEALTHY");
    expect(c.detail).toMatch(/1 row\(s\) the registry does not describe: ff_radiology_ai/);
    expect(c.data?.unregistered).toEqual(["ff_radiology_ai"]);
  });

  it("a full table reads healthy and counts every declared flag", () => {
    const c = featureFlagsComponentStatus(liveAllSeeded());
    expect(c.status).toBe("HEALTHY");
    expect(c.detail.startsWith(`0/${RADIOLOGY_FLAG_REGISTRY.length} radiology flags enabled`)).toBe(true);
    expect(c.detail).not.toMatch(/no row|not seeded|does not describe/);
  });

  it("a dependency violation still degrades, row drift or not", () => {
    const c = featureFlagsComponentStatus({ ff_radiology_structured_final: true });
    expect(c.status).toBe("DEGRADED");
    expect(c.detail).toMatch(/dependency violations: ff_radiology_structured_final missing ff_radiology_structured_d1_draft/);
  });
});

describe("Phase 10 — every declared flag is seeded by a migration (source pin)", () => {
  // The registry's own docstring claims it is the one code-backed list of the flags the
  // database seeds. Eleven ff_radiology_usg_* keys were added to it with no INSERT anywhere,
  // and a twelfth (ff_radiology_catalog) has an INSERT that a deployed database cannot re-run.
  // Nothing caught either, because the check that existed compared the registry with code
  // literals, not with the SQL. This pins the missing half.
  async function keysSeededByMigrations(): Promise<Set<string>> {
    const { readFileSync, readdirSync } = await import("node:fs");
    const { join, dirname } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const dir = join(dirname(fileURLToPath(import.meta.url)), "../../../../migrations");
    const seeded = new Set<string>();
    for (const file of readdirSync(dir).filter((f: string) => f.endsWith(".sql")).sort()) {
      // Comments are stripped before scanning. A key named in prose seeds nothing, and
      // aaaa_bootstrap_feature_flags.sql is the live example: its only
      // "INSERT INTO feature_flags ... 'ff_radiology_ai'" text is a comment quoting the
      // migration whose ordering it had to fix. add_radiology_ai_rag_flag.sql:6 records the
      // same failure one level up — that flag "existed only as a manual INSERT in
      // docs/CARE_RAG_KNOWLEDGE_PACKAGING.md", which is how a default silently never was.
      const body = readFileSync(join(dir, file), "utf8")
        .replace(/\r\n/g, "\n")
        .replace(/--[^\n]*/g, "");
      for (const ins of body.matchAll(/INSERT INTO (?:public\.)?feature_flags/gi)) {
        const rest = body.slice((ins.index ?? 0) + ins[0].length);
        // A statement runs to ON CONFLICT, or to a semicolon that ends a line: a bare `;`
        // also sits inside some flag descriptions.
        const stop = rest.search(/ON CONFLICT|;\s*(?:\n|$)/);
        const stmt = stop === -1 ? rest : rest.slice(0, stop);
        for (const key of stmt.matchAll(/'(ff_[a-z0-9_]+)'/g)) seeded.add(key[1]);
      }
    }
    return seeded;
  }

  it("each registry key is inserted by some migration, and the scan is not vacuous", async () => {
    const seeded = await keysSeededByMigrations();
    const missing = RADIOLOGY_FLAG_REGISTRY.map((e) => e.key).filter((k) => !seeded.has(k));
    expect(missing, `declared with no seed: ${missing.join(", ")}`).toEqual([]);
    // Non-degeneracy: a key nobody seeds must still be absent from the scan, and the scan
    // must have found far more than the registry itself (non-radiology flags live here too).
    expect(seeded.has("ff_not_a_real_key")).toBe(false);
    expect(seeded.size).toBeGreaterThan(RADIOLOGY_FLAG_REGISTRY.length);
  });

  it("the healing seed stays disabled and cannot re-enable an operator's switch", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve, dirname } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const sqlText = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../../../../migrations/zzzzzzzzzzzzzzzzzzzzzzzzzzz_seed_declared_radiology_flags.sql"),
      "utf8",
    ).replace(/\r\n/g, "\n");
    // Assert on the statement, not the file: this migration's own header explains why
    // DO UPDATE is the wrong choice, and a guard that reads that prose as SQL would pass
    // by failing.
    const body = sqlText.replace(/--[^\n]*/g, "");
    // enabled is never written, so every row lands on the table default (false) and the
    // migration cannot switch anything on by itself.
    expect(body).toMatch(/INSERT INTO feature_flags \(key, description\) VALUES/);
    expect(body).not.toMatch(/INSERT INTO feature_flags \([^)]*enabled/i);
    // DO UPDATE would silently switch a flag back on under an operator who turned it off.
    expect(body).toMatch(/ON CONFLICT \(key\) DO NOTHING/);
    expect(body).not.toMatch(/DO UPDATE/i);
  });
});

describe("Phase 10 — no unregistered gated flags (source pin)", () => {
  it("every ff_radiology_* literal gated in the backend appears in the registry", async () => {
    const { readFileSync } = await import("node:fs");
    const { execSync } = await import("node:child_process");
    const { join, dirname } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
    const grep = execSync(
      `grep -rhoE --include='*.ts' --exclude='*.test.ts' 'isFeatureEnabledServer\\("ff_radiology_[a-z0-9_]+"\\)' ${JSON.stringify(SRC)} || true`,
      { encoding: "utf8" },
    );
    const used = new Set([...grep.matchAll(/"(ff_radiology_[a-z0-9_]+)"/g)].map((m) => m[1]));
    const registered = new Set(RADIOLOGY_FLAG_REGISTRY.map((e) => e.key));
    for (const key of used) {
      expect(registered.has(key), `flag ${key} is gated in code but missing from the registry`).toBe(true);
    }
    // and the registry truthfully marks wired flags
    for (const entry of RADIOLOGY_FLAG_REGISTRY) {
      if (used.has(entry.key)) expect(entry.wired, `${entry.key} should be wired=true`).toBe(true);
    }
    void readFileSync;
  });
});
