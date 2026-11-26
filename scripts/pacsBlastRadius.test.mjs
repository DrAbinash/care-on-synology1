/**
 * pacsBlastRadius.test.mjs — the imaging leg of the recovery family
 * ============================================================================
 *
 * WHY THIS TEST EXISTS
 *   recover-after-daemon-restart.sh covered the ERP and explicitly excluded the
 *   PACS: "Orthanc is NOT in this blast radius: pacs_settings reaches it by IP".
 *   That was measured false — care-ohif's own nginx resolved Orthanc by service
 *   name for /dicom-web and logged 666 "could not be resolved" lines in one
 *   15-minute window and 590 in another. The other half of the family, the load
 *   bound in recover-stalled-daemon.sh, sat at 2,400 s (40 min) while unattended
 *   daemon starts were measured the same day at 41m45s, 61m15s and 64m19s, so a
 *   scheduled --act tick at minute 45 would have restarted a daemon 16 minutes
 *   from finishing and reset an hour-long clock.
 *
 * WHAT IS TESTED, AND HOW
 *   The REAL shell scripts are run against a NAS-shaped temp layout with
 *   `curl`/`docker`/`systemctl`/`journalctl`/`sleep` stubbed in a bin directory
 *   placed FIRST on PATH (the scripts append their own system directories, so
 *   the stubs win on every host — see production-script-path-prepend-silently-
 *   defeats-stub-harness), and with a real unix-socket file at DOCKER_SOCKET so
 *   the daemon-serve gate is exercised rather than stubbed away.
 *
 *   The stubs are dumb on purpose: they answer from ladders and tables handed to
 *   them in the environment and log every call they get. A recovery that
 *   "becomes useful after the restart" is a ladder rung, not a simulated
 *   container, so what the assertions describe is the SCRIPT's decisions — which
 *   service it restarted, in which order, and what it refused to restart.
 *
 *   Nothing here touches a NAS, a daemon, a database or a patient row. The
 *   imaging path probed is a `?limit=1` study summary, and every container id,
 *   volume name and log line the stubs print is an invented constant.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const RECOVERY = join(REPO, "recover-after-daemon-restart.sh");
const GUARD = join(REPO, "recover-guard.sh");
const STALLED = join(REPO, "recover-stalled-daemon.sh");

/** Every daemon start ever measured that was legitimate (2026-11-22). */
const MEASURED_STARTS_S = {
  deliberate: [1074, 1984],         // 17 m 54 s and 33 m 04 s
  unattended: [2505, 3675, 3859],   // 41 m 45 s, 61 m 15 s, 64 m 19 s
};
const WORST_LEGITIMATE_START_S = Math.max(...Object.values(MEASURED_STARTS_S).flat());

/** The locks these scripts take by default, when nothing redirects them. */
const GLOBAL_LOCKS = ["/tmp/care-recover.lock", "/tmp/care-daemon.lock"];

const stubs = {
  curl: [
    "#!/bin/bash",
    'url=""; fmt=""; prev=""',
    'for a in "$@"; do',
    '  case "$a" in http://*|https://*) url="$a" ;; esac',
    '  if [ "$prev" = "-w" ]; then fmt="$a"; fi',
    '  prev="$a"',
    "done",
    'printf \'curl %s\\n\' "$url" >> "$STUB_CALLS"',
    "",
    "# First matching pattern wins, so a path is asked before the shorter one",
    "# it contains (/api/healthz before /api/health).",
    "key=default",
    'case "$url" in',
    "  */api/healthz)  key=healthz ;;",
    "  */dicom-web/*)  key=viewer ;;",
    "  */system)       key=orthanc ;;",
    "  */version)      key=version ;;",
    "  */api/health)   key=body ;;",
    "esac",
    "",
    // The daemon-serve leg is asked two ways by the two scripts: the recovery
    // script reads curl's exit status, the stalled-daemon script reads the
    // http_code it prints. Both are steerable.
    'if [ "$key" = version ]; then',
    '  if [ -n "$fmt" ]; then printf \'%s\' "${LADDER_VERSION_CODE:-000}"; exit 0; fi',
    '  exit "${LADDER_VERSION_RC:-0}"',
    "fi",
    'if [ "$key" = body ]; then printf \'%s\\n\' "${BODY_JSON:-}"; exit 0; fi',
    "",
    "# One rung per call, then stick at the last rung.",
    'var="LADDER_$(printf \'%s\' "$key" | tr \'a-z\' \'A-Z\')"',
    'ladder="${!var}"',
    '[ -n "$ladder" ] || ladder="${LADDER_DEFAULT:-200}"',
    "n=0",
    '[ -f "$STUB_IDX/$key" ] && n=$(cat "$STUB_IDX/$key")',
    "n=$((n+1))",
    'printf \'%s\' "$n" > "$STUB_IDX/$key"',
    "oldIFS=$IFS; IFS='|'; set -- $ladder; IFS=$oldIFS",
    "i=$n",
    '[ "$i" -gt "$#" ] && i=$#',
    'eval "val=\\${$i}"',
    'printf \'RUNG %s call=%s value=%s\\n\' "$key" "$n" "$val" >> "$STUB_CALLS"',
    'printf \'%s\' "$val"',
    "",
  ].join("\n"),

  docker: [
    "#!/bin/bash",
    'printf \'docker %s\\n\' "$*" >> "$STUB_CALLS"',
    'sub="${1:-}"; shift || true',
    'case "$sub" in',
    "  inspect)",
    '    fmt=""; name=""',
    '    while [ $# -gt 0 ]; do',
    '      case "$1" in',
    '        -f|--format) fmt="$2"; shift 2 ;;',
    "        -*) shift ;;",
    '        *) name="$1"; shift ;;',
    "      esac",
    "    done",
    '    case " ${UP_CONTAINERS:-} " in',
    '      *" $name "*) ;;',
    '      *) printf \'Error: No such object: %s\\n\' "$name" >&2; exit 1 ;;',
    "    esac",
    '    case "$fmt" in',
    '      *".Id"*)     printf \'%s\\n\' "${INVENTED_CONTAINER_ID:-ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff}" ;;',
    '      *".Mounts"*) printf \'%s\\n\' "${INVENTED_VOLUME_NAME:-inventoried-volume}" ;;',
    '      "{{.State.Status}}") printf \'running\\n\' ;;',
    '      *State.Status*) printf \'running health=healthy started=2026-11-21T19:00:00Z restarts=0\\n\' ;;',
    "      *) printf '{}\\n' ;;",
    "    esac",
    "    exit 0 ;;",
    "  exec)",
    '    container=""; rest=""',
    '    while [ $# -gt 0 ]; do',
    '      if [ -z "$container" ]; then',
    '        case "$1" in -e) shift 2 ;; -*) shift ;; *) container="$1"; shift ;; esac',
    '      else rest="$rest $1"; shift; fi',
    "    done",
    '    case "$rest" in',
    '      *nslookup*)',
    '        q="${rest##* }"',
    '        v="DNS_${q^^}"',
    '        case "${!v:-ok}" in',
    '          missing) printf "** server cannot find %s: NXDOMAIN\\n" "$q" ;;',
    '          dead)    printf \'Error: container %s is not running\\n\' "$container" >&2; exit 125 ;;',
    '          *)       printf \'Name:\\t%s\\nAddress: 172.16.1.139\\n\' "$q" ;;',
    "        esac ;;",
    "      *python*)",
    '        case "${PACS_DNS:-ok}" in',
    "          missing) printf 'Traceback (most recent call last):\\nsocket.gaierror: [Errno -3] Temporary failure in name resolution\\n'; exit 1 ;;",
    '          dead)    printf \'Error: container %s is not running\\n\' "$container" >&2; exit 125 ;;',
    "          *)       printf '172.16.1.139\\n' ;;",
    "        esac ;;",
    '      *pg_isready*) exit "${PG_RC:-0}" ;;',
    '      *redis-cli*)  printf \'%s\\n\' "${REDIS_REPLY:-PONG}" ;;',
    "    esac",
    '    exit 0 ;;',
    "  logs)",
    '    i=0',
    '    while [ "$i" -lt "${NGINX_UNRESOLVED:-0}" ]; do',
    '      printf \'%s\\n\' "2026/11/22 08:40:01 [error] 12#12: *345 api could not be resolved (3: Host not found), client: 172.16.1.20"',
    "      i=$((i+1))",
    '    done ;;',
    "  compose)",
    '    proj=""; action=""; targets=""',
    '    while [ $# -gt 0 ]; do',
    '      case "$1" in',
    '        -p) proj="$2"; shift 2 ;;',
    "        -*) shift ;;",
    '        restart|up|down|ps|config) action="$1"; shift ;;',
    '        *) targets="$targets$1 "; shift ;;',
    "      esac",
    "    done",
    '    printf \'COMPOSE project=%s action=%s targets=%s\\n\' "$proj" "$action" "${targets% }" >> "$STUB_CALLS"',
    '    if [ "$action" = restart ] && [ -n "${COMPOSE_RESTART_RC:-}" ]; then',
    '      printf \'service %s failed to restart\\n\' "$targets" >&2; exit "$COMPOSE_RESTART_RC"',
    "    fi",
    '    printf \' Container %s  Restarting\\n Container %s  Started\\n\' "$targets" "$targets"',
    "    exit 0 ;;",
    "  *)",
    '    printf \'docker stub: unhandled subcommand %s\\n\' "$sub" >&2; exit 9 ;;',
    "esac",
    'exit 0',
    "",
  ].join("\n"),

  systemctl: [
    "#!/bin/bash",
    'printf \'systemctl %s\\n\' "$*" >> "$STUB_CALLS"',
    'for a in "$@"; do',
    '  if [ "$a" = restart ]; then',
    '    printf \'SYSTEMCTL-RESTART %s\\n\' "$*" >> "$STUB_CALLS"',
    '    exit "${STUB_RESTART_RC:-0}"',
    "  fi",
    "done",
    'for a in "$@"; do',
    '  case "$a" in',
    '    MainPID)                printf \'MainPID=%s\\n\' "${STUB_MAINPID:-0}" ;;',
    '    ExecMainStartTimestamp) printf \'ExecMainStartTimestamp=%s\\n\' "${STUB_EXEC_START:-}" ;;',
    '    ExecMainStatus)         printf \'ExecMainStatus=%s\\n\' "${STUB_EXEC_STATUS:-2}" ;;',
    '    Result)                 printf \'Result=%s\\n\' "${STUB_RESULT:-success}" ;;',
    '    ActiveState)            printf \'ActiveState=%s\\n\' "${STUB_ACTIVE_STATE:-activating}" ;;',
    '    SubState)               printf \'SubState=%s\\n\' "${STUB_SUB_STATE:-start}" ;;',
    "  esac",
    "done",
    "exit 0",
    "",
  ].join("\n"),

  // Invented text: no names, no patient data, no identifiers.
  journalctl: [
    "#!/bin/bash",
    'printf \'journalctl %s\\n\' "$*" >> "$STUB_CALLS"',
    '[ -n "${JOURNAL_EMPTY:-}" ] && exit 0',
    'printf \'%s\\n\' "Nov 22 08:39:49 nas systemd[1]: pkg-ContainerManager-dockerd.service: Main process exited, code=exited, status=2/INVALIDARGUMENT"',
    'printf \'%s\\n\' "Nov 22 08:39:50 nas systemd[1]: pkg-ContainerManager-dockerd.service: Scheduled restart job, restart counter is at 3."',
    "exit 0",
    "",
  ].join("\n"),

  // wait_for() sleeps 3 s a tick against a bound of minutes; sixty real sleeps
  // per scenario is a slow suite, not a different verdict.
  sleep: "#!/bin/sh\nexit 0\n",
};

let worlds = [];
let listeners = [];

afterEach(() => {
  for (const stop of listeners) {
    try { stop(); } catch { /* already gone */ }
  }
  listeners = [];
  for (const r of worlds) {
    try { rmSync(join(r, "docker.sock"), { force: true }); } catch { /* not this test's business */ }
    try { rmSync(r, { recursive: true, force: true }); } catch { /* a dir that will not go */ }
  }
  worlds = [];
});

/** bash reads forward-slash Windows paths; node reads the native form. */
function p(winPath) {
  return winPath.replace(/\\/g, "/");
}

/**
 * A unix socket file, for real, so daemon_serves()'s `[ -S ]` gate is exercised
 * rather than stubbed away. Windows AF_UNIX refuses node's own net module, but
 * the MSYS perl that ships with git accepts a bind under /tmp; on Linux node
 * binds the path directly.
 */
function serveDockerSocket(root, sockPath) {
  if (process.platform !== "win32") {
    const server = createServer();
    server.listen(sockPath);
    return new Promise((res, rej) => {
      server.once("listening", () => res(() => server.close()));
      server.once("error", rej);
    });
  }
  const child = spawn(
    "perl",
    ["-MIO::Socket::UNIX", "-e",
      'my $s=IO::Socket::UNIX->new(Listen=>16,Local=>shift) or do { print STDERR "bind: $!\\n"; exit 9 };'
      + ' $| = 1; print "listening\\n"; $SIG{TERM}="EXIT"; while (my $c = $s->accept) { $c->close }',
      `/tmp/${basename(root)}/docker.sock`],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += String(d); });
  child.on("error", (e) => { throw new Error(`no perl to hold the docker socket stub: ${e.message}`); });
  listeners.push(() => child.kill());
  return new Promise((res, rej) => {
    const timer = setTimeout(
      () => rej(new Error(`the docker socket stub never listened (${stderr || "silent"})`)),
      10000,
    );
    child.stdout.on("data", (d) => {
      if (String(d).includes("listening")) { clearTimeout(timer); res(() => child.kill()); }
    });
    child.on("exit", (code) => {
      if (code && code !== 0) clearTimeout(timer);
      if (code && code !== 0) rej(new Error(`socket stub exited ${code}: ${stderr}`));
    });
  });
}

const ERP_CONTAINERS = ["care-web", "care-api", "care-db", "care-redis"];
const PACS_CONTAINERS = ["care-orthanc", "care-erp-sync", "care-ohif"];

/**
 * Build one NAS-shaped world describing what the clinic looks like, and hand
 * back the paths and the log of what the scripts actually did.
 */
async function buildWorld(opts = {}) {
  const root = mkdtempSync(join(tmpdir(), "pacs-radius-"));
  worlds.push(root);

  const bin = join(root, "bin");
  const idx = join(root, "idx");
  const logs = join(root, "logs");
  const guard = join(root, "guard");
  const locks = join(root, "locks");
  const projectRoot = join(root, "volume1", "docker", "care-erp-github");
  const checkout = join(projectRoot, "care-on-synology1");
  const pacsDir = join(root, "volume1", "docker", "care-pacs");
  const calls = join(root, "calls.log");
  const sock = join(root, "docker.sock");

  for (const d of [bin, idx, logs, guard, locks, checkout]) mkdirSync(d, { recursive: true });
  mkdirSync(pacsDir, { recursive: true });
  if (opts.pacs !== false) {
    // Only its existence is asked: pacs_declared() reads the file, never parses it.
    writeFileSync(join(pacsDir, "docker-compose.yml"), "services:\n  orthanc:\n  ohif:\n");
  }

  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }

  const stopSocket = await serveDockerSocket(root, p(sock));
  let alive = true;
  const kill = () => { if (alive) { alive = false; stopSocket(); } };

  // The escalation script has to exist beside the checkout for the resolver in
  // the recovery script to name it, exactly as it does on the box.
  writeFileSync(join(checkout, "recover-stalled-daemon.sh"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(checkout, "recover-stalled-daemon.sh"), 0o755);

  const up = [...ERP_CONTAINERS, ...(opts.pacs === false ? [] : PACS_CONTAINERS)];
  for (const c of opts.containersDown || []) {
    const i = up.indexOf(c);
    if (i >= 0) up.splice(i, 1);
  }

  const dns = {
    api: "ok", db: "ok", redis: "ok", web: "ok", pacs: "ok", ...(opts.dns || {}),
  };

  const env = {
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    LOG_DIR: p(logs),
    DAEMON_LOG_DIR: p(logs),
    GUARD_DIR: p(guard),
    DEPLOY_DIR: p(checkout),
    PROJECT_NAME: "care-erp-github",
    PACS_DEPLOY_DIR: p(pacsDir),
    DOCKER_SOCKET: p(sock),
    DEPLOY_LOCK_DIR: `${p(locks)}/deploy.lock`,
    RECOVER_LOCK_DIR: `${p(locks)}/recover.lock`,
    // Whether the viewer comes back after a restart is the ladder's business,
    // not a reason for this suite to wait three minutes for it.
    PACS_READY_TIMEOUT: "12",
    STUB_CALLS: p(calls),
    STUB_IDX: p(idx),
    UP_CONTAINERS: up.join(" "),
    LADDER_HEALTHZ: opts.healthz ?? "200",
    LADDER_VIEWER: opts.viewer ?? "200",
    LADDER_ORTHANC: opts.orthanc ?? "200",
    LADDER_DEFAULT: opts.other ?? "200",
    LADDER_VERSION_CODE: opts.versionCode ?? "200",
    LADDER_VERSION_RC: opts.versionRc ?? "0",
    BODY_JSON: opts.body
      ?? '{"status":"ok","commit":"0123456789abcdef0123456789","artifactSha256":"0123456789abcdef0123456789abcdef"}',
    DNS_API: dns.api, DNS_DB: dns.db, DNS_REDIS: dns.redis, DNS_WEB: dns.web,
    PACS_DNS: dns.pacs,
    NGINX_UNRESOLVED: String(opts.nginxUnresolved ?? 0),
    PG_RC: String(opts.pgRc ?? 0),
    REDIS_REPLY: opts.redisReply ?? "PONG",
    ...opts.env,
  };

  const write = (file, source) => {
    const target = join(checkout, file);
    writeFileSync(target, readFileSync(source, "utf8"));
    chmodSync(target, 0o755);
    return target;
  };

  return {
    root, bin, logs, guard, checkout, projectRoot, pacsDir, sock, env, kill,
    recoveryScriptPath: write("recover-after-daemon-restart.sh", RECOVERY),
    stalledScriptPath: write("recover-stalled-daemon.sh", STALLED),
    guardScriptPath: write("recover-guard.sh", GUARD),
    /** Anything a stub was asked to do, in the order it was asked. */
    callsLog() {
      try { return readFileSync(calls, "utf8"); } catch { return ""; }
    },
    /** Only the calls that change the clinic. */
    restarts() {
      return this.callsLog().split(/\r?\n/).filter((l) => l.startsWith("COMPOSE ") && l.includes("action=restart"));
    },
  };
}

function run(scriptPath, args, env) {
  const res = spawnSync("bash", [scriptPath, ...args], { env, encoding: "utf8" });
  return { status: res.status, stdout: res.stdout || "", stderr: res.stderr || "" };
}

/** Two worlds, two run ids, one verdict: strip what legitimately differs. */
function normalize(text, root, scriptPath) {
  return String(text)
    .replace(/\r\n/g, "\n")
    .replace(/\x1b\[[0-9;]*m/g, "")
    .split(p(root)).join("<ROOT>")
    .split(root).join("<ROOT>")
    .split(basename(root)).join("<WORLD>")
    .split(p(scriptPath)).join("<SCRIPT>")
    .split(scriptPath).join("<SCRIPT>")
    .replace(/\d{8}T\d{6}Z/g, "<RUN>");
}

/** Does bash itself see this? Meaningful only in the shell that would use it. */
function bashSees(expr, path) {
  const res = spawnSync("bash", ["-c", expr, "bash", path], { encoding: "utf8" });
  return (res.stdout || "").trim() === "YES";
}

function gitShow(ref, file) {
  const res = spawnSync("git", ["show", `${ref}:${file}`], {
    cwd: REPO, encoding: "utf8", maxBuffer: 1 << 24,
  });
  return res.status === 0 ? res.stdout : null;
}

// ─────────────────────────────────────────────────────────────────────────────
describe("the imaging leg of recover-after-daemon-restart.sh", () => {
  test("a healthy ERP and a healthy viewer exit 0, asked through /dicom-web", async () => {
    const world = await buildWorld();
    const out = run(world.recoveryScriptPath, [], world.env);

    expect(out.status, out.stderr).toBe(0);
    // The premise of the whole change: the PACS verdict comes from the viewer's
    // own DICOMweb path, not from Orthanc's socket and not from a config file.
    expect(out.stdout).toContain("/dicom-web/studies?limit=1");
    expect(out.stdout).toContain("via http://127.0.0.1:3010 (care-pacs viewer)");
    expect(world.callsLog()).toContain("curl http://127.0.0.1:3010/dicom-web/studies?limit=1");
    expect(world.callsLog(), "Orthanc's own port is never the proof").not.toContain(
      "curl http://127.0.0.1:8042/system",
    );
    expect(out.stdout).toContain("The ERP and the imaging viewer are both answering");
    expect(world.restarts()).toEqual([]);
    world.kill();
  });

  test("a viewer that will not serve is a defect --check reports without restarting anything", async () => {
    const world = await buildWorld({ healthz: "200", viewer: "502", dns: { pacs: "missing" } });
    const out = run(world.recoveryScriptPath, [], world.env);

    expect(out.status, out.stderr).toBe(10);
    expect(out.stdout).toContain("does not resolve from inside care-erp-sync");
    expect(out.stdout).toContain("Orthanc itself: answers on :8042");
    expect(out.stdout).toContain("docker compose -p care-pacs restart orthanc");
    expect(world.restarts(), "--check must withhold the imaging restart too").toEqual([]);
    world.kill();
  });

  test("--fix restarts orthanc, and stops the moment the viewer serves again", async () => {
    // 502 while it is probed, 200 once Orthanc has re-registered.
    const world = await buildWorld({ healthz: "200", viewer: "502|200", dns: { pacs: "missing" } });
    const out = run(world.recoveryScriptPath, ["--fix"], world.env);

    expect(out.status, out.stderr).toBe(0);
    expect(world.restarts()).toEqual(["COMPOSE project=care-pacs action=restart targets=orthanc"]);
    expect(out.stdout).toContain("Skipping the ERP half");
    world.kill();
  });

  test("the viewer is restarted last, and only once Orthanc provably answers on its own", async () => {
    const world = await buildWorld({ healthz: "200", viewer: "502", orthanc: "200", dns: { pacs: "missing" } });
    const out = run(world.recoveryScriptPath, ["--fix"], world.env);

    expect(world.restarts(), "orthanc first: ohif declares depends_on [orthanc]").toEqual([
      "COMPOSE project=care-pacs action=restart targets=orthanc",
      "COMPOSE project=care-pacs action=restart targets=ohif",
    ]);
    expect(out.stdout).toContain("Orthanc answers on :8042 but care-ohif still does not serve");
    expect(out.stdout).toContain("last in the imaging dependency order");

    // Exit 12, and the reason it is 12 rather than 0 or one of the disarm codes.
    expect(out.status, out.stderr).toBe(12);
    expect(out.stdout).toContain("The ERP half is answering, so this does NOT disarm the guard");
    expect(out.stdout).toContain("repaired as far as this script dares");
    expect(world.callsLog(), "a working billing desk is never bounced for a viewer")
      .not.toMatch(/action=restart targets=(db|redis|api|web)$/m);
    world.kill();
  });

  test("a viewer that will not load is not read as Orthanc being down", async () => {
    // Orthanc does not answer its own port: the imaging repair stops at the
    // root of the dependency tree rather than restarting a second container.
    const world = await buildWorld({ healthz: "200", viewer: "502", orthanc: "502", dns: { pacs: "missing" } });
    const out = run(world.recoveryScriptPath, ["--fix"], world.env);

    expect(world.restarts()).toEqual(["COMPOSE project=care-pacs action=restart targets=orthanc"]);
    expect(out.stdout).toContain("Orthanc itself: NO ANSWER on :8042");
    expect(out.status).toBe(12);
    world.kill();
  });

  test("an imaging DNS probe that could not run is never read as proof Orthanc is missing", async () => {
    const world = await buildWorld({ healthz: "200", viewer: "502", dns: { pacs: "dead" } });
    const out = run(world.recoveryScriptPath, ["--fix"], world.env);

    expect(out.status, out.stderr).toBe(4);
    expect(out.stdout).toContain("PROBE DID NOT RUN");
    expect(out.stdout).toContain("will not restart the PACS on a guess");
    expect(world.restarts(), "an unreadable probe must not buy a restart of the imaging stack").toEqual([]);
    world.kill();
  });

  test("the imaging restart cools down, so a five-minute guard cannot bounce Orthanc all night", async () => {
    const world = await buildWorld({ healthz: "200", viewer: "502", dns: { pacs: "missing" } });
    writeFileSync(join(world.logs, "recover-last-pacs-restart"), `${Math.floor(Date.now() / 1000)}\n`);

    const out = run(world.recoveryScriptPath, ["--fix"], world.env);

    expect(out.status, out.stderr).toBe(12);
    expect(out.stdout).toContain("Not restarting the imaging stack");
    expect(out.stdout).toContain("Orthanc was not restarted twice");
    expect(world.restarts(), "a second restart inside the cooldown is the loop this prevents").toEqual([]);
    world.kill();
  });

  test("a deployed imaging stack whose viewer cannot be inspected is loud, and never restarted", async () => {
    const world = await buildWorld({ healthz: "200", containersDown: ["care-ohif"] });
    const out = run(world.recoveryScriptPath, ["--fix"], world.env);

    expect(out.status, out.stderr).toBe(12);
    expect(out.stdout).toContain("not probed and not claimed either");
    expect(out.stdout).toContain("the imaging stack is not up");
    expect(out.stdout).toContain("does NOT disarm the guard");
    expect(world.callsLog()).not.toContain("http://127.0.0.1:3010");
    expect(world.restarts()).toEqual([]);
    world.kill();
  });

  test("the same unread viewer, with a daemon that does not serve, is still exit 11", async () => {
    // Why the imaging verdict above is deferred past the daemon-serve gate: a
    // timed-out inspect of a wedged daemon looks exactly like a stack that was
    // never brought up, and only exit 11 hands the operator the unit restart.
    const world = await buildWorld({ healthz: "200", containersDown: ["care-ohif"] });
    const out = run(world.recoveryScriptPath, [], {
      ...world.env, DOCKER_SOCKET: `${p(world.root)}/no-such-socket`,
    });

    expect(out.status, out.stderr).toBe(11);
    expect(out.stdout).not.toContain("the imaging stack is not up");
    expect(out.stdout).toContain("Read and run:");
    world.kill();
  });

  test("a failed orthanc restart is reported, never charged to the ERP's exit codes", async () => {
    const world = await buildWorld({
      healthz: "200", viewer: "502", dns: { pacs: "missing" },
      env: { COMPOSE_RESTART_RC: "1" },
    });
    const out = run(world.recoveryScriptPath, ["--fix"], world.env);

    expect(out.stdout).toContain("did not restart");
    expect(out.status, "an imaging failure must not read as a database failure").toBe(12);
    expect(out.status).not.toBe(5);
    world.kill();
  });

  test("both halves down: the ERP is repaired in its order, then orthanc", async () => {
    const world = await buildWorld({
      healthz: "502|200", viewer: "502|200",
      dns: { api: "missing", db: "missing", redis: "missing", pacs: "missing" },
      nginxUnresolved: 666,
    });
    const out = run(world.recoveryScriptPath, ["--fix"], world.env);

    expect(out.status, out.stderr).toBe(0);
    expect(world.restarts()).toEqual([
      "COMPOSE project=care-erp-github action=restart targets=db",
      "COMPOSE project=care-erp-github action=restart targets=redis",
      "COMPOSE project=care-erp-github action=restart targets=api",
      "COMPOSE project=care-pacs action=restart targets=orthanc",
    ]);
    expect(out.stdout).toContain("nginx \"could not be resolved\" lines in the last 15 min: 666");
    expect(out.stdout).toContain("care-db is the same container on the same volume");
    world.kill();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("the ERP half on a box with no imaging stack", () => {
  const scenario = {
    pacs: false,
    healthz: "502|200",
    dns: { api: "missing", db: "missing", redis: "missing" },
    nginxUnresolved: 12,
  };

  test("repairs the ERP in its order and never addresses the care-pacs project", async () => {
    const world = await buildWorld(scenario);
    const out = run(world.recoveryScriptPath, ["--fix"], world.env);

    expect(out.status, out.stderr).toBe(0);
    expect(world.callsLog()).not.toContain("care-pacs");
    expect(world.callsLog()).not.toContain("http://127.0.0.1:3010");
    expect(world.restarts()).toEqual([
      "COMPOSE project=care-erp-github action=restart targets=db",
      "COMPOSE project=care-erp-github action=restart targets=redis",
      "COMPOSE project=care-erp-github action=restart targets=api",
    ]);
    expect(out.stdout).toContain("Skipping web — its endpoint already resolved");
    world.kill();
  });

  test("says exactly what the script that shipped said, for the same clinic", async () => {
    const before = gitShow("origin/main", "recover-after-daemon-restart.sh");
    if (before === null) return; // no git here: the assertions above still stand

    const current = await buildWorld(scenario);
    const now = run(current.recoveryScriptPath, ["--fix"], current.env);
    current.kill();

    const old = await buildWorld(scenario);
    writeFileSync(old.recoveryScriptPath, before);
    chmodSync(old.recoveryScriptPath, 0o755);
    const then = run(old.recoveryScriptPath, ["--fix"], old.env);
    old.kill();

    const beforeText = normalize(then.stdout, old.root, old.recoveryScriptPath);
    const afterText = normalize(now.stdout, current.root, current.recoveryScriptPath);
    const CUT = "\u25b6 Remaining checks this script cannot do for you";
    expect(beforeText).toContain(CUT);

    expect(then.status, "the ERP verdict moved").toBe(now.status);
    expect(beforeText.slice(0, beforeText.indexOf(CUT)))
      .toBe(afterText.slice(0, afterText.indexOf(CUT)));
    expect(afterText, "the comparison must not be vacuous").toContain("Restarting db (care-db)");

    // The only thing allowed to differ is the tail, and it differs on purpose:
    // the old script vouched for the imaging stack from one config file, the
    // new one asks it and says nothing about a stack it did not probe.
    expect(beforeText).toContain("PACS is reached by IP, so it is not affected");
    expect(afterText).not.toContain("PACS is reached by IP");
    expect(afterText).toContain("one bill saved");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("the daemon load bound in recover-stalled-daemon.sh", () => {
  test("the default sits above the worst legitimate start ever measured", () => {
    const text = readFileSync(STALLED, "utf8");
    const bound = Number(/BOUND_S="\$\{DAEMON_STALL_BOUND_S:-(\d+)\}"/.exec(text)?.[1] ?? "NaN");
    expect(bound, "the bound must still be read from one place").toBeGreaterThan(0);
    expect(bound).toBeGreaterThan(WORST_LEGITIMATE_START_S);
    expect(bound, "the bound it replaced sat below all three crash starts").toBeGreaterThan(2400);
    for (const s of MEASURED_STARTS_S.unattended) {
      expect(bound, `${s}s of loading a dying daemon must be inside the bound`).toBeGreaterThan(s);
    }
  });

  test("a daemon 40 minutes into a start is left alone", async () => {
    const world = await buildWorld({ healthz: "502", versionCode: "000", versionRc: "28" });
    const out = run(world.stalledScriptPath, [], world.env);

    // MainPID=0 is what systemd reports between instances, which reads as an
    // age of 0 s — the most conservative case there is, and inside the bound.
    expect(out.status, out.stderr).toBe(4);
    expect(out.stdout).toContain("Inside the load bound");
    expect(out.stdout).toContain("64m19s");
    expect(world.callsLog()).not.toContain("SYSTEMCTL-RESTART");
    expect(world.restarts()).toEqual([]);
    world.kill();
  });

  test("the bound is what gates the escalation, not the diagnosis", async () => {
    const world = await buildWorld({
      healthz: "502", versionCode: "000", versionRc: "28",
      env: { DAEMON_STALL_BOUND_S: "0" },
    });
    const out = run(world.stalledScriptPath, [], world.env);

    // The same clinic, the same measurements, only the bound removed: now it is
    // a confirmed stall, and diagnose mode still refuses to act.
    expect(out.status, out.stderr).toBe(6);
    expect(out.stdout).toContain("CONFIRMED: the clinic is down through the desk port");
    expect(world.callsLog()).not.toContain("SYSTEMCTL-RESTART");
    world.kill();
  });

  test("the 2026-11-22 entry records a daemon that DID finish starting", () => {
    const header = readFileSync(STALLED, "utf8");
    expect(header).toContain("02:37:57");
    expect(header).toContain("61 m 15 s");
    expect(header).not.toMatch(/never finished/i);
    expect(header).not.toMatch(/NEVER\b/);
    // And why the bound moved is written beside the bound itself.
    expect(header).toContain("41 m 45 s");
    expect(header).toContain("64 m 19 s");
  });

  test("the recovery script's own refusal quotes the new bound", async () => {
    const world = await buildWorld({ healthz: "502", versionCode: "000", versionRc: "28" });
    const out = run(world.recoveryScriptPath, [], {
      ...world.env, DOCKER_SOCKET: `${p(world.root)}/no-such-socket`,
    });

    expect(out.status, out.stderr).toBe(11);
    expect(out.stdout).toContain("4,500 s");
    expect(out.stdout).toContain("64m19s");
    expect(out.stdout).not.toContain("2,400 s");
    world.kill();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("the guard's capture of dockerd's own words", () => {
  const START_A = "Sun 2026-11-22 08:39:50 IST";
  const START_B = "Sun 2026-11-22 15:04:12 IST";

  async function guardWorld(rc) {
    const world = await buildWorld();
    // The guard only has to reach its own verdict, so the script it guards is a
    // stub reporting the exit code under test.
    const stub = join(world.checkout, "stub-recovery.sh");
    writeFileSync(stub, `#!/bin/sh\nprintf 'guarded script ran\\n'\nexit ${rc}\n`);
    chmodSync(stub, 0o755);
    return { world, env: { ...world.env, SCRIPT: p(stub) } };
  }

  function dumpsIn(dir) {
    return readdirSync(dir).filter((f) => f.startsWith("dockerd-journal-"));
  }

  test("the first tick records a baseline and dumps nothing", async () => {
    const { world, env } = await guardWorld(0);
    const out = run(world.guardScriptPath, [], { ...env, STUB_EXEC_START: START_A });

    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain("baseline daemon start recorded");
    expect(out.stdout).toContain("nothing dumped");
    expect(world.callsLog()).not.toContain("journalctl");
    expect(dumpsIn(world.guard)).toEqual([]);
    world.kill();
  });

  test("a tick that sees the same daemon instance dumps nothing", async () => {
    const { world, env } = await guardWorld(0);
    const seen = { ...env, STUB_EXEC_START: START_A };
    run(world.guardScriptPath, [], seen);

    const out = run(world.guardScriptPath, [], seen);
    expect(out.status, out.stderr).toBe(0);
    expect(world.callsLog()).not.toContain("journalctl");
    expect(dumpsIn(world.guard)).toEqual([]);
    world.kill();
  });

  test("a new ExecMainStartTimestamp dumps the journal while the death text is still in it", async () => {
    const { world, env } = await guardWorld(0);
    run(world.guardScriptPath, [], { ...env, STUB_EXEC_START: START_A });

    const out = run(world.guardScriptPath, [], { ...env, STUB_EXEC_START: START_B });
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain("NEW dockerd start detected");
    expect(out.stdout).toContain("5-15 min retention");

    const dumps = dumpsIn(world.guard);
    expect(dumps.length, "exactly one dump per new daemon start").toBe(1);
    expect(readFileSync(join(world.guard, dumps[0]), "utf8")).toContain("status=2/INVALIDARGUMENT");
    expect(world.callsLog().split("journalctl").length - 1).toBe(1);
    // The dump costs the guard nothing: it still guards.
    expect(out.stdout).toContain("guarded script ran");
    world.kill();
  });

  test("a host with no journal to read is reported, not fatal", async () => {
    const { world, env } = await guardWorld(0);
    run(world.guardScriptPath, [], { ...env, STUB_EXEC_START: START_A });

    const out = run(world.guardScriptPath, [], {
      ...env, STUB_EXEC_START: START_B, JOURNAL_EMPTY: "1",
    });
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain("journalctl returned nothing");
    world.kill();
  });

  test("rc=12 is loud and does not disarm the guard", async () => {
    const { world, env } = await guardWorld(12);
    const seen = { ...env, STUB_EXEC_START: "" };

    const first = run(world.guardScriptPath, [], seen);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain("rc=12");
    expect(first.stdout).toContain("NOT disarmed");
    expect(first.stdout).not.toContain("DISARMED");
    expect(readFileSync(join(world.guard, "recover-guard-state"), "utf8").split(" ")[0]).toBe("12");

    // And it acts on the next tick, which is the entire point: a viewer that
    // will not load must not switch off the ERP's recovery for the night.
    const second = run(world.guardScriptPath, [], seen);
    expect(second.stdout).toContain("guarded script ran");
    expect(second.stdout).not.toContain("DISARMED");
    world.kill();
  });

  test("the disarm set is unchanged, so 12 was not folded into it", async () => {
    const { world, env } = await guardWorld(6);
    const seen = { ...env, STUB_EXEC_START: "" };
    run(world.guardScriptPath, [], seen);

    const second = run(world.guardScriptPath, [], seen);
    expect(second.stdout).toContain("DISARMED");
    expect(second.stdout).not.toContain("guarded script ran");
    world.kill();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("the harness itself", () => {
  test("the stubs were reached, and the machine-global locks were left as found", async () => {
    const before = GLOBAL_LOCKS.map((l) => bashSees('[ -e "$1" ] && echo YES || echo NO', l));
    const world = await buildWorld({ healthz: "200", viewer: "502", dns: { pacs: "missing" } });

    const out = run(world.recoveryScriptPath, [], world.env);
    expect(out.status, out.stderr).toBe(10);

    const log = world.callsLog();
    for (const need of ["curl ", "docker ", "systemctl "]) {
      expect(log, `the PATH fell through to the real ${need.trim()}`).toContain(need);
    }
    // The daemon-serve gate really was a gate: a socket file, a real `-S` test,
    // and a curl the script made against it.
    expect(existsSync(world.sock), "the docker socket stub was never created").toBe(true);

    expect(GLOBAL_LOCKS.map((l) => bashSees('[ -e "$1" ] && echo YES || echo NO', l))).toEqual(before);
    expect(bashSees('[ -e "$1" ] && echo YES || echo NO', `${p(world.root)}/locks/recover.lock`),
      "the script left its recovery lock behind").toBe(false);
    world.kill();
  });
});
