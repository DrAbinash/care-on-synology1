/**
 * The backup-time census record, byte for byte.
 *
 * `backup_census_match` can only grade what a producer wrote, and until this module the
 * only producer was `scripts/synology-nas-backup.sh` — while the nightly restore test
 * opens an artifact of the in-app scheduler. Every proof this product runs on its own
 * files therefore said `unverified`, and the clinic's completeness argument was the live
 * high-water bound alone.
 *
 * Most of what follows is about the FILE FORMAT, because the format is the whole
 * contract: three readers parse it (`restoreVerification.ts`,
 * `verify-backup-restore.sh`'s `meta_get`, `ops-preflight.mjs`'s `parseSidecar`), and none
 * of them can tell a census the job measured from a value that merely looks like one.
 */
import { describe, expect, it } from "vitest";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  backupMetaPath,
  buildBackupMeta,
  buildCensusBracket,
  censusDigits,
  sidecarValue,
  type RawCensusRow,
} from "./backupMetaSidecar";

const REPO = join(__dirname, "..", "..", "..", "..");
const SHELL = readFileSync(join(REPO, "scripts", "synology-nas-backup.sh"), "utf8");
const INVENTORY = readFileSync(join(REPO, "scripts", "ops-backup-inventory.mjs"), "utf8");
const CRON = readFileSync(join(__dirname, "..", "cron.ts"), "utf8");
const VERIFIER = readFileSync(join(__dirname, "restoreVerification.ts"), "utf8");
const ROUTES = readFileSync(join(__dirname, "..", "routes", "backupReplication.ts"), "utf8");
const hasDb = !!process.env.DATABASE_URL;

/** Built rather than typed inline: a test of escape handling must not depend on how this
 *  file's own string escapes came out. */
const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const TAB = String.fromCharCode(9);
const NUL = String.fromCharCode(0);

/** The judged list, read out of the producer that has been writing this record all along. */
const TABLES = (/CENSUS_TABLES_DEFAULT="([^"]+)"/.exec(SHELL)?.[1] ?? "").trim().split(/\s+/);

/**
 * The balanced `{...}` block that follows `needle`, for every occurrence.
 *
 * Used instead of a fixed character window because a window over source text either runs
 * into the next statement — whose `throw` is legal — or stops short of the one that is not.
 */
function blocksAfter(src: string, needle: string): string[] {
  const out: string[] = [];
  let at = src.indexOf(needle);
  while (at !== -1) {
    const open = src.indexOf("{", at + needle.length - 1);
    let depth = 0;
    for (let i = open; i < src.length; i++) {
      if (src[i] === "{") depth++;
      else if (src[i] === "}" && --depth === 0) { out.push(src.slice(at, i + 1)); break; }
    }
    at = src.indexOf(needle, at + needle.length);
  }
  return out;
}

const row = (table: string, rows: unknown, minId: unknown, maxId: unknown, idSum: unknown): RawCensusRow => ({
  census_table: table, row_count: rows, id_min: minId, id_max: maxId, id_sum: idSum,
});
const staticEdge = (rows: number): RawCensusRow[] =>
  TABLES.map((t, i) => row(t, rows + i, 1, rows + i + 100, (rows + i) * 1000));

const completeBracket = (before = staticEdge(100), after = staticEdge(104)) =>
  buildCensusBracket({ tables: TABLES, before, after });

const noBracket = () => buildCensusBracket({ tables: TABLES, before: null, after: null });

const metaFor = (over: Partial<Parameters<typeof buildBackupMeta>[0]> = {}) => buildBackupMeta({
  artifact: "backup_Nightly_2026-11-30T20-30-00-000Z.sql.enc",
  createdUtc: "2026-11-30T20:30:00Z",
  sourceDatabase: "diagnostic_erp",
  serverVersion: "16.14",
  exporter: "pg_dump",
  schemaComplete: true,
  bytes: 1234567,
  encrypted: "yes",
  sha256Artifact: "a".repeat(64),
  bracket: completeBracket(),
  ...over,
});

describe("the census covers the tables the restore proof judges", () => {
  it("reads seven real names out of the shell producer", () => {
    expect(TABLES).toHaveLength(7);
    expect(TABLES).toContain("patient_reports");
    expect(TABLES.every((t) => /^[a-z_][a-z0-9_]*$/.test(t))).toBe(true);
  });
});

describe("censusDigits", () => {
  it("accepts every shape node-postgres hands back", () => {
    // `count(*)::bigint` and `sum(...)::numeric` arrive as strings; a JavaScript number is
    // what a caller that already converted holds, and bigint is what a driver with a type
    // parser configured gives. All three are the same measurement.
    expect(censusDigits("472")).toBe("472");
    expect(censusDigits(" 472 ")).toBe("472");
    expect(censusDigits(472)).toBe("472");
    expect(censusDigits(472n)).toBe("472");
    expect(censusDigits(0)).toBe("0");
  });

  it("refuses anything that is not a non-negative integer", () => {
    for (const bad of [-1, "-1", 1.5, "1.5", "1e3", "abc", "", " ", null, undefined, NaN, Infinity, {}, [], true]) {
      expect(censusDigits(bad as unknown), JSON.stringify(bad)).toBeNull();
    }
  });

  it("keeps an id sum a double cannot hold, instead of rounding it", () => {
    const huge = "9223372036854775807";
    expect(censusDigits(huge)).toBe(huge);
    expect(censusDigits(BigInt(huge))).toBe(huge);
    // Why the digits travel as text: this is what Number() writes, and it is a different
    // number. A rounded census is a bracket the restore cannot sit inside.
    expect(String(Number(huge))).not.toBe(huge);
  });
});

describe("sidecarValue", () => {
  it("collapses anything that could end the line", () => {
    expect(sidecarValue(`a${NL}b`)).toBe("a b");
    expect(sidecarValue(`a${CR}${NL}${TAB}b`)).toBe("a b");
    expect(sidecarValue(`a${NUL}b`)).toBe("ab");
    expect(sidecarValue("caf\u00e9")).toBe("caf?");
  });

  it("bounds the value, because job_name is free text a staff member types", () => {
    expect(sidecarValue("x".repeat(500), 20)).toBe("x".repeat(20));
  });

  it("refuses to carry a credential-shaped value into a file that gets pasted around", () => {
    expect(sidecarValue("postgres://erp:secret@172.16.1.137/diagnostic_erp")).toBe("[redacted]");
    expect(sidecarValue(`prefix${NL}intgk_SOMEKEY`)).toBe("[redacted]");
  });
});

describe("buildCensusBracket", () => {
  it("writes the shell's lines, one edge after the other, in judged order", () => {
    const bracket = completeBracket();
    expect(bracket.error).toBeNull();
    expect(bracket.lines).toHaveLength(TABLES.length * 2);
    expect(bracket.lines[0]).toBe(`census_before.${TABLES[0]}=100|1|200|100000`);
    expect(bracket.lines.slice(0, TABLES.length).every((l) => l.startsWith("census_before."))).toBe(true);
    expect(bracket.lines.slice(TABLES.length).every((l) => l.startsWith("census_after."))).toBe(true);
    expect(bracket.tables).toEqual(TABLES);
  });

  it("is both edges of every table or nothing at all", () => {
    // Half a bracket is worse than none: evaluateBackupCensus reads a missing `after` as
    // `before`, so a pre-dump count alone would demand the artifact hold exactly the rows
    // the database had when the dump started — which fails a perfect backup on a box that
    // keeps writing. The shell refuses the same shape, in its own `census_block`.
    const after = staticEdge(104).filter((r) => r.census_table !== "audit_logs");
    const bracket = buildCensusBracket({ tables: TABLES, before: staticEdge(100), after });
    expect(bracket.lines).toEqual([]);
    expect(bracket.tables).toEqual([]);
    expect(bracket.error).toContain("audit_logs");
    expect(bracket.error).toContain("bracket was dropped");
  });

  it("reports a failed edge in the shell's own words", () => {
    expect(buildCensusBracket({ tables: TABLES, before: null, after: staticEdge(104) }).error)
      .toBe("no pre-dump census could be taken");
    expect(buildCensusBracket({ tables: TABLES, before: staticEdge(100), after: null }).error)
      .toBe("no post-dump census could be taken, so the bracket is incomplete");
    // The same sentences the shell logs, so one grep finds the reason in either producer.
    expect(SHELL).toContain("no pre-dump census could be taken");
    expect(SHELL).toContain("no post-dump census could be taken, so the bracket is incomplete");
  });

  it("quotes why the database said no, on one line", () => {
    const bracket = buildCensusBracket({
      tables: TABLES, before: [], after: staticEdge(104),
      beforeError: `relation "audit_logs" does not exist${NL}at all`,
    });
    expect(bracket.error).toBe('no pre-dump census could be taken (relation "audit_logs" does not exist at all)');
  });

  it("drops a row it cannot read rather than counting it as coverage", () => {
    const broken = staticEdge(100).map((r, i) => (i === 2 ? { ...r, id_sum: "12x" } : r));
    const bracket = buildCensusBracket({ tables: TABLES, before: broken, after: staticEdge(104) });
    expect(bracket.error).toContain(TABLES[2]);
    expect(bracket.lines).toEqual([]);
  });

  it("ignores a table the restore proof does not judge", () => {
    const withExtra = [...staticEdge(100), row("patients", 5, 1, 6, 20)];
    const bracket = buildCensusBracket({ tables: TABLES, before: withExtra, after: staticEdge(104) });
    expect(bracket.lines.some((l) => l.includes(".patients="))).toBe(false);
    expect(bracket.error).toBeNull();
  });

  it("will not write a key the parser cannot read back", () => {
    // CENSUS_LINE in restoreVerification.ts accepts lower-case identifiers only. A row
    // named anything else would be silently dropped there while this side counted it as
    // coverage — two readers, two opinions about whether the table was proven.
    const odd = `Patient_Reports${NL}x`;
    const before = [...staticEdge(100), row(odd, 1, 1, 1, 1)];
    const bracket = buildCensusBracket({ tables: [...TABLES, odd], before, after: staticEdge(104) });
    expect(bracket.error).toContain("bracket was dropped");
    expect(bracket.lines.some((l) => l.includes("census_before.Patient"))).toBe(false);
  });

  it("takes the first row for a table, so a doubled row cannot widen the bracket", () => {
    const doubled = [row(TABLES[0], 100, 1, 200, 1000), row(TABLES[0], 999, 1, 9999, 99999), ...staticEdge(100).slice(1)];
    const bracket = buildCensusBracket({ tables: TABLES, before: doubled, after: staticEdge(104) });
    expect(bracket.lines[0]).toBe(`census_before.${TABLES[0]}=100|1|200|1000`);
  });

  it("brackets an empty database, because a fresh install has no rows and no ids", () => {
    const zeros = TABLES.map((t) => row(t, 0, 0, 0, 0));
    const bracket = buildCensusBracket({ tables: TABLES, before: zeros, after: zeros });
    expect(bracket.lines).toHaveLength(14);
    expect(bracket.lines[0]).toBe(`census_before.${TABLES[0]}=0|0|0|0`);
  });
});

describe("buildBackupMeta", () => {
  it("writes only keys the inventory is allowed to print", () => {
    const allowed = [...INVENTORY.matchAll(/"([a-z_0-9]+)"/g)].map((m) => m[1]);
    const keys = metaFor().split(NL)
      .map((l) => l.slice(0, l.indexOf("=")))
      .filter((k) => k && !/^census_(before|after)\./.test(k));
    expect(keys.length).toBeGreaterThan(8);
    for (const key of keys) {
      expect(allowed, `${key} is outside ops-backup-inventory's MANIFEST_FIELDS`).toContain(key);
    }
  });

  it("writes only keys the NAS script's own sidecar writes", () => {
    // Two producers of one record: a key the shell never emits is a key nobody has ever
    // read, and a sidecar that grows one quietly changes what the tools compare.
    const shellKeys = [...SHELL.matchAll(/echo "([a-z_0-9]+)=/g)].map((m) => m[1]);
    expect(shellKeys.length).toBeGreaterThan(8);
    for (const line of metaFor().split(NL)) {
      const key = line.slice(0, line.indexOf("="));
      if (!line.includes("=") || /^census_(before|after)\./.test(key)) continue;
      expect(shellKeys, line).toContain(key);
    }
  });

  it("records what the artifact is, not what the job hoped for", () => {
    const text = metaFor();
    expect(text.startsWith("artifact=backup_Nightly_2026-11-30T20-30-00-000Z.sql.enc")).toBe(true);
    expect(text).toContain("source_database=diagnostic_erp");
    expect(text).toContain("server_version=16.14");
    expect(text).toContain("exporter=pg_dump");
    expect(text).toContain("schema_complete=true");
    expect(text).toContain("bytes=1234567");
    expect(text).toContain("encrypted=yes");
    expect(text).toContain(`sha256_artifact=${"a".repeat(64)}`);
    expect(text.endsWith(NL)).toBe(true);
  });

  it("says DATA ONLY in the record the fallback producer writes", () => {
    const text = metaFor({ exporter: "fallback", schemaComplete: false, bracket: noBracket() });
    expect(text).toContain("exporter=fallback");
    expect(text).toContain("schema_complete=false");
    expect(text).toContain("census_error=no pre-dump census could be taken");
    expect(text).not.toContain("census_before.");
  });

  it("omits a value the job does not have rather than inventing one", () => {
    // `create_tables` is a count inside the dump, and getting it means re-reading a
    // gigabyte off the array the backup just wrote. `source_container` cannot be known
    // from inside the container: HOSTNAME there is a container id, and an id where the
    // shell writes a name is a record that misleads. An absent field is audited as absent.
    const text = metaFor({ sourceDatabase: null, serverVersion: null });
    expect(text).not.toContain("source_database=");
    expect(text).not.toContain("server_version=");
    expect(text).not.toContain("create_tables=");
    expect(text).not.toContain("source_container=");
    expect(text).not.toContain("sha256_sql_gzipped=");
  });

  it("writes census_tables sorted and space separated, as the shell's sort -u does", () => {
    const line = metaFor().split(NL).find((l) => l.startsWith("census_tables="))!;
    expect(line.slice("census_tables=".length)).toBe([...TABLES].sort().join(" "));
    expect(line.endsWith(" ")).toBe(false);
  });

  it("cannot be made to forge a census by a job name", () => {
    // `artifact` is built from backup_jobs.job_name, which staff type into. A record read
    // line by line must not let that text append an entry the job never measured.
    const forged = `x${NL}census_before.patient_reports=1|1|2|3${NL}census_tables=patient_reports`;
    const text = metaFor({ artifact: forged, bracket: noBracket() });
    expect(text.split(NL).filter((l) => l.startsWith("census_before.")).length).toBe(0);
    expect(text).toContain("artifact=x census_before.patient_reports=1|1|2|3 census_tables=patient_reports");
    expect(text.split(NL).filter((l) => l.startsWith("census_tables=")).length).toBe(0);
  });

  it("writes one line per key whatever a value contains", () => {
    const text = metaFor({ sourceDatabase: `db${NL}exporter=fake`, serverVersion: `16${TAB}${CR}14` });
    expect(text.split(NL).length).toBe(metaFor().split(NL).length);
    expect(text).toContain("source_database=db exporter=fake");
    expect(text).toContain("server_version=16 14");
  });
});

describe("backupMetaPath", () => {
  it("is the path the verifier reads", () => {
    expect(backupMetaPath("/volume1/backup/backup_Nightly.sql.enc")).toBe("/volume1/backup/backup_Nightly.sql.enc.meta");
    // Pinned against the consumer rather than a copy of its logic: it opens
    // `${backupPath}.meta` beside the artifact.
    expect(VERIFIER).toContain("${backupPath}.meta");
  });

  it("names a file the Backup & Replication page will not list as a backup", () => {
    // listServerBackupFiles() takes only /\.(sql|zip|enc|gz)$/, so evidence beside an
    // artifact cannot be mistaken for one — and retention matches `backup_<jobName>`, so a
    // pruned dump takes its sidecar with it instead of leaving an orphan claim.
    expect(ROUTES).toContain("const BACKUP_EXT = /\\.(sql|zip|enc|gz)$/i;");
    expect(CRON).toContain('f.startsWith("backup_" + job.jobName)');
  });
});

describe("the record satisfies the audit that already runs against sidecars", () => {
  it("passes auditSidecar with nothing to report", async () => {
    const mod = await import(pathToFileURL(join(REPO, "scripts", "ops-preflight.mjs")).href);
    const meta = mod.parseSidecar(metaFor());
    expect(mod.auditSidecar(meta, { actualBytes: 1234567, expectedDatabase: "diagnostic_erp" })).toEqual([]);
  });

  it("carries the reason instead of a silence", async () => {
    const mod = await import(pathToFileURL(join(REPO, "scripts", "ops-preflight.mjs")).href);
    const meta = mod.parseSidecar(metaFor({ bracket: noBracket() }));
    expect(meta.census_error).toBe("no pre-dump census could be taken");
    expect(meta.census_before).toBeUndefined();
    expect(meta.census_tables).toBeUndefined();
  });
});

describe("round-trip through the verifier that grades it", () => {
  it.skipIf(!hasDb)("attests a full bracket and grades a restore inside it", async () => {
    const { parseBackupCensus, censusAttested, evaluateBackupCensus, RESTORE_CORE_TABLES } = await import("./restoreVerification");
    expect([...RESTORE_CORE_TABLES]).toEqual(TABLES);

    const census = parseBackupCensus(metaFor());
    expect(census.present).toBe(true);
    expect(census.error).toBeNull();
    expect(censusAttested(census, RESTORE_CORE_TABLES)).toBe(true);

    const step = await evaluateBackupCensus(RESTORE_CORE_TABLES, census, {
      restored: async (table: string) => {
        const r = 102 + TABLES.indexOf(table);
        return { rows: r, minId: 1, maxId: r + 100, idSum: r * 1000 };
      },
    });
    expect(step.ok).toBe(true);
    expect(step.evidence).toBe("verified");
  });

  it.skipIf(!hasDb)("reports the job's own reason when the bracket never arrived", async () => {
    const { parseBackupCensus, censusAttested, evaluateBackupCensus, RESTORE_CORE_TABLES } = await import("./restoreVerification");
    const census = parseBackupCensus(metaFor({ bracket: noBracket() }));
    expect(census.present).toBe(false);
    expect(census.error).toBe("no pre-dump census could be taken");
    expect(censusAttested(census, RESTORE_CORE_TABLES)).toBe(false);

    const step = await evaluateBackupCensus(RESTORE_CORE_TABLES, census, {
      restored: async () => ({ rows: 0, minId: 0, maxId: 0, idSum: 0 }),
    });
    expect(step.ok).toBe(true);
    expect(step.evidence).toBe("unverified");
    expect(step.detail).toContain("the job reported: no pre-dump census could be taken");
  });

  it.skipIf(!hasDb)("cannot be talked into a census by a job name", async () => {
    const { parseBackupCensus, censusAttested, RESTORE_CORE_TABLES } = await import("./restoreVerification");
    const text = metaFor({ artifact: `x${NL}census_before.patient_reports=1|1|2|3`, bracket: noBracket() });
    const census = parseBackupCensus(text);
    expect(census.present).toBe(false);
    expect(censusAttested(census, RESTORE_CORE_TABLES)).toBe(false);
  });
});

describe("against a real PostgreSQL, on the query the verifier owns", () => {
  it.skipIf(!hasDb)("turns genuine censusSql() rows into a bracket the verifier attests", async () => {
    const { Pool } = await import("pg");
    const { RESTORE_CORE_TABLES, censusSql, parseBackupCensus, censusAttested, evaluateBackupCensus } = await import("./restoreVerification");
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const sql = censusSql([...RESTORE_CORE_TABLES]);
      const byTable = (rows: RawCensusRow[]) => Object.fromEntries(rows.map((r) => [String(r.census_table), r]));
      const before = byTable((await pool.query(sql)).rows as RawCensusRow[]);
      const after = byTable((await pool.query(sql)).rows as RawCensusRow[]);
      const bracket = buildCensusBracket({ tables: RESTORE_CORE_TABLES, before: Object.values(before), after: Object.values(after) });

      expect(bracket.error).toBeNull();
      expect(bracket.tables).toEqual([...RESTORE_CORE_TABLES]);
      for (const t of RESTORE_CORE_TABLES) {
        // The line is what the driver returned, verbatim. That is the whole point of the
        // text path: PostgreSQL's `numeric` sum and `bigint` count arrive as strings, and
        // a builder that quietly coerced them would write a bracket the numbers do not
        // support. A hand-made fixture cannot show this, because it cannot lie about
        // which type the driver picked.
        expect(bracket.lines).toContain(`census_before.${t}=${before[t].row_count}|${before[t].id_min}|${before[t].id_max}|${before[t].id_sum}`);
        for (const field of ["row_count", "id_min", "id_max", "id_sum"]) {
          expect(String(before[t][field]), `${t}.${field}`).toMatch(/^\d+$/);
        }
      }

      const text = metaFor({ bracket, sourceDatabase: (await pool.query("SELECT current_database() AS d")).rows[0].d });
      expect(text).toContain("exporter=pg_dump");
      const census = parseBackupCensus(text);
      expect(censusAttested(census, RESTORE_CORE_TABLES)).toBe(true);

      // Restoring exactly what the far edge measured has to sit inside the bracket. If a
      // producer's own numbers cannot be satisfied by the database they came from, the
      // check is broken regardless of what any fixture says.
      const step = await evaluateBackupCensus(RESTORE_CORE_TABLES, census, {
        restored: async (table: string) => {
          const r = after[table];
          return { rows: Number(r.row_count), minId: Number(r.id_min), maxId: Number(r.id_max), idSum: Number(r.id_sum) };
        },
      });
      expect(step.ok).toBe(true);
      expect(step.evidence).toBe("verified");
    } finally {
      await pool.end();
    }
  }, 120_000);
});

describe("the backup job brackets the dump, not the paperwork", () => {
  const beforeCall = CRON.indexOf("censusBefore = await takeBackupCensusEdge();");
  const afterCall = CRON.indexOf("censusAfter = await takeBackupCensusEdge();");
  const dumpCall = CRON.indexOf("dump = await exportDatabaseSql(tableFilter);");
  const encryptCall = CRON.indexOf("await encryptBackupFile(dump.filePath, dest, key)");
  const digestCall = CRON.indexOf("const artifactDigest = await sha256File(dest);");
  const sidecarCall = CRON.indexOf("await fsp.writeFile(partial, buildBackupMeta({");

  it("calls the census exactly twice, one edge either side of the dump", () => {
    expect(beforeCall).toBeGreaterThan(-1);
    expect(afterCall).toBeGreaterThan(-1);
    expect((CRON.match(/await takeBackupCensusEdge\(\)/g) ?? [])).toHaveLength(2);
    expect(beforeCall).toBeLessThan(dumpCall);
    expect(afterCall).toBeGreaterThan(dumpCall);
    expect(afterCall).toBeLessThan(encryptCall);
  });

  it("writes the sidecar only after the artifact is published and hashed", () => {
    expect(sidecarCall).toBeGreaterThan(digestCall);
    expect(CRON.indexOf("decryptProven = true;")).toBeLessThan(sidecarCall);
  });

  it("takes a census only for a scope that holds the judged tables", () => {
    expect(CRON).toContain("const bracketsCensus = RESTORE_VERIFIABLE_BACKUP_TYPES.includes(job.backupType);");
    expect((CRON.match(/if \(bracketsCensus/g) ?? [])).toHaveLength(3);
  });

  it("cannot lose a backup to its own evidence", () => {
    // Three failure paths — pre-dump query, post-dump query, sidecar write — none of which
    // may throw, return or continue. A run whose paperwork failed still holds a proven
    // artifact: failing the run would record a backup that landed as a failure, alert the
    // clinic, and leave the log row stuck at "running".
    const censusCatches = blocksAfter(CRON, "catch (censusErr) {");
    const metaCatches = blocksAfter(CRON, "catch (metaErr) {");
    expect(censusCatches).toHaveLength(2);
    expect(metaCatches).toHaveLength(1);
    for (const body of [...censusCatches, ...metaCatches]) {
      expect(body).not.toMatch(/\bthrow\b|\bcontinue\b|\breturn\b/);
    }
    expect(censusCatches[0]).toContain("censusBeforeError = censusErr instanceof Error ? censusErr.message : String(censusErr);");
    expect(censusCatches[1]).toContain("censusAfterError = censusErr instanceof Error ? censusErr.message : String(censusErr);");
    // The reason is recorded, not swallowed: an operator must be able to read from the run
    // why this artifact has no bracket.
    expect(metaCatches[0]).toContain("could not be written");
    expect(CRON).toContain("Census: none (${bracket.error}).");
  });

  it("publishes the sidecar atomically, so a crash cannot leave half a record", () => {
    expect(CRON).toContain("const partial = `${metaPath}.partial`;");
    expect(CRON).toContain("await fsp.rename(partial, metaPath);");
    expect(CRON).toMatch(/writeFile\(partial, buildBackupMeta\(\{[\s\S]*?\}\), \{ mode: PRIVATE_FILE_MODE \}\)/);
    expect(CRON).toContain("await fsp.chmod(partial, PRIVATE_FILE_MODE).catch(() => {});");
  });

  it("describes the artifact it sits beside", () => {
    expect(CRON).toContain("artifact: nodePath.basename(dest),");
    expect(CRON).toContain("bytes: artifactDigest.bytes,");
    expect(CRON).toContain("sha256Artifact: artifactDigest.hex,");
    expect(CRON).toContain('exporter: usedPgDump ? "pg_dump" : "fallback",');
    expect(CRON).toContain("schemaComplete: usedPgDump,");
  });

  it("asks the database which database it dumped, and never reads the connection string", () => {
    expect(CRON).toContain("SELECT current_database() AS source_database, current_setting('server_version') AS server_version");
    const [body] = blocksAfter(CRON, "async function readBackupSourceIdentity(): Promise<{ sourceDatabase: string | null; serverVersion: string | null }> {");
    expect(body).toBeTruthy();
    expect(body).not.toMatch(/process\.env|DATABASE_URL|pg\.Pool|new Pool/);
  });

  it("uses the verifier's single definition of a census", () => {
    expect(CRON).toContain('import { RESTORE_CORE_TABLES, censusSql } from "./lib/restoreVerification";');
    expect(CRON).toContain("sql.raw(censusSql(RESTORE_CORE_TABLES))");
    expect(CRON).toContain("tables: RESTORE_CORE_TABLES,");
  });
});
