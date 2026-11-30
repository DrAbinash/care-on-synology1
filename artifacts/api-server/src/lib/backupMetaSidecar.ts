/**
 * backupMetaSidecar.ts — the census record a backup job writes beside its artifact.
 *
 * The restore proof grades a restored copy against the `census_before.<table>` /
 * `census_after.<table>` lines in `<artifact>.meta` (see lib/restoreVerification.ts).
 * Until now the only producer of those lines was `scripts/synology-nas-backup.sh`,
 * while the nightly restore test opens whatever `latestVerifiableBackupArtifact()`
 * finds — which is an artifact of the in-app scheduler. So every proof this product
 * runs on its own files reached `backup_census_match` with no bracket and could only
 * be graded `unverified`: completeness fell back to the live high-water bound, the one
 * argument that cannot see history deleted after the dump.
 *
 * This module is the scheduler's half of that format. It is deliberately free of
 * imports and of I/O: the byte layout IS the contract, three readers depend on it, and
 * a test must be able to check it on a machine with no database.
 */

/** One row of `censusSql()`'s result, exactly as PostgreSQL returns it. */
export type RawCensusRow = Record<string, unknown>;

export type CensusBracket = {
  /** `census_before.*` then `census_after.*`; empty unless the bracket is complete. */
  lines: string[];
  /** The tables the bracket covers, in the order the judged list names them. */
  tables: string[];
  /** Why it covers nothing. Recorded rather than swallowed, so absence has a reason. */
  error: string | null;
};

/** A table name the parser can read back: `CENSUS_LINE` in restoreVerification.ts. */
const CENSUS_TABLE_KEY = /^[a-z_][a-z0-9_]*$/;

/** The four aggregate columns `censusSql()` selects, in the order they are written. */
const CENSUS_FIELDS = ["row_count", "id_min", "id_max", "id_sum"] as const;

/**
 * A value as it may sit in the sidecar: one line, printable, bounded.
 *
 * The file is read back line by line — by `parseBackupCensus`, by
 * `verify-backup-restore.sh`'s `meta_get`, by `ops-preflight.mjs`'s `parseSidecar` — so
 * a value carrying a newline would append a record the job never measured. That is not
 * theoretical: `artifact` is built from `backup_jobs.job_name`, which staff can type
 * anything into. Credential-shaped text is replaced by the same marker
 * `ops-preflight.mjs`'s `showValue()` uses, because an inventory of these files is
 * routinely pasted into tickets and a sidecar must never be the thing that leaks one.
 */
export function sidecarValue(value: unknown, maxLen = 200): string {
  const cleaned = String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[^\x20-\x7e]/g, "?")
    .trim();
  if (/postgres(ql)?:\/\/|\bios-iam\b|BEGIN (RSA|OPENSSH) PRIVATE KEY|\bintgk_[A-Za-z0-9]/i.test(cleaned)) return "[redacted]";
  return cleaned.slice(0, maxLen);
}

/**
 * A census field as exact digits, or null when it is not a non-negative integer.
 *
 * `count(*)::bigint` and `sum(...)::numeric` arrive from node-postgres as strings, and
 * they are kept as text rather than passed through `Number()`: an id sum is the one
 * number here that can exceed 2^53, and a rounded digit is a census that silently
 * disagrees with the database it claims to describe.
 */
export function censusDigits(value: unknown): string | null {
  if (typeof value === "bigint") return value >= 0n ? value.toString() : null;
  if (typeof value === "number") return Number.isInteger(value) && value >= 0 ? String(value) : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return /^\d+$/.test(trimmed) ? trimmed : null;
  }
  return null;
}

/**
 * Rows of one edge, keyed by table. Unknown names and rows missing any of the four
 * aggregates are dropped rather than guessed at: a census line the parser would
 * discard anyway must not count as coverage, or the block would claim a table it
 * cannot show.
 */
function samplesByTable(rows: readonly RawCensusRow[] | null): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const row of rows ?? []) {
    if (!row || typeof row !== "object") continue;
    const table = sidecarValue(row.census_table, 63);
    if (!CENSUS_TABLE_KEY.test(table) || out.has(table)) continue;
    const sample = CENSUS_FIELDS.map((field) => censusDigits(row[field]));
    if (sample.some((v) => v === null)) continue;
    out.set(table, sample as string[]);
  }
  return out;
}

/**
 * The bracket: both edges of every judged table, or nothing at all.
 *
 * Half a bracket is worse than none. `evaluateBackupCensus` treats a missing `after`
 * as `before`, so a pre-dump count alone would demand the artifact hold exactly the row
 * count from the instant the dump started — and on a clinic that keeps writing, that
 * fails a perfect backup. `scripts/synology-nas-backup.sh` refuses the same way
 * (`census_block`), and the two producers must not disagree about what a claim is.
 *
 * A census must never be the reason a nightly backup does not exist, so every failure
 * here is a returned reason, never a thrown one.
 */
export function buildCensusBracket(opts: {
  tables: readonly string[];
  before: readonly RawCensusRow[] | null;
  after: readonly RawCensusRow[] | null;
  beforeError?: string | null;
  afterError?: string | null;
}): CensusBracket {
  const empty = (error: string): CensusBracket => ({ lines: [], tables: [], error });

  if (opts.beforeError) return empty(`no pre-dump census could be taken (${sidecarValue(opts.beforeError, 160)})`);
  if (opts.afterError) return empty(`no post-dump census could be taken, so the bracket is incomplete (${sidecarValue(opts.afterError, 160)})`);

  const before = samplesByTable(opts.before);
  const after = samplesByTable(opts.after);
  if (!before.size) return empty("no pre-dump census could be taken");
  if (!after.size) return empty("no post-dump census could be taken, so the bracket is incomplete");

  const uncovered = opts.tables.filter((t) => !before.has(t) || !after.has(t));
  if (uncovered.length) return empty(`census incomplete for ${uncovered.join(", ")}, so the bracket was dropped`);

  const lines: string[] = [];
  for (const edge of ["before", "after"] as const) {
    const samples = edge === "before" ? before : after;
    for (const table of opts.tables) {
      const [rows, minId, maxId, idSum] = samples.get(table)!;
      lines.push(`census_${edge}.${table}=${rows}|${minId}|${maxId}|${idSum}`);
    }
  }
  return { lines, tables: [...opts.tables], error: null };
}

export type BackupMetaFields = {
  /** Basename of the published artifact, as the operator will find it. */
  artifact: string;
  createdUtc: string;
  sourceDatabase?: string | null;
  serverVersion?: string | null;
  /** "pg_dump" or "fallback" — the fallback is DATA ONLY, and says so here. */
  exporter: string;
  schemaComplete: boolean;
  createTables?: number | null;
  /** Size of the published artifact, which `auditSidecar` compares with the file. */
  bytes: number;
  encrypted: "yes" | "no";
  sha256Artifact: string;
  bracket: CensusBracket;
};

/**
 * The sidecar text.
 *
 * Keys are the ones `scripts/ops-backup-inventory.mjs` allowlists and
 * `scripts/ops-preflight.mjs` audits; a new key would show up as a redacted field in
 * every inventory row, so a value this job does not have is omitted rather than
 * invented. Two omissions are deliberate: the scheduler cannot name its own container
 * (`HOSTNAME` inside Docker is a container id, and a record that carries an id where the
 * NAS script writes a name is a record that misleads), and it knows no `create_tables`
 * count, because obtaining one means re-reading a gigabyte dump off the array the backup
 * just wrote.
 */
export function buildBackupMeta(fields: BackupMetaFields): string {
  const lines: string[] = [];
  const put = (key: string, value: unknown, maxLen?: number) => {
    if (value === null || value === undefined || value === "") return;
    lines.push(`${key}=${sidecarValue(value, maxLen)}`);
  };
  put("artifact", fields.artifact, 240);
  put("created_utc", fields.createdUtc, 40);
  put("source_database", fields.sourceDatabase, 63);
  put("server_version", fields.serverVersion);
  put("exporter", fields.exporter, 40);
  lines.push(`schema_complete=${fields.schemaComplete ? "true" : "false"}`);
  put("create_tables", fields.createTables);
  put("bytes", fields.bytes, 20);
  lines.push(`encrypted=${fields.encrypted === "yes" ? "yes" : "no"}`);
  put("sha256_artifact", fields.sha256Artifact, 64);
  if (fields.bracket.lines.length) {
    lines.push(...fields.bracket.lines);
    // Sorted, because that is what `synology-nas-backup.sh` writes (`sort -u`), and two
    // producers of one record should produce one record: an operator diffing sidecars
    // across the NAS job and the scheduler should see the census move, not reorder.
    put("census_tables", [...fields.bracket.tables].sort().join(" "));
  }
  if (fields.bracket.error) put("census_error", fields.bracket.error, 240);
  return lines.join("\n") + "\n";
}

/** Where a job's evidence lives, relative to the artifact it describes. */
export function backupMetaPath(artifactPath: string): string {
  return `${artifactPath}.meta`;
}
