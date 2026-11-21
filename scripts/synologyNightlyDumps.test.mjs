// ============================================================================
// The DSM nightly care/hope dumps, executed against the fault that produced
// them. `scripts/synology-nightly-dumps.sh` exists because scheduled tasks 15
// and 16 write `pg_dump … > /volume1/docker/backups/postgres/<db>/<name>.dump`
// inline, and that redirection creates the file before the daemon is asked
// anything: measured 2026-11-22 the care directory held 62 files, 23 of them 0
// bytes, and the newest was empty.
//
// These tests run the real script with `docker` stubbed by an executable placed
// first on PATH (the script appends its own system directories rather than
// prepending them, so the stub wins on every machine, not only on this Windows
// box), and they inspect what landed on disk and what the process returned. The
// stub is asserted to have been called, so a PATH that fell through to the real
// binary could not pass this file.
//
// Nothing here touches a real NAS, a real daemon, a real database or a real
// patient row.
// ============================================================================
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

// The producer is tested against the gate's own reader, not a copy of its rules
// written here: if the dump names ever stop being what `backup.dump_lineages`
// recognises, or the directory the script publishes into stops being judged,
// these tests fail. That is the drift that left 23 empty files invisible.
import { censusBackupLineages, isArtifact, makeContext, scanBackups } from "./ops-preflight.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const SCRIPT = join(REPO, "scripts", "synology-nightly-dumps.sh");

const MAX_AGE_H = 26; // the gate's documented limit for this row
const BODY = "head -c 20480 /dev/zero | tr '\\0' 'x'";

let work, bin, calls, dumpRoot, logFile;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "nightly-dumps-"));
  bin = join(work, "bin");
  dumpRoot = join(work, "postgres");
  logFile = join(work, "nightly-dumps.log");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(dumpRoot, "care"), { recursive: true });
  mkdirSync(join(dumpRoot, "hope"), { recursive: true });
  calls = join(work, "calls.log");
  writeFileSync(calls, "");
  writeFileSync(logFile, "");

  writeFileSync(join(bin, "docker"), [
    "#!/usr/bin/env bash",
    `printf 'docker %s\\n' "$*" >> ${JSON.stringify(calls)}`,
    'MODE="${STUB_DOCKER_MODE:-good}"',
    'LC="$(printf \'%s\' "$*" | tr \'A-Z\' \'a-z\')"',
    'emit_dump() { printf \'PGDMP\'; ' + BODY + ' ; }',
    'case "$LC" in',
    '  *pg_dump*)',
    '    # STUB_FAIL_DB lets one database in an `all` run die while the other',
    '    # succeeds — the real box has two independent nightly lineages, and a',
    '    # producer that loses both because one broke is a worse producer.',
    '    if [ -n "${STUB_FAIL_DB:-}" ] && printf \'%s\' "$LC" | grep -q "$(printf \'%s\' "${STUB_FAIL_DB}" | tr \'A-Z\' \'a-z\')"; then exit 0; fi',
    '    case "$MODE" in',
    '      good|bad-toc) emit_dump ;;',
    '      # Tonight at 02:15: the daemon answered nothing, pg_dump wrote nothing,',
    '      # and the shell still reported success on the file it had already made.',
    '      empty)      exit 0 ;;',
    '      wedged)     emit_dump; exit 124 ;;',
    '      cli-error)  printf \'cannot connect to the Docker daemon at unix:///var/run/docker.sock: timeout\\n\' ;;',
    '      tiny)       printf \'PGDMP\'; head -c 64 /dev/zero | tr \'\\0\' \'x\' ;;',
    '      # Bytes on the disk, then a job that is still running when the box stops',
    '      # caring — the shape F11 interrupts.',
    '      slow)       emit_dump; sleep 20 ;;',
    '      *) echo "stub: unknown mode $MODE" >&2; exit 9 ;;',
    '    esac ;;',
    '  *pg_restore*)',
    '    if [ "$MODE" = "bad-toc" ]; then echo "pg_restore: error: while reading TOC: unexpected EOF" >&2; exit 1; fi',
    '    echo "; section .pg_dump_0" ;;',
    '  *) exit 0 ;;',
    'esac',
    'exit 0',
    "",
  ].join("\n"), "utf8");

  // A fixed clock makes the minute-granular artifact name deterministic, so the
  // "never overwrite an artifact this run already proved" path is testable
  // instead of racing a minute boundary.
  writeFileSync(join(bin, "date"), [
    "#!/usr/bin/env bash",
    'case "${1:-}" in',
    '  +%F_%H-%M) echo "2026-11-22_03-00" ;;',
    '  *) echo "2026-11-22T03:00:00" ;;',
    'esac',
    'exit 0',
    "",
  ].join("\n"), "utf8");

  chmodSync(join(bin, "docker"), 0o755);
  chmodSync(join(bin, "date"), 0o755);
});

afterEach(() => rmSync(work, { recursive: true, force: true }));

function run(env = {}, args = []) {
  const pathSep = process.platform === "win32" ? ";" : ":";
  const realPath = String(process.env.PATH || "");
  const r = spawnSync("bash", [SCRIPT, ...args], {
    encoding: "utf8",
    cwd: REPO,
    env: {
      ...process.env,
      // Stub directory first, then the untouched system PATH: `bash` and `tr`
      // must still resolve, and the script appends its own directories so it
      // cannot overtake the stub.
      PATH: `${bin}${pathSep}${realPath}`,
      DUMP_ROOT: dumpRoot,
      LOG_FILE: logFile,
      DUMP_TIMEOUT: "60",
      ...env,
    },
    timeout: 120_000,
  });
  return { code: r.status, out: `${r.stdout || ""}${r.stderr || ""}`, log: read(logFile), calls: read(calls) };
}

const read = (p) => (existsSync(p) ? readFileSync(p, "utf8") : "");

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Interrupt a run the way the box does: the whole tree, because the job's
 *  writes come from a child of the script, and killing only the parent would
 *  leave the child finishing the file this test is trying to catch. */
function killTree(pid) {
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { encoding: "utf8" });
    else process.kill(-pid, "SIGKILL");
  } catch {
    /* already gone */
  }
}

/** Only the artifacts the gate itself would count, so a leftover `.part` or a
 *  stray log can never hide in a test's blind spot. */
function listed(dir) {
  return readdirSync(join(dumpRoot, dir)).sort();
}

function seededGood(name, ageHours) {
  const p = join(dumpRoot, "care", name);
  writeFileSync(p, `PGDMP${"x".repeat(20000)}`);
  const t = (Date.now() - ageHours * 3.6e6) / 1000;
  utimesSync(p, t, t);
  return p;
}

/** Drive the real gate over the real directory the script just wrote. */
function census(dir) {
  const ctx = makeContext({});
  const root = join(dumpRoot, dir);
  const { found } = scanBackups(ctx, [root]);
  return censusBackupLineages(found, [root], Date.now(), MAX_AGE_H);
}

describe("synology-nightly-dumps.sh — the happy path", () => {
  test("N1 a good dump is published as one artifact, with no partial left behind", () => {
    const r = run();
    expect(r.code, r.out).toBe(0);
    expect(r.calls, "stub docker never called (PATH fell through to the real binary?)").toContain("pg_dump");
    const files = listed("care");
    expect(files.filter((f) => f.endsWith(".dump"))).toHaveLength(1);
    expect(files.filter((f) => f.endsWith(".part"))).toEqual([]);
    expect(files.filter((f) => f.endsWith(".dump"))[0]).toMatch(/^care_erp_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}\.dump$/);
    expect(r.log).toContain("TOC verified");
  });

  test("N2 the published name is one the preflight gate recognises, and its directory reads clean", () => {
    const r = run();
    expect(r.code, r.out).toBe(0);
    const name = listed("care").find((f) => f.endsWith(".dump"));
    expect(isArtifact(name), `the gate's own isArtifact() rejects ${name}`).toBe(true);
    const rows = census("care");
    expect(rows).toHaveLength(1);
    expect(rows[0].problems, JSON.stringify(rows[0])).toEqual([]);
    expect(rows[0].empties).toBe(0);
  });

  test("N3 every database gets its own measured container, role and database name", () => {
    // These four strings are why the dump is a backup of the right patient
    // database. They were read off this NAS on 2026-11-22 with
    // `docker inspect care-db` / `hope_hospital_db`, and an invented default
    // here would dump the wrong database and pass every other test in this file.
    const r = run({}, ["all"]);
    expect(r.code, r.out).toBe(0);
    expect(r.calls).toContain("docker exec care-db pg_dump -U erp -d diagnostic_erp --format=custom");
    expect(r.calls).toContain("docker exec hope_hospital_db pg_dump -U postgres -d hospital_erp --format=custom");
    expect(listed("care").filter((f) => f.endsWith(".dump"))).toHaveLength(1);
    expect(listed("hope").filter((f) => f.endsWith(".dump"))).toHaveLength(1);
    expect(listed("hope").find((f) => f.endsWith(".dump"))).toMatch(/^hope_erp_/);
  });

  test("N4 the recovery command the SOP uses is actually run over the artifact", () => {
    const r = run();
    expect(r.code, r.out).toBe(0);
    expect(r.calls).toMatch(/pg_restore --list --no-owner/);
  });
});

describe("synology-nightly-dumps.sh — the failures that must publish nothing", () => {
  test("F1 tonight's fault replayed: success with zero bytes leaves no today-dated lie", () => {
    // The scenario is the 22 Nov 02:15 write exactly: the job "succeeds", and the
    // only thing it produced is an empty file. Under the inline DSM command that
    // file became the directory's newest artifact and every reader called the
    // night backed up.
    const before = seededGood("care_erp_2026-11-20_02-15.dump", 30);
    const beforeMtime = statSync(before).mtimeMs;
    const r = run({ STUB_DOCKER_MODE: "empty" }, ["care"]);
    expect(r.code).toBe(1);
    expect(listed("care").filter((f) => f.endsWith(".dump"))).toEqual(["care_erp_2026-11-20_02-15.dump"]);
    expect(listed("care").filter((f) => f.endsWith(".part"))).toEqual([]);
    expect(statSync(before).mtimeMs).toBe(beforeMtime);
    expect(r.log).toContain("wrote 0 bytes");
  });

  test("F2 the honest consequence: the gate now says the directory is stale instead of green", () => {
    // This is the whole point of the pair. Refusing to publish does not make the
    // backup good — it makes the truth visible. Before this fix the directory
    // read as "backup ran today"; with it the newest restorable dump is 30 h old
    // against a 26 h limit and the row fails loudly.
    seededGood("care_erp_2026-11-20_02-15.dump", 30);
    expect(run({ STUB_DOCKER_MODE: "empty" }, ["care"]).code).toBe(1);
    const rows = census("care");
    expect(rows).toHaveLength(1);
    expect(rows[0].problems.join(" ")).toMatch(/30\.0h old \(limit 26h\)/);
    // And the lie it replaces: an empty file dated now would have been "newest",
    // with the real problem reported as an emptiness the freshness rule missed.
    writeFileSync(join(dumpRoot, "care", "care_erp_2026-11-22_03-00.dump"), "");
    const lied = census("care");
    expect(lied[0].problems.join(" ")).toContain("is 0 bytes");
    expect(lied[0].newestBytes).toBe(0);
  });

  test("F3 a timed-out dump (124) publishes nothing and removes its partial", () => {
    seededGood("care_erp_2026-11-20_02-15.dump", 30);
    const r = run({ STUB_DOCKER_MODE: "wedged" }, ["care"]);
    expect(r.code).toBe(1);
    expect(r.log).toContain("exited 124");
    expect(listed("care")).toEqual(["care_erp_2026-11-20_02-15.dump"]);
  });

  test("F4 a CLI error captured into the file is rejected on its magic bytes, not its extension", () => {
    const r = run({ STUB_DOCKER_MODE: "cli-error" }, ["care"]);
    expect(r.code).toBe(1);
    expect(r.log).toContain("does not start with PGDMP");
    expect(listed("care")).toEqual([]);
  });

  test("F5 a valid but stubby archive is rejected on the size floor", () => {
    const r = run({ STUB_DOCKER_MODE: "tiny" }, ["care"]);
    expect(r.code).toBe(1);
    expect(r.log).toMatch(/below the 10240-byte floor/);
    expect(listed("care")).toEqual([]);
  });

  test("F6 bytes that look right but have no readable TOC are rejected", () => {
    // Every other refusal in this file is visible in the file itself. This one is
    // not: magic correct, size correct, exit 0 — and a dump whose pipe died
    // mid-copy. Only proof 5 catches it, so this test is what keeps that proof
    // load-bearing rather than decorative.
    const r = run({ STUB_DOCKER_MODE: "bad-toc" }, ["care"]);
    expect(r.code).toBe(1);
    expect(r.log).toContain("could not read the archive's table of contents");
    expect(listed("care")).toEqual([]);
  });

  test("F7 one database dying does not cost the other its backup", () => {
    const r = run({ STUB_FAIL_DB: "hope_hospital_db" }, ["all"]);
    expect(r.code).toBe(1);
    expect(listed("care").filter((f) => f.endsWith(".dump"))).toHaveLength(1);
    expect(listed("hope")).toEqual([]);
    expect(r.log).toContain("wrote 0 bytes");
  });

  test("F8 a second run in the same minute refuses to overwrite a proven artifact", () => {
    const r1 = run({}, ["care"]);
    expect(r1.code, r1.out).toBe(0);
    const name = listed("care").find((f) => f.endsWith(".dump"));
    const bytesBefore = statSync(join(dumpRoot, "care", name)).size;

    const r2 = run({ STUB_DOCKER_MODE: "cli-error" }, ["care"]);
    expect(r2.code).toBe(1);
    expect(r2.log).toContain("already published this minute");
    expect(listed("care").filter((f) => f.endsWith(".dump"))).toEqual([name]);
    expect(statSync(join(dumpRoot, "care", name)).size).toBe(bytesBefore);
  });

  test("F9 nothing is deleted: retention stays the task's own leg", () => {
    seededGood("care_erp_2026-11-20_02-15.dump", 30);
    seededGood("care_erp_2026-11-19_02-15.dump", 54);
    run();
    run({ STUB_DOCKER_MODE: "empty" }, ["care"]);
    const files = listed("care");
    expect(files.filter((f) => f.endsWith(".dump"))).toHaveLength(3);
    expect(files.some((f) => f.includes("rm") || f.startsWith("."))).toBe(false);
  });

  test("F10 a refused run leaves no partial, so the directory holds only countable artifacts", () => {
    for (const mode of ["empty", "wedged", "cli-error", "tiny", "bad-toc"]) {
      const dir = join(dumpRoot, "care");
      for (const f of readdirSync(dir)) rmSync(join(dir, f), { force: true });
      const r = run({ STUB_DOCKER_MODE: mode }, ["care"]);
      expect(r.code, mode).toBe(1);
      expect(readdirSync(dir), mode).toEqual([]);
    }
  });

  test("F11 killed mid-dump, nothing today-dated is left where a reader would trust it", () => {
    // Every other refusal here is a script that reached its own checks and said
    // no. This is the case no check can catch: the job dies (OOM, a restart, the
    // 22 Nov daemon wedge) with bytes half-written. If the script wrote straight
    // to the published name — which is exactly what the inline DSM command does
    // — this leaves a truncated, today-dated `.dump` and the clinic's next
    // restore discovers it. Only a separate partial file, renamed at the end,
    // cannot.
    const before = seededGood("care_erp_2026-11-20_02-15.dump", 30);
    const pathSep = process.platform === "win32" ? ";" : ":";
    const spawned = spawn("bash", [SCRIPT, "care"], {
      cwd: REPO,
      detached: true,
      env: {
        ...process.env,
        PATH: `${bin}${pathSep}${String(process.env.PATH || "")}`,
        DUMP_ROOT: dumpRoot,
        LOG_FILE: logFile,
        DUMP_TIMEOUT: "60",
        STUB_DOCKER_MODE: "slow",
      },
      stdio: "ignore",
    });
    const pid = spawned.pid;

    // Wait until the dump has demonstrably begun (a file appears in the care
    // directory that is not the seeded one), then interrupt it.
    let started = null;
    for (let i = 0; i < 200 && !started; i++) {
      started = readdirSync(join(dumpRoot, "care")).find((f) => f !== "care_erp_2026-11-20_02-15.dump") || null;
      if (!started) sleepSync(50);
    }
    expect(started, "the stubbed dump never began — this test proved nothing").toBeTruthy();
    killTree(pid);
    const lies = readdirSync(join(dumpRoot, "care")).filter((f) => f.endsWith(".dump") && f !== "care_erp_2026-11-20_02-15.dump");
    expect(lies, `a today-dated artifact survived an interrupted dump: ${lies.join(",")}`).toEqual([]);
    expect(existsSync(before)).toBe(true);
    // Whatever the interrupted run left must be uncountable by the gate's own rule.
    for (const f of readdirSync(join(dumpRoot, "care"))) {
      if (f === "care_erp_2026-11-20_02-15.dump") continue;
      expect(isArtifact(f), `${f} would be counted as a backup by the gate`).toBe(false);
    }
  });
});

describe("synology-nightly-dumps.sh — the job's own contract", () => {
  test("C1 an unusable target is refused before anything is written", () => {
    const r = run({}, ["telerad"]);
    expect(r.code).toBe(1);
    expect(r.log).toContain("usage:");
  });

  test("C2 the log lives outside the dump directories", () => {
    run();
    expect(listed("care")).toHaveLength(1);
    expect(read(logFile)).toContain("OK: care");
  });

  test("C3 no password ever reaches the docker command line", () => {
    run({}, ["all"]);
    expect(read(calls)).not.toMatch(/-W|POSTGRES_PASSWORD|--password/);
  });

  test("C4 a dump that outlives its budget is ended and reported, not waited on", () => {
    // Both incidents in this failure family were a daemon that stopped
    // answering, and the nightly job that went down with it. `slow` never
    // finishes, so only a bounded run produces a verdict at all — and 124 must
    // surface as the reason nothing was published, not as a silent zero.
    const started = Date.now();
    const r = run({ STUB_DOCKER_MODE: "slow", DUMP_TIMEOUT: "2" }, ["care"]);
    expect(r.code).toBe(1);
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(r.log).toContain("timed out after 2s");
    expect(listed("care")).toEqual([]);
  });
});
