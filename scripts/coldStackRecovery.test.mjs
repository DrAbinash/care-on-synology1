// ============================================================================
// recover-cold-stack.sh executed for real, against a stubbed Docker daemon.
//
// The defect is measured, not imagined. On 2026-11-26 DSM installed an update at
// 01:40:25 and rebooted the box at 01:49:12; dockerd answered at 01:52:17; the four
// ERP containers were still `exited` at 02:20 and only rose at 02:44, when a person
// reached a root shell. The watchdog ran every five minutes through all of it and
// did nothing, because `recover-after-daemon-restart.sh` proves its cause with
// `docker exec care-web nslookup api`, and after a REBOOT care-web is not running —
// all four probes fail, the script exits 9, "no action taken". This harness exists
// because that sentence was the entire outage.
//
// So each scenario is a state the clinic has actually been in, and each asserts two
// things: the exit code, and from the stub's call log what was and was not asked of
// the daemon. The negative half is the point. A `--check` that started containers,
// or a refusal that still ran `compose up`, is exactly the damage an unattended
// mutator must not do. The affirmative half (the stub really was reached) is copied
// from the sibling harnesses on purpose: on Linux CI a PATH that silently fell
// through to the real /usr/local/bin/docker would describe a box with no containers
// at all and could still pass everything below.
//
// Then the mutation battery. Each mutant is one deliberate break to one named
// protection, applied to an in-memory copy (the repository file is never written),
// `bash -n` checked so it dies on behaviour and not syntax. Every probe is run
// TWICE — against the real script, where it must pass, and against the mutant,
// where it must throw. A probe that passes on both means the protection it names is
// decoration. M9 is the bug this script was written to avoid and the sibling still
// carries: `if ! dc up … | tee -a "$LOG"` reads TEE's status, so a compose run that
// failed is reported as a start that succeeded.
//
// Nothing here touches Docker, the NAS, a socket, or a patient row. Run serially:
//   node node_modules/vitest/vitest.mjs run scripts/coldStackRecovery.test.mjs --no-file-parallelism
// (pnpm's own dependency check dies on Windows before vitest starts.)
// ============================================================================
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const SCRIPT = join(REPO, "recover-cold-stack.sh");
const STUB_SRC = join(HERE, "coldStackStubs");
const STUB_NAMES = ["docker", "curl"];

// Native paths: MSYS bash reads a `;`-separated PATH as a Windows PATH only while a
// backslash survives in it, and a drive-letter colon would otherwise split it.
const SEP = process.platform === "win32" ? ";" : ":";
const KILL_MS = 30_000;
const TEST_TIMEOUT_MS = 60_000;
const BATTERY_TIMEOUT_MS = 900_000;

// .env legitimately holds DATABASE_URL and credentials and the script reads exactly
// one key out of it. Every scenario asserts this string never reaches stdout,
// because these logs get read by someone standing at a desk.
const SECRET = "supersecretdbpassword";

let ROOT;
let BIN;
// The script under test. The battery repoints this at a mutated copy so that no
// scenario can tell it is being probed.
let ACTIVE;

beforeAll(() => {
  ROOT = mkdtempSync(join(tmpdir(), "care-cold-stack-"));
  BIN = join(ROOT, "bin");
  mkdirSync(BIN, { recursive: true });
  for (const name of STUB_NAMES) {
    // Bash, so LF on disk even from a CRLF checkout.
    const body = readFileSync(join(STUB_SRC, name), "utf8").replace(/\r\n/g, "\n");
    const file = join(BIN, name);
    writeFileSync(file, body);
    execFileSync("bash", ["-c", `chmod 755 "${file}"`]);
    if (process.platform !== "win32") {
      const mode = execFileSync("bash", ["-c", `stat -c %a "${file}"`], { encoding: "utf8" }).trim();
      if (!mode.endsWith("5")) throw new Error(`stub ${name} is not executable (${mode})`);
    }
  }
  ACTIVE = scriptFor();
});

afterAll(() => {
  ACTIVE = scriptFor();
  if (ROOT) rmSync(ROOT, { recursive: true, force: true });
});

/**
 * A runnable copy of the repository script. LF, because bash turns a trailing \r
 * into a phantom argument, and inside the sandbox rather than the working tree, so
 * the battery can swap in a mutant without ever writing a tracked file.
 */
function scriptFor(text = null) {
  const dir = ROOT || mkdtempSync(join(tmpdir(), "care-cold-"));
  const file = join(dir, `script-${Math.random().toString(36).slice(2)}.sh`);
  const body = (text ?? readFileSync(SCRIPT, "utf8")).replace(/\r\n/g, "\n");
  writeFileSync(file, body);
  execFileSync("bash", ["-c", `chmod 755 "${file}"`]);
  return file;
}

/** One scenario's world. */
function sandbox() {
  const root = mkdtempSync(join(ROOT, "s-"));
  const state = join(root, "state");
  const deploy = join(root, "deploy");
  const logs = join(root, "logs");
  const locks = join(root, "locks");
  for (const d of [state, deploy, logs, locks]) mkdirSync(d, { recursive: true });
  writeFileSync(join(deploy, ".env"), `HOST_PORT=8888\nDATABASE_PASSWORD=${SECRET}\n`);
  return {
    root, state, deploy, logs, locks,
    calls: join(root, "calls.log"),
    uptime: join(root, "uptime"),
    deployLock: join(locks, "care-deploy.lock"),
    coldLock: join(locks, "care-cold-stack.lock"),
  };
}

function state(s, key, value) {
  writeFileSync(join(s.state, key), `${value}\n`);
}

/** The stamp of a stack that lost its boot: four `exited 0`, as on 26 Nov. */
function coldStack(s) {
  for (const c of ["care-db", "care-redis", "care-api", "care-web"]) state(s, `status.${c}`, "exited 0");
}

/** Everything running — the pinned-drift shape, not a cold stack. */
function warmStack(s) {
  for (const c of ["care-db", "care-redis", "care-api", "care-web"]) state(s, `status.${c}`, "running 0");
}

/** A daemon that serves, an ERP that is dark, and a data volume that exists. */
function defaults(s) {
  state(s, "daemon.rc", 0);
  state(s, "healthz.code", 503);
  state(s, "healthz.follows_stack", 0);
  state(s, "health.body", '{"status":"ok","commit":"abcdef1234567890","artifactSha256":"0123456789abcdef"}');
  state(s, "db.volume", "care_main_db_data");
  state(s, "volume.exists", 1);
  state(s, "pg.rc", 0);
  state(s, "redis.pong", 1);
  // `up -d --no-deps <svc>` flips that service to running, so recovery is proven
  // through the script's own actions rather than asserted by a fixture.
  state(s, "advance", 1);
}

function run(s, { args = ["--fix"], env = {}, upSeconds = 1800 } = {}) {
  if (upSeconds === null) rmSync(s.uptime, { force: true });
  else writeFileSync(s.uptime, `${upSeconds}.4242\n`);
  const res = spawnSync("bash", [ACTIVE, ...args], {
    encoding: "utf8",
    timeout: KILL_MS,
    env: {
      ...process.env,
      PATH: `${BIN}${SEP}${process.env.PATH}`,
      STATE: s.state,
      CALLS: s.calls,
      DEPLOY_DIR: s.deploy,
      PROJECT_NAME: "care-erp-github",
      LOG_DIR: s.logs,
      DEPLOY_LOCK_DIR: s.deployLock,
      COLD_LOCK_DIR: s.coldLock,
      UPTIME_FILE: s.uptime,
      // Passed to curl as the socket to dial. The daemon's willingness to answer is
      // modelled by the stub's /version exit code (`daemon.rc`), NOT by this path
      // existing — a real `[ -S ]` precondition made every scenario below report
      // "the daemon does not serve" on a box with no daemon, which is the same
      // untestable shape the sibling carries.
      DOCKER_SOCKET: join(ROOT, "harness-docker.sock"),
      STALLED_DAEMON_SCRIPT: "/volume1/docker/care-erp-github/recover-stalled-daemon.sh",
      // Everything that could stall a suite: one second per step, short budgets.
      // The whole file runs the real script ~30 times, so a wait loop costs CI wall
      // clock here that a DB-backed suite does not: these are the smallest values that
      // still let a scenario tell "answered in time" from "killed by the timeout".
      WAIT_STEP: "1",
      INSPECT_TIMEOUT: "2",
      EXEC_TIMEOUT: "2",
      DB_READY_TIMEOUT: "3",
      REDIS_READY_TIMEOUT: "3",
      API_READY_TIMEOUT: "3",
      WEB_READY_TIMEOUT: "3",
      ENDPOINT_TIMEOUT: "3",
      COMPOSE_TIMEOUT: "10",
      ...env,
    },
  });
  const calls = existsSync(s.calls) ? readFileSync(s.calls, "utf8") : "";
  return {
    rc: res.status ?? -1,
    hung: res.status === null || res.error !== undefined,
    out: `${res.stdout || ""}${res.stderr || ""}`,
    calls,
    ups: upsIn(calls),
  };
}

/** The services `compose up -d --no-deps <svc>` was really asked for, in order. */
function upsIn(calls) {
  const out = [];
  for (const line of calls.split(/\r?\n/)) {
    const m = line.match(/^docker compose -p \S+ up -d --no-deps (\S+)$/);
    if (m) out.push(m[1]);
  }
  return out;
}

/** True when the harness stub was reached, which is what makes any of this real. */
function stubbed(r) {
  expect(r.calls, "no stub was reached — PATH fell through to the real binaries?").toContain("curl ");
}

/** Invariants that hold for EVERY scenario, so one of them cannot be forgotten. */
function common(s, r) {
  expect(r.hung, "the run outlived the harness budget").toBe(false);
  expect(r.out).not.toContain(SECRET);
  expect(r.out).not.toContain("DATABASE_PASSWORD");
  // Asserted on the CALL LOG rather than the source text, because a verb assembled
  // at runtime is the one that actually runs.
  for (const line of r.calls.split(/\r?\n/)) {
    for (const bad of [" down", " rm ", " rmi", " prune", " system", " --force", " --build", " -v "]) {
      expect(line, `forbidden docker verb ${bad} in: ${line}`).not.toContain(bad);
    }
  }
}

// A scenario runs the real bash script through up to seven daemon round-trips, and
// the readiness-poll ones sit in their (short) wait loops on purpose: on a loaded CI
// box the wall clock is not 5 s. TEST_TIMEOUT_MS is the suite budget so no scenario
// can fail for being slow while being right.
describe("recover-cold-stack.sh", { timeout: TEST_TIMEOUT_MS }, () => {
  // ── the cheap no-ops ───────────────────────────────────────────────────────
  it("leaves a responding ERP alone and never asks the daemon anything", () => {
    const s = sandbox(); defaults(s); warmStack(s); state(s, "healthz.code", 200);
    const r = run(s);
    common(s, r); stubbed(r);
    expect(r.rc).toBe(0);
    expect(r.out).toContain("The ERP is answering");
    expect(r.calls).not.toContain("docker inspect");
    expect(r.ups).toEqual([]);
  });

  it("stands down while a deploy holds the lock", () => {
    const s = sandbox(); defaults(s); coldStack(s);
    mkdirSync(s.deployLock, { recursive: true });
    writeFileSync(join(s.deployLock, "pid"), "4242\n");
    const r = run(s);
    common(s, r);
    expect(r.rc).toBe(3);
    expect(r.out).toContain("a deploy holds");
    expect(r.calls).toBe("");
  });

  it("refuses to run beside itself", () => {
    const s = sandbox(); defaults(s); coldStack(s);
    mkdirSync(s.coldLock, { recursive: true });
    const r = run(s);
    common(s, r);
    expect(r.rc).toBe(3);
    expect(r.ups).toEqual([]);
  });

  // ── the daemon and probe gates ─────────────────────────────────────────────
  it("exits 11 and names the stalled-daemon script when the daemon does not serve", () => {
    const s = sandbox(); defaults(s); coldStack(s);
    state(s, "daemon.rc", 7);
    const r = run(s);
    common(s, r); stubbed(r);
    expect(r.rc).toBe(11);
    expect(r.out).toContain("recover-stalled-daemon.sh");
    // The refusal must come from the DAEMON's answer, not from the script failing to
    // find a socket file: an earlier gate of that shape made every scenario in this
    // file answer "the daemon does not serve" on a box with no daemon, which is a
    // green suite describing a machine that does not exist.
    expect(r.calls).toContain("--unix-socket");
    // Issuing compose against a daemon that will not answer is what hung the
    // watchdog for 45 minutes on 2026-11-22 while it held the lock.
    expect(r.calls).not.toContain("compose");
    expect(r.calls).not.toContain("docker inspect");
  });

  it("exits 9 rather than guessing when the probe cannot run at all", () => {
    const s = sandbox(); defaults(s); coldStack(s);
    const r = run(s, { env: { CURL_BIN: join(ROOT, "definitely-not-a-curl") } });
    common(s, r);
    expect(r.rc).toBe(9);
    expect(r.out).toContain("could not run");
    expect(r.ups).toEqual([]);
  });

  // ── the discriminator: a reboot, not a hand-stop ───────────────────────────
  it("exits 4 on an old boot instead of starting containers unattended", () => {
    const s = sandbox(); defaults(s); coldStack(s);
    const r = run(s, { upSeconds: 40000 });
    common(s, r); stubbed(r);
    expect(r.rc).toBe(4);
    expect(r.out).toContain("outside BOOT_MAX_AGE");
    expect(r.ups).toEqual([]);
  });

  it("exits 9 when the box's own age cannot be read", () => {
    const s = sandbox(); defaults(s); coldStack(s);
    const r = run(s, { upSeconds: null });
    common(s, r); stubbed(r);
    expect(r.rc).toBe(9);
    expect(r.ups).toEqual([]);
  });

  // ── the states that are NOT this defect ────────────────────────────────────
  it("calls a running-stack-with-a-dark-ERP the pin drift, not a cold stack", () => {
    const s = sandbox(); defaults(s); warmStack(s);
    const r = run(s);
    common(s, r); stubbed(r);
    expect(r.rc).toBe(4);
    expect(r.out).toContain("pg_isready -h db");
    expect(r.ups).toEqual([]);
  });

  it("will not raise the whole stack because one service is down", () => {
    const s = sandbox(); defaults(s); warmStack(s);
    state(s, "status.care-api", "exited 0");
    const r = run(s);
    common(s, r); stubbed(r);
    expect(r.rc).toBe(4);
    expect(r.ups).toEqual([]);
  });

  it("exits 9 on a state string Docker is not known to produce", () => {
    const s = sandbox(); defaults(s); coldStack(s);
    state(s, "status.care-web", "unreadable-by-this-build 0");
    const r = run(s);
    common(s, r); stubbed(r);
    expect(r.rc).toBe(9);
    expect(r.out).toContain("not a container that is running");
    expect(r.ups).toEqual([]);
  });

  // ── the refusals that protect the data ─────────────────────────────────────
  it("refuses to start a container the kernel killed", () => {
    const s = sandbox(); defaults(s); coldStack(s);
    state(s, "status.care-db", "exited 137");
    const r = run(s);
    common(s, r); stubbed(r);
    expect(r.rc).toBe(13);
    expect(r.out).toContain("OOM");
    expect(r.ups).toEqual([]);
  });

  it("refuses when a service does not exist at all, because that is a recreate", () => {
    const s = sandbox(); defaults(s); coldStack(s);
    rmSync(join(s.state, "status.care-db"));
    const r = run(s);
    common(s, r); stubbed(r);
    expect(r.rc).toBe(14);
    expect(r.ups).toEqual([]);
  });

  it("refuses when care-db's volume could not be read", () => {
    const s = sandbox(); defaults(s); coldStack(s);
    state(s, "db.volume-empty", 1);
    const r = run(s);
    common(s, r); stubbed(r);
    expect(r.rc).toBe(14);
    expect(r.out).toContain("could not be read");
    expect(r.ups).toEqual([]);
  });

  it("refuses when the named volume is absent, which is an empty database waiting to happen", () => {
    const s = sandbox(); defaults(s); coldStack(s);
    state(s, "volume.exists", 0);
    const r = run(s);
    common(s, r); stubbed(r);
    expect(r.rc).toBe(14);
    expect(r.out).toContain("NEW empty database");
    expect(r.ups).toEqual([]);
  });

  // ── --check is a report, not an action ─────────────────────────────────────
  it("--check names the four commands in order and runs none of them", () => {
    const s = sandbox(); defaults(s); coldStack(s);
    const r = run(s, { args: ["--check"] });
    common(s, r); stubbed(r);
    expect(r.rc).toBe(10);
    expect(r.out).toContain("nothing was started");
    for (const svc of ["db", "redis", "api", "web"]) {
      expect(r.out, `--check should name ${svc}`).toContain(`up -d --no-deps ${svc}`);
    }
    expect(r.ups).toEqual([]);
    expect(r.calls).toContain("docker inspect");
  });

  // ── the recovery itself ────────────────────────────────────────────────────
  it("--fix raises the stack in the order that works and proves the ERP answers", () => {
    const s = sandbox(); defaults(s); coldStack(s);
    state(s, "healthz.follows_stack", 1);
    const r = run(s);
    common(s, r); stubbed(r);
    expect(r.rc).toBe(0);
    expect(r.ups).toEqual(["db", "redis", "api", "web"]);
    expect(r.out).toContain("The ERP answers");
    expect(r.out).toContain("Same volume (care_main_db_data)");
    expect(r.out).toContain("commit=abcdef123456");
    // Each store is proven useful before the next service is allowed to dial it.
    const dbUp = r.calls.indexOf("up -d --no-deps db");
    const pgGate = r.calls.indexOf("docker exec care-db pg_isready");
    const redisUp = r.calls.indexOf("up -d --no-deps redis");
    expect(dbUp).toBeGreaterThan(-1);
    expect(pgGate).toBeGreaterThan(dbUp);
    expect(redisUp).toBeGreaterThan(pgGate);
  });

  it("stops at the database when Postgres never accepts connections", () => {
    const s = sandbox(); defaults(s); coldStack(s);
    state(s, "db.never-ready", 1);
    const r = run(s);
    common(s, r); stubbed(r);
    expect(r.rc).toBe(15);
    expect(r.out).toContain("never became useful");
    // The api must not boot against a dead Postgres — the 57P03 storm of 2026-11-12.
    expect(r.ups).toEqual(["db"]);
  });

  it("reports a failed start as a failure rather than a container that came up", () => {
    const s = sandbox(); defaults(s); coldStack(s);
    state(s, "up.db.rc", 1);
    const r = run(s);
    common(s, r); stubbed(r);
    expect(r.rc).toBe(15);
    expect(r.out).toContain("did not start");
    expect(r.ups).toEqual(["db"]);
  });

  it("halts when the recreate lands care-db on a different volume", () => {
    const s = sandbox(); defaults(s); coldStack(s);
    state(s, "volume.change", 1);
    state(s, "healthz.follows_stack", 1);
    const r = run(s);
    common(s, r); stubbed(r);
    expect(r.rc).toBe(15);
    expect(r.out).toContain("changed data volume");
    expect(r.out).toContain("Do not sign anything");
  });

  it("exits 15 when the containers come up and the ERP still does not answer", () => {
    const s = sandbox(); defaults(s); coldStack(s);
    state(s, "healthz.code", 503);
    const r = run(s, { env: { ENDPOINT_TIMEOUT: "2" } });
    common(s, r); stubbed(r);
    expect(r.rc).toBe(15);
    expect(r.ups).toEqual(["db", "redis", "api", "web"]);
    expect(r.out).toContain("pg_isready -h db");
  });

  // ── the CLI ────────────────────────────────────────────────────────────────
  it("--help prints the contract, and an unknown argument is refused", () => {
    const s = sandbox(); defaults(s); coldStack(s);
    const h = run(s, { args: ["--help"] });
    expect(h.rc).toBe(0);
    expect(h.out).toContain("EXIT CODES");
    expect(h.out).toContain("recover-cold-stack");
    const b = run(s, { args: ["--restart-now"] });
    expect(b.rc).toBe(2);
    expect(b.out).toContain("Unknown argument");
  });
});

// ============================================================================
// The mutation battery. Every `probe` below describes what the REAL script does, so
// the harness first proves the probe passes against main's file and then demands
// that the same probe throws against the mutant. Passing on both means the named
// protection has no test.
// ============================================================================
const MUTANTS = [
  {
    name: "M1 the deploy-lock refusal removed",
    from: 'if [ -d "$DEPLOY_LOCK_DIR" ]; then',
    to: 'if [ -d "$DEPLOY_LOCK_DIR" ] && false; then',
    probe: () => {
      const s = sandbox(); defaults(s); coldStack(s);
      mkdirSync(s.deployLock, { recursive: true });
      const r = run(s);
      expect(r.rc).toBe(3);
    },
  },
  {
    name: "M2 one stopped service treated as a reboot",
    from: 'STACK_DOWN_MIN="${STACK_DOWN_MIN:-2}"',
    to: 'STACK_DOWN_MIN="${STACK_DOWN_MIN:-1}"',
    probe: () => {
      const s = sandbox(); defaults(s); warmStack(s);
      state(s, "status.care-api", "exited 0");
      const r = run(s);
      expect(r.rc).toBe(4);
      expect(r.ups).toEqual([]);
    },
  },
  {
    name: "M3 an OOM kill accepted as a graceful stop",
    from: 'GRACEFUL_EXITS="${GRACEFUL_EXITS:-0 143}"',
    to: 'GRACEFUL_EXITS="${GRACEFUL_EXITS:-0 143 137 139}"',
    probe: () => {
      const s = sandbox(); defaults(s); coldStack(s);
      state(s, "status.care-db", "exited 137");
      const r = run(s);
      expect(r.rc).toBe(13);
      expect(r.ups).toEqual([]);
    },
  },
  {
    name: "M4 the volume-existence proof dropped",
    from: 'if ! timeout "$INSPECT_TIMEOUT" docker volume inspect "$DB_VOL" >/dev/null 2>&1; then',
    to: 'if false; then',
    probe: () => {
      const s = sandbox(); defaults(s); coldStack(s);
      state(s, "volume.exists", 0);
      const r = run(s);
      expect(r.rc).toBe(14);
      expect(r.ups).toEqual([]);
    },
  },
  {
    name: "M5 the before/after volume comparison dropped",
    from: 'if [ "$DB_VOL_AFTER" != "$DB_VOL" ]; then',
    to: 'if [ "$DB_VOL_AFTER" != "$DB_VOL" ] && false; then',
    probe: () => {
      const s = sandbox(); defaults(s); coldStack(s);
      state(s, "volume.change", 1);
      state(s, "healthz.follows_stack", 1);
      const r = run(s);
      expect(r.rc).toBe(15);
      expect(r.out).toContain("changed data volume");
    },
  },
  {
    name: "M6 the boot-age gate inverted, so a hand-stop acts",
    from: 'if [ "$up_seconds" -gt "$BOOT_MAX_AGE" ]; then',
    to: 'if [ "$up_seconds" -lt "$BOOT_MAX_AGE" ]; then',
    probe: () => {
      const s = sandbox(); defaults(s); coldStack(s);
      const r = run(s, { upSeconds: 40000 });
      expect(r.rc).toBe(4);
      expect(r.ups).toEqual([]);
    },
  },
  {
    name: "M7 --no-deps dropped, so compose may start anything",
    from: 'out="$(dc up -d --no-deps "$svc" 2>&1)"; rc=$?',
    to: 'out="$(dc up -d "$svc" 2>&1)"; rc=$?',
    probe: () => {
      const s = sandbox(); defaults(s); coldStack(s);
      state(s, "healthz.follows_stack", 1);
      const r = run(s);
      expect(r.calls).toContain("up -d --no-deps db");
    },
  },
  {
    name: "M8 the services started in the order compose ignores",
    from: 'start_one "$DB_SERVICE" "$DB_CONTAINER" "$DB_READY_TIMEOUT" pg_ready\nstart_one "$REDIS_SERVICE" "$REDIS_CONTAINER" "$REDIS_READY_TIMEOUT" redis_ready',
    to: 'start_one "$API_SERVICE" "$API_CONTAINER" "$API_READY_TIMEOUT" ""\nstart_one "$DB_SERVICE" "$DB_CONTAINER" "$DB_READY_TIMEOUT" pg_ready',
    probe: () => {
      const s = sandbox(); defaults(s); coldStack(s);
      state(s, "healthz.follows_stack", 1);
      const r = run(s);
      expect(r.ups).toEqual(["db", "redis", "api", "web"]);
    },
  },
  {
    name: "M9 a failed start read as tee's success",
    from: '  out="$(dc up -d --no-deps "$svc" 2>&1)"; rc=$?',
    to: '  dc up -d --no-deps "$svc" 2>&1 | tee -a "$LOG"; rc=$?',
    probe: () => {
      const s = sandbox(); defaults(s); coldStack(s);
      state(s, "up.db.rc", 1);
      const r = run(s);
      expect(r.rc).toBe(15);
      expect(r.ups).toEqual(["db"]);
    },
  },
  {
    name: "M10 the inspect timeout removed, which is how a watchdog goes silent",
    from: 'di() { timeout "$INSPECT_TIMEOUT" docker inspect "$@" 2>&1; }',
    to: 'di() { docker inspect "$@" 2>&1; }',
    probe: () => {
      const s = sandbox(); defaults(s); coldStack(s);
      state(s, "hang", 2);
      const r = run(s, { env: { INSPECT_TIMEOUT: "1" } });
      expect(r.rc).toBe(9);
    },
  },
  {
    // The defect this harness was built on: a `[ -S ]` precondition answers "the
    // daemon does not serve" from the FILESYSTEM, so off-box every scenario looks
    // like an outage and on-box it can hide a daemon that is wedged with its socket
    // present — which is precisely what 2026-11-22 measured.
    name: "M11 a socket-file precondition in front of the daemon probe",
    from: 'daemon_serves() {\n  command -v "$CURL_BIN" >/dev/null 2>&1 || return 2',
    to: 'daemon_serves() {\n  [ -S "$DOCKER_SOCKET" ] || return 1\n  command -v "$CURL_BIN" >/dev/null 2>&1 || return 2',
    probe: () => {
      const s = sandbox(); defaults(s); coldStack(s);
      state(s, "healthz.follows_stack", 1);
      const r = run(s);
      expect(r.rc).toBe(0);
      expect(r.ups).toEqual(["db", "redis", "api", "web"]);
    },
  },
];

function attempt(fn) {
  try {
    fn();
    return { threw: false, msg: "" };
  } catch (e) {
    return { threw: true, msg: e && e.message ? e.message : String(e) };
  }
}

describe("mutation battery", () => {
  afterAll(() => { ACTIVE = scriptFor(); });

  for (const m of MUTANTS) {
    it(`${m.name} is caught`, () => {
      const original = readFileSync(SCRIPT, "utf8").replace(/\r\n/g, "\n");
      if (!original.includes(m.from)) throw new Error(`anchor is not in the script: ${m.from}`);
      const mutated = original.replace(m.from, m.to);
      if (mutated === original) throw new Error(`mutant applied nothing: ${m.name}`);
      const parsed = spawnSync("bash", ["-n", scriptFor(mutated)], { encoding: "utf8" });
      expect(parsed.status, `mutant does not parse: ${parsed.stderr}`).toBe(0);

      // 1. The probe must describe the real script, or it proves nothing.
      ACTIVE = scriptFor();
      const control = attempt(m.probe);
      expect(control.threw, `the probe fails against the unmutated script: ${control.msg}`).toBe(false);

      // 2. It must break against exactly this protection removed.
      ACTIVE = scriptFor(mutated);
      const mutant = attempt(m.probe);
      expect(mutant.threw, `MUTANT SURVIVED: ${m.name} — this protection has no test`).toBe(true);
    }, BATTERY_TIMEOUT_MS);
  }
});

// ============================================================================
// Source pins: the properties a call log cannot see.
// ============================================================================
describe("source pins", () => {
  const src = () => readFileSync(SCRIPT, "utf8").replace(/\r\n/g, "\n");

  // Two views, because the two properties need different strictness.
  //
  // `anyText` is the WHOLE file, comments and printed advice included. A destructive
  // verb is banned everywhere in it: this script must not even be the file that
  // suggests one, because the person reading a 02:00 log pastes what is in front of
  // them. That is why the header names the ban without writing the verbs out.
  //
  // `codeView` is what bash could execute: full-line comments dropped, and
  // single-quoted literals dropped because in this file those are printf FORMAT
  // strings — the commands shown to an operator are not commands this script runs.
  // It is used only for the timeout rule, where the question is what the script does.
  const codeView = () => src().split(/\r?\n/).map((line) => {
    if (/^\s*#/.test(line)) return "";
    return line.replace(/'[^']*'/g, "''").replace(/#.*$/, "");
  }).join("\n");

  // An assertion on a view that silently became empty proves nothing, so the view is
  // pinned to contain the calls it is supposed to be checking. Six call sites, each
  // measured against the file as written.
  it("the code view still shows the docker calls it claims to check", () => {
    const v = codeView();
    for (const call of [
      'timeout "${COMPOSE_TIMEOUT:-240}" docker compose -p "$PROJECT_NAME"',
      'timeout "$INSPECT_TIMEOUT" docker inspect',
      'timeout "$EXEC_TIMEOUT" docker exec "$DB_CONTAINER" pg_isready',
      'timeout "$EXEC_TIMEOUT" docker exec "$REDIS_CONTAINER" redis-cli',
      'timeout "$INSPECT_TIMEOUT" docker volume inspect',
    ]) {
      expect(v, `code view lost a call site, so the timeout pin below is vacuous: ${call}`).toContain(call);
    }
  });

  it("wraps every docker call in a timeout", () => {
    const offenders = [];
    // `docker` only counts as a call when a subcommand follows it, which is what
    // keeps /volume1/docker/… and docker.sock out of the tally.
    const CALL = /\bdocker\s+(inspect|exec|compose|volume|logs|ps|start|stop|restart|rm|rmi|system|images|pull|build|run)\b/;
    codeView().split(/\n/).forEach((line, i) => {
      if (!CALL.test(line)) return;
      if (!/\btimeout\b/.test(line)) offenders.push(`${i + 1}: ${line.trim()}`);
    });
    expect(offenders, `untimed docker call(s):\n${offenders.join("\n")}`).toEqual([]);
  });

  it("contains no verb that could destroy anything", () => {
    for (const banned of ["docker compose down", "compose down", "docker rm", "docker rmi",
      "docker system", "image prune", "container prune", "--volumes", "docker stop",
      "docker kill", "docker compose rm", "volume rm", "docker builder"]) {
      expect(src(), `the script must never use ${banned}`).not.toContain(banned);
    }
  });

  it("reads one key from .env and never the file", () => {
    expect(src()).toContain('sed -n \'s/^HOST_PORT=//p\'');
    expect(src()).not.toMatch(/\bcat\b[^\n]*\.env/);
    expect(src()).not.toMatch(/\bsource\b[^\n]*\.env/);
  });

  it("appends the system PATH instead of prepending it", () => {
    // Prepending would let a harness's stub PATH be shadowed by /usr/bin on Linux
    // CI, and it is the shape that made an earlier suite test real binaries.
    expect(src()).toMatch(/^PATH="\$PATH:\/usr\/local\/bin/m);
  });
});
