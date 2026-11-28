// ============================================================================
// Task 6 — `deploy.sh` executed for real, in isolation, with a mutation battery.
//
// This is the routine deployment path for a live clinic, and until now the only
// assertions around it read its *text*. A shell script can read perfectly and
// still `docker compose down` the database, or print "SCHEMA VERIFICATION
// FAILED" and exit 0. So every scenario here runs the actual `bash deploy.sh`
// against stub executables for `git`, `docker` and `curl` (committed next door in
// `scripts/deployScriptStubs/`), which log every argv they are handed and answer
// from a canned state directory. Each scenario then asserts on the SEQUENCE the
// script chose — which gate fired, in what order, and what was therefore never
// run. Nothing here touches Docker, Git, the NAS or a patient row.
//
// A green scenario only proves the script satisfies the words written here. So
// this file also runs a mutation battery: each mutant is one deliberate break to
// one named protection, applied byte-for-byte to an in-memory copy of the script
// (the original is never written to), and must be CAUGHT by at least one named
// scenario. A survivor means that protection's assertion is decorative.
//
// Two properties the harness owns outright:
//   * The script's lock is a machine-global path (`/tmp/care-deploy.lock`), and
//     scenario F4 deliberately leaves it behind to prove the gate works. Bash,
//     not Node, clears it before each scenario, because on Windows MSYS `/tmp`
//     is not `os.tmpdir()` and the two would be clearing different directories.
//     Run this file serially (`--no-file-parallelism`, which is what CI does);
//     two concurrent copies would decide each other's F4.
//   * Every scenario asserts `docker compose version` appears in the call log.
//     Without that, a PATH that silently fell through to the real binaries would
//     keep most assertions green while testing nothing at all — which is exactly
//     why `deploy.sh` appends its PATH instead of prepending it.
//
// Measured on this box with `--no-file-parallelism`: the whole file took 435 s (run 2026-11-22
// 04:50 IST) and 476 s (05:14 IST) — 57 scenarios, the slowest one 12.7 s, and the 60-mutant
// battery in 301 s and 327 s. Run it with:
//   pnpm vitest run scripts/deployScript.test.mjs --no-file-parallelism
// On Windows that command dies inside pnpm's own dependency check (EPERM while
// renaming esbuild) without running a single test, so measure with the binary:
//   node node_modules/vitest/vitest.mjs run scripts/deployScript.test.mjs --no-file-parallelism
// Two runs of this file must not overlap: the script's lock path is machine-global.
// ============================================================================
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const DEPLOY = join(REPO, "deploy.sh");
// The prune the finished deploy hands its layers to. Scenarios seed the REAL
// file into their own sandbox checkout rather than a paraphrase of it, so what
// gets executed under the stubs is what ships to the NAS.
const PRUNE_REL = "scripts/nas-prune-dangling.sh";
const PRUNE_BODY = readFileSync(join(REPO, PRUNE_REL), "utf8");
const STUB_SRC = join(HERE, "deployScriptStubs");
const STUB_NAMES = ["git", "docker", "curl"];
const SEP = process.platform === "win32" ? ";" : ":";

// Measured here on 2026-11-23 (tmp/behav-run-2311h.log, 81 tests, 1,142 s for
// the file): a scenario runs 0.8–8.2 s, and the one outlier is V1 at 25.0 s,
// which injects a delay and then waits for the downtime figure to land. Both
// caps sit far above that so a loaded CI box cannot turn a green script into a
// timeout.
const SCENARIO_TIMEOUT_MS = 90_000;
// The battery's own clock, and the old 600 s cap became precisely the failure a
// cap is supposed to prevent. Measured 2026-11-23: 85 mutants took 780.6 s on
// this box, so tmp/mutant-battery-116.log reported "Test timed out in 600000ms"
// at line 2060 of a run whose own ledger had just printed every mutant killed —
// the loop's spawns are synchronous, so the timeout could only be recorded after
// the work finished, which is how a green suite came to look red.
//
// Cost per mutant is not one number, and that is what decides the headroom: the
// same 85 mutants were killed in 696 s, 779 s and 786 s
// (tmp/behav-run-2311f.log, tmp/behav-run-2311h.log, tmp/mutant-battery-116b.log)
// ≈ 8-9 s each — and tmp/behav-run-2311g.log at 735 s is left out of that range
// only because it ended red on a surviving mutant, not because it was cheaper.
// Against 116 s for 60 mutants on CI's Linux runner (tmp/job-1420-tests.log)
// ≈ 2 s each. So 20 min is ~1.5x the slowest healthy run on the box that can
// make it fire, leaves room for about 45 more mutants at this box's rate, and is
// nowhere near reachable on CI inside the 35-minute Vitest step cap (ci.yml:216)
// that the whole suite shares.
// Real hangs are caught a long way below this: every child deploy.sh process is
// killed at SCENARIO_KILL_MS, which is the leg that fires when a sleep is left
// unpinned, because execFileSync blocks the thread and a per-test timer cannot.
const BATTERY_TIMEOUT_MS = 1_200_000;
// Every wait inside deploy.sh is pinned to ~zero below, and this ceiling is what
// makes that pin enforceable rather than a convention. execFileSync is synchronous,
// so a wait someone forgets to pin does not fail its test — it blocks the worker
// thread, the per-test timeout cannot fire, the CI log goes silent, and only the
// 22-minute step cap notices. That is precisely how this file cost a deploy: the
// readiness gate was added with a 300 s window and this harness knew only the
// older knob, so 31 scenarios finished and the 32nd never did. Killing the child
// turns that outage into a named, one-line failure.
const SCENARIO_KILL_MS = 60_000;

// Whether coreutils `timeout` is on this box. `deploy.sh` degrades to an
// unbounded daemon probe without it (and warns in the output when it does), so
// the "the engine never answered" scenario can only assert the timeout's OWN
// words where timeout exists. Everywhere else it still asserts the refusal and
// the fact that nothing was built — just not the reason, which that box cannot
// produce. Measured present here (GNU timeout 8.32) and on ubuntu-latest CI.
const HAS_TIMEOUT = (() => {
  try {
    execFileSync("bash", ["-c", "command -v timeout"], { stdio: ["ignore", "pipe", "pipe"] });
    return true;
  } catch { return false; }
})();

const PRE_SHA = "1111111111111111111111111111111111111111";
const POST_SHA = "2222222222222222222222222222222222222222";

// The live .env's shape, with synthetic values only: HOST_PORT is what the
// health probes read, GIT_COMMIT is the build argument deploy.sh stamps, and the
// password/secret lines stand in for the clinic's real ones. They are here for
// exactly one reason — to be proved byte-for-byte unchanged by the stamp.
const DEFAULT_DOTENV = [
  "HOST_PORT=8888",
  "TZ=Asia/Kolkata",
  "DB_USER=clinic",
  "DB_PASSWORD=synthetic-not-a-real-secret",
  "JWT_SECRET=synthetic-not-a-real-secret",
  `GIT_COMMIT=${PRE_SHA}`,
  "GIT_BRANCH=main",
  "BUILD_DATE=2026-01-01T00:00:00Z",
  "",
].join("\n");

let ROOT;
let BIN;

beforeAll(() => {
  ROOT = mkdtempSync(join(tmpdir(), "care-deploy-harness-"));
  BIN = join(ROOT, "bin");
  mkdirSync(BIN, { recursive: true });
  // The stubs are bash, so they must be LF on disk even if this checkout is
  // Windows-CRLF; `readFileSync` + normalize is why they can be committed as
  // plain data files instead of embedded in JS template literals.
  for (const name of STUB_NAMES) {
    const src = join(STUB_SRC, name);
    const body = readFileSync(src, "utf8").replace(/\r\n/g, "\n");
    const file = join(BIN, name);
    writeFileSync(file, body);
    // chmod is a no-op on Windows; the stubs are invoked as `bash <path>` by
    // deploy.sh's own callers only through PATH, so on Linux this bit matters.
    chmodSync(file, 0o755);
  }
});

afterAll(() => {
  if (ROOT) rmSync(ROOT, { recursive: true, force: true });
  execFileSync("bash", ["-c", "rm -rf /tmp/care-deploy.lock"]);
});

/** The exact shape `care-db-patch-v2 --check` prints (CHECK_ lines in docker/db-patch-entrypoint.sh). */
function checkOut({ pending = 0, changed = 0, applied = 246, ledger = "present",
  schema = "no", destructive = "no", names = [] }) {
  return [
    "CHECK_DATABASE diagnostic_erp@db:5432",
    "CHECK_TARGET diagnostic_erp",
    "CHECK_IDENTITY care-erp (production) — matches",
    `CHECK_LEDGER ${ledger}`,
    `CHECK_VERDICT current=${applied} applied-unledgered=0 pending=${pending} changed=${changed}`,
    ...names.map((n) => `CHECK_PENDING ${n}`),
    `CHECK_SCHEMA_CHANGING ${schema}`,
    `CHECK_DESTRUCTIVE ${destructive}`,
    ...(destructive === "yes"
      ? ["CHECK_DESTRUCTIVE_EVIDENCE 0012_x.sql:14 DROP TABLE public.old_reports",
         "CHECK_DESTRUCTIVE_EVIDENCE 0012_x.sql:15 DELETE FROM patient_reports"]
      : []),
  ].join("\n") + "\n";
}

// Fragments of what the script actually passes to the docker stub, as logged
// verbatim (`docker compose -p care-erp-github run …`).
const MIG = "run --rm --no-deps db-patch-v2";
const VERIFY = "run --rm --no-deps schema-verify";
const UP = "up -d --no-deps api web";
const BUILD = "build api web schema-verify";
const CHECK = "run --rm -T --no-deps db-patch-v2 --check";
const PIN = "tag care-erp-github-api:latest care-erp-github-api:rollback-";
// The CARE→HOPE callback link: the attach, and the name-resolution probe that is
// the only evidence the attach achieved anything.
const CONNECT = "network connect hope_erp_network care-api";
const PROBE = "exec care-api node -e fetch('http://hope_hospital_app:5000";

// The calm array, written in the shape /proc/diskstats really has: THREE name
// fields first (major, minor, name), so the queue depth — "I/Os currently in
// progress" — is field 12, not field 9 or 10. I have got that arithmetic wrong
// before and printed sectors-written as a queue, so the fixture makes every
// wrong field visible: dm-0 (the LVM layer above the array) and sdb/sdc (the
// member disks below it) deliberately carry bigger numbers than md2's 5, so an
// arm that read the wrong LINE or the wrong COLUMN stops a calm deploy and the
// scenario says so. md2 is the array /volume1 — and therefore the daemon's
// data-root — actually sits on.
const CALM_DISKSTATS = [
  "253   0 dm-0 1 1 1 1 1 1 1 1 777 1 1",
  "  8  16 sdb 1 1 1 1 1 1 1 1 999 1 1",
  "  8  32 sdc 1 1 1 1 1 1 1 1 999 1 1",
  "  9   0 md0 1 1 1 1 1 1 1 1 1 1 1",
  "  9   1 md1 1 1 1 1 1 1 1 1 1 1 1",
  "  9 122 md2 1 1 1 1 1 1 1 1 5 1 1",
  "",
].join("\n");

// ── The real /proc bodies, copied off the clinic NAS (AbinashNAS) on ─────────
// 2026-11-23 08:44-08:49 IST while the ERP was serving the morning — see
// tmp/proc-shape-nas.txt. They exist so that WHICH FILE a reading comes out of
// is under test. `/proc/stat` carries `procs_blocked`; `/proc/vmstat` does not,
// and this was not known before it was measured: the first version of the D-state
// arm read vmstat, so on the only box the gate exists for it would have expanded
// to empty, been reported as "unreadable", and refused nothing forever — while
// every scenario here stayed green, because a per-FILE seam let the test hand the
// script a vmstat that did contain the line. With a per-DIRECTORY seam the script
// picks the file itself, both real bodies are present, and reading the wrong one
// is mutant DA7.
const REAL_STAT = (blocked) => [
  "cpu  59686999 887574 25887839 267994061 61833600 0 3012835 0 0 0",
  "cpu0 15907280 236650 7073748 62751571 18579628 0 296582 0 0 0",
  "cpu1 13639771 183895 5945314 74568404 9068124 0 1282862 0 0 0",
  "intr 15751260348 158 0 0 520 77400 0 19618257 0 0 0 0 0 0 0 0 0",
  "ctxt 23945550928",
  "btime 1794340316",
  "processes 53430576",
  "procs_running 2",
  `procs_blocked ${blocked}`,
  "softirq 10880427041 3 2542213154 712265567 5591476 751970255 0",
  "",
].join("\n");

// The first 30 lines of the box's real /proc/vmstat, verbatim, which is the
// point: no `procs_blocked` in it. Truncated to the captured head, not edited.
const REAL_VMSTAT = [
  "nr_free_pages 69607",
  "nr_alloc_batch 1083",
  "nr_inactive_anon 520961",
  "nr_active_anon 331630",
  "nr_inactive_file 1061724",
  "nr_active_file 1216135",
  "nr_unevictable 450",
  "nr_mlock 450",
  "nr_anon_pages 685273",
  "nr_mapped 547231",
  "nr_file_pages 2510301",
  "nr_dirty 1863",
  "nr_writeback 201",
  "nr_slab_reclaimable 149912",
  "nr_slab_unreclaimable 69955",
  "nr_page_table_pages 23568",
  "nr_kernel_stack 1988",
  "nr_overhead 0",
  "nr_unstable 0",
  "nr_bounce 0",
  "nr_vmscan_write 32871890",
  "nr_vmscan_immediate_reclaim 1888519",
  "nr_writeback_temp 0",
  "nr_isolated_anon 0",
  "nr_isolated_file 0",
  "nr_shmem 99917",
  "nr_dirtied 976068401",
  "nr_written 943818605",
  "nr_pages_scanned 0",
  "workingset_refault 228291935",
  "",
].join("\n");


/**
 * Run one scenario against `script` and return what happened. `state` files seed
 * the stubs' world, `args` are the script's argv, `env` extra environment,
 * `lock` pre-holds the deploy lock, and `expect` describes what must and must
 * not have happened.
 */
function evaluate(script, name, opts, subdir) {
  const { state = {}, args = [], env = {}, expect = {} } = opts;
  const dir = join(ROOT, subdir || "", name);
  rmSync(dir, { recursive: true, force: true });
  const checkout = join(dir, "checkout");
  const logs = join(dir, "logs");
  const st = join(dir, "state");
  mkdirSync(checkout, { recursive: true });
  mkdirSync(logs, { recursive: true });
  mkdirSync(st, { recursive: true });
  // `.env` is the clinic's secrets plus a handful of plain settings. Scenarios
  // that care about its content pass `dotenv`; the default is the shape the box
  // actually has (port first, the identity keys at the end).
  const seededEnv = opts.dotenv === undefined ? DEFAULT_DOTENV : opts.dotenv;
  const envPath = join(checkout, ".env");
  writeFileSync(envPath, seededEnv);
  // A scenario that needs compose files in the checkout — the static-addressing
  // gate reads them to learn whether an address is pinned — puts them here.
  // A name may carry a directory (the post-deploy prune lives in `scripts/`), so
  // the directory is made first; without it the write throws ENOENT and the
  // scenario would silently test the "script missing" arm instead.
  for (const [name, body] of Object.entries(opts.checkoutFiles || {})) {
    const target = join(checkout, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
    chmodSync(target, 0o755);
  }

  const files = {
    head: PRE_SHA,
    "head-after": POST_SHA,
    subject: "feat: something the clinic asked for",
    "post-sh": POST_SHA.slice(0, 12),
    "check.rc": "0",
    "check.out": checkOut({}),
    ...state,
  };
  for (const [k, v] of Object.entries(files)) writeFileSync(join(st, k), v);

  const calls = join(dir, "calls.log");
  writeFileSync(calls, "");
  // `selfCopy` puts a writable COPY of the script in this scenario's own sandbox
  // and lets the git stub's `merge` rewrite it, which is the only way to
  // simulate the fast-forward replacing deploy.sh under a running bash. The
  // repository's own file is never written by anything in this harness.
  let scriptPath = script;
  const scenarioEnv = { ...env };
  if (opts.selfCopy) {
    scriptPath = join(dir, "deploy.sh");
    writeFileSync(scriptPath, readFileSync(script, "utf8"));
    chmodSync(scriptPath, 0o755);
    scenarioEnv.STUB_SELF_MODIFY = scriptPath;
    if (opts.selfModifyLimit !== undefined) scenarioEnv.STUB_SELF_MODIFY_LIMIT = String(opts.selfModifyLimit);
  }
  // A scenario that needs a low-memory box passes `memAvailableMB`. The gate
  // reads MemAvailable through a path seam (DEPLOY_MEMINFO_PATH) rather than a
  // hard-coded /proc/meminfo precisely because MSYS here has no such file, so
  // this is the only way to drive that arm at all — and it is why the arm is
  // testable on Linux CI too, where the real file exists and says something
  // else entirely.
  if (opts.memAvailableMB !== undefined) {
    const meminfo = join(st, "meminfo");
    writeFileSync(meminfo, `MemTotal: 32433152 kB\nMemAvailable: ${opts.memAvailableMB * 1024} kB\n`);
    scenarioEnv.DEPLOY_MEMINFO_PATH = meminfo;
  }
  // The array arms. Same seam argument as DEPLOY_MEMINFO_PATH, but sharper: a
  // Linux CI runner HAS /proc/diskstats, /proc/loadavg and /proc/stat, and what
  // they say there is a fact about the runner and not about this clinic. So every
  // scenario is handed a CALM box by default — queue 5, load1 3.10, procs_blocked
  // 0, each inside what was measured on the clinic NAS during clinic hours on
  // 23 Nov with the gate's own awk (tmp/band-2311.log: queue 1-151, load1
  // 2.92-4.01, D-state 0-3, `/erp/` 200 in 0.312-0.430 ms in every sample but
  // the first, which took 86 ms; tmp/queueband-2311.csv at 09:58:49-10:00:45
  // IST: queue 1-9, load1 3.87-4.85, D-state 0-2, `/erp/` 200 in
  // 0.274-0.391 ms) — and an array-pressure scenario
  // replaces the one reading it cares about. Without this the suite's verdict
  // would depend on how loaded the runner happened to be, which is how a good
  // gate earns a reputation for lying.
  //
  // The seam is the DIRECTORY, and the directory holds both real proc bodies,
  // because "which file did you read that from" has to be the script's problem
  // and not the test's. See REAL_STAT / REAL_VMSTAT above: the first draft of
  // this arm read vmstat and every scenario still passed.
  const array = opts.array || {};
  const absent = array.absent === true;
  const procDir = join(dir, "proc");
  mkdirSync(procDir, { recursive: true });
  // Field 12 of the md2 line is the number the queue arm reads, so a scenario's
  // `inflight` lands there and nowhere else. It is a function because a burst
  // scenario writes it twice, and the two writes must be the same shape of file
  // or the second read is a different instrument.
  const diskstatsBody = (v) =>
    `253   0 dm-0 1 1 1 1 1 1 1 1 1 1 1\n  9   1 md0 1 1 1 1 1 1 1 1 1 1 1\n  9 122 md2 1 1 1 1 1 1 1 1 ${v} 1 1\n`;
  writeFileSync(join(procDir, "diskstats"),
    array.inflight === undefined ? CALM_DISKSTATS : diskstatsBody(array.inflight));
  // `after: { seconds, inflight }` is how a scenario makes the two readings
  // DISAGREE, which is the only state the confirmation exists for. Node writes
  // the second body to a file next to the sandbox and a detached bash swaps it
  // into place with `cp`, because paths go through the environment rather than
  // through the command text: this box's temp dir is `C:\Users\…` and a
  // backslashed path inside a quoted bash string is a thing the shell eats.
  // The cp is what makes the swap atomic, so the gate can never observe a
  // half-written diskstats and read the queue as unreadable by accident.
  //
  // `after: { seconds, raw }` writes an arbitrary body instead, and that is how
  // a scenario makes the SECOND reading unreadable rather than merely low: an
  // array the gate could see when it looked, and cannot see when it looks again
  // (W8-d). `raw` is verbatim because unreadability is a property of which lines
  // exist, not of a number in field 12.
  //
  // The wait is keyed to the `docker ps -q` the stub logs, NOT to a wall clock
  // from scenario setup. Measured the hard way first: the first draft slept from
  // setup time, and because the script does its fetch/lock/identity work before
  // it ever reaches daemon_probe, the swap had landed long before the first
  // reading — so the gate saw 1 both times, W8-b silently tested nothing, and
  // W8-c/W8-d failed for reasons that looked like product bugs. `docker ps -q`
  // is the last thing daemon_probe calls before it reads field 12 (deploy.sh's
  // own order), so `seconds` now means "after the gate looked the first time",
  // which is the only clock the confirmation is written against. Bounded at ~30 s
  // so a scenario that never reaches the probe cannot leave a watcher running.
  if (array.after !== undefined) {
    const secs = String(array.after.seconds ?? 1);
    if (!/^[0-9.]+$/.test(secs)) throw new Error(`array.after.seconds must be a number: ${secs}`);
    const pending = join(st, "diskstats-after");
    const dst = join(procDir, "diskstats");
    writeFileSync(pending, array.after.raw ?? diskstatsBody(array.after.inflight));
    spawn("bash", ["-c",
      'n=0; until grep -q "docker ps -q" "$CM_CALLS" 2>/dev/null || [ "$n" -ge 600 ]; do sleep 0.05; n=$((n + 1)); done; ' +
      'sleep "$AW_SEC"; cp -f "$AW_FROM" "$AW_DST"'], {
      env: { ...process.env, AW_SEC: secs, AW_FROM: pending, AW_DST: dst, CM_CALLS: calls },
      stdio: "ignore", detached: true,
    }).unref();
  }
  writeFileSync(join(procDir, "loadavg"), `${array.load1 ?? "3.10"} 2.90 2.80 1/400 999\n`);
  writeFileSync(join(procDir, "stat"), REAL_STAT(array.blocked ?? "0"));
  writeFileSync(join(procDir, "vmstat"), REAL_VMSTAT);
  scenarioEnv.DEPLOY_PROC_DIR = absent
    // Three readings that cannot be taken at all, which is the state of a box
    // with no software RAID (this Windows laptop, any non-Synology host). The
    // arms must report that and keep out of the way, because "cannot see" is not
    // "unsafe to build".
    ? join(dir, "no-such-proc")
    : procDir;
  // A stale lock from a killed run must not decide the next scenario. Bash owns
  // that path, so bash creates and removes it — MSYS /tmp is not Node's /tmp.
  execFileSync("bash", ["-c", "rm -rf /tmp/care-deploy.lock"]);
  if (opts.lock) {
    // A lock left by a real deploy contains `pid`, because the holder writes it
    // inside the directory. Creating the bare directory would have made the old
    // `rmdir /tmp/care-deploy.lock` recovery hint look correct: with an empty
    // directory it IS correct, and on a real box it fails with ENOTEMPTY.
    const pid = opts.lockPid === undefined ? "" : String(opts.lockPid);
    if (pid && !/^[0-9]+$/.test(pid)) throw new Error(`lockPid must be digits: ${pid}`);
    execFileSync("bash", ["-c", pid
      ? `mkdir -p /tmp/care-deploy.lock && printf '%s' '${pid}' > /tmp/care-deploy.lock/pid`
      : "mkdir -p /tmp/care-deploy.lock"]);
  }

  const out = (() => {
    try {
      return { rc: 0, text: execFileSync("bash", [scriptPath, ...args], {
        encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
        timeout: SCENARIO_KILL_MS,
        env: { ...process.env, PATH: `${BIN}${SEP}${BIN}${SEP}${process.env.PATH}`,
          DEPLOY_DIR: checkout, LOG_DIR: logs, STATE: st, CALLS: calls,
          DEPLOY_HEALTH_TIMEOUT_SECONDS: "0",
          DEPLOY_READINESS_TIMEOUT_SECONDS: "2", DEPLOY_READINESS_POLL_SECONDS: "1",
          // The queue arm sleeps before it refuses, and a suite that slept the
          // shipped DAEMON_MD_INFLIGHT_CONFIRM_SECONDS in every queue scenario
          // would read as a hang rather than a gate. Two seconds keeps both of
          // the arm's readings real and five times cheaper; what is under test
          // is that a second reading gets taken at all, not how long the wait is.
          DEPLOY_MD_INFLIGHT_CONFIRM_SECONDS: "2",
          ...scenarioEnv },
      }) };
    } catch (e) {
      // A child killed by `timeout` has no exit status at all — that is the signal
      // this harness ran out of patience, not that deploy.sh refused.
      return { rc: e.status ?? -1, killed: e.status === null || e.status === undefined,
        text: `${e.stdout || ""}${e.stderr || ""}` };
    }
  })();
  const text = out.text.replace(/\u001b\[[0-9;]*m/g, "");
  const callLog = readFileSync(calls, "utf8");
  const envAfter = existsSync(envPath) ? readFileSync(envPath, "utf8") : null;

  const problems = [];
  const has = (hay, needle) => hay.includes(needle);
  if (out.killed) problems.push(`still running after ${SCENARIO_KILL_MS / 1000}s — a wait inside deploy.sh that this harness does not pin`);
  if (expect.rc !== undefined && out.rc !== expect.rc) problems.push(`exit ${out.rc}, expected ${expect.rc}`);
  for (const s of expect.out || []) if (!has(text, s)) problems.push(`output missing: ${JSON.stringify(s)}`);
  for (const s of expect.notOut || []) if (has(text, s)) problems.push(`output must not contain: ${JSON.stringify(s)}`);
  for (const s of expect.calls || []) if (!has(callLog, s)) problems.push(`never ran: ${JSON.stringify(s)}`);
  for (const s of expect.notCalls || []) if (has(callLog, s)) problems.push(`ran, but must not have: ${JSON.stringify(s)}`);
  // HOW MANY times, not merely whether. A re-executed deploy logs its steps twice,
  // and "the merge leg ran twice" is the whole claim — a bare `calls:` assertion
  // would stay green with one run and with four.
  for (const [s, n] of Object.entries(expect.callCounts || {})) {
    const got = callLog.split(s).length - 1;
    if (got !== n) problems.push(`call ${JSON.stringify(s)} ran ${got}×, expected ${n}×`);
  }
  for (const [s, n] of Object.entries(expect.outCounts || {})) {
    const got = text.split(s).length - 1;
    if (got !== n) problems.push(`output ${JSON.stringify(s)} appeared ${got}×, expected ${n}×`);
  }
  // What `.env` looks like when the deploy is done. Asserting the WHOLE file is
  // the point: an exact match proves the secrets came through byte-for-byte,
  // which "the GIT_COMMIT line is right" on its own cannot.
  if (expect.dotenv !== undefined) {
    if (envAfter !== expect.dotenv) {
      problems.push(`.env is not the expected file\n        got: ${JSON.stringify(envAfter)}\n   expected: ${JSON.stringify(expect.dotenv)}`);
    }
  }
  if (expect.dotenvUnchanged && envAfter !== seededEnv) {
    problems.push(`.env was rewritten when this scenario says it must not be\n        before: ${JSON.stringify(seededEnv)}\n         after: ${JSON.stringify(envAfter)}`);
  }
  for (const s of expect.envHas || []) if (!has(envAfter ?? "", s)) problems.push(`.env missing: ${JSON.stringify(s)}`);
  // The stamp writes a scratch file beside .env and renames it over the top. A
  // leftover is an untracked file in the checkout, and the NEXT deploy's own
  // dirty-tree gate would stop on it — the same trap that broke the last one.
  const scratch = readdirSync(checkout).filter((f) => f.startsWith(".env.stamp-"));
  if (scratch.length) problems.push(`left a scratch .env behind: ${scratch.join(", ")}`);
  // Whether the machine-global deploy lock survived the run — read by bash, for the
  // same MSYS-`/tmp` reason as the setup above. A leaked lock is not untidy, it is
  // disabling: `recover-after-daemon-restart.sh` refuses to act while it exists, so
  // a deploy that leaks is a deploy after which the clinic has no recovery guard.
  // Measured on the NAS 2026-11-13: three runs leaked it and the guard counted 106
  // consecutive blocked ticks.
  const lockAfter = execFileSync("bash",
    ["-c", "test -d /tmp/care-deploy.lock && echo present || echo absent"], { encoding: "utf8" }).trim();
  if (expect.lockAfter && lockAfter !== expect.lockAfter) {
    problems.push(`/tmp/care-deploy.lock is ${lockAfter} after the run, expected ${expect.lockAfter}`);
  }
  // Not "does the refusal mention rmdir" but "does the command the refusal prints
  // actually clear a real leaked lock". The one it printed for a while was
  // `rmdir /tmp/care-deploy.lock`, which cannot work while `pid` is inside it, so
  // the documented recovery from a stuck deploy was itself broken.
  if (expect.recoveryClearsLock) {
    const named = text.split("\n").map((l) => l.trim())
      .filter((l) => l.includes("/tmp/care-deploy.lock") && /^(rm -f|rmdir) /.test(l));
    if (!named.length) {
      problems.push("the refusal names no runnable /tmp/care-deploy.lock command");
    } else {
      const cmd = named[named.length - 1];
      execFileSync("bash", ["-c", "mkdir -p /tmp/care-deploy.lock && printf '%s' 424242 > /tmp/care-deploy.lock/pid"]);
      try { execFileSync("bash", ["-c", cmd], { stdio: ["ignore", "pipe", "pipe"] }); } catch { /* end state is the claim */ }
      const still = execFileSync("bash",
        ["-c", "test -d /tmp/care-deploy.lock && echo present || echo absent"], { encoding: "utf8" }).trim();
      if (still !== "absent") {
        problems.push(`the recovery command it prints does not work: ${JSON.stringify(cmd)} left the lock ${still}`);
      }
    }
  }
  // The summary's downtime figure and the verification time that follows it.
  // V1 injects a delay into the post-readiness /api/health read, which is exactly
  // the shape of what production printed on 2026-11-13: `Downtime : 67s to
  // healthy` for ~35s of outage, because the figure took `date +%s` at the moment
  // it printed rather than when readiness passed. Two duties, and the second is
  // what stops the first from being a lie: the gap must leave Downtime AND still
  // be reported, because quietly shrinking the only number the desk sees would be
  // worse than the over-count it replaces.
  const downtimeLine = text.split("\n").find((l) => l.trim().startsWith("Downtime   :")) || "";
  const checksLine = text.split("\n").find((l) => l.trim().startsWith("Checks     :")) || "";
  const secondsOf = (line) => Number((line.match(/: (\d+)s/) || [])[1]);
  if (expect.downtimeSecMax !== undefined) {
    const n = secondsOf(downtimeLine);
    if (!Number.isFinite(n)) problems.push(`the summary printed no Downtime seconds figure: ${JSON.stringify(downtimeLine.trim())}`);
    else if (n > expect.downtimeSecMax) {
      problems.push(`Downtime reported ${n}s, which includes the time the post-readiness checks took (max ${expect.downtimeSecMax}s): ${JSON.stringify(downtimeLine.trim())}`);
    }
  }
  if (expect.checksSecMin !== undefined) {
    const n = secondsOf(checksLine);
    if (!Number.isFinite(n)) problems.push("the summary printed no Checks seconds figure — the verification after readiness is unreported");
    else if (n < expect.checksSecMin) problems.push(`Checks reported ${n}s, expected at least ${expect.checksSecMin}s: ${JSON.stringify(checksLine.trim())}`);
  }
  if (expect.downtimeStamped && !/readiness passed at \d{2}:\d{2}:\d{2}Z/.test(downtimeLine)) {
    problems.push(`Downtime does not stamp when readiness passed, so the figure cannot be lined up with any other log: ${JSON.stringify(downtimeLine.trim())}`);
  }
  // Gate ORDER is the actual product: a check that happens after the build, or a
  // pin after the recreate, is a different (worse) script.
  if (expect.order) {
    let at = -1;
    for (const s of expect.order) {
      const i = callLog.indexOf(s, at + 1);
      if (i === -1) { problems.push(`order broken: no ${JSON.stringify(s)} after the previous step`); break; }
      at = i;
    }
  }
  // The invariant every scenario shares: this script may not touch the database
  // service, may not take the stack down, and may not move Git history.
  for (const s of ["compose up -d --no-deps api web db", " down ", "reset --hard", "-v "]) {
    if (callLog.includes(s)) problems.push(`forbidden call fragment: ${JSON.stringify(s)}`);
  }
  // Proof that the scenario ran against the STUBS and not the real binaries: if
  // PATH resolution ever silently fell through, a probe against 127.0.0.1:8888
  // fails for the same reason the stub makes it fail, and the assertions would
  // stay green while testing nothing. Every run reaches `docker compose version`.
  if (!callLog.includes("docker compose version")) problems.push("stub docker never called (PATH fell through to the real binary?)");
  // A run that reports success must have probed over HTTP. (A run that died in
  // the container-health wait legitimately never got there.)
  if (out.rc === 0 && callLog.includes(UP) && !callLog.includes("curl ")) problems.push("claimed a completed deploy without ever calling curl");
  if (!readdirSync(logs).some((f) => f.startsWith("deploy-"))) problems.push("no deploy log written");

  return { name, rc: out.rc, problems, text, callLog };
}

/** Fail with the assertions that broke AND the evidence a reader needs to see why. */
function assertClean(r) {
  if (r.problems.length === 0) return;
  const tail = r.text.split("\n").slice(-30).map((l) => `    | ${l}`).join("\n");
  const calls = r.callLog.split("\n").filter(Boolean).slice(-40).map((l) => `    > ${l}`).join("\n");
  throw new Error(`${r.name}\n${r.problems.map((p) => `  ✗ ${p}`).join("\n")}\n  output tail:\n${tail}\n  calls:\n${calls}`);
}

const SCENARIOS = [
  ["A1-code-only-nothing-pending", {
    expect: { rc: 0,
      out: ["Nothing pending — the migration container will not be run",
            "Migrations skipped", "DEPLOYMENT COMPLETE",
            "Verified: the running code is the commit this script deployed",
            "care-db untouched"],
      notOut: ["✗ DEPLOYMENT STOPPED"],
      calls: [CHECK, BUILD, VERIFY, UP],
      // Skipping the migration is the point; skipping the verification is not.
      notCalls: [MIG],
      // A successful deploy is the case that leaked three times on the NAS: the
      // release used to live in an EXIT trap armed inside `main`, and `main` is a
      // pipeline subshell whose EXIT trap bash 4.4.23 never runs.
      lockAfter: "absent" },
  }],

  ["A2-with-a-pending-migration", {
    state: { "check.out": checkOut({ pending: 2, applied: 245,
      names: ["drizzle|0012_ab.sql", "feature|0003_mri_protocols.sql"] }) },
    expect: { rc: 0,
      out: ["2 migration(s) would be applied", "drizzle|0012_ab.sql", "Migrations applied"],
      calls: [CHECK, MIG, VERIFY, UP],
      // check → pin → build → migrate → verify → cutover. Every one of those has
      // to precede the recreate, because the recreate is the downtime.
      order: [CHECK, PIN, BUILD, MIG, VERIFY, UP] },
  }],

  ["B1-applied-file-changed-12", {
    state: { "check.out": checkOut({ pending: 0, changed: 1, applied: 245 }), "check.rc": "12" },
    expect: { rc: 1,
      out: ["no longer matches what this database ran", "Revert the edit"],
      notCalls: [BUILD, MIG, VERIFY, UP] },
  }],

  ["B2-no-migration-files-13", {
    state: { "check.out": "", "check.rc": "13" },
    expect: { rc: 1, out: ["No migration files were found at all", "broken bind mount"],
      notCalls: [BUILD, MIG, VERIFY, UP] },
  }],

  ["B3-check-could-not-complete", {
    state: { "check.out": "psql: error: connection to server failed", "check.rc": "1" },
    expect: { rc: 1, out: ["The migration pre-flight could not complete (exit 1)",
                           "An unchecked database is never a green light"],
      notCalls: [BUILD, MIG, VERIFY, UP] },
  }],

  ["B4-check-says-nothing-at-all", {
    state: { "check.out": "some unrelated output\n", "check.rc": "0" },
    // No CHECK_VERDICT means the script has no fact to gate on. It must stop,
    // not read silence as "up to date" and deploy over an unchecked database.
    expect: { rc: 1, out: ["printed no verdict", "CHECK_VERDICT"],
      notCalls: [BUILD, MIG, VERIFY, UP] },
  }],

  ["C1-schema-changing-stale-backup", {
    state: { "check.out": checkOut({ pending: 1, applied: 246, schema: "yes" }), "backup-age": "40.5",
      "backup-when": "2026-11-09 20:30" },
    expect: { rc: 1, out: ["older than 26h", "does not cover today's patients"],
      notCalls: [BUILD, MIG, VERIFY, UP] },
  }],

  ["C2-schema-changing-fresh-backup", {
    state: { "check.out": checkOut({ pending: 1, applied: 246, schema: "yes" }), "backup-age": "5.0",
      "backup-when": "2026-11-10 20:32" },
    expect: { rc: 0, out: ["covered by a verified backup"], calls: [BUILD, MIG, VERIFY, UP] },
  }],

  ["C3-schema-changing-no-backup-at-all", {
    state: { "check.out": checkOut({ pending: 1, applied: 246, schema: "yes" }), "backup-age": "" },
    expect: { rc: 1, out: ["no VERIFIED database backup could be read"], notCalls: [BUILD, MIG, VERIFY, UP] },
  }],

  ["C4-fresh-install-needs-no-backup", {
    state: { "check.out": checkOut({ pending: 1, applied: 0, ledger: "absent", schema: "yes" })
      .replace("pending=1", "pending=all"), "backup-age": "" },
    expect: { rc: 0, out: ["treated as a fresh install"], calls: [BUILD, MIG, VERIFY, UP] },
  }],

  ["D1-destructive-needs-approval", {
    state: { "check.out": checkOut({ pending: 1, applied: 246, schema: "yes", destructive: "yes" }),
      "backup-age": "0.2", "backup-when": "2026-11-10 20:32" },
    expect: { rc: 1,
      out: ["needs the operator's approval in words", "--approve-destructive",
            "DROP TABLE public.old_reports"],
      notCalls: [BUILD, MIG, VERIFY, UP] },
  }],

  ["D2-destructive-approved", {
    args: ["--approve-destructive", "removes the table the audit named"],
    state: { "check.out": checkOut({ pending: 1, applied: 246, schema: "yes", destructive: "yes" }),
      "backup-age": "0.2", "backup-when": "2026-11-10 20:32" },
    expect: { rc: 0, out: ["DESTRUCTIVE MIGRATION APPROVED"], calls: [BUILD, MIG, VERIFY, UP] },
  }],

  ["D3-destructive-without-a-fresh-backup", {
    args: ["--approve-destructive", "approved but the backup is hours old"],
    state: { "check.out": checkOut({ pending: 1, applied: 246, schema: "yes", destructive: "yes" }),
      "backup-age": "5", "backup-when": "2026-11-10 15:00" },
    expect: { rc: 1, out: ["limit: 60 minutes"], notCalls: [BUILD, MIG, VERIFY, UP] },
  }],

  ["E1-rehearse-builds-and-restarts-nothing", {
    args: ["--check"],
    state: { "check.out": checkOut({ pending: 2, applied: 245 }) },
    expect: { rc: 0,
      out: ["REHEARSAL COMPLETE", "migrate : 2 file(s)", "restart : care-api and care-web only"],
      notCalls: [BUILD, MIG, VERIFY, UP, "tag care-erp-github-api:latest"],
      notOut: ["DEPLOYMENT COMPLETE"] },
  }],

  ["E2-rehearse-reports-an-old-backup-it-would-stop-on", {
    args: ["--check"],
    state: { "check.out": checkOut({ pending: 1, applied: 246, schema: "yes" }), "backup-age": "40.5" },
    expect: { rc: 1, out: ["older than 26h"], notCalls: [BUILD, MIG, VERIFY, UP] },
  }],

  ["F1-dirty-tree-stops-before-fetch", {
    state: { dirty: " M artifacts/api-server/src/app.ts\n" },
    expect: { rc: 1, out: ["holds changes that are not this script's own output",
                           "Do not reach for 'git clean -fd'"],
      notCalls: ["git fetch", CHECK, BUILD, UP] },
  }],

  ["F2-generated-schema-report-is-exempt", {
    state: { dirty: " M STARTUP_SCHEMA_VERIFICATION.md\n" },
    expect: { rc: 0, calls: ["git fetch", CHECK, UP] },
  }],

  // Measured on the NAS 2026-11-14: a checkout deployed through Container Manager
  // carries a version.json that HEAD does not, because deploy-synology.sh stamps
  // the running commit into the tracked file. That one generated file blocked
  // `deploy.sh` twice in one morning with no human edit anywhere in the tree.
  ["F6-build-stamp-is-set-aside-not-a-blocker", {
    state: { dirty: " M version.json\n" },
    expect: { rc: 0,
      calls: ["git checkout -- version.json", "git fetch", CHECK, UP],
      out: ["Build stamp version.json set aside"] },
  }],

  // The exemption is two filenames, not a class of file. A hand edit sitting next
  // to the stamp must still stop the deploy, and the stamp must not be restored
  // out from under that person before they have been told.
  ["F7-a-stamp-beside-a-real-edit-still-stops", {
    state: { dirty: " M version.json\n M artifacts/api-server/src/app.ts\n" },
    expect: { rc: 1,
      out: ["holds changes that are not this script's own output", "app.ts"],
      notCalls: ["git checkout -- version.json", "git fetch", CHECK, BUILD, UP] },
  }],

  ["F3-cannot-fast-forward", {
    state: { "merge.rc": "1" },
    expect: { rc: 1, out: ["Cannot fast-forward to origin/main", "Nothing was built or restarted"],
      notCalls: [CHECK, BUILD, MIG, VERIFY, UP],
      // Step 1 already took the lock, so a run that dies here owes it back too.
      // This is the path the old `exit "${PIPESTATUS[0]}"` never reached: `set -e`
      // aborts at the pipeline, so a release on the following line was dead code
      // exactly when it was needed.
      lockAfter: "absent" },
  }],

  ["F4-another-deploy-holds-the-lock", {
    // A rival's lock, holding a pid inside it the way a real leaked one does.
    state: {},
    lock: true,
    lockPid: "424242",
    expect: { rc: 1,
      out: ["Another deploy is already running", "Its process id: 424242",
            "rm -f /tmp/care-deploy.lock/pid && rmdir /tmp/care-deploy.lock"],
      notCalls: ["git fetch", CHECK, BUILD, UP],
      // Two opposite duties on one path: a refused run must not steal the lock it
      // was refused on, and the command it prints must really clear one.
      lockAfter: "present",
      recoveryClearsLock: true },
  }],

  ["F5-a-migration-container-is-running", {
    state: { "ps.out": "abc123def456\n" },
    expect: { rc: 1, out: ["A migration container is running right now"], notCalls: [CHECK, BUILD, UP] },
  }],

  ["G1-build-fails", {
    state: { "build.rc": "1", "check.out": checkOut({ pending: 1, applied: 246 }) },
    expect: { rc: 1, out: ["The build failed, so NOTHING was deployed", "still serving"],
      notCalls: [MIG, VERIFY, UP],
      // The failure an operator actually hits, and the one that used to leave the
      // lock behind on the NAS: the clinic keeps running fine, so nobody looks
      // again — and the recovery guard has been refusing to act since.
      lockAfter: "absent" },
  }],

  ["G2-migration-fails", {
    state: { "migrate.rc": "1", "check.out": checkOut({ pending: 1, applied: 246 }),
      "migrate.out": "✗ FAILED 0013_x.sql — column already exists" },
    expect: { rc: 1,
      out: ["The migration failed. No container was restarted", "Never reverse an applied migration",
            "Do NOT 'git reset --hard'"],
      // Mentioning reset --hard to forbid it is fine; telling the operator to run
      // it (the old script's advice) is the defect this replaces.
      notOut: ["Roll the code back", "reset --hard $", "reset --hard 1111"],
      notCalls: [VERIFY, UP] },
  }],

  ["G3-schema-verify-fails", {
    state: { "verify.rc": "1", "verify.out": "✗ SCHEMA VERIFICATION FAILED — 2 columns missing" },
    expect: { rc: 1, out: ["Schema verification reported drift", "clinic is untouched"],
      notCalls: [UP] },
  }],

  ["H1-api-never-becomes-healthy", {
    state: { health: "starting no-healthcheck\nrunning healthy\n" },
    expect: { rc: 1, out: ["did not become healthy within 0s", "To go back to the previous images",
                           "docker tag care-erp-github-api:rollback-"],
      calls: [UP] },
  }],

  ["H2-web-never-becomes-healthy", {
    state: { health: "running healthy\nexited exited\n" },
    expect: { rc: 1, out: ["did not become healthy", "docker logs --tail 60 care-web"] },
  }],

  ["H3-nginx-not-serving", {
    env: { STUB_NO_NGINX: "1" },
    expect: { rc: 1, out: ["did not answer, so the web container is not serving",
                           "docker compose -p care-erp-github up -d --no-deps api web"] },
  }],

  ["H4-healthz-unhealthy", {
    env: { STUB_NO_HEALTHZ: "1" },
    expect: { rc: 1, out: ["/api/healthz is still 000 after 2s",
                           "the API or its database is unhealthy even though the containers report healthy",
                           "No usable answer (http 000)",
                           // The retry itself: this line only exists if the gate
                           // asked twice and waited between the asks.
                           "… 1s  healthz=000"] },
  }],

  // Tonight's failure, named. A boot that never settles answers 503 forever, and
  // the operator has to be told that is a hung start rather than a dead database —
  // the two look identical from outside and only one of them needs the recovery.
  ["H4b-startup-never-settles", {
    state: { "healthz.code": "503",
             "healthz-body": '{"status":"starting","since":"2026-01-01T00:00:00.000Z"}' },
    expect: { rc: 1, out: ["is still 503 after 2s", 'never left "starting"',
                           "docker logs --tail 200"] },
  }],

  ["H4c-database-unreachable-names-the-recovery", {
    state: { "healthz.code": "503",
             "healthz-body": '{"status":"degraded","db":"unreachable"}' },
    expect: { rc: 1, out: ["cannot reach", "recover-after-daemon-restart.sh"] },
  }],

  // The reason the gate exists: a boot that is merely slow must not be reported as
  // a failed deploy. 503 starting, then 200 — the deploy has to ride it out.
  ["H4d-healthz-settles-after-retries", {
    env: { STUB_HEALTHZ_SETTLE_AFTER: "2", DEPLOY_READINESS_TIMEOUT_SECONDS: "6" },
    expect: { rc: 0, out: ["api + database healthy (/api/healthz) after 2s of readiness"] },
  }],

  ["H5-erp-ui-not-served", {
    env: { STUB_NO_ERP: "1" },
    expect: { rc: 1, out: ["/erp/ did not answer although the API is healthy"] },
  }],

  ["H6-wrong-commit-running", {
    state: { "health-body": '{"status":"ok","build":{"commit":"999999999999","staleStampDetected":false}}' },
    expect: { rc: 1, out: ["the containers are not the images that were just built",
                           "To go back to the previous images"] },
  }],

  ["H7-health-reports-no-commit", {
    state: { "health-body": '{"status":"ok"}' },
    expect: { rc: 1, out: ["did not report a commit"] },
  }],

  ["H8-stale-identity-flagged-not-hidden", {
    state: { "health-body": `{"status":"ok","build":{"commit":"${POST_SHA.slice(0, 12)}","staleStampDetected":true}}` },
    expect: { rc: 0, out: ["build identity as stale", "DEPLOYMENT COMPLETE"] },
  }],

  ["H9-rollback-pin-happens-before-build", {
    state: { "check.out": checkOut({ pending: 1, applied: 246 }) },
    expect: { rc: 0, calls: [PIN, BUILD, MIG, VERIFY, UP] },
  }],

  ["H10-first-deploy-has-nothing-to-pin", {
    state: { "api-image": "-" },
    expect: { rc: 0, out: ["first deploy, so there is nothing to roll back to", "DEPLOYMENT COMPLETE"],
      notCalls: ["tag care-erp-github-api:latest"] },
  }],

  ["H11-db-recreated-underneath-us", {
    state: { "db-identity-2": "dbcontainerid9999 some_other_volume" },
    expect: { rc: 0, out: ["is NOT the container this deploy started with", "before: ", "after : "] },
  }],

  // ── S: stamping GIT_COMMIT into .env, so the build bakes the real commit ───
  // What /api/health calls staleStampDetected is this file's fault: GIT_COMMIT is
  // a build ARG read from .env, and nothing in the deploy path ever refreshed it.
  // The assertions are on the WHOLE resulting file, because the only thing that
  // matters besides the new sha is that every secret came through unchanged.
  //
  // The witness is `build-sees GIT_COMMIT=…`, which the docker stub writes from
  // .env at the instant the build is invoked. Without it, a stamp moved to AFTER
  // the build would leave the same correct file on disk and the same green
  // assertions — the ordering is the entire product, so it is asserted as one.
  ["S1-stamps-the-commit-being-deployed", {
    expect: { rc: 0,
      out: ["Stamping the build identity into .env", "GIT_COMMIT is now 222222222222"],
      // `build-sees` is the ordering proof: the build must never be invoked while
      // .env still holds the commit it replaced.
      calls: [PIN, `build-sees GIT_COMMIT=${POST_SHA}`, BUILD, UP],
      notCalls: [`build-sees GIT_COMMIT=${PRE_SHA}`],
      dotenv: DEFAULT_DOTENV.replace(PRE_SHA, POST_SHA) },
  }],

  ["S2-no-git-commit-key-yet-appends-one", {
    dotenv: DEFAULT_DOTENV.split("\n").filter((l) => !l.startsWith("GIT_COMMIT=")).join("\n"),
    expect: { rc: 0,
      calls: [`build-sees GIT_COMMIT=${POST_SHA}`],
      // Appended at the end, and BUILD_DATE — the key that follows GIT_COMMIT on
      // the real box — is still exactly where it was.
      dotenv: `${DEFAULT_DOTENV.replace(`GIT_COMMIT=${PRE_SHA}\n`, "")}GIT_COMMIT=${POST_SHA}\n` },
  }],

  ["S3-duplicated-key-collapses-to-one-stamped-line", {
    dotenv: DEFAULT_DOTENV.replace("GIT_BRANCH=main", "GIT_BRANCH=main\nGIT_COMMIT=0000000000000000000000000000000000000000"),
    expect: { rc: 0,
      calls: [`build-sees GIT_COMMIT=${POST_SHA}`],
      notCalls: ["GIT_COMMIT=0000000000000000000000000000000000000000"],
      dotenv: DEFAULT_DOTENV.replace(PRE_SHA, POST_SHA) },
  }],

  // The dangerous shape: a file whose last line has no newline. Appending would
  // fuse `BUILD_DATE=…` and `GIT_COMMIT=…` into ONE setting with a corrupt value,
  // so the byte comparison must catch it and the file must not move at all.
  ["S4-no-final-newline-is-left-exactly-alone", {
    dotenv: DEFAULT_DOTENV.replace(`GIT_COMMIT=${PRE_SHA}\n`, "").replace(/\n$/, ""),
    // This seed has no GIT_COMMIT key at all, so an untouched file means the
    // build sees ABSENT — the stamp refusing is what "left exactly alone" looks
    // like here, not the old sha reappearing.
    expect: { rc: 0,
      out: ["changed more than that one line", "stays as it is", "Continuing the deploy"],
      calls: ["build-sees GIT_COMMIT=ABSENT"],
      notCalls: [`build-sees GIT_COMMIT=${POST_SHA}`],
      dotenvUnchanged: true },
  }],

  // A short/odd target is not a commit: it would bake an identity no image can
  // resolve, and the honest stale flag is worth more than a invented one.
  ["S5-sha-of-the-wrong-shape-writes-nothing", {
    state: { "head-after": "2".repeat(39) },
    expect: { rc: 0,
      out: ["is not a 40-character hex commit sha (got 39 characters)", "Continuing the deploy"],
      calls: [`build-sees GIT_COMMIT=${PRE_SHA}`],
      dotenvUnchanged: true },
  }],

  ["S6-rehearsal-stamps-nothing", {
    args: ["--check"],
    expect: { rc: 0,
      out: ["stamp   : GIT_COMMIT=222222222222 in .env first", "REHEARSAL COMPLETE"],
      notOut: ["Stamping the build identity"],
      notCalls: [BUILD],
      dotenvUnchanged: true },
  }],

  // ── R: the deploy that moves its own script ────────────────────────────────
  // bash executes the text it was handed, out of the file it was handed, and step
  // 3 replaces that file. Twice on the clinic's box (2026-11-13 00:01 and 08:38
  // IST) the images carried the new readiness gate while the still-running process
  // carried the one-shot curl gate #1347 had deleted, and both runs died with
  // "✗ DEPLOYMENT STOPPED … /api/healthz is not OK" about 25 s after a recreate
  // that settled on its own. These scenarios are the only way to see that: they
  // need the checkout to move UNDER a running bash, which is what `selfCopy` +
  // the git stub's STUB_SELF_MODIFY append does. The repository's own deploy.sh is
  // never written — every one of these runs against a copy inside its own sandbox.
  ["R1-moved-script-hands-the-run-to-the-new-text", {
    selfCopy: true,
    expect: { rc: 0,
      out: ["The fast-forward rewrote deploy.sh", "Re-running from the checkout's current script",
            "run 2 of 2",
            // Run 2 reaching the recreate at all is the proof it got the lock: the
            // handover releases it, because `exec` cannot carry it into the new
            // pipeline subshell (measured — a run that kept it stopped itself with
            // "Another deploy is already running").
            // The second run finds itself already at the target, which is the proof
            // that handing the run over costs a repeat of steps 1–3 and nothing more.
            "no new code", "DEPLOYMENT COMPLETE"],
      notOut: ["changed AGAIN", "Another deploy is already running", "✗ DEPLOYMENT STOPPED"],
      // Twice: once per script image. One would mean the re-exec never happened.
      callCounts: { "git merge --ff-only": 2 },
      // And the work still happens exactly once — BUILD/UP counts are asserted by
      // their own mutants; here it is enough that the second run reached them.
      calls: [CHECK, PIN, BUILD, UP] },
  }],

  ["R2-a-second-move-in-the-same-run-warns-instead-of-looping", {
    selfCopy: true, selfModifyLimit: 2,
    expect: { rc: 0,
      // The checkout moved AGAIN while run 2 was executing. Looping would be the
      // worse failure — an unbounded exec on the clinic's box, with the deploy
      // never reaching the recreate — so the script says it and carries on with
      // what it loaded. One re-exec, then a warning, then a real deploy.
      out: ["run 2 of 2", "deploy.sh changed AGAIN after re-executing",
            "continuing with the text already loaded", "DEPLOYMENT COMPLETE"],
      notOut: ["✗ DEPLOYMENT STOPPED", "Another deploy is already running"],
      // Exactly two runs, never three: run 2 warned instead of exec'ing again.
      callCounts: { "git merge --ff-only": 2 } },
  }],

  ["R3-an-unmoved-checkout-never-reexecs", {
    selfCopy: true, selfModifyLimit: 0,
    // The containment case: a copy-on-write checkout, a NAS whose git returned the
    // same tree, a developer box. The fingerprint must compare, find no change,
    // and say nothing — an unconditional re-exec would be an infinite loop, and
    // "nothing moved, so nothing changed" is what 46 of these 50 scenarios run as.
    expect: { rc: 0,
      out: ["DEPLOYMENT COMPLETE"],
      notOut: ["The fast-forward rewrote deploy.sh", "run 2 of 2", "changed AGAIN"],
      callCounts: { "git merge --ff-only": 1 } },
  }],

  ["R4-a-rehearsal-that-moves-the-script-still-rehearses", {
    selfCopy: true, args: ["--check"],
    // R1's flag surviving is the whole claim, and R1 cannot make it: `--check` is
    // a no-op when the handover is never reached. On the clinic's box at 21:33 IST
    // 2026-11-14 a rehearsal fast-forwarded a batch that changed deploy.sh, and
    // the fresh bash started with NO arguments (the parse loop had already shifted
    // them away, and `main "$@"` was therefore called with none) — so the
    // "REHEARSAL (no deploy)" run pinned a rollback tag, built api/web/schema-verify
    // and recreated the containers. A rehearsal must rehearse whatever the
    // checkout did to the script.
    expect: { rc: 0,
      out: ["REHEARSAL (no deploy)", "run 2 of 2", "REHEARSAL COMPLETE",
            "still running", "asked of the containers, not read from Git"],
      notOut: ["DEPLOYMENT COMPLETE", "Pinning rollback tags", "Stamping the build identity"],
      // Read as the SECOND run's behaviour: no tag, no build, no recreate.
      notCalls: [PIN, BUILD, UP],
      callCounts: { "git merge --ff-only": 2 } },
  }],

  // ── "What is deployed now" must be the containers' answer ─────────────────
  // Witnessed on the clinic's box, not invented: at 2026-11-23T04:43:15Z the
  // re-executed rehearsal of PR #1425 printed
  //     2/6  What is deployed now
  //          commit   35818265686310f15abdca114aa167637399d101 (main)
  // and closed with "The clinic is still running the images from 35818265". Both
  // were Git. `care-api` was serving fccc0248a747 and said so on /api/health, and
  // it still is: the rehearsal builds nothing. So the most-read section of the log
  // named the wrong thing, and the three refusal messages that quote PRE_SHA
  // ("the clinic is still serving X") would have told a panicked operator to wait
  // for code that was never live. The harness could not express this at all until
  // the curl stub could answer with a sha that is neither the checkout's nor the
  // target's (STUB_RUNNING_SHA) — which is why the defect survived every scenario
  // written before these three.
  ["RI1-rehearsal-names-the-containers-not-the-checkout", {
    selfCopy: true, args: ["--check"],
    // The containers report 333… while the checkout moves 111… → 222…: the exact
    // shape of 23 Nov (checkout ahead of production), and the only shape that
    // separates "ask the API" from "read Git".
    env: { STUB_RUNNING_SHA: "333333333333" },
    expect: { rc: 0,
      out: ["run 2 of 2", "REHEARSAL COMPLETE",
            // The second process holds the new checkout and the old containers.
            "differ: Git holds 2222222, the API reports 333333333333",
            "still running 333333333333 (asked of the containers, not read from Git)"],
      notOut: ["still running 222222222222", "still running 111111111111",
               "still running the images from"],
      notCalls: [PIN, BUILD, UP],
      callCounts: { "git merge --ff-only": 2 } },
  }],

  ["RI2-a-failed-build-advises-the-commit-the-clinic-actually-serves", {
    // The advice line is read at 01:30 by a person deciding whether to wait or
    // roll back, and it currently quotes Git. Build fails after the checkout has
    // moved, containers report 333….
    env: { STUB_RUNNING_SHA: "333333333333" },
    state: { "build.rc": "1" },
    expect: { rc: 1,
      out: ["The build failed",
            "The clinic is still serving 333333333333 (asked of the containers, not read from Git). That is what the containers hold"],
      notOut: ["The clinic is still serving 111111111111",
               "The clinic is still serving 222222222222"],
      notCalls: [UP] },
  }],

  ["RI3-an-unanswered-api-is-reported-as-unknown-not-as-git", {
    // The fallback matters more than the happy path: a box whose API is down is
    // exactly the box where quoting Git would be wrong, and it is the state this
    // script is most often read in. /api/health must not be answered from the
    // checkout when it does not answer.
    args: ["--check"],
    env: { STUB_NO_HEALTH_BODY: "1" },
    expect: { rc: 0,
      out: ["running commit", "unknown — /api/health reported no commit",
            "still running unknown — /api/health reported no commit"],
      notOut: ["differ: Git holds", "still running 111111111111",
               "still running 222222222222", "still running the images from"],
      notCalls: [PIN, BUILD, UP] },
  }],


  ["V1-downtime-stops-where-the-clinic-comes-back", {
    // The 10s belongs to the /api/health read, which runs strictly AFTER the
    // readiness gate answered 200 — so it is verification, not downtime. Real
    // post-readiness checks took 32s of the 67s that production reported as
    // outage on 2026-11-13, and this is the scenario that says they never do
    // again. The bound is 5s rather than 1s because the stubs are separate bash
    // processes and a loaded CI runner spends a second or two of real time
    // between T_CUTOVER and the gate; the point is that a 10s sleep after
    // readiness cannot fit inside it.
    env: { STUB_SLOW_AFTER_READINESS: "10" },
    expect: { rc: 0, out: ["DEPLOYMENT COMPLETE"],
      downtimeSecMax: 5, checksSecMin: 10, downtimeStamped: true },
  }],

  // ── The pre-build daemon gate ──────────────────────────────────────────────
  // On 2026-11-18 an image build was started on a dockerd that was already this
  // sick, the daemon stopped serving, and every container on the NAS went down
  // with it. These scenarios are the only proof that the gate deploy.sh now
  // runs actually fires. The thresholds come from 1,034 recorded five-minute
  // samples on the box: of the 1,009 that were not a storm minute, 959 answered
  // `docker ps` within 330 ms (p50 30) and the worst reading of them all was
  // 4,429 ms; the remaining 25 ran 5,180-87,119 ms, and in two the call never
  // returned inside its own sample at all. Nothing landed between 4,429 and
  // 5,180 ms, which is why the shipped ceiling is 5,000 and not a rounder
  // number. A gate that has never been seen refusing is a gate that will not
  // refuse when it matters, so `ps.sleep`/`ps.rc` in the docker stub are what
  // make a wedged engine expressible here at all.
  ["W1-a-slow-engine-stops-the-deploy-before-the-build", {
    // 1 s of stub against a 100 ms ceiling: the same relationship as a 6 s storm
    // reading against the shipped 5,000 ms one, just cheap enough to run 60×.
    env: { DEPLOY_DAEMON_MAX_MS: "100" },
    state: { "ps.sleep": "1" },
    expect: { rc: 1,
      out: ["✗ DEPLOYMENT STOPPED", "over the 100 ms a build needs",
            "No image was rebuilt, no container was restarted, no migration was touched"],
      notCalls: [BUILD, MIG, VERIFY, UP],
      // The gate sits before `stamp_env_commit`, and this is the assertion that
      // says so: a refused run must not have rewritten the clinic's secrets file
      // on its way out. Mutant DG7 moves the gate below the stamp and this fires.
      dotenvUnchanged: true,
      lockAfter: "absent" },
  }],

  ["W2-an-engine-that-never-answers-is-cut-off-not-awaited", {
    // The probe has to be bounded too, or the check that exists to save a wedged
    // deploy hangs in exactly the same place. The stub sleeps 30 s; a 1 s window
    // must end it. Without `timeout(1)` on the box the sleep runs out and the
    // 100 ms ceiling refuses for that reason instead — same stop, so this
    // scenario still asserts one, but it cannot claim the cut-off.
    env: { DEPLOY_DAEMON_PROBE_SECONDS: "1", DEPLOY_DAEMON_MAX_MS: "100" },
    state: { "ps.sleep": "30" },
    expect: { rc: 1,
      out: ["✗ DEPLOYMENT STOPPED", "so nothing is being built",
            ...(HAS_TIMEOUT ? ["did not answer within 1s"] : [])],
      notCalls: [BUILD, MIG, VERIFY, UP],
      dotenvUnchanged: true },
  }],

  ["W3-an-engine-that-refuses-the-question-is-not-built-on", {
    state: { "ps.rc": "1" },
    // The exit status is read, not the output: a daemon that answers "no" in
    // ten milliseconds is not a healthy engine, however fast it was.
    expect: { rc: 1,
      out: ["✗ DEPLOYMENT STOPPED", "refused the question (docker ps exited 1)",
            "DEPLOY_SKIP_DAEMON_GATE=1"],
      notCalls: [BUILD, MIG, VERIFY, UP],
      dotenvUnchanged: true },
  }],

  ["W4-the-override-is-the-only-way-past-it-and-says-so", {
    // The escape hatch exists because the gate is a heuristic about a sick box,
    // and an operator who has just looked at it outranks the heuristic. It must
    // actually work — a documented override that still stops the deploy is how
    // people start ignoring every gate — and it must announce itself, because a
    // deploy made under it is a deploy the log should not let anyone misread.
    env: { DEPLOY_SKIP_DAEMON_GATE: "1" },
    state: { "ps.rc": "1" },
    expect: { rc: 0,
      out: ["DEPLOY_SKIP_DAEMON_GATE=1: continuing although the engine refused the question",
            "DEPLOYMENT COMPLETE"],
      calls: [BUILD, UP] },
  }],

  ["W5-a-low-memory-box-is-reported-never-refused", {
    // The measured reason this arm reports and does not refuse: MemAvailable sat
    // at 1,546-1,982 MB in 63 samples on 21 Nov (five runs, about 5.6 h of wall
    // clock), and in 40 of them the daemon answered `docker ps` within 400 ms and
    // in 54 within the 5,000 ms ceiling — the ERP stayed up the whole time. The 9
    // slow samples in that set were storm minutes the latency arm already
    // refuses, so memory buys no decision of its own. Refusing on it would have
    // stopped real deploys for an evening and taught the operator to reach for
    // the override. So the number is printed and the deploy goes ahead.
    memAvailableMB: 1500,
    expect: { rc: 0,
      out: ["MemAvailable is 1500 MB (under 2000 MB)",
            "Docker engine answered 'docker ps' in", "DEPLOYMENT COMPLETE"],
      notOut: ["✗ DEPLOYMENT STOPPED"],
      calls: [BUILD, UP] },
  }],

  ["W6-a-calm-engine-is-asked-once-before-the-build", {
    // The affirmative side, and the one that keeps the happy path honest: the
    // question is actually asked, it is asked once, it is asked after the
    // migration pre-flight and BEFORE the build, and the milliseconds it took
    // are printed so an operator can compare the figure to the threshold
    // instead of guessing afterwards. Remove the call and this fails; move it
    // after the build and the order fails.
    state: { "check.out": checkOut({ pending: 2, applied: 245,
      names: ["drizzle|0012_ab.sql", "feature|0003_mri_protocols.sql"] }) },
    expect: { rc: 0,
      out: ["Docker engine answered 'docker ps' in", "DEPLOYMENT COMPLETE"],
      order: [CHECK, "docker ps -q", BUILD, MIG, VERIFY, UP],
      callCounts: { "docker ps -q": 1 } },
  }],

  ["W7-a-rehearsal-names-the-refusal-it-would-have-made", {
    // The point of `--check` is to predict a real run, and the surprise this
    // rehearsal exists to remove is precisely "the deploy stopped on a wedged
    // daemon". So the engine is asked in rehearsal too, the answer is reported,
    // and nothing is stopped — including, unlike every other refusal here, the
    // exit status.
    args: ["--check"],
    env: { DEPLOY_DAEMON_MAX_MS: "100" },
    state: { "ps.sleep": "1" },
    expect: { rc: 0,
      out: ["A real run would STOP right here", "over the 100 ms a build needs",
            "REHEARSAL COMPLETE"],
      notOut: ["✗ DEPLOYMENT STOPPED", "DEPLOYMENT COMPLETE"],
      notCalls: [BUILD, MIG, VERIFY, UP, PIN] },
  }],

  // ── W8-W12: the array under the engine ────────────────────────────────────
  // The latency arm above asks the daemon how fast it is. It cannot see the
  // 22 Nov mechanism: dockerd blocked on a directory lock while md2 — the array
  // /volume1 and therefore /volume1/@docker live on — ran an interval-average
  // queue depth of 53-424 and `docker ps` took 1,190-61,380 ms across 01:11-01:36
  // IST, with load1 reaching 979.35 at 01:33:09 (tmp/storm-20261122-0203.csv).
  // The thing that turns that into a clinic-wide outage is a BUILD, because a
  // build is the heaviest file churn this box performs and it is the one thing
  // the sanctioned path chooses to start. These five scenarios are the proof
  // that the deploy now refuses to add it. The ceilings they straddle are the
  // measured ones (deploy.sh names each band and the file it came from); a
  // scenario's own reading is chosen to sit above or below a ceiling rather than
  // transcribed from a minute, because the point of these five is what the
  // script DOES with a reading, which has to be expressible at any value.
  ["W8-a-queueing-array-stops-the-build-on-a-fast-engine", {
    // The docker ps stub is left at its default: the engine answers instantly.
    // This is the scenario that says the array arm is not decoration — it
    // refuses a deploy the latency arm would have waved through, which is
    // exactly the 03:30 IST state on 23 Nov.
    //
    // The same `inflight` is what BOTH readings see, because the fake /proc is
    // a static file: this is the sustained case, the one the confirmation was
    // not written to soften. The refusal has to quote the second reading, and
    // quoting it is the only proof in this run that a second reading happened —
    // a gate that slept zero times and refused on one sample would print
    // exactly the same words minus that clause, which is why it is asserted.
    array: { inflight: "2324" },
    expect: { rc: 1,
      out: ["✗ DEPLOYMENT STOPPED", "array has 2324 I/Os queued, over the 200",
            "and still 2324 after 2s",
            "so nothing is being built",
            "No image was rebuilt, no container was restarted, no migration was touched"],
      notCalls: [BUILD, MIG, VERIFY, UP],
      dotenvUnchanged: true,
      lockAfter: "absent" },
  }],

  ["W8-b-drained-burst-is-warned-about-and-the-build-goes-ahead", {
    // The case the confirmation exists for: field 12 is a counter with no
    // memory, so one sample cannot tell pressure from a burst that is already
    // draining, and on the clinic's own bands every large excursion had drained
    // by the next sample (deploy.sh names the 8 s, 10-11 s and 53 s rows). The
    // diskstats file is rewritten 1 s in, so the first read says 2324 and the
    // second, 2 s later, says 1 — and the deploy must proceed.
    array: { inflight: "2324", after: { seconds: 1, inflight: "1" } },
    expect: { rc: 0,
      out: ["queued 2324 I/Os and then 1 2s later", "burst already draining",
            "array: queue 2324 then 1, load1 3.10, D-state 0",
            "DEPLOYMENT COMPLETE"],
      notOut: ["✗ DEPLOYMENT STOPPED", "and still 2324"],
      // The default state has nothing pending, so the migration container is
      // deliberately NOT run here — A1 pins that, and a `calls: [MIG]` on this
      // scenario is an assertion about a deploy the harness never asked for.
      calls: [BUILD, VERIFY, UP],
      lockAfter: "absent" },
  }],

  ["W8-c-second-arm-refusing-means-no-sleep-and-no-withdrawal", {
    // The confirmation only buys time it can spend. When the D-state leg is
    // already over its ceiling the outcome is a refusal whatever field 12 does
    // next, so the gate must report the queue number UNCONFIRMED rather than
    // sleep the confirmation interval to qualify it — and it must not let a queue-only
    // clearance path near a refusal that another arm earned.
    array: { inflight: "2324", after: { seconds: 1, inflight: "1" }, blocked: "67" },
    expect: { rc: 1,
      out: ["✗ DEPLOYMENT STOPPED", "67 processes are stuck in D-state",
            "array has 2324 I/Os queued"],
      notOut: ["and still 2324", "burst already draining", "DEPLOYMENT COMPLETE"],
      notCalls: [BUILD, MIG, VERIFY, UP],
      dotenvUnchanged: true,
      lockAfter: "absent" },
  }],

  ["W8-d-a-second-reading-that-cannot-be-taken-fails-closed", {
    // The confirmation must not become a way to escape the arm it confirms. If
    // the array was visible on the first look and is NOT on the second — the
    // md rows gone, /proc/diskstats unreadable, whatever else happened — then
    // "no number" is not evidence that the queue drained, and the deploy that
    // would have been refused on one sample must still be refused on two. So
    // the refusal here is the queue-only refusal, unconfirmed and unsoftened,
    // with no sentence claiming a second figure the script never read.
    array: { inflight: "2324", after: { seconds: 1, raw: "253   0 dm-0 1 1 1 1 1 1 1 1 1 1 1\n  8   0 sda 1 1 1 1 1 1 1 1 1 1 1 1\n" } },
    expect: { rc: 1,
      out: ["✗ DEPLOYMENT STOPPED", "array has 2324 I/Os queued, over the 200",
            "so nothing is being built"],
      notOut: ["burst already draining", "and still", "DEPLOYMENT COMPLETE"],
      notCalls: [BUILD, MIG, VERIFY, UP],
      dotenvUnchanged: true,
      lockAfter: "absent" },
  }],

  ["W9-a-D-state-storm-is-refused-and-named-as-the-array", {
    // 67 is a stress value, not a transcription: `/proc/stat` `procs_blocked`
    // has only ever been seen at 0-3 in clinic hours here and 0-6 across the 52
    // post-wedge night samples (tmp/nas-samples-2211b.csv, whose `procsBlocked`
    // column is that same line — tmp/probe-current.sh:144). The "67-81" figure
    // an earlier draft of this file quoted as a 22 Nov reading was `blockedRecs`,
    // a cumulative `dmesg | grep -c` count that only grows. What this scenario
    // actually pins is the refusal's WORDING, and that is the part an operator
    // needs: phoned at 01:30 with "the daemon is dead", the log has to say the
    // cause is rarely Docker and name what is queueing, not point at dockerd.
    array: { blocked: "67", load1: "31.40" },
    expect: { rc: 1,
      out: ["✗ DEPLOYMENT STOPPED", "67 processes are stuck in D-state",
            "load average is 31.40, over the 25",
            "The cause is rarely Docker"],
      notCalls: [BUILD],
      dotenvUnchanged: true },
  }],

  ["W10-the-calm-band-builds-and-prints-what-it-read", {
    // The affirmative side of the new arms, and the field-arithmetic pin: the
    // number printed must be md2's queue depth (5), not dm-0's (777), not a
    // member disk's (999), and not sectors-written from another column. Every
    // decoy in CALM_DISKSTATS is bigger than 200 on purpose, so any of those
    // mistakes turns this green scenario into a refused deploy.
    expect: { rc: 0,
      out: ["array: queue 5, load1 3.10, D-state 0", "DEPLOYMENT COMPLETE"],
      calls: [BUILD, UP] },
  }],

  ["W11-an-array-it-cannot-read-is-reported-never-refused", {
    // "Signal unavailable" must never become "unsafe". On MSYS here, and on any
    // host without software RAID, the three files simply are not there; a gate
    // that refused on an empty reading would stop every deploy from a laptop and
    // every non-Synology box, and a gate that stops working on the happy path is
    // a gate the clinic overrides. The operator is told it could not see.
    array: { absent: true },
    expect: { rc: 0,
      out: ["array: queue unreadable, load1 unreadable, D-state unreadable",
            "DEPLOYMENT COMPLETE"],
      notOut: ["✗ DEPLOYMENT STOPPED"],
      calls: [BUILD, UP] },
  }],

  ["W12-a-rehearsal-predicts-the-array-refusal", {
    // Same contract as W7 and the reason it exists: --check is run from a laptop
    // and from a terminal at 23:00 to find out whether tonight's deploy would
    // go ahead. If the array arm only spoke up in the real run, the rehearsal
    // would say "COMPLETE" and the deploy would then stop.
    //
    // The confirmation runs in rehearsal too, for the same reason in the other
    // direction: a rehearsal that sleeps only in the real path predicts STOP for
    // a box that would have been allowed to build, and the operator plans the
    // night around a refusal that was never coming.
    args: ["--check"],
    array: { inflight: "2324" },
    expect: { rc: 0,
      out: ["A real run would STOP right here", "array has 2324 I/Os queued",
            "and still 2324 after 2s",
            "REHEARSAL COMPLETE"],
      notOut: ["✗ DEPLOYMENT STOPPED", "DEPLOYMENT COMPLETE"],
      notCalls: [BUILD, MIG, VERIFY, UP, PIN] },
  }],

  ["W12-b-rehearsal-does-not-predict-a-stop-the-real-run-would-clear", {
    // The other half of the same contract, and the half that would otherwise be
    // a lie: on a burst that drains, --check must not announce a STOP that
    // `--yes` would not perform. Both legs see the same two samples, so both
    // legs reach the same verdict, and which one this scenario is proving is
    // recorded in the output rather than assumed.
    args: ["--check"],
    array: { inflight: "2324", after: { seconds: 1, inflight: "1" } },
    expect: { rc: 0,
      out: ["queued 2324 I/Os and then 1 2s later", "REHEARSAL COMPLETE"],
      notOut: ["A real run would STOP right here", "✗ DEPLOYMENT STOPPED",
               "DEPLOYMENT COMPLETE"],
      notCalls: [BUILD, MIG, VERIFY, UP, PIN] },
  }],

  ["W13-a-a-slow-but-legal-engine-must-not-put-words-in-the-queue-arm", {
    // This scenario exists because the two that named mutant DA6 could only
    // catch it by luck. DA6 keeps the queue arm's shape and swaps its
    // instrument for `$ms`, the daemon's answer time, compared against the
    // queue ceiling of 200. W8-a and W12-a leave the engine at its default —
    // an instant answer — so whether the mutant fired depended on whether this
    // box spent more than 200 ms spawning the stub. Measured: the 16:03-16:20
    // IST battery killed DA6, the 16:21-16:39 IST battery (tmp/behav-run-2311g.log)
    // reported it SURVIVED with an empty killed-by list, and the two runs'
    // deploy.sh differ by one comment line and nothing else. A proof that
    // depends on scheduler luck is not a proof.
    //
    // Pinned instead: `ps.sleep` 0.9 is comfortably over the 200 ms the queue
    // ceiling turns into for the mutant, and comfortably under the 5,000 ms the
    // latency arm refuses at, so the real script must reach the build and say
    // nothing about a queue. The array is the calm fixture (md2 field 12 = 5),
    // which means DA6 can only enter its arm, sleep the confirmation interval,
    // and then print a sentence accusing an array of holding 5 I/Os — plus a
    // "queue 5 then 5" reading it never earned. Those words are the failure.
    state: { "ps.sleep": "0.9" },
    expect: { rc: 0,
      out: ["Docker engine answered", "array: queue 5,", "DEPLOYMENT COMPLETE"],
      notOut: ["I/Os queued", "burst already draining", "queue 5 then",
               "✗ DEPLOYMENT STOPPED"],
      calls: [BUILD, VERIFY, UP] },
  }],

  // ── X: the pinned address this deploy asks for ────────────────────────────
  // docker-compose.override.yml pins each service's address so that no request
  // the ERP makes has to be answered by Docker's embedded DNS. Docker refuses
  // a pinned address on a network it allocated itself, and that refusal does
  // not fail the deploy — it fails the RECREATE, because compose removes the
  // running api and web before it creates the new ones. So the gate has to
  // ask the engine before anything is stopped. These scenarios pin its three
  // answers: refuse (stop before the recreate), accept (carry on), and
  // nothing pinned at all (no probe, because there is nothing to guard).
  ["X1-the-engine-refuses-a-pinned-address-so-nothing-is-recreated", {
    state: { "compose-config.json": '{"services":{"api":{"networks":{"default":{"ipv4_address":"192.168.112.5"}}}}}',
      "network-subnet": "192.168.112.0/20", "probe.rc": "1",
      "probe.err": "Error response from daemon: user specified IP address is supported only when connecting to networks with user configured subnets" },
    expect: { rc: 1,
      out: ["will not hand out the pinned address", "no ERP at all", "Nothing has been deployed"],
      // The recreate is the whole danger: the api and the web are removed and
      // never come back. So nothing that touches them may have run.
      notCalls: [BUILD, MIG, VERIFY, UP] },
  }],

  ["X2-the-engine-takes-the-pinned-address-and-the-deploy-goes-through", {
    // The affirmative side, and the one that keeps the happy path honest: the
    // question is actually asked, it is asked BEFORE the build, and a deploy
    // that pins an address is not stopped by a network that accepts one.
    state: { "compose-config.json": '{"services":{"api":{"networks":{"default":{"ipv4_address":"192.168.112.5"}}}}}',
      "network-subnet": "192.168.112.0/20", "probe.rc": "0" },
    expect: { rc: 0,
      out: ["will hand out a pinned address on care-erp-github_default", "DEPLOYMENT COMPLETE"],
      calls: ["run --rm --network care-erp-github_default --ip"],
      order: ["run --rm --network care-erp-github_default --ip", BUILD, UP] },
  }],

  ["X3-a-rehearsal-predicts-the-refusal-instead-of-stopping", {
    // The point of `--check` is to predict a real run. This refusal is the one
    // a rehearsal exists to surface: it is reported, and nothing is stopped —
    // including, unlike every other refusal here, the exit status.
    args: ["--check"],
    state: { "compose-config.json": '{"services":{"api":{"networks":{"default":{"ipv4_address":"192.168.112.5"}}}}}',
      "network-subnet": "192.168.112.0/20", "probe.rc": "1",
      "probe.err": "Error response from daemon: user specified IP address is supported only when connecting to networks with user configured subnets" },
    expect: { rc: 0,
      out: ["A real run would STOP right here", "REHEARSAL COMPLETE"],
      notOut: ["✗ DEPLOYMENT STOPPED"],
      notCalls: [BUILD, MIG, VERIFY, UP, PIN] },
  }],

  ["X4-nothing-is-pinned-so-the-gate-asks-nothing", {
    // Before the override there was no pinned address and no gate, and the
    // deploy must not invent a probe for one.
    expect: { rc: 0, out: ["DEPLOYMENT COMPLETE"], notCalls: ["run --rm --network"] },
  }],

  ["X5-a-network-docker-allocated-itself-is-still-probed", {
    // The fault this gate guards is a network Docker allocated itself — and
    // such a network declares NO range anywhere: its IPAM config is empty.
    // A gate that read the range only from IPAM.Config would find nothing
    // there, stand down, and wave the deploy straight into the refusal that
    // takes the clinic's ERP away. The range is visible on the addresses of
    // the containers attached to it, and that is where the probe looks.
    state: { "compose-config.json": '{"services":{"api":{"networks":{"default":{"ipv4_address":"192.168.112.5"}}}}}',
      "network-no-ipam": "1", "network-containers": "172.21.0.3/16 172.21.0.2/16 ",
      "probe.rc": "1",
      "probe.err": "Error response from daemon: user specified IP address is supported only when connecting to networks with user configured subnets" },
    expect: { rc: 1,
      // The range in the message is the one read off the containers, which is
      // the proof that the fallback ran and not merely the IPAM path.
      out: ["will not hand out the pinned address", "172.21.0.0/16", "no ERP at all", "Nothing has been deployed"],
      notCalls: [BUILD, MIG, VERIFY, UP] },
  }],

  ["X6-the-compose-file-alone-is-enough-to-guard", {
    // The override is the file that ships the pinned address; the merged
    // config is only compose's view of it. If that view cannot be read, the
    // file still says what is pinned, and the gate must not stand down —
    // a gate that stands down on a file it cannot read is a gate that is off.
    checkoutFiles: { "docker-compose.override.yml": "services:\n  api:\n    networks:\n      default:\n        ipv4_address: 192.168.112.5\n" },
    state: { "network-subnet": "192.168.112.0/20", "probe.rc": "0" },
    expect: { rc: 0,
      out: ["will hand out a pinned address on care-erp-github_default", "DEPLOYMENT COMPLETE"],
      calls: ["run --rm --network care-erp-github_default --ip"] },
  }],

  // ── Z: the build layers a finished deploy leaves behind ───────────────────
  // Each deploy replaces its own image and strands the old layers as untagged
  // ("dangling") images: two on 2026-11-26 left 22, and 1,658 by 2026-10-27, at
  // which point a Container Manager restart spent over six minutes inventoring
  // them. Clearing them is only safe in the shape `nas-prune-dangling.sh` uses —
  // batched, no `--force`, after the clinic is already back up — so these
  // scenarios run the REAL script body under the stubs rather than a paraphrase.
  // `PRUNE_SLEEP: "true"` is the same wait-pin every other sleep here carries:
  // the stub answers the same ids each round, so without it the rounds alone
  // would cost 6 × 20 s against a 60 s ceiling, and a suite stall would read as
  // a script bug.
  ["Z1-a-finished-deploy-clears-the-layers-it-just-created", {
    checkoutFiles: { [PRUNE_REL]: PRUNE_BODY },
    env: { PRUNE_SLEEP: "true" },
    // The stub answers the SAME three ids on every round, so the assertions are
    // about the first round and the call sequence rather than a final tally:
    // "the prune deleted what it was told about" is the claim here, not "the
    // box ended with nothing dangling", which this fixture cannot express.
    state: { "images-dangling": "aaa111\nbbb222\nccc333\n" },
    expect: { rc: 0,
      out: ["DEPLOYMENT COMPLETE", "prune: 3 dangling images", "prune: round 1 done (removed 3"],
      calls: ["docker images --filter dangling=true", "docker rmi aaa111", "docker rmi ccc333"],
      // The two shapes that cost this box a crash, and the one that yanks an
      // image out from under a running container. All three are call-sequence
      // facts, so they hold even on the arm where the deletes succeed.
      notCalls: ["docker rmi --force", "docker rmi -f", "docker image prune", "docker system df"] },
  }],

  ["Z2-a-refused-image-is-counted-not-forced", {
    // `rmi.rc` 1 is the engine saying it will not delete: a container still
    // uses that layer. The prune must move on with a note, must still exit 0,
    // and must never escalate to --force to make the message go away.
    checkoutFiles: { [PRUNE_REL]: PRUNE_BODY },
    env: { PRUNE_SLEEP: "true" },
    state: { "images-dangling": "ddd444\n", "rmi.rc": "1" },
    expect: { rc: 0,
      out: ["DEPLOYMENT COMPLETE", "prune: 1 dangling images",
            "prune: round 1 done (removed 0, refused 1)", "1 left dangling",
            "the refusals are images a container still uses"],
      calls: ["docker rmi ddd444"],
      notCalls: ["docker rmi --force", "docker rmi -f"] },
  }],

  ["Z3-a-rehearsal-prunes-nothing", {
    // A rehearsal builds nothing, so it strands nothing; deleting images during
    // a read-only walk would make `--check` a mutation. This is also the arm
    // that catches a prune placed before the rehearsal's own `return`.
    selfCopy: true, args: ["--check"],
    checkoutFiles: { [PRUNE_REL]: PRUNE_BODY },
    env: { PRUNE_SLEEP: "true" },
    state: { "images-dangling": "aaa111\n" },
    expect: { rc: 0, out: ["REHEARSAL COMPLETE"],
      notOut: ["prune:"],
      notCalls: ["docker images --filter dangling=true", "docker rmi"] },
  }],

  ["Z4-one-deploy-can-leave-the-layers-alone", {
    // The escape hatch has to be observable, or a future edit that drops the
    // check turns "skip this one" into "delete anyway".
    checkoutFiles: { [PRUNE_REL]: PRUNE_BODY },
    env: { PRUNE_SLEEP: "true", PRUNE_AFTER_DEPLOY: "0" },
    state: { "images-dangling": "aaa111\n" },
    expect: { rc: 0, out: ["DEPLOYMENT COMPLETE", "PRUNE_AFTER_DEPLOY=0"],
      notCalls: ["docker images --filter dangling=true", "docker rmi"] },
  }],

  ["Z5-a-checkout-without-the-prune-script-still-completes", {
    // The script appeared after the last deploy some boxes ran, and a missing
    // helper must never read as a failed deploy: the clinic is already serving
    // the new commit. Untidy, not dangerous — and it says which.
    env: { PRUNE_SLEEP: "true" },
    state: { "images-dangling": "aaa111\n" },
    expect: { rc: 0,
      out: ["DEPLOYMENT COMPLETE", "in the checkout, so the build layers stay",
            "nothing was deleted and the deploy is done"],
      notCalls: ["docker images --filter dangling=true", "docker rmi"] },
  }],

  ["Z6-a-prune-that-dies-cannot-fail-a-finished-deploy", {
    // Not the "image is still in use" arm (Z2), which the helper handles itself:
    // this is the helper itself dying, e.g. the daemon not answering at all. The
    // seam's pipeline runs under `set -euo pipefail`, so without the discarded
    // status a mid-delete death would reach the operator as a failed deploy
    // after the clinic had already been switched to the new commit.
    checkoutFiles: { [PRUNE_REL]: "#!/bin/bash\nprintf 'prune: simulated death\\n'\nexit 7\n" },
    env: { PRUNE_SLEEP: "true" },
    state: { "images-dangling": "aaa111\n" },
    expect: { rc: 0, out: ["DEPLOYMENT COMPLETE", "prune: simulated death"],
      lockAfter: "absent" },
  }],

  // ── P: the pinned address the running stack actually holds ────────────────
  // Measured on the clinic's box at 03:00 IST on 2026-11-26. An outage recovery
  // had recreated care-db and care-redis without compose, so the override's pins
  // never reached them and the allocator handed the pair each other's address.
  // care-api — created WITH the override — kept dialling the pins, which meant it
  // was talking to Redis on 5432 and Postgres on 6379. Every container reported
  // Up (healthy) and /erp/ served 200; the migration pre-flight was the thing that
  // noticed, and it blamed a healthy database for 60 seconds. These scenarios
  // cover the gate's whole decision table: the drift it must stop, the same drift
  // under --check, the healthy box it must keep out of the way, and the three
  // states where it simply cannot see (no entry, no hosts file, no container).
  ["P1-db-and-redis-are-on-each-others-addresses-so-nothing-is-deployed", {
    state: { "ip-care-db": "192.168.112.2", "ip-care-redis": "192.168.112.3",
      "ipam-care-db": '{"bridge":{"IPAMConfig":null,"NetworkID":"n"}}',
      "ipam-care-redis": '{"bridge":{"IPAMConfig":null,"NetworkID":"n"}}' },
    expect: { rc: 1,
      out: ["A pinned address has drifted",
            // Both halves of the lie, side by side: what the api dials, and what
            // is actually there to answer.
            "db: care-api dials 192.168.112.3, care-db answers on 192.168.112.2",
            "redis: care-api dials 192.168.112.2, care-redis answers on 192.168.112.3",
            "carry no IPAMConfig entry",
            "Nothing has been deployed",
            // The recovery that was rehearsed and measured that same night.
            "docker compose -p care-erp-github up -d --no-deps db",
            "Stop BOTH before starting either"],
      // Before the checkout moves and before the engine is handed anything: the
      // migration check is the step this gate exists to precede.
      notCalls: ["git merge", CHECK, BUILD, MIG, VERIFY, UP],
      notOut: ["DEPLOYMENT COMPLETE"],
      // The refusal's own commands are executed by the harness against a real
      // seeded lock, so "we documented the recovery" is a measured claim here: the
      // last printed lock hint must clear `/tmp/care-deploy.lock/pid` AND the
      // directory. And this stop, like every stop before the cutover, has to give
      // the lock back — a leaked lock disarms the recovery guard.
      recoveryClearsLock: true, lockAfter: "absent" },
  }],

  ["P2-a-rehearsal-predicts-the-drift-instead-of-stopping", {
    args: ["--check"],
    state: { "ip-care-db": "192.168.112.2", "ip-care-redis": "192.168.112.3" },
    expect: { rc: 0,
      out: ["A real run would STOP right here: a pinned address has drifted",
            "db: care-api dials 192.168.112.3, care-db answers on 192.168.112.2",
            "REHEARSAL COMPLETE"],
      notOut: ["✗ DEPLOYMENT STOPPED"],
      notCalls: [BUILD, MIG, VERIFY, UP, PIN] },
  }],

  ["P3-the-pins-hold-and-the-deploy-is-not-stopped", {
    // The healthy box, which is what this clinic is right now (measured read-only
    // on the NAS: care-db on .3, care-redis on .2, every IPAMConfig populated).
    // A gate that stops here is worse than the fault it guards, so the assertion
    // runs both ways: the two green lines are printed, the questions were actually
    // asked of the engine, and the deploy goes all the way through.
    expect: { rc: 0,
      out: ["db pinned to 192.168.112.3 by care-api, and care-db holds it",
            "redis pinned to 192.168.112.2 by care-api, and care-redis holds it",
            "DEPLOYMENT COMPLETE"],
      calls: ["exec care-api cat /etc/hosts",
              "inspect -f {{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}} care-db",
              "inspect -f {{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}} care-redis"],
      // One hosts read, not two: the pairs share a dialler, and re-reading it per
      // pair is a second `docker exec` on a box whose engine is the thing under
      // watch. The count is the proof the cache was kept.
      callCounts: { "exec care-api cat /etc/hosts": 1 },
      order: ["exec care-api cat /etc/hosts", CHECK, BUILD, UP] },
  }],

  ["P4-a-box-with-no-pins-is-reported-and-deploys", {
    // Before the override there was nothing in /etc/hosts and no gate could say
    // anything. "No entry" must read as "nothing is pinned", never as a mismatch
    // against an empty expectation — that would stop every deploy on a box that
    // has never had a pin.
    state: { "hosts-file": "127.0.0.1 localhost\n" },
    expect: { rc: 0,
      out: ['care-api\'s /etc/hosts has no "db" entry — nothing is pinned there',
            "DEPLOYMENT COMPLETE"],
      notOut: ["✗ DEPLOYMENT STOPPED", "has drifted"],
      notCalls: ["inspect -f {{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}} care-db"] },
  }],

  ["P5-an-api-whose-hosts-file-cannot-be-read-is-a-warning-not-a-stop", {
    // The api is the container being deployed: it may be mid-restart, or the
    // engine may answer with nothing. An EMPTY hosts read is modelled here rather
    // than a non-zero exec because the stub's `exec` arm answers every call from
    // one state file — a global exec failure would also silence the backup-age and
    // migration reads further down, and this scenario is about the gate, not about
    // the rest of the run. Not being able to look is not evidence of a fault, and a
    // gate that stops here would stop the deploy that a wedged api needs.
    state: { "hosts-file": "" },
    expect: { rc: 0,
      out: ["Could not read care-api's /etc/hosts", "DEPLOYMENT COMPLETE"],
      notOut: ["✗ DEPLOYMENT STOPPED"] },
  }],

  ["P6-a-container-with-no-address-is-compared-with-nothing", {
    // care-redis not on the network at all (or an engine that answers with an
    // empty address): the gate says which half it could not read and carries on.
    state: { "ip-care-redis": "" },
    expect: { rc: 0,
      out: ["Could not read care-redis's address",
            "db pinned to 192.168.112.3 by care-api, and care-db holds it",
            "DEPLOYMENT COMPLETE"],
      notOut: ["✗ DEPLOYMENT STOPPED"] },
  }],

  ["P7-a-drift-without-the-compose-tell-still-stops", {
    // The null IPAMConfig is the WHY, and it is not always there to be seen: a
    // container could hold the wrong address for another reason. The gate must act
    // on the address mismatch alone, and must not invent a cause it did not read.
    state: { "ip-care-db": "192.168.112.2" },
    expect: { rc: 1,
      out: ["db: care-api dials 192.168.112.3, care-db answers on 192.168.112.2",
            "Nothing has been deployed"],
      notOut: ["carry no IPAMConfig entry"],
      notCalls: [CHECK, BUILD, UP] },
  }],

  // ── N: the CARE→HOPE callback route survives the recreate ─────────────────
  // Measured on the clinic NAS on 2026-11-28: `integration_outbox` held 3 `dead`
  // rows, `sent=0`, every one of them `getaddrinfo ENOTFOUND hope_hospital_app`,
  // and no CARE→HOPE callback had ever succeeded. The cause was not code: the two
  // stacks are on separate compose networks, so the container name CARE dials
  // resolves nowhere. Attaching care-api to `hope_erp_network` made the receiver
  // answer HTTP 401 (unsigned probe, correct refusal), and the 3 dead rows then
  // delivered on their first re-queued attempt.
  //
  // What that fix did NOT have was a future: `compose up -d --no-deps api web`
  // creates a new container, and a manually attached network is not in the compose
  // file, so the next deploy would have undone it silently — dead-lettering again,
  // invisibly, days later. These scenarios hold the step that puts it back: the
  // attach after the recreate, the probe that proves the name resolves, the three
  // states where there is nothing to attach to, the refusal that must stay a
  // warning after the clinic has already been switched over, and the escape hatch
  // that has to be visible when it is used.
  ["N1-the-deploy-reattaches-the-api-and-proves-the-route", {
    expect: { rc: 0,
      out: ["care-api attached to hope_erp_network",
            "reaches hope_hospital_app:5000",
            "answered HTTP 401",
            // The number the desk reads, and the one that says whether tonight's
            // referrals can be delivered at all.
            "HOPE link  : proven: hope_hospital_app:5000 answers HTTP 401",
            "DEPLOYMENT COMPLETE"],
      calls: ["network inspect hope_erp_network", CONNECT, PROBE],
      // AFTER the recreate: the attach is a property of the container this run
      // built, so attaching the old one would be attaching nothing.
      order: [UP, "network inspect hope_erp_network", CONNECT, PROBE],
      notOut: ["NOT reachable", "DEPLOYMENT STOPPED"] },
  }],

  ["N2-a-box-with-no-hope-network-joins-nothing-and-says-so", {
    // This repository is deployed on boxes that have no HOPE on them. Absence is an
    // ordinary state, not a fault, so the step must ask the engine, find nothing,
    // and touch neither network nor container — while the deploy finishes.
    state: { "network-absent": "hope_erp_network" },
    expect: { rc: 0,
      out: ["No Docker network named hope_erp_network here",
            "HOPE link  : no hope_erp_network on this box",
            "DEPLOYMENT COMPLETE"],
      notCalls: [CONNECT, PROBE],
      notOut: ["NOT reachable"] },
  }],

  ["N3-a-refused-attach-warns-names-the-fix-and-never-fails-the-deploy", {
    // The engine refusing the join is a real state on this box (33 networks, and an
    // address pool that has already run out once). It lands after the cutover, so
    // treating it as a failed deploy would tell the clinic its ERP is down when it
    // is up, and would hide the one line that matters: what to run.
    state: { "network-connect.rc": "1",
      "connect.err": "Error response from daemon: Failed to Setup IP's the default route: no available addresses\n",
      "hope-probe": "ERR ENOTFOUND\n" },
    expect: { rc: 0,
      out: ["The engine refused hope_erp_network",
            // The recovery it prints must be the command that works, not a
            // description of one.
            "Fix with:  docker network connect hope_erp_network care-api",
            "HOPE link  : NOT reachable",
            "DEPLOYMENT COMPLETE"],
      notOut: ["attached to hope_erp_network"] },
  }],

  ["N4-already-attached-is-the-normal-case-not-a-refusal", {
    // Most deploys will find the attach from the last one still in place, because
    // `--no-deps api web` recreates the api only when its image changed. The
    // engine's "already exists" is therefore the common answer, and reading it as
    // a fault would warn on every healthy night.
    state: { "network-connect.rc": "1",
      "connect.err": "Error response from daemon: Endpoint 1a2b3c4d already exists\n" },
    expect: { rc: 0,
      out: ["care-api was already on hope_erp_network",
            "HOPE link  : proven: hope_hospital_app:5000 answers HTTP 401",
            "DEPLOYMENT COMPLETE"],
      notOut: ["The engine refused"] },
  }],

  ["N5-a-rehearsal-predicts-the-attach-and-changes-nothing", {
    // --check must not touch production networking: it is run in the middle of a
    // clinic day to find out what a deploy WOULD do. It says so in the plan instead.
    args: ["--check"],
    expect: { rc: 0,
      out: ["hope    : attach care-api to hope_erp_network", "REHEARSAL COMPLETE"],
      notCalls: [CONNECT, PROBE],
      notOut: ["HOPE link"] },
  }],

  ["N6-the-escape-hatch-is-observable", {
    // Same rule as PRUNE_AFTER_DEPLOY: a skip has to print, or a future edit that
    // drops the check turns "opted out once" into "never attached again".
    env: { HOPE_LINK_AFTER_DEPLOY: "0" },
    expect: { rc: 0,
      out: ["HOPE_LINK_AFTER_DEPLOY=0", "HOPE link  : not checked", "DEPLOYMENT COMPLETE"],
      notCalls: [CONNECT, PROBE] },
  }],

  ["N7-an-alias-that-is-not-a-container-name-is-refused-and-named", {
    // Both values are interpolated into a `node -e` string, so one carrying a
    // quote or a semicolon is not a hostname and must never reach the probe. Each
    // falls back to the shipped default and says which value it rejected: silently
    // escaping it would run a probe nobody configured.
    env: { HOPE_ALIAS: "hope');process.exit(0);//", HOPE_PORT: "5000;reboot" },
    expect: { rc: 0,
      out: ["is not a container name",
            "HOPE link  : proven: hope_hospital_app:5000 answers HTTP 401",
            "DEPLOYMENT COMPLETE"],
      notCalls: ["http://hope')", "http://hope_hospital_app:5000;reboot"] },
  }],
];

// ── Mutants ──────────────────────────────────────────────────────────────────
// Each is one protection removed. `count` is how many places in the script the
// target text appears — an unexpected count means the mutant silently did not
// apply, which would otherwise read as "the tests caught nothing" (a false clean
// bill of health for a defect that was never installed).
const MUTANTS = [
  { id: "A1", note: "nothing-pending no longer skips the migration container",
    from: '  if [ "$pending" = "0" ]; then\n    ok "Migrations skipped',
    to:   '  if [ "$pending" = "NEVER" ]; then\n    ok "Migrations skipped',
    count: 1, killedBy: ["A1-code-only-nothing-pending"] },

  { id: "A2", note: "a real pending migration is silently skipped",
    from: '  if [ "$pending" = "0" ]; then\n    ok "Migrations skipped',
    to:   '  if [ "$pending" != "0" ]; then\n    ok "Migrations skipped',
    count: 1, killedBy: ["A2-with-a-pending-migration", "C2-schema-changing-fresh-backup",
                         "D2-destructive-approved", "H9-rollback-pin-happens-before-build"] },

  { id: "B1", note: "the check's exit status is thrown away",
    from: "|| check_rc=$?", to: "|| check_rc=0", count: 1,
    killedBy: ["B1-applied-file-changed-12", "B2-no-migration-files-13", "B3-check-could-not-complete"] },

  { id: "B2", note: "the missing-verdict gate is disabled",
    from: '  if [ -n "$missing" ]; then', to: '  if [ -n "" ]; then', count: 1,
    killedBy: ["B4-check-says-nothing-at-all"] },

  { id: "B3", note: "'pending=all' (unreadable count) defaults to skip instead of run",
    from: '  [ -n "$pending" ] || pending=1', to: '  [ -n "$pending" ] || pending=0', count: 1,
    killedBy: ["C4-fresh-install-needs-no-backup"] },

  { id: "B4", note: "fresh-install detection never fires",
    from: "then fresh_install=1; fi", to: "then fresh_install=0; fi", count: 1,
    killedBy: ["C4-fresh-install-needs-no-backup"] },

  { id: "C1", note: "the backup-age comparison is inverted",
    from: "'BEGIN { exit !(a+0 > b+0) }'", to: "'BEGIN { exit !(b+0 > a+0) }'", count: 1,
    killedBy: ["C1-schema-changing-stale-backup", "C2-schema-changing-fresh-backup"] },

  { id: "C2", note: "the destructive backup window is inverted",
    from: "'BEGIN { exit !((a+0) * 60 > b+0) }'", to: "'BEGIN { exit !((b+0) > (a+0) * 60) }'", count: 1,
    killedBy: ["D2-destructive-approved", "D3-destructive-without-a-fresh-backup"] },

  { id: "D1", note: "destructive migrations never ask for approval",
    from: 'if [ -z "$APPROVE_DESTRUCTIVE" ]; then', to: 'if [ -n "$APPROVE_DESTRUCTIVE" ] && false; then',
    count: 1, killedBy: ["D1-destructive-needs-approval"] },

  { id: "D2", note: "destructive approval is refused even when given",
    from: 'if [ -z "$APPROVE_DESTRUCTIVE" ]; then', to: 'if [ -n "$APPROVE_DESTRUCTIVE" ]; then',
    count: 1, killedBy: ["D2-destructive-approved"] },

  { id: "D3", note: "the destructive branch is never taken",
    from: 'if [ "$destructive" = "yes" ]; then', to: 'if [ "$destructive" = "no" ]; then', count: 1,
    killedBy: ["D1-destructive-needs-approval"] },

  { id: "D4", note: "the schema-changing backup gate is never taken",
    from: 'elif [ "$schema_changing" = "yes" ]; then', to: 'elif [ "$schema_changing" = "no" ]; then',
    count: 1, killedBy: ["C1-schema-changing-stale-backup", "C2-schema-changing-fresh-backup",
                         "E2-rehearse-reports-an-old-backup-it-would-stop-on"] },

  { id: "E1", note: "--check falls through into a real deploy",
    from: '    return 0\n  fi\n\n  # ── 6/6 Pin the rollback', to: '    :\n  fi\n\n  # ── 6/6 Pin the rollback',
    count: 1, killedBy: ["E1-rehearse-builds-and-restarts-nothing"] },

  { id: "F1", note: "the dirty-tree gate is open",
    from: '  if [ -n "$dirty" ]; then', to: '  if [ -n "" ]; then', count: 1,
    killedBy: ["F1-dirty-tree-stops-before-fetch"] },

  { id: "F3", note: "the build stamp stops being exempt, so a stamped checkout blocks again",
    from: "  dirty=\"$(printf '%s\\n' \"$status_raw\" | grep -v -E '^ M (STARTUP_SCHEMA_VERIFICATION\\.md|version\\.json)$' || true)\"",
    to:   "  dirty=\"$(printf '%s\\n' \"$status_raw\" | grep -v '^ M STARTUP_SCHEMA_VERIFICATION\\.md$' || true)\"",
    count: 1, killedBy: ["F6-build-stamp-is-set-aside-not-a-blocker"] },

  { id: "F4", note: "the exemption widens to any modified tracked file",
    from: "  dirty=\"$(printf '%s\\n' \"$status_raw\" | grep -v -E '^ M (STARTUP_SCHEMA_VERIFICATION\\.md|version\\.json)$' || true)\"",
    to:   "  dirty=\"$(printf '%s\\n' \"$status_raw\" | grep -v -E '^ M ' || true)\"",
    count: 1, killedBy: ["F1-dirty-tree-stops-before-fetch", "F7-a-stamp-beside-a-real-edit-still-stops"] },

  { id: "F5", note: "the stamp is exempted but never set aside, so it survives into the merge",
    from: "  if printf '%s\\n' \"$status_raw\" | grep -q '^ M version\\.json$'; then",
    to:   "  if false; then",
    count: 1, killedBy: ["F6-build-stamp-is-set-aside-not-a-blocker"] },

  { id: "F2", note: "the deploy lock is inverted",
    from: "  if ! mkdir /tmp/care-deploy.lock 2>/dev/null; then",
    to:   "  if mkdir /tmp/care-deploy.lock 2>/dev/null; then", count: 1,
    killedBy: ["F4-another-deploy-holds-the-lock"] },

  { id: "G1", note: "a failed build is ignored and the deploy continues",
    from: "  if ! dc build api web schema-verify; then",
    to: "  if ! (dc build api web schema-verify || true); then", count: 1,
    killedBy: ["G1-build-fails"] },

  { id: "G2", note: "a failed migration is ignored and the cutover happens",
    from: "    if ! dc run --rm --no-deps db-patch-v2; then",
    to: "    if ! (dc run --rm --no-deps db-patch-v2 || true); then", count: 1,
    killedBy: ["G2-migration-fails"] },

  { id: "G3", note: "schema-verify's verdict is thrown away",
    from: "  if ! dc run --rm --no-deps schema-verify; then",
    to: "  if ! (dc run --rm --no-deps schema-verify || true); then", count: 1,
    killedBy: ["G3-schema-verify-fails"] },

  { id: "G4", note: "schema verification is skipped when no migration is pending (the checks are not optional)",
    from: "  if ! dc run --rm --no-deps schema-verify; then",
    to: '  if [ "$pending" != "0" ] && ! dc run --rm --no-deps schema-verify; then', count: 1,
    killedBy: ["A1-code-only-nothing-pending", "G3-schema-verify-fails"] },

  { id: "H1", note: "the rollback tag is never pinned",
    from: '    docker tag "${PROJECT_NAME}-api:latest" "${PROJECT_NAME}-api:${ROLLBACK_TAG}" \\',
    to:   '    : "${PROJECT_NAME}-api:latest" "${PROJECT_NAME}-api:${ROLLBACK_TAG}" \\',
    count: 1, killedBy: ["H9-rollback-pin-happens-before-build", "A2-with-a-pending-migration"] },

  { id: "H2", note: "no rollback point is recorded, so failures cannot name one",
    from: '  ROLLBACK_TAG="rollback-${RUN_ID}"', to: '  ROLLBACK_TAG=""', count: 1,
    killedBy: ["H1-api-never-becomes-healthy", "H3-nginx-not-serving", "H6-wrong-commit-running"] },

  { id: "H3", note: "one healthy container is enough (web can stay dead)",
    from: "-lt 2 ]", to: "-lt 1 ]", count: 2,
    killedBy: ["H1-api-never-becomes-healthy", "H2-web-never-becomes-healthy"] },

  { id: "H4", note: "the /api/healthz gate is dropped",
    from: '  if [ "$hz_code" != "200" ]; then', to: "  if false; then", count: 1,
    killedBy: ["H4-healthz-unhealthy", "H4b-startup-never-settles",
               "H4c-database-unreachable-names-the-recovery"] },

  // The other half of the gate: without the deadline the probe waits forever, and
  // `SCENARIO_KILL_MS` above is what makes that visible as a failure instead of as
  // a silent 20-minute CI outage. One scenario, not three, on purpose: this mutant
  // removes the only bound on the loop, so each run costs the full 60 s kill window
  // rather than a second, and the proof does not need to be paid for three times.
  { id: "HZ", note: "the readiness deadline is removed (a hung boot never ends the loop)",
    from: '    [ "$hz_waited" -ge "$READINESS_TIMEOUT" ] && break', to: "    :",
    count: 1, killedBy: ["H4b-startup-never-settles"] },

  { id: "H5", note: "the /erp/ probe is dropped",
    from: '  if ! curl -fsS --max-time 10 -o /dev/null "${base}/erp/"; then',
    to: "  if false; then", count: 1, killedBy: ["H5-erp-ui-not-served"] },

  { id: "H6", note: "the commit check compares the reported commit with itself",
    from: '  case "${POST_SHA}" in', to: '  case "${commit}" in', count: 1,
    killedBy: ["H6-wrong-commit-running"] },

  { id: "H7", note: "the API's own stale-identity flag is suppressed",
    from: '  if [ "$stale" = "true" ]; then', to: '  if [ "$stale" = "false" ]; then', count: 1,
    killedBy: ["H8-stale-identity-flagged-not-hidden"] },

  { id: "H8", note: "the before/after database identity comparison is degenerate",
    from: '  if [ "$db_now" != "$PRE_DB_STATE" ]; then', to: '  if [ "$db_now" != "$db_now" ]; then',
    count: 1, killedBy: ["H11-db-recreated-underneath-us"] },

  { id: "I1", note: "the cutover names the db service",
    from: "  dc up -d --no-deps api web", to: "  dc up -d api web db", count: 1,
    killedBy: ["A1-code-only-nothing-pending", "A2-with-a-pending-migration"] },

  { id: "I2", note: "the cutover drops --no-deps (recreate may cascade into db)",
    from: "  dc up -d --no-deps api web", to: "  dc up -d api web", count: 1,
    killedBy: ["A1-code-only-nothing-pending", "H1-api-never-becomes-healthy"] },

  // ── S: the GIT_COMMIT stamp ────────────────────────────────────────────────
  // Three refusals inside stamp_env_commit have NO mutant, on purpose, and the
  // reason is measured rather than assumed: the symlink guard, the "readable
  // regular file owned by me" guard, and the mode restore. This box cannot make
  // a symlink at all (Node's symlinkSync throws EPERM, and bash `ln -s` silently
  // writes a COPY instead, rc 0), chmod is a no-op on Windows, and every file
  // here is owned by the uid running the test — so a scenario for any of the
  // three would be green without ever exercising the branch it names. On the NAS
  // all three describe a state the clinic's box does not have: its .env is one
  // plain, readable, mode 600 file owned by the deploying uid (measured
  // 2026-11-12). The passing side of each runs in every scenario above.
  { id: "J1", note: "the stamp is never applied, so every image keeps baking the old sha",
    from: '  if stamp_env_commit "$POST_SHA"; then', to: "  if false; then", count: 1,
    killedBy: ["S1-stamps-the-commit-being-deployed", "S2-no-git-commit-key-yet-appends-one",
               "S3-duplicated-key-collapses-to-one-stamped-line"] },

  { id: "J2", note: "the stamp writes the commit that WAS deployed, not the one being deployed",
    from: '  if stamp_env_commit "$POST_SHA"; then',
    to: '  if stamp_env_commit "$PRE_SHA"; then', count: 1,
    killedBy: ["S1-stamps-the-commit-being-deployed", "S2-no-git-commit-key-yet-appends-one"] },

  { id: "J3", note: "the byte-for-byte proof that only GIT_COMMIT moved is disabled",
    from: "  if ! grep -v '^GIT_COMMIT=' \"$f\" | cmp -s - <(grep -v '^GIT_COMMIT=' \"$tmp\"); then",
    to: "  if false; then", count: 1,
    killedBy: ["S4-no-final-newline-is-left-exactly-alone"] },

  { id: "J4", note: "a duplicated GIT_COMMIT key is left for compose to guess at",
    from: '      awk \'/^GIT_COMMIT=/ { if (kept) next; kept = 1 } { print }\' "$tmp" > "$tmp2"',
    to: '      cat "$tmp" > "$tmp2"', count: 1,
    killedBy: ["S3-duplicated-key-collapses-to-one-stamped-line"] },

  { id: "J5", note: "the replace branch rewrites .env without touching the sha",
    from: '    sed "s|^GIT_COMMIT=.*|GIT_COMMIT=$sha|" "$f" > "$tmp"',
    to: '    cat "$f" > "$tmp"', count: 1,
    killedBy: ["S1-stamps-the-commit-being-deployed", "S3-duplicated-key-collapses-to-one-stamped-line"] },

  { id: "J6", note: "the append branch writes an empty file instead of the new key",
    from: "    { cat \"$f\"; printf 'GIT_COMMIT=%s\\n' \"$sha\"; } > \"$tmp\"",
    to: '    : > "$tmp"', count: 1,
    killedBy: ["S2-no-git-commit-key-yet-appends-one"] },

  { id: "J7", note: "any string is accepted as a commit sha",
    from: '  if [ "${#sha}" -ne 40 ] || [ -n "${sha//[0-9a-f]/}" ]; then',
    to: "  if false; then", count: 1,
    killedBy: ["S5-sha-of-the-wrong-shape-writes-nothing"] },

  // ── RW: the re-exec of a script its own run replaced ───────────────────────
  // RW0 costs the full 60 s kill window on purpose, exactly like HZ: an unbounded
  // `exec` has no other observable end, and a scenario that merely asserted "no
  // third run" would pass by accident if the loop ever started.
  { id: "RW0", note: "re-execs even when the checkout did not move (an exec loop)",
    from: '  if [ "$SELF_LOADED" != "$(self_fingerprint)" ]; then',
    to: "  if true; then", count: 1,
    killedBy: ["R3-an-unmoved-checkout-never-reexecs"] },

  { id: "RW1", note: "the script that was replaced keeps running the old text",
    from: '  if [ "$SELF_LOADED" != "$(self_fingerprint)" ]; then',
    to: "  if false; then", count: 1,
    killedBy: ["R1-moved-script-hands-the-run-to-the-new-text"] },

  { id: "RW2", note: "the once-only guard is gone, so a second move execs again",
    from: '    if [ "${CARE_DEPLOY_REEXEC:-}" = 1 ]; then',
    to: "    if false; then", count: 1,
    killedBy: ["R2-a-second-move-in-the-same-run-warns-instead-of-looping"] },

  // The handover's own bookkeeping: `exec` cannot carry the lock into the new
  // bash's pipeline subshell, so a run that does not release it stops its own
  // deploy on a lock nobody else is holding. Half-breaking the release is enough
  // — an rmdir on a directory that still contains `pid` leaves it in place, which
  // is exactly the mistake this mutant models.
  { id: "RW3", note: "the handover keeps the lock it is about to hand over",
    from: "      rm -f /tmp/care-deploy.lock/pid",
    to: "      :", count: 1,
    killedBy: ["R1-moved-script-hands-the-run-to-the-new-text"] },

  // Both sides of the fingerprint. A deploy that re-checks nothing (RW1) is the
  // old bug; one that checks and always acts (RW0) is an exec loop; and a run
  // that cannot tell ITS OWN earlier self from a second operator (RW2) loops.
  { id: "RW4", note: "the fingerprint is a constant, so a moved checkout is invisible",
    from: "self_fingerprint() { cksum \"$SELF_SRC\" 2>/dev/null || printf 'unreadable'; }",
    to: "self_fingerprint() { printf 'constant'; }", count: 1,
    killedBy: ["R1-moved-script-hands-the-run-to-the-new-text"] },

  // The handover's ARGUMENTS. `$@` is empty inside main() because the parse loop
  // shifted the real argv away before `main "$@"` was called, so the literal
  // `exec bash "$SELF_SRC" "$@"` is the shape that deployed the clinic on
  // 2026-11-14 while its operator was rehearsing. R4 is the only scenario that
  // both holds a flag and reaches the handover — which is why this mutant was
  // decorative until now.
  { id: "RW5", note: "the handover loses its arguments, so a --check rehearsal deploys",
    from: '      exec bash "$SELF_SRC" ${ORIG_ARGS[@]+"${ORIG_ARGS[@]}"}',
    to: '      exec bash "$SELF_SRC" "$@"', count: 1,
    killedBy: ["R4-a-rehearsal-that-moves-the-script-still-rehearses"] },

  // The deploy lock's own bookkeeping. A leaked /tmp/care-deploy.lock is not
  // untidiness — `recover-after-daemon-restart.sh` refuses to act while it exists,
  // so a leak disarms the clinic's recovery until a human notices. These four are
  // each half of the two things the release must get right: it must run on the
  // failure path, it must run at all, it must run only for OUR lock, and the
  // command it prints for a stuck lock must actually clear one.
  { id: "LK1", note: "the release stops recognising its own lock, so a refused run deletes a rival's",
    from: 'if [ "$(cat /tmp/care-deploy.lock/pid 2>/dev/null || true)" = "$$" ]; then',
    to: "if true; then", count: 1,
    killedBy: ["F4-another-deploy-holds-the-lock"] },

  { id: "LK2", note: "the lock is never given back (the bug that reached production)",
    from: "  rm -f /tmp/care-deploy.lock/pid\n  rmdir /tmp/care-deploy.lock 2>/dev/null || true",
    to: "  :\n  :", count: 1,
    killedBy: ["A1-code-only-nothing-pending", "G1-build-fails"] },

  { id: "LK3", note: "the stale-lock hint goes back to the rmdir that cannot succeed",
    from: '      "  rm -f /tmp/care-deploy.lock/pid && rmdir /tmp/care-deploy.lock" \\',
    to: '      "  rmdir /tmp/care-deploy.lock" \\', count: 1,
    killedBy: ["F4-another-deploy-holds-the-lock"] },

  // Without `|| rc=$?` the pipeline is the last thing `set -e` allows: the script
  // exits there and every release after it is dead code on exactly the paths
  // (build failed, migration failed, health gate timed out) that leak in practice.
  { id: "LK4", note: "`set -e` aborts at the pipeline, so a failing deploy never reaches the release",
    from: 'main "$@" 2>&1 | tee "$LOG" || rc=$?',
    to: 'main "$@" 2>&1 | tee "$LOG"', count: 1,
    killedBy: ["F3-cannot-fast-forward", "G1-build-fails"] },

  // What the summary tells the clinic about the outage. DT1 is the deployed
  // behaviour: the figure taken at print time, which charges every read-only check
  // after readiness to the downtime. DT2 is the one to watch, because it is what a
  // "simplification" of this change looks like — a smaller number and no account
  // of where the rest of the wall clock went.
  { id: "DT1", note: "the downtime figure goes back to `now - cutover`, so verification is billed as outage",
    from: '  printf \'  Downtime   : %ss to /api/healthz 200 (readiness passed at %s)\\n\' "$(( T_HEALTHY - T_CUTOVER ))" "$HEALTHY_CLOCK"',
    to: '  printf \'  Downtime   : %ss to /api/healthz 200 (readiness passed at %s)\\n\' "$(( $(date +%s) - T_CUTOVER ))" "$HEALTHY_CLOCK"',
    count: 1,
    killedBy: ["V1-downtime-stops-where-the-clinic-comes-back"] },

  { id: "DT2", note: "the time after readiness stops being reported at all — a smaller number, and no total",
    from: '  printf \'  Checks     : %ss of read-only verification after it, %ss since the restart\\n\' "$(( $(date +%s) - T_HEALTHY ))" "$(( $(date +%s) - T_CUTOVER ))"',
    to: "  :", count: 1,
    killedBy: ["V1-downtime-stops-where-the-clinic-comes-back"] },

  { id: "DT3", note: "the readiness stamp goes, so the figure cannot be checked against any other log",
    from: "  HEALTHY_CLOCK=$(date -u +%H:%M:%SZ)",
    to: "  HEALTHY_CLOCK=unreadable", count: 1,
    killedBy: ["V1-downtime-stops-where-the-clinic-comes-back"] },

  // The pre-build daemon gate. DG1 removes the question entirely; DG2 inverts
  // the latency arm so a healthy engine is the one that stops; DG3 keeps the
  // cut-off but loses the reason it was cut off (which is the sentence the
  // operator reads on the phone); DG4 makes the rehearsal a hard stop, the
  // mistake that teaches people to stop rehearsing; DG5 promotes the memory
  // report to a refusal — exactly what the measured thresholds refuse to do;
  // DG6 makes the documented escape hatch decorative; and DG7 leaves the gate
  // perfectly intact while moving it below the .env stamp, which is the shape
  // of most real regressions in a script like this one.
  { id: "DG1", note: "the engine is never asked before the build",
    from: "  daemon_probe real", to: "  :", count: 1,
    killedBy: ["W1-a-slow-engine-stops-the-deploy-before-the-build",
               "W2-an-engine-that-never-answers-is-cut-off-not-awaited",
               "W3-an-engine-that-refuses-the-question-is-not-built-on",
               "W6-a-calm-engine-is-asked-once-before-the-build"] },

  { id: "DG2", note: "the latency arm fires on a FAST answer instead of a slow one",
    from: '[ -n "$ms" ] && [ "$ms" -gt "$DAEMON_MAX_MS" ]',
    to: '[ -n "$ms" ] && [ "$ms" -lt "$DAEMON_MAX_MS" ]', count: 1,
    killedBy: ["A1-code-only-nothing-pending", "W1-a-slow-engine-stops-the-deploy-before-the-build"] },

  // Its killer needs `timeout(1)`: without it there is no exit 124 to translate,
  // and W2 deliberately does not assert the reason on such a box (see HAS_TIMEOUT).
  { id: "DG3", note: "the cut-off is reported as a refusal, so the operator is told the daemon said no",
    from: '  if [ "$rc" = 124 ]; then\n    reason="did not answer within ${DAEMON_PROBE_SECONDS}s (timeout ended the call)"',
    to: '  if [ "$rc" = 4 ]; then\n    reason="answered the question with exit 4"', count: 1,
    killedBy: ["W2-an-engine-that-never-answers-is-cut-off-not-awaited"] },

  { id: "DG4", note: "a rehearsal stops dead on a slow engine instead of predicting it",
    from: '  if [ "$mode" = rehearse ]; then', to: "  if false; then", count: 1,
    killedBy: ["W7-a-rehearsal-names-the-refusal-it-would-have-made"] },

  { id: "DG5", note: "low MemAvailable becomes a refusal rather than a report",
    from: '    warn "MemAvailable is ${mem} MB (under ${DAEMON_MEM_WARN_MB} MB).',
    to: '    die "MemAvailable is ${mem} MB (under ${DAEMON_MEM_WARN_MB} MB).', count: 1,
    killedBy: ["W5-a-low-memory-box-is-reported-never-refused"] },

  { id: "DG6", note: "DEPLOY_SKIP_DAEMON_GATE=1 is read but never honoured",
    from: '  if [ "${DEPLOY_SKIP_DAEMON_GATE:-0}" = 1 ]; then', to: "  if false; then", count: 1,
    killedBy: ["W4-the-override-is-the-only-way-past-it-and-says-so"] },

  { id: "DG7", note: "the gate runs after .env has already been stamped",
    from: '  daemon_probe real\n\n  info "Stamping the build identity into .env"\n  if stamp_env_commit "$POST_SHA"; then',
    to: '  info "Stamping the build identity into .env"\n  if stamp_env_commit "$POST_SHA"; then\n    daemon_probe real', count: 1,
    killedBy: ["W1-a-slow-engine-stops-the-deploy-before-the-build",
               "W2-an-engine-that-never-answers-is-cut-off-not-awaited",
               "W3-an-engine-that-refuses-the-question-is-not-built-on"] },

  // ── The array arms. Eight ways to fake one of these verdicts, and the
  // scenario that witnesses each: DA1 removes the queue arm's decision; DA2
  // inverts it so a quiet array is the suspicious one; DA3 reads the WRONG
  // COLUMN of /proc/diskstats — sectors-written instead of I/Os-in-progress,
  // which is the exact arithmetic mistake this gate was written to stop making
  // again, and the decoy fixtures are what catch it; DA4 keeps the reading and
  // loses the decision for the D-state arm; DA5 turns "cannot see" into
  // "unsafe", the failure that would stop every laptop and every non-RAID box;
  // and DA6 reads the daemon's answer time where the array's queue depth lives
  // — a swap that is invisible unless a scenario pins an engine that answers
  // slowly over an idle array, which is W13-a (see the note there for why the
  // two scenarios that used to name it could only catch it by scheduler luck).
  { id: "DA1", note: "the queue depth is read and printed but never refuses",
    from: '  if [ -n "$inflight" ] && awk -v a="$inflight" -v b="$DAEMON_MD_INFLIGHT_MAX" \'BEGIN { exit !(a + 0 > b + 0) }\'; then',
    to: "  if false; then", count: 1,
    killedBy: ["W8-a-queueing-array-stops-the-build-on-a-fast-engine",
               "W12-a-rehearsal-predicts-the-array-refusal"] },

  { id: "DA2", note: "the queue arm fires on an IDLE array instead of a queueing one",
    from: '  if [ -n "$inflight" ] && awk -v a="$inflight" -v b="$DAEMON_MD_INFLIGHT_MAX" \'BEGIN { exit !(a + 0 > b + 0) }\'; then',
    to: '  if [ -n "$inflight" ] && awk -v a="$inflight" -v b="$DAEMON_MD_INFLIGHT_MAX" \'BEGIN { exit !(a + 0 < b + 0) }\'; then', count: 1,
    killedBy: ["W10-the-calm-band-builds-and-prints-what-it-read",
               "W8-a-queueing-array-stops-the-build-on-a-fast-engine"] },

  { id: "DA3", note: "field 10 (sectors written) is read as the queue depth",
    from: '{ if (seen == 0 || $12 + 0 > m + 0) { m = $12; seen = 1 } }',
    to: '{ if (seen == 0 || $10 + 0 > m + 0) { m = $10; seen = 1 } }', count: 1,
    killedBy: ["W10-the-calm-band-builds-and-prints-what-it-read",
               "W8-a-queueing-array-stops-the-build-on-a-fast-engine"] },

  { id: "DA4", note: "the D-state count is measured and then thrown away",
    from: '    reason="${reason:+$reason; }${blocked} processes are stuck in D-state',
    to: '    blocked_said="${reason:+$reason; }${blocked} processes are stuck in D-state', count: 1,
    killedBy: ["W9-a-D-state-storm-is-refused-and-named-as-the-array"] },

  { id: "DA5", note: "an unreadable reading defaults to a number that refuses",
    from: '  if [ -n "$blocked" ] && awk -v a="$blocked"',
    to: '  if awk -v a="${blocked:-999999}"', count: 1,
    killedBy: ["W11-an-array-it-cannot-read-is-reported-never-refused"] },

  { id: "DA6", note: "the queue arm compares the daemon's latency to the queue ceiling — the right shape, the wrong instrument",
    from: '  if [ -n "$inflight" ] && awk -v a="$inflight" -v b="$DAEMON_MD_INFLIGHT_MAX" \'BEGIN { exit !(a + 0 > b + 0) }\'; then',
    to: '  if [ -n "$ms" ] && awk -v a="$ms" -v b="$DAEMON_MD_INFLIGHT_MAX" \'BEGIN { exit !(a + 0 > b + 0) }\'; then', count: 1,
    // W13-a is the load-independent witness; W8-a/W12-a only fire when the
    // default stub answers under 200 ms, which this box does not guarantee.
    killedBy: ["W13-a-a-slow-but-legal-engine-must-not-put-words-in-the-queue-arm",
               "W8-a-queueing-array-stops-the-build-on-a-fast-engine",
               "W12-a-rehearsal-predicts-the-array-refusal"] },

  { id: "DA7", note: "the D-state count is read from /proc/vmstat, which is where it is NOT",
    // The bug this harness was blind to: the first draft of the arm read vmstat,
    // which on the clinic NAS has 95 lines and no procs_blocked at all, so the
    // variable expanded to empty, the gate printed "unreadable", and it refused
    // nothing forever. Because the harness used to hand the script a per-FILE
    // seam, it had been supplying a vmstat that DID contain the line, and every
    // scenario passed. This mutant is only expressible now that the script picks
    // the file itself out of a directory of real bodies.
    from: 'blocked="$(awk \'/^procs_blocked[[:space:]]/ { print $2 }\' "$PROC_DIR/stat" 2>/dev/null',
    to:   'blocked="$(awk \'/^procs_blocked[[:space:]]/ { print $2 }\' "$PROC_DIR/vmstat" 2>/dev/null', count: 1,
    killedBy: ["W9-a-D-state-storm-is-refused-and-named-as-the-array",
               "W10-the-calm-band-builds-and-prints-what-it-read"] },

  { id: "DA8", note: "the first md* line is taken as the array instead of the busiest one",
    // On the NAS the volumes are md1 (system) and md122 (volume1) and a build
    // writes into md122, so "the md device the array is on" cannot be whichever
    // one /proc lists first. md0 is listed before md2 in both fixtures, so this
    // mutant reads a quiet 1 and lets the storm through.
    from: '{ if (seen == 0 || $12 + 0 > m + 0) { m = $12; seen = 1 } }',
    to:   '{ if (seen == 0) { m = $12; seen = 1 } }', count: 1,
    killedBy: ["W8-a-queueing-array-stops-the-build-on-a-fast-engine",
               "W12-a-rehearsal-predicts-the-array-refusal"] },

  // ── DQ: the second sample. The arms above all decide on ONE reading; the
  // queue arm now decides on two, because field 12 has no memory and the whole
  // burst-vs-pressure distinction lives in the gap between them. Seven ways to
  // fake that, and the scenarios that witness each: DQ1 keeps the re-read but
  // pays no time for it, so it re-reads the SAME instant and a draining burst
  // refuses; DQ2 compares the second sample the wrong way round, which inverts
  // both halves of the contract at once; DQ3 never calls the instrument again
  // and copies the first number — the most realistic failure here, because the
  // verdict, the exit code and the sentence all still look right, and only a
  // fixture that changes underneath the script between the two reads can show
  // that it is not a measurement (W8-a alone cannot tell DQ3 from the shipped
  // code; that is why W8-b exists); DQ4 sleeps even when another arm has
  // already decided, and in doing so reassigns `reason` and deletes that arm's
  // sentence, turning a refusal into a build; DQ5 lets an unreadable second
  // sample count as a drain, which is the fail-open this arm was written to
  // avoid and the one W8-d was added to witness; DQ6 keeps the decision and
  // drops the second number from the printed line, so the log no longer shows
  // why a deploy was allowed; and DQ7 makes a cleared burst a refusal, which is
  // the false positive the whole change was measured to remove.
  { id: "DQ1", note: "the confirmation re-reads immediately, so it re-reads the same instant",
    from: '      sleep "${DAEMON_MD_INFLIGHT_CONFIRM_SECONDS}"',
    to:   '      :', count: 1,
    killedBy: ["W8-b-drained-burst-is-warned-about-and-the-build-goes-ahead",
               "W8-d-a-second-reading-that-cannot-be-taken-fails-closed",
               "W12-b-rehearsal-does-not-predict-a-stop-the-real-run-would-clear"] },

  { id: "DQ2", note: "the second reading is compared the wrong way round",
    from: '      if [ -z "$inflight2" ] || awk -v a="$inflight2" -v b="$DAEMON_MD_INFLIGHT_MAX" \'BEGIN { exit !(a + 0 > b + 0) }\'; then',
    to:   '      if [ -z "$inflight2" ] || awk -v a="$inflight2" -v b="$DAEMON_MD_INFLIGHT_MAX" \'BEGIN { exit !(a + 0 < b + 0) }\'; then', count: 1,
    killedBy: ["W8-a-queueing-array-stops-the-build-on-a-fast-engine",
               "W8-b-drained-burst-is-warned-about-and-the-build-goes-ahead",
               "W12-a-rehearsal-predicts-the-array-refusal",
               "W12-b-rehearsal-does-not-predict-a-stop-the-real-run-would-clear"] },

  { id: "DQ3", note: "the second sample is a copy of the first, not a re-read",
    from: '      inflight2="$(md_inflight_peak)"',
    to:   '      inflight2="$inflight"', count: 1,
    killedBy: ["W8-b-drained-burst-is-warned-about-and-the-build-goes-ahead",
               "W8-d-a-second-reading-that-cannot-be-taken-fails-closed",
               "W12-b-rehearsal-does-not-predict-a-stop-the-real-run-would-clear"] },

  { id: "DQ4", note: "the sleep is taken even when another arm already refuses, and the reassignment erases that arm",
    from: '    if [ -n "$reason" ]; then',
    to:   '    if false; then', count: 1,
    killedBy: ["W8-c-second-arm-refusing-means-no-sleep-and-no-withdrawal"] },

  { id: "DQ5", note: "a second reading that cannot be taken is treated as a drain",
    from: '      if [ -z "$inflight2" ] ||',
    to:   '      if', count: 1,
    killedBy: ["W8-d-a-second-reading-that-cannot-be-taken-fails-closed"] },

  { id: "DQ6", note: "the printed readings show only the first sample, so the audit trail for the clearance is gone",
    from: '  readings="queue ${inflight:-unreadable}${inflight2:+ then ${inflight2}}, load1',
    to:   '  readings="queue ${inflight:-unreadable}, load1', count: 1,
    killedBy: ["W8-b-drained-burst-is-warned-about-and-the-build-goes-ahead"] },

  { id: "DQ7", note: "a burst that drained is refused anyway — the false positive this change exists to remove",
    from: '        warn "The array queued ${inflight} I/Os and then',
    to:   '        die "The array queued ${inflight} I/Os and then', count: 1,
    killedBy: ["W8-b-drained-burst-is-warned-about-and-the-build-goes-ahead",
               "W12-b-rehearsal-does-not-predict-a-stop-the-real-run-would-clear"] },

  { id: "DQ8", note: "the refusal quotes only the first sample, so nothing in the log proves a second one happened",
    from: '        reason="${queued}${inflight2:+, and still ${inflight2} after ${DAEMON_MD_INFLIGHT_CONFIRM_SECONDS}s}"',
    to:   '        reason="${queued}"', count: 1,
    killedBy: ["W8-a-queueing-array-stops-the-build-on-a-fast-engine",
               "W12-a-rehearsal-predicts-the-array-refusal"] },

  // ── X: the pinned address the deploy asks for ──────────────────────────────
  // The static-addressing gate. Docker refuses a pinned address on a network
  // it allocated itself, and compose removes the running api and web before it
  // creates the new ones — so that refusal is not a failed deploy, it is a
  // clinic with no ERP. Each of these mutants removes one of the three things
  // that stand between that refusal and the recreate.
  { id: "XG1", note: "the engine's refusal of a pinned address is a warning, not a stop",
    from: '    die "The Docker engine will not hand out the pinned address this deploy asks for." \\',
    to: '    warn "The Docker engine will not hand out the pinned address this deploy asks for." \\', count: 1,
    killedBy: ["X1-the-engine-refuses-a-pinned-address-so-nothing-is-recreated"] },

  { id: "XG2", note: "the static-addressing gate never runs",
    from: '  info "4b/6  Static addressing"\n  static_addressing_preflight\n', to: '', count: 1,
    killedBy: ["X1-the-engine-refuses-a-pinned-address-so-nothing-is-recreated",
               "X2-the-engine-takes-the-pinned-address-and-the-deploy-goes-through"] },

  { id: "XG3", note: "the refusal is matched by a phrase the engine never says",
    from: '      *"user specified IP address"*) refusal="$out"; break ;;',
    to: '      *"a refusal that is not the one"*) refusal="$out"; break ;;', count: 1,
    killedBy: ["X1-the-engine-refuses-a-pinned-address-so-nothing-is-recreated"] },

  { id: "XG4", note: "a pinned address declared in the compose file is not noticed",
    from: "    if grep -q 'ipv4_address' \"$f\"; then pinned=1; fi",
    to:   "    if grep -q 'a_key_no_compose_file_declares' \"$f\"; then pinned=1; fi", count: 1,
    killedBy: ["X6-the-compose-file-alone-is-enough-to-guard"] },

  { id: "XG5", note: "the range of a network Docker allocated itself is read from a format it never answers",
    from: "{{range .Containers}}{{.IPv4Address}} {{end}}",
    to:   "{{range .NothingAtAll}}{{.IPv4Address}} {{end}}", count: 1,
    killedBy: ["X5-a-network-docker-allocated-itself-is-still-probed"] },

  // ── PG: the pinned address the stack actually holds ───────────────────────
  // The 26 Nov failure was not a missing container or a dead daemon: every tile
  // said healthy while the api dialled Redis on 5432. Each mutant takes one of
  // the five decisions that gate makes and puts back the version that let it
  // happen — including the two that would make a working gate refuse a healthy
  // clinic, which is the other way this family of gates earns a reputation for
  // lying and gets switched off.
  { id: "PG1", note: "the pin-drift gate never runs",
    from: '  info "2b/6  Pinned addressing"\n  pinned_address_drift\n', to: '', count: 1,
    killedBy: ["P1-db-and-redis-are-on-each-others-addresses-so-nothing-is-deployed",
               "P3-the-pins-hold-and-the-deploy-is-not-stopped"] },

  { id: "PG2", note: "a drifted pin is reported and the deploy continues anyway",
    from: '  die "A pinned address has drifted, so ${API_CONTAINER} is dialling the wrong container." \\',
    to:   '  warn "A pinned address has drifted, so ${API_CONTAINER} is dialling the wrong container." \\',
    count: 1,
    killedBy: ["P1-db-and-redis-are-on-each-others-addresses-so-nothing-is-deployed",
               "P7-a-drift-without-the-compose-tell-still-stops"] },

  { id: "PG3", note: "the drift is compared against itself, so nothing can ever disagree",
    from: '    if [ "$want" = "$have" ]; then', to: '    if [ "$want" = "$want" ]; then', count: 1,
    killedBy: ["P1-db-and-redis-are-on-each-others-addresses-so-nothing-is-deployed"] },

  { id: "PG4", note: "the comparison is inverted, so the healthy clinic is refused",
    from: '    if [ "$want" = "$have" ]; then', to: '    if [ "$want" != "$have" ]; then', count: 1,
    killedBy: ["P3-the-pins-hold-and-the-deploy-is-not-stopped",
               "P2-a-rehearsal-predicts-the-drift-instead-of-stopping"] },

  { id: "PG5", note: "a hosts file that cannot be read stops the deploy",
    from: '      warn "Could not read ${hoster}\'s /etc/hosts, so the pin check could not ask what it dials \\"${name}\\"."\n      continue',
    to:   '      die "Could not read ${hoster}\'s /etc/hosts." "The pin check cannot see, so the deploy stops."',
    count: 1,
    killedBy: ["P5-an-api-whose-hosts-file-cannot-be-read-is-a-warning-not-a-stop"] },

  { id: "PG6", note: "the compose-created tell is required, so a drift with a populated IPAMConfig slips",
    from: '  [ -n "$drifted" ] || return 0',
    to:   '  [ -n "$outside" ] || return 0', count: 1,
    killedBy: ["P7-a-drift-without-the-compose-tell-still-stops"] },

  { id: "PG7", note: "the api's address is read from the dialler instead of the peer",
    from: 'have="$(docker inspect -f \'{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}\' "$peer"',
    to:   'have="$(docker inspect -f \'{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}\' "$hoster"',
    count: 1,
    killedBy: ["P1-db-and-redis-are-on-each-others-addresses-so-nothing-is-deployed",
               "P3-the-pins-hold-and-the-deploy-is-not-stopped",
               "P6-a-container-with-no-address-is-compared-with-nothing"] },

  // ── RI: "what is deployed now" is the containers' answer, not Git's ───────
  // The heading every operator reads first. Each mutant puts back one of the
  // four ways the script used to name the CHECKOUT as if it were the running
  // code, which is exactly what it did on the clinic's box at
  // 2026-11-23T04:43:15Z (checkout 35818265…, care-api serving fccc0248a747).
  { id: "RI1m", note: "the rehearsal's closing line reads the running commit off Git again",
    from: "    printf '  The clinic is still running %s\\n' \"$RUNNING_DESC\"",
    to:   "    printf '  The clinic is still running the images from %s (that is what the containers hold, not Git).\\n' \"$(git rev-parse --short \"$PRE_SHA\")\"",
    count: 1,
    killedBy: ["RI1-rehearsal-names-the-containers-not-the-checkout",
               "RI3-an-unanswered-api-is-reported-as-unknown-not-as-git",
               "R4-a-rehearsal-that-moves-the-script-still-rehearses"] },

  { id: "RI2m", note: "the failed-build advice names the commit Git holds, not the one serving",
    from: "      \"The clinic is still serving ${RUNNING_DESC}. That is what the containers hold, not where Git points, so leave the checkout where it is.\" \\",
    to:   "      \"The clinic is still serving $(printf '%.12s' \"$PRE_SHA\"). That is what the containers hold, not where Git points, so leave the checkout where it is.\" \\",
    count: 1,
    killedBy: ["RI2-a-failed-build-advises-the-commit-the-clinic-actually-serves"] },

  { id: "RI3m", note: "when /api/health cannot answer, the script quotes Git as if it had",
    from: "    RUNNING_DESC=\"unknown — /api/health reported no commit, so this run cannot name the running commit from a container\"",
    to:   "    RUNNING_DESC=\"$(printf '%.12s' \"$PRE_SHA\")\"",
    count: 1,
    killedBy: ["RI3-an-unanswered-api-is-reported-as-unknown-not-as-git"] },

  { id: "RI4m", note: "the checkout-vs-running divergence is never reported",
    from: "  if [ -n \"$RUNNING_SHA\" ] && [ \"${PRE_SHA:0:${#RUNNING_SHA}}\" != \"$RUNNING_SHA\" ]; then",
    to:   "  if false; then", count: 1,
    killedBy: ["RI1-rehearsal-names-the-containers-not-the-checkout"] },

  // ── PR: the build layers a finished deploy leaves behind ───────────────────
  { id: "PR1", note: "the documented way to skip one prune stops working",
    from: '  if [ "${PRUNE_AFTER_DEPLOY:-1}" = "0" ]; then',
    to:   '  if [ "${PRUNE_AFTER_DEPLOY:-1}" = "never" ]; then', count: 1,
    killedBy: ["Z4-one-deploy-can-leave-the-layers-alone"] },

  { id: "PR2", note: "the prune refuses because the deploy still holds its own lock",
    from: '"$PRUNE_SCRIPT" --allow-locked 2>&1',
    to:   '"$PRUNE_SCRIPT" 2>&1', count: 1,
    killedBy: ["Z1-a-finished-deploy-clears-the-layers-it-just-created",
               "Z2-a-refused-image-is-counted-not-forced"] },

  { id: "PR3", note: "nothing calls the prune, so the layers pile up again",
    from: '  # Last, and only on a deploy that actually built something.\n  post_deploy_prune\n',
    to: "", count: 1,
    killedBy: ["Z1-a-finished-deploy-clears-the-layers-it-just-created",
               "Z2-a-refused-image-is-counted-not-forced",
               "Z4-one-deploy-can-leave-the-layers-alone",
               "Z5-a-checkout-without-the-prune-script-still-completes"] },

  { id: "PR4", note: "an older checkout without the helper reads as a failed deploy",
    from: '    warn "No $PRUNE_SCRIPT in the checkout, so the build layers stay."',
    to:   '    die "No $PRUNE_SCRIPT in the checkout, so the build layers stay."', count: 1,
    killedBy: ["Z5-a-checkout-without-the-prune-script-still-completes"] },

  { id: "PR5", note: "a rehearsal deletes images it never built",
    from: '    printf \'  To deploy for real:  %s\\n\\n\' "$0"\n    return 0',
    to:   '    printf \'  To deploy for real:  %s\\n\\n\' "$0"\n    post_deploy_prune\n    return 0',
    count: 1, killedBy: ["Z3-a-rehearsal-prunes-nothing"] },

  { id: "NL1", note: "the deploy reports a route it never established",
    from: '  err="$(docker network connect "$HOPE_NETWORK" "$API_CONTAINER" 2>&1 || true)"',
    to:   '  err="already exists"', count: 1,
    killedBy: ["N1-the-deploy-reattaches-the-api-and-proves-the-route"] },

  { id: "NL2", note: "nobody re-attaches the api, so every deploy silently undoes the fix",
    from: '  info "Verifying the CARE→HOPE callback route"\n  hope_callback_link\n',
    to: "", count: 1,
    killedBy: ["N1-the-deploy-reattaches-the-api-and-proves-the-route",
               "N4-already-attached-is-the-normal-case-not-a-refusal",
               "N2-a-box-with-no-hope-network-joins-nothing-and-says-so"] },

  { id: "NL3", note: "an unreachable HOPE fails a deploy the clinic has already cut over to",
    from: '  warn "CARE cannot reach HOPE from $API_CONTAINER yet',
    to:   '  die "CARE cannot reach HOPE from $API_CONTAINER yet', count: 1,
    killedBy: ["N3-a-refused-attach-warns-names-the-fix-and-never-fails-the-deploy"] },

  { id: "NL4", note: "a configured alias reaches the probe exactly as typed",
    from: '  case "$HOPE_ALIAS" in', to: '  case "hope_hospital_app" in', count: 1,
    killedBy: ["N7-an-alias-that-is-not-a-container-name-is-refused-and-named"] },

  { id: "NL5", note: "a configured port reaches the probe exactly as typed",
    from: '  case "$HOPE_PORT" in', to: '  case "5000" in', count: 1,
    killedBy: ["N7-an-alias-that-is-not-a-container-name-is-refused-and-named"] },
];

// ── Static validation (Task 6: "perform static validation") ──────────────────
describe("deploy.sh static validation", () => {
  it("parses as bash, ships LF-only, and says what it is", () => {
    execFileSync("bash", ["-n", DEPLOY], { stdio: ["ignore", "pipe", "pipe"] });
    const raw = readFileSync(DEPLOY);
    // CRLF makes a `#!/usr/bin/env bash` script unrunnable on the NAS; the repo
    // governs `*.sh` to LF, and this is the copy that gets symlinked into place.
    expect(raw.includes(0x0d)).toBe(false);
    const first = raw.toString("utf8").split("\n")[0];
    expect(first.startsWith("#!"), "deploy.sh has no shebang").toBe(true);
    expect(/bash/.test(first), `deploy.sh is not run by bash: ${first}`).toBe(true);
  });

  it("reads the D-state count out of the file that really carries it", () => {
    // Measured on the clinic NAS, 2026-11-23 08:43-08:49 IST: `/proc/stat` line
    // 11 is `procs_blocked 1`, and `/proc/vmstat` — 95 lines — has no
    // `procs_blocked` anywhere. The first draft of the arm read vmstat, so on the
    // one box this gate exists for it expanded to empty, printed "unreadable",
    // and refused nothing forever.
    //
    // Mutant DA7 proves which file the script picks once a `/proc` directory is
    // named for it. It cannot prove what the script assumes when nobody names
    // one — and on the NAS nobody does; `DEPLOY_PROC_DIR` is a test seam, not a
    // setting — so the default itself has to be pinned here, in text, against the
    // measurement above.
    const src = readFileSync(DEPLOY, "utf8");
    expect(src.includes('PROC_DIR="${DEPLOY_PROC_DIR:-/proc}"'),
      "the proc seam must default to /proc, not to a path only a test would set").toBe(true);
    expect(src.includes('"$PROC_DIR/stat"'),
      "procs_blocked lives in /proc/stat").toBe(true);
    expect(src.includes('VMSTAT_PATH') || src.includes('$PROC_DIR/vmstat'),
      "the vmstat read is back: procs_blocked is not in /proc/vmstat").toBe(false);
  });

  it("has its stubs, LF-normalized and non-empty", () => {
    // If one of these is deleted or renamed, every scenario below would fail
    // with a confusing ENOENT from bash. Say which one, and why it matters.
    for (const name of STUB_NAMES) {
      const body = readFileSync(join(STUB_SRC, name), "utf8").replace(/\r\n/g, "\n");
      expect(body.startsWith("#!/bin/bash"), `${name} stub is not a bash script`).toBe(true);
      expect(body.includes("$CALLS"), `${name} stub does not log its argv; assertions on the call sequence would be vacuous`).toBe(true);
    }
  });
});

// ── Scenarios ────────────────────────────────────────────────────────────────
describe("deploy.sh behaviour against stubbed git/docker/curl", () => {
  for (const [name, opts] of SCENARIOS) {
    it(name, () => assertClean(evaluate(DEPLOY, name, opts, "")), SCENARIO_TIMEOUT_MS);
  }
});

// ── Mutation battery ─────────────────────────────────────────────────────────
describe("deploy.sh protections are load-bearing (mutation battery)", () => {
  it("names a real scenario for every mutant", () => {
    const known = new Set(SCENARIOS.map(([n]) => n));
    const unknown = [];
    const duplicateIds = [];
    const seen = new Set();
    for (const m of MUTANTS) {
      if (seen.has(m.id)) duplicateIds.push(m.id);
      seen.add(m.id);
      for (const n of m.killedBy) if (!known.has(n)) unknown.push(`${m.id} → ${n}`);
    }
    expect(unknown).toEqual([]);
    expect(duplicateIds).toEqual([]);
  });

  it("kills every mutant: no protection is decorative", () => {
    const src = readFileSync(DEPLOY, "utf8");
    const dir = join(ROOT, "mutants");
    mkdirSync(dir, { recursive: true });
    const lines = [];
    const survivors = [];
    const inapplicable = [];

    for (const m of MUTANTS) {
      const hits = src.split(m.from).length - 1;
      if (hits !== m.count) {
        inapplicable.push(`${m.id}: found ${hits} occurrence(s) of the target text, expected ${m.count}`);
        continue;
      }
      const mutated = src.split(m.from).join(m.to);
      if (mutated === src) { inapplicable.push(`${m.id}: replacement produced no change`); continue; }
      const file = join(dir, `${m.id}.sh`);
      writeFileSync(file, mutated);
      const killed = [];
      const missed = [];
      for (const name of m.killedBy) {
        const entry = SCENARIOS.find((n) => n[0] === name);
        const r = evaluate(file, name, entry[1], m.id);
        (r.problems.length ? killed : missed).push(name);
      }
      lines.push(`✓ ${m.id} ${m.note} — killed by ${killed.join(", ")}`);
      if (!killed.length) {
        survivors.push(`✗ ${m.id} SURVIVED: ${m.note}\n      no listed scenario changed behaviour: ${missed.join(", ")}`);
      }
    }

    // Print the ledger, not just the verdict: "36 mutants killed" proves nothing
    // to a reader who cannot see WHICH scenario caught WHICH break.
    console.log(lines.join("\n"));
    // An inapplicable mutant is not a pass: the protection was never broken, so
    // nothing was proven about it.
    expect(inapplicable, "mutants that did not apply:\n" + inapplicable.join("\n")).toEqual([]);
    expect(survivors, "surviving mutants:\n" + survivors.join("\n")).toEqual([]);
    // Derived, never remembered. A hardcoded total goes stale the moment a
    // mutant is added, and it already did: tmp/deploy-harness-array.log ends in
    // "AssertionError: expected 71 to be 65" — the list had grown to 71 mutants
    // while this line still said 65, so a 444.7 s battery that had killed every
    // one of them reported red over its own count. `lines` only grows for a
    // mutant that was BOTH applied to the bytes and run against its named
    // scenarios, so this still catches a mutant that silently stopped executing,
    // which is the thing a count is for.
    expect(lines.length, "mutants executed vs. mutants listed").toBe(MUTANTS.length);
  }, BATTERY_TIMEOUT_MS);
});
