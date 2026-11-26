/**
 * recoveryStaticAddressArm.test.mjs — rc=4 must name a drifted pin, not just "a different reason"
 * ============================================================================
 *
 * WHY THIS TEST EXISTS
 *   On 2026-11-26, from ~03:00 to ~03:40 IST, `recover-guard.sh` printed the same
 *   sentence for 40 minutes while the clinic was data-dead:
 *
 *     rc=4 — the ERP is down for a DIFFERENT reason; this guard does not act on it
 *
 *   The reason was never printed anywhere. Every probe above it said healthy: four
 *   containers `Up (healthy)`, and all four service names RESOLVED from inside
 *   care-web. What had actually happened is that care-db and care-redis were
 *   recreated outside `docker compose` (IPAMConfig: null), which moved them onto
 *   each other's PINNED addresses. With static pins there is no DNS left to fail —
 *   care-api keeps the /etc/hosts entries compose wrote for it, so "the name
 *   resolves" and "the name reaches the wrong machine" are both true at once. The
 *   only honest line in the stack was `/api/healthz` answering 503 with
 *   {"status":"degraded","db":"unreachable"}
 *   (artifacts/api-server/src/routes/health.ts:50) — a BODY nobody read, because
 *   the script only looked at the status code.
 *
 *   The fix reads that body on the rc=4 path. If the API says its database is
 *   unreachable while no service name is missing, the script prints, for db and
 *   redis, the address the API dials (from the API's own /etc/hosts), the address
 *   the container actually holds, and whether compose created it — then the exact
 *   commands that heal it. It does NOT run them: recreating the clinic database is
 *   not an unattended job, so the exit stays 4 and the guard stays armed.
 *
 * WHAT IS TESTED, AND HOW
 *   The real script, run end to end, with `curl` and `docker` stubbed by stub
 *   executables placed FIRST on PATH (the script appends its own system
 *   directories at recover-after-daemon-restart.sh:142, so a stub in front wins on
 *   both hosts). The stubs answer the daemon-serve probe, the healthz status and
 *   body, the four nslookups, the api's /etc/hosts and the two IPAddress inspects,
 *   and they RECORD every docker call. Logs and locks are pointed into this test's
 *   own temporary directory, never at /tmp/care-recover.lock.
 *
 *   Two kinds of claim matter here and both are asserted:
 *     - what the operator is TOLD (the pinned/live table, the heal sequence), and
 *     - what the script DOES (the recorded calls: no `compose up`, no `restart`,
 *       no `stop`, no `rm` — the heal is advice, never action).
 *
 *   A mutant battery puts each of the four mistakes back into the COPY of the
 *   script in the temporary layout — never into the repository file — and asserts
 *   a scenario catches it: the body never read (26 Nov itself), drift claimed when
 *   the pins agree, the heal executed instead of printed, and the exit code moved
 *   into the guard's disarm range.
 *
 * WHAT THIS HOST CANNOT PROVE, AND HOW THE HARNESS SAYS SO
 *   `daemon_serves()` (recover-after-daemon-restart.sh:256-262) refuses to answer
 *   "yes" unless `[ -S "$DOCKER_SOCKET" ]` is true, and MSYS `test -S` reports NO
 *   for a named pipe AND for a real AF_UNIX socket (measured 2026-11-26 on this
 *   workstation: `mkfifo` shows `prw-rw-rw-` in `ls -l` while `[ -S ]` says NO; a
 *   node AF_UNIX listener fails with EACCES). So this box has no way to present
 *   the daemon as serving, and the probe sits ahead of every rc=4 path.
 *
 *   On a host where a real socket works — CI (ubuntu-latest) — the script runs
 *   untouched. Where it does not, the harness replaces exactly that one `[ -S ]`
 *   line IN ITS OWN COPY of the script, throws if the line has moved, and runs the
 *   rest of the shipped text unchanged. The daemon-serve branch itself is not
 *   forgotten: scripts/recoveryPathResolution.test.mjs depends on it to reach its
 *   exit-11 assertions, and runs that on both hosts.
 *
 *   The guard's rc=4 line needs no such thing and is tested unconditionally.
 *
 *   One asymmetry that only bites on Linux: `[ -S ]` asks about the socket's PATH,
 *   so the shared fixture must be created outside the per-test temp sweep. Run
 *   45790994787 (CI, 26 Nov) passed its first scenario and exited 11 on the next ten
 *   because `afterEach` unlinked the socket out from under a live listener — the
 *   last describe pins that structure, since this host disarms the line and so
 *   cannot show the failure at all.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";

// Every test here runs the real script as a child process, twice in the mutant
// battery, and this workstation pays a process-spawn for every `timeout` wrapper
// the script uses. Vitest's 5 s default is not the budget for that.
const RUN_MS = 240_000;

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const SCRIPT = join(REPO, "recover-after-daemon-restart.sh");
const GUARD = join(REPO, "recover-guard.sh");

// The strings this file asserts on, in one place, taken from the code rather than
// from memory.
const FIXTURES = {
  // What health.ts returns when the pool cannot connect. The 503
  // {"status":"starting"} shape is a DIFFERENT answer and must not fire the pin
  // diagnosis.
  degradedBody: '{"status":"degraded","db":"unreachable"}',
  startingBody: '{"status":"starting","since":"2026-11-26T03:00:00.000Z"}',
  // The api's own /etc/hosts, as compose writes it from the extra_hosts block in
  // docker-compose.override.yml: db on .3, redis on .2.
  pinnedHosts: [
    "127.0.0.1\tlocalhost",
    "192.168.112.3\tdb",
    "192.168.112.2\tredis",
    "192.168.112.5\tapi",
  ].join("\n"),
  // What those two containers answer on after a recreate outside compose: the pair
  // swapped, which is what the 26 Nov incident actually looked like.
  driftedDb: "192.168.112.2",
  driftedRedis: "192.168.112.3",
  correctDb: "192.168.112.3",
  correctRedis: "192.168.112.2",
  // An engine-assigned address has no IPAMConfig; a compose-pinned one does.
  ipamNull: '{"bridge":{"IPAMConfig":null,"NetworkID":"0f1e2d3c"}}',
  ipamPinned: '{"bridge":{"IPAMConfig":{"IPv4Address":"192.168.112.3"},"NetworkID":"0f1e2d3c"}}',
};

const CURL_STUB = [
  "#!/bin/sh",
  "# Stub curl. Three modes, chosen by the shape of the call, because the script",
  "# asks three different questions of it:",
  "#   --unix-socket ... /version      -> does the daemon serve? (an exit code only)",
  "#   -o /dev/null -w %{http_code}    -> what STATUS does the endpoint return?",
  "#   plain GET                       -> what is the BODY?",
  'url=""',
  'want=""',
  'for a in "$@"; do',
  "  case \"$a\" in",
  "    http://*|https://*) url=\"$a\" ;;",
  "    -w) want=\"code\" ;;",
  "  esac",
  "done",
  'case "$url" in',
  '  */version) exit "${STUB_DAEMON_SERVE_RC:-0}" ;;',
  "esac",
  'case "$url" in',
  "  *api/healthz)",
  "    if [ \"$want\" = code ]; then printf '%s' \"${STUB_HEALTHZ_CODE:-503}\"; else printf '%s' \"${STUB_HEALTHZ_BODY:-}\"; fi",
  "    exit 0 ;;",
  "  *api/health)",
  "    if [ \"$want\" = code ]; then printf '%s' \"${STUB_HEALTH_CODE:-200}\"; else printf '%s' '{\"commit\":\"deadbeef\"}'; fi",
  "    exit 0 ;;",
  "esac",
  'exit "${STUB_CURL_RC:-0}"',
  "",
].join("\n");

const DOCKER_STUB = [
  "#!/bin/sh",
  "# Stub docker. Records every call, because \"the script only PRINTS the heal",
  "# commands\" is a claim about what it did, not about what it said.",
  'printf \'docker %s\\n\' "$*" >> "$CALLS_LOG"',
  'sub="$1"',
  'shift || true',
  'case "$sub" in',
  "  inspect)",
  '    fmt=""; name=""',
  "    while [ $# -gt 0 ]; do",
  "      case \"$1\" in",
  "        --format|-f) fmt=\"$2\"; shift 2 ;;",
  "        *) name=\"$1\"; shift ;;",
  "      esac",
  "    done",
  '    tag=`printf "%s" "$name" | tr -c "A-Za-z0-9" "_"`',
  "    case \"$fmt\" in",
  '      *IPAddress*) var="STUB_IP_$tag" ;;',
  '      *NetworkSettings*) var="STUB_IPAM_$tag" ;;',
  "      *) printf 'running health=healthy started=2026-11-26T02:40:00Z restarts=0\\n'; exit 0 ;;",
  "    esac",
  '    eval "answer=\\${$var-unset}"',
  '    [ "$answer" = unset ] && answer=""',
  '    printf \'%s\\n\' "$answer"',
  "    ;;",
  "  exec)",
  '    c="$1"',
  "    shift || true",
  '    case "$c" in',
  "      care-web)",
  "        case \"$1\" in",
  "          nslookup) printf 'Server:\\t127.0.0.11\\nName:\\t%s\\nAddress: 192.168.112.9\\n' \"${2:-}\" ;;",
  "        esac ;;",
  "      care-api)",
  '        if [ "$1" = cat ]; then',
  '          if [ "${STUB_HOSTS_RC:-0}" != 0 ]; then',
  '            printf \'Error: No such file or directory\\n\' >&2',
  '            exit "$STUB_HOSTS_RC"',
  "          fi",
  '          printf \'%s\\n\' "${STUB_HOSTS:-}"',
  "        fi ;;",
  "      care-db)",
  "        case \"$1\" in pg_isready) exit 0 ;; esac ;;",
  "      care-redis)",
  "        case \"$1\" in redis-cli) printf 'PONG\\n' ;; esac ;;",
  "    esac ;;",
  "  logs)",
  "    printf '' ;;",
  "  compose)",
  "    exit \"${STUB_COMPOSE_RC:-0}\" ;;",
  "esac",
  "exit 0",
  "",
].join("\n");

let roots = [];
function temp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function toPosix(p) {
  return p.replace(/\\/g, "/");
}

/** Ask bash, not node, what a path is: that is the test the script performs. */
function bashSees(p, op = "-e") {
  const res = spawnSync("bash", ["-c", `[ ${op} "$1" ] && echo YES || echo NO`, "bash", p], { encoding: "utf8" });
  return (res.stdout || "").trim() === "YES";
}

function bashPath(dir) {
  const res = spawnSync("bash", ["-c", 'cd "$1" && pwd -P', "bash", dir], { encoding: "utf8" });
  return (res.stdout || "").trim();
}

// ANSI codes sit inside the lines being asserted on (info/ok/warn colour them).
function stripAnsi(s) {
  return String(s || "").replace(/\x1b\[[0-9;]*m/g, "");
}

/**
 * Does THIS host present a socket to bash as a socket? Probed once with the same
 * two instruments the script uses: node creates it, bash tests it. Windows answers
 * no (see the header), and the harness then disarms that single line in its own
 * copy so the arm under test still runs here.
 */
const SOCKET_PROBE = [
  'const net = require("node:net");',
  'const cp = require("node:child_process");',
  'const p = process.argv[2];',
  'const srv = net.createServer();',
  'srv.on("error", () => process.exit(3));',
  'srv.listen(p, () => {',
  '  const r = cp.spawnSync("bash", ["-c", \'[ -S "$1" ] && echo YES || echo NO\', "bash", p], { encoding: "utf8" });',
  '  srv.close();',
  '  process.stdout.write((r.stdout || "").trim());',
  '  process.exit(0);',
  "});",
  "setTimeout(() => process.exit(4), 8000);",
  "",
].join("\n");

let socketsSupported;
function daemonSocketsWork() {
  if (socketsSupported !== undefined) return socketsSupported;
  const dir = temp("recovery-sockprobe-");
  const probe = join(dir, "probe.cjs");
  writeFileSync(probe, SOCKET_PROBE);
  const sock = toPosix(join(dir, "daemon.sock"));
  const res = spawnSync("node", [probe, sock], { encoding: "utf8" });
  socketsSupported = (res.stdout || "").trim() === "YES";
  return socketsSupported;
}

// One live listener for the whole file, so every run finds a real socket at the
// same path. Nothing connects to it — the stubbed curl never opens it.
let daemonListener = null;
let daemonSocketPath = null;
// Deliberately NOT registered with `temp()`: that list is swept by `afterEach`, and
// sweeping it takes the socket FILE with it (the listener keeps its fd, but the
// path is gone, and `[ -S ]` asks about the path). Measured on CI 2026-11-26 —
// run 45790994787: the first scenario passed and the next ten exited 11, because
// the daemon-serve probe could no longer see a socket at that address. It is
// invisible on a Windows box, where the same line is disarmed anyway, so a socket
// that outlives one test is only ever proven on Linux. Cleaned in `afterAll`, after
// the listener is closed.
let daemonSocketDir = null;

/** The single line in the script that decides whether the daemon serves. */
const SOCKET_TEST_LINE = '  [ -S "${DOCKER_SOCKET:-/var/run/docker.sock}" ] || return 1';

/**
 * Disarm ONLY the `[ -S ]` test, and only in the harness's own copy of the script,
 * for a host that cannot present a socket to bash. Everything the rc=4 arm does —
 * the body probe, the hosts read, the two inspects, the table, the exit code — is
 * the shipped text. Throwing rather than silently skipping is deliberate: if that
 * line moves, the bypass has to be re-pointed, not left applying to nothing.
 */
function disarmSocketTest(text) {
  if (!text.includes(SOCKET_TEST_LINE)) {
    throw new Error("the daemon-serve socket test moved — the harness cannot bypass it safely");
  }
  return text.replace(SOCKET_TEST_LINE, "  : # harness: this host cannot present a socket to [ -S ]");
}

beforeAll(async () => {
  if (!daemonSocketsWork()) return;
  daemonSocketDir = mkdtempSync(join(tmpdir(), "recovery-daemon-"));
  daemonSocketPath = toPosix(join(daemonSocketDir, "docker.sock"));
  await new Promise((res, rej) => {
    daemonListener = net.createServer();
    daemonListener.once("error", rej);
    daemonListener.listen(daemonSocketPath, res);
  });
  // Fail here, loudly, rather than in nine scenarios: this is the one harness
  // assumption a Linux runner can break silently.
  if (!bashSees(daemonSocketPath, "-S")) {
    throw new Error(`the harness made a socket at ${daemonSocketPath} and bash will not accept it`);
  }
});

afterAll(() => {
  if (daemonListener) {
    daemonListener.close();
    daemonListener = null;
  }
  if (daemonSocketDir) {
    rmSync(daemonSocketDir, { recursive: true, force: true });
    daemonSocketDir = null;
    daemonSocketPath = null;
  }
});

afterEach(() => {
  for (const r of roots) {
    try {
      rmSync(r, { recursive: true, force: true });
    } catch {
      /* a temp dir that will not go is not this test's business */
    }
  }
  roots = [];
});

/**
 * The state of 2026-11-26 as the script would have found it: daemon serving, the
 * ERP answering 503 with the database-unreachable body, every service name
 * resolving, and db/redis sitting on each other's pins with no IPAMConfig.
 */
const DRIFTED = {
  STUB_DAEMON_SERVE_RC: "0",
  STUB_HEALTHZ_CODE: "503",
  STUB_HEALTHZ_BODY: FIXTURES.degradedBody,
  STUB_HOSTS: FIXTURES.pinnedHosts,
  STUB_HOSTS_RC: "0",
  STUB_IP_care_db: FIXTURES.driftedDb,
  STUB_IP_care_redis: FIXTURES.driftedRedis,
  STUB_IPAM_care_db: FIXTURES.ipamNull,
  STUB_IPAM_care_redis: FIXTURES.ipamNull,
};

/** The healthy stack: pins honoured, compose-owned addresses, nothing to blame. */
const AGREED = {
  ...DRIFTED,
  STUB_IP_care_db: FIXTURES.correctDb,
  STUB_IP_care_redis: FIXTURES.correctRedis,
  STUB_IPAM_care_db: FIXTURES.ipamPinned,
  STUB_IPAM_care_redis: FIXTURES.ipamPinned,
};

/** A NAS-shaped sandbox: the script under test copied into a checkout, stubs on PATH. */
function buildBox() {
  const root = temp("recovery-pin-");
  const bin = join(root, "bin");
  const checkout = join(root, "care-on-synology1");
  const logs = join(root, "logs");
  mkdirSync(bin, { recursive: true });
  mkdirSync(checkout, { recursive: true });
  mkdirSync(logs, { recursive: true });

  const stubs = [
    ["curl", CURL_STUB],
    ["docker", DOCKER_STUB],
    ["systemctl", "#!/bin/sh\necho 'MainPID=991 ExecMainStartTimestamp=Thu 2026-11-26 02:40:00 UTC'\n"],
  ];
  for (const [name, text] of stubs) {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  }

  // The escalation script has to exist, or the resolver prints a path to nothing.
  // Irrelevant to this arm, but it keeps the run's output honest.
  writeFileSync(join(checkout, "recover-stalled-daemon.sh"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(checkout, "recover-stalled-daemon.sh"), 0o755);
  const target = join(checkout, "recover-after-daemon-restart.sh");
  copyFileSync(SCRIPT, target);
  chmodSync(target, 0o755);

  // On a host that cannot present a socket to `[ -S ]` (this Windows workstation —
  // see the header), disarm ONLY that test, in this COPY, so the rc=4 arm below it
  // still runs and is still the shipped code. Nothing else in the script is
  // touched, and the daemon-serve branch itself is covered honestly by
  // scripts/recoveryPathResolution.test.mjs, which relies on the same line to
  // reach its exit-11 assertion on this box. On a host where the socket works — CI
  // — no patch is applied and the run passes through the real probe.
  let bypassed = false;
  if (!daemonSocketsWork()) {
    writeFileSync(target, disarmSocketTest(readFileSync(target, "utf8")));
    bypassed = true;
  } else if (!existsSync(daemonSocketPath)) {
    // Without this the run just exits 11 nine times and the message is about the
    // daemon, which is a lie about the harness.
    throw new Error(`the shared daemon socket is gone (${daemonSocketPath}) — something is sweeping it between tests`);
  }

  const bashRoot = bashPath(root);
  return {
    root,
    bin,
    logs,
    checkout,
    target,
    bypassed,
    deployLock: `${bashRoot}/deploy.lock`,
    recoverLock: `${bashRoot}/recover.lock`,
  };
}

/** Run the (possibly mutated) script in the box and report what it said and did. */
function runRecovery(box, state) {
  const callsLog = join(box.root, "docker-calls.log");
  writeFileSync(callsLog, "");
  const res = spawnSync("bash", [box.target], {
    env: {
      ...process.env,
      PATH: `${box.bin}${delimiter}${process.env.PATH}`,
      CALLS_LOG: toPosix(callsLog),
      LOG_DIR: toPosix(box.logs),
      DEPLOY_DIR: toPosix(box.checkout),
      PROJECT_NAME: "care-erp-github",
      // A real socket file where the host can make one; on a bypassed box this is
      // simply a path that is not a socket, which the patched probe no longer asks.
      DOCKER_SOCKET: daemonSocketPath || toPosix(join(box.root, "no-daemon-socket")),
      // The locks belong to THIS run, never to the machine-global ones a real
      // deploy is using.
      DEPLOY_LOCK_DIR: box.deployLock,
      RECOVER_LOCK_DIR: box.recoverLock,
      ...DRIFTED,
      ...state,
    },
    encoding: "utf8",
    timeout: 120000,
  });
  return {
    status: res.status,
    stdout: stripAnsi(res.stdout || ""),
    stderr: stripAnsi(res.stderr || ""),
    calls: (() => {
      try {
        return readFileSync(callsLog, "utf8");
      } catch {
        return "";
      }
    })(),
  };
}

/** The table line for one container: "care-db  pinned=… live=… created-by-compose=…" */
function pinLine(text, container) {
  const line = String(text || "")
    .split(/\r?\n/)
    .find((l) => l.trimStart().startsWith(`${container} `) && l.includes("pinned="));
  return line ? line.trim() : null;
}

/** The line the script printed that would clear a genuinely stuck deploy lock. */
function lockClearLine(text, lockDir) {
  return String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.startsWith("rm -f ") && l.includes(`${lockDir}/pid`) && l.includes("rmdir"));
}

describe("rc=4 with the database unreachable: the pinned-address diagnosis", () => {
  test(
    "names the drifted pair, says the api is dialling the wrong container, and exits 4",
    { timeout: RUN_MS },
    () => {
      const run = runRecovery(buildBox(), {});

      expect(run.status, `expected rc=4\n${run.stdout}\n${run.stderr}`).toBe(4);
      // The sentence the operator needed on 26 Nov and did not get.
      expect(run.stdout).toMatch(/reports its DATABASE unreachable while every service name resolves/);

      // Both halves of the comparison, for both containers.
      const db = pinLine(run.stdout, "care-db");
      const redis = pinLine(run.stdout, "care-redis");
      expect(db, "no pinned/live line for care-db").toBeTruthy();
      expect(redis, "no pinned/live line for care-redis").toBeTruthy();
      expect(db).toContain("pinned=192.168.112.3");
      expect(db).toContain("live=192.168.112.2");
      expect(redis).toContain("pinned=192.168.112.2");
      expect(redis).toContain("live=192.168.112.3");

      // And the reason it could happen at all: compose did not create these two.
      expect(db).toContain("created-by-compose=no — recreated outside compose");
      expect(run.stdout).toMatch(/care-db care-redis: the live address is not the one the API dials for it/);

      // The heal, in the order measured to work, with both stopped before either
      // is started.
      expect(run.stdout).toMatch(/docker stop -t 20 care-db care-redis && docker rm care-db care-redis/);
      expect(run.stdout).toMatch(/docker compose -p care-erp-github up -d --no-deps db/);
      expect(run.stdout).toMatch(/docker compose -p care-erp-github up -d --no-deps redis/);
      expect(run.stdout).toMatch(/Stop BOTH before starting either/);
      expect(run.stdout).toMatch(/Exit stays 4/);

      // THE SAFETY CLAIM: everything above is advice. The script stopped, removed,
      // recreated or restarted nothing.
      expect(run.calls).not.toMatch(/compose[^\n]*\b(up|restart|stop|rm|down)\b/);
      expect(run.calls).not.toMatch(/docker (stop|rm) /);
      // It asked read-only questions, and the api's hosts file.
      expect(run.calls).toContain("docker exec care-api cat /etc/hosts");
      expect(run.calls).toContain(
        "docker inspect --format {{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}} care-db",
      );
    },
  );

  test(
    "the lock-clear command it prints clears a lock that is actually stuck",
    { timeout: RUN_MS },
    () => {
      const box = buildBox();
      const run = runRecovery(box, {});
      const line = lockClearLine(run.stdout, box.deployLock);
      expect(line, "the diagnosis printed no runnable lock-clear line").toBeTruthy();
      // Seed the leak it is meant to clear: the holder writes its pid INSIDE the
      // directory, which is why an rmdir-only recovery cannot work.
      spawnSync("bash", ["-c", 'mkdir -p "$1" && printf 424242 > "$1/pid"', "bash", box.deployLock]);
      spawnSync("bash", ["-c", line]);
      expect(bashSees(box.deployLock), `the printed command did not clear the lock: ${line}`).toBe(false);
    },
  );

  test(
    "does not cry wolf: when the live addresses match the pins it says the pins agree",
    { timeout: RUN_MS },
    () => {
      const run = runRecovery(buildBox(), AGREED);

      expect(run.status).toBe(4);
      // The table is still printed — the operator sees WHY nothing is blamed.
      const db = pinLine(run.stdout, "care-db");
      expect(db).toContain("pinned=192.168.112.3");
      expect(db).toContain("live=192.168.112.3");
      expect(db).toContain("created-by-compose=yes");
      expect(run.stdout).not.toMatch(/the live address is not the one the API dials/);
      expect(run.stdout).not.toMatch(/docker stop -t 20 care-db care-redis/);
      expect(run.stdout).toMatch(/The pins and the live addresses agree/);
      expect(run.stdout).toMatch(/docker logs --tail 60 care-db/);
      expect(run.calls).not.toMatch(/compose[^\n]*\b(up|restart|stop|rm|down)\b/);
    },
  );

  test(
    "a hosts file it cannot read is reported as unreadable, not as drift",
    { timeout: RUN_MS },
    () => {
      const run = runRecovery(buildBox(), { ...AGREED, STUB_HOSTS_RC: "1" });

      expect(run.status).toBe(4);
      const db = pinLine(run.stdout, "care-db");
      expect(db).toContain("pinned=unreadable");
      expect(db).toContain("live=192.168.112.3");
      expect(run.stdout).not.toMatch(/the live address is not the one the API dials/);
      expect(run.stdout).toMatch(/The pins and the live addresses agree/);
    },
  );

  test(
    "a healthz that says starting, not degraded, stays on the original rc=4 advice",
    { timeout: RUN_MS },
    () => {
      const run = runRecovery(buildBox(), { STUB_HEALTHZ_BODY: FIXTURES.startingBody });

      expect(run.status).toBe(4);
      // The pin arm never fires: there is no database claim to chase.
      expect(run.stdout).not.toMatch(/pinned=/);
      expect(run.stdout).not.toMatch(/reports its DATABASE unreachable/);
      expect(run.stdout).toMatch(/Do not let this script restart services blind/);
    },
  );

  test(
    "blames only the container that actually moved",
    { timeout: RUN_MS },
    () => {
      const run = runRecovery(buildBox(), {
        ...AGREED,
        STUB_IP_care_redis: FIXTURES.driftedRedis,
      });

      expect(run.status).toBe(4);
      const line = run.stdout
        .split(/\r?\n/)
        .find((l) => l.includes("the live address is not the one the API dials"));
      expect(line, "no drift was named even though care-redis moved").toBeTruthy();
      expect(line).toContain("care-redis");
      expect(line).not.toContain("care-db");
    },
  );

  test(
    "releases its own lock and leaves the machine-global ones alone",
    { timeout: RUN_MS },
    () => {
      const box = buildBox();
      const globalBefore = [bashSees("/tmp/care-recover.lock"), bashSees("/tmp/care-deploy.lock")];

      const run = runRecovery(box, {});

      expect(run.status).toBe(4);
      expect(bashSees(box.recoverLock), "the script left its recovery lock behind").toBe(false);
      expect([bashSees("/tmp/care-recover.lock"), bashSees("/tmp/care-deploy.lock")]).toEqual(globalBefore);
    },
  );
});

// Each mutant is one of the four mistakes, put back into the COPY of the script in
// the temporary layout — never into the repository file — and each runs against
// the state where the real script behaves DIFFERENTLY from the mutant. If a
// mutant survives, the assertion above it is decoration.
describe("mutants of the rc=4 pin arm", () => {
  const MUTANTS = [
    {
      id: "the body is never read",
      // 26 Nov itself: the status code was checked, the body was not.
      from: '  hz_body="$(curl -s --max-time 12 "$BASE/api/healthz" 2>/dev/null || true)"',
      to: '  hz_body=""',
      state: {},
      assert(run) {
        expect(run.stdout).not.toMatch(/reports its DATABASE unreachable/);
        expect(run.stdout).toMatch(/Do not let this script restart services blind/);
      },
    },
    {
      id: "drift claimed whenever the arm fires",
      // Telling "the api dials the wrong machine" apart from "the database is
      // genuinely down" is the whole content of the arm. Run on the AGREED stack:
      // the real script must blame nobody.
      from: '    if [ -n "${mismatch// /}" ]; then',
      to: '    if [ -n "$hz_body" ]; then',
      state: AGREED,
      assert(run) {
        expect(run.stdout).toMatch(/the live address is not the one the API dials/);
        expect(run.stdout).toMatch(/docker stop -t 20 care-db care-redis/);
      },
    },
    {
      id: "the heal is executed instead of printed",
      // An unattended recreate of the clinic database is the outcome this whole
      // branch exists to avoid.
      from: `      printf '    docker compose -p %s up -d --no-deps db\\n' "$PROJECT_NAME" | tee -a "$LOG"`,
      to: "      dc up -d --no-deps db | tee -a \"$LOG\"",
      state: {},
      assert(run) {
        expect(run.calls).toMatch(/compose -p care-erp-github up -d --no-deps db/);
      },
    },
    {
      id: "the exit moves into the guard's disarm range",
      // rc 5-8 disarm the guard until an operator touches the ack file. Diagnosis
      // must not silence the watchdog.
      from: "    exit 4\n  fi\n  printf '  Do not let this script restart services blind. Read:\\n'",
      to: "    exit 6\n  fi\n  printf '  Do not let this script restart services blind. Read:\\n'",
      state: {},
      assert(run) {
        expect(run.status).toBe(6);
      },
    },
  ];

  for (const m of MUTANTS) {
    test(`"${m.id}" changes what the script does`, { timeout: RUN_MS }, () => {
      const text = readFileSync(SCRIPT, "utf8");
      const hits = text.split(m.from).length - 1;
      if (hits !== 1) {
        throw new Error(`the mutant applies ${hits} times, not once — the arm moved: ${m.id}`);
      }
      let mutated = text.replace(m.from, m.to);
      if (mutated === text) throw new Error("the mutation changed nothing — it proves nothing");
      if (!daemonSocketsWork()) mutated = disarmSocketTest(mutated);

      const box = buildBox();
      writeFileSync(box.target, mutated);
      chmodSync(box.target, 0o755);
      const run = runRecovery(box, m.state);

      // First: the real script in the same state must NOT look like the mutant —
      // in exit code or in what it prints — or the assertion below proves nothing
      // about behaviour.
      const real = runRecovery(buildBox(), m.state);
      expect(
        [run.status, run.stdout],
        `the mutant is indistinguishable from the real script: ${m.id}`,
      ).not.toEqual([real.status, real.stdout]);

      m.assert(run);
    });
  }
});

describe("recover-guard.sh's rc=4 line", () => {
  function runGuard(text) {
    const root = temp("guard-rc4-");
    const checkout = join(root, "care-on-synology1");
    mkdirSync(checkout, { recursive: true });
    const guard = join(checkout, "recover-guard.sh");
    writeFileSync(guard, text);
    chmodSync(guard, 0o755);
    const stub = join(checkout, "stub-recovery.sh");
    writeFileSync(stub, "#!/bin/sh\nexit 4\n");
    chmodSync(stub, 0o755);

    const res = spawnSync("bash", [guard], {
      env: {
        ...process.env,
        SCRIPT: toPosix(stub),
        GUARD_DIR: toPosix(join(root, "logs")),
        STALLED_DAEMON_SCRIPT: "",
      },
      encoding: "utf8",
    });
    return { out: stripAnsi(res.stdout || ""), status: res.status };
  }

  test("tells the operator where the reason now lives", () => {
    const { out, status } = runGuard(readFileSync(GUARD, "utf8"));

    expect(status).toBe(0);
    expect(out).toMatch(/rc=4 — the ERP is down for a DIFFERENT reason/);
    expect(out).toMatch(/reports its DATABASE unreachable/);
    // Not a dead end: it names the log to search and the table it carries.
    expect(out).toMatch(/recover-\*\.log/);
    expect(out).toMatch(/pinned\/live/);
  });

  test("still does not act, and does not disarm", () => {
    const { out } = runGuard(readFileSync(GUARD, "utf8"));
    expect(out).toMatch(/this guard does not act on it/);
    // 5-8 disarm; 4 must not, or one database outage would silence the watchdog
    // for every later incident until someone touches an ack file.
    expect(out).not.toMatch(/DISARMED/);
  });

  test("a guard without the diagnosis is caught", () => {
    const text = readFileSync(GUARD, "utf8");
    const line = text.split("\n").find((l) => l.startsWith('  4) log "rc=4'));
    if (!line) throw new Error("the guard's rc=4 line moved — the mutant cannot be applied");
    const historical = '  4) log "rc=4 — the ERP is down for a DIFFERENT reason; this guard does not act on it" ;;';
    const { out } = runGuard(text.replace(line, historical));

    expect(out).toMatch(/rc=4/);
    expect(out).not.toMatch(/reports its DATABASE unreachable/);
  });
});

describe("the harness's own socket outlives every test", () => {
  /**
   * This pins the harness, not the shipped script, and it exists because the defect
   * it guards is invisible on this workstation. The shared daemon socket is the one
   * fixture that must survive the whole file: `[ -S ]` asks about the PATH, so a
   * sweep that unlinks the directory takes the daemon away from every later run
   * while the listener keeps its fd. On Linux that turns into ten scenarios exiting
   * 11; here the same line is disarmed, so nothing else can observe it. Asserting
   * the structure is the only local proof available, and CI remains the runtime
   * proof.
   */
  const self = readFileSync(fileURLToPath(import.meta.url), "utf8");

  test("the socket dir is not registered with the per-test sweep", () => {
    expect(self).toMatch(/daemonSocketDir = mkdtempSync\(join\(tmpdir\(\), "recovery-daemon-"\)\)/);
    expect(self).not.toMatch(/temp\("recovery-daemon-"\)/);
  });

  test("the sweep cannot reach it", () => {
    // `temp()` is what `afterEach` deletes, so the socket's directory must be made
    // by mkdtempSync directly and removed in afterAll, after the listener closes.
    expect(self).toMatch(/afterAll\(\(\) => \{[\s\S]*?daemonListener\.close\(\);[\s\S]*?rmSync\(daemonSocketDir/);
  });

  test("a missing socket is named as the harness's fault, not the daemon's", () => {
    expect(self).toMatch(/something is sweeping it between tests/);
  });
});
