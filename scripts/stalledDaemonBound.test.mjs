// ============================================================================
// recover-stalled-daemon.sh executed for real, against a stubbed systemd/dockerd.
//
// WHY THIS HARNESS EXISTS. On 2026-11-30 09:36 IST the NAS lost dockerd mid-
// clinic-morning. The container watchdog reported rc=11 and told the operator, in
// so many words, to run `recover-stalled-daemon.sh` and then the same with
// `--act` "only past the bound". He could not have learned anything from it: the
// unit had `MainPID=0`, the script's own line 226 leaves `age=0` in that case, and
// `0 < 4500` is true forever, so the script would have printed "Inside the load
// bound … this is still a daemon that may finish" about a box with no daemon to
// finish. Wrong reason, and while systemd revives the unit in 2 s it happens to be
// a harmless one — but StartLimitBurst=3 inside StartLimitInterval=60s parks the
// unit in `failed` with no process permanently, and against that outage the script
// declines forever. It shipped that way because nothing ran it.
//
// So this harness runs the ACTUAL script with PATH stubs for `systemctl`, `curl`,
// `timeout` and the docker CLI (through the script's own DOCKER_BIN seam), plus a
// fake /proc carrying the two files the script reads: `uptime` and `<pid>/stat`.
// It asserts the DECISION (exit code) and the REASON (the line printed), because
// in this family the reason is the interface — a person reads it on a phone at
// 09:40 and decides whether to restart anything.
//
// S3 is the regression pin for the bug above and it asserts in the NEGATIVE: a
// no-process tick must not claim the load bound. Revert the fix and that scenario
// goes red; no other assertion in this file catches it.
//
// Nothing here touches Docker, systemd, the NAS, a socket, or a patient row.
// Run serially:
//   node node_modules/vitest/vitest.mjs run scripts/stalledDaemonBound.test.mjs --no-file-parallelism
// ============================================================================
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const SCRIPT = join(REPO, "recover-stalled-daemon.sh");
const STUB_SRC = join(HERE, "stalledDaemonStubs");
const STUB_NAMES = ["systemctl", "curl", "docker", "timeout", "recover-handoff"];
// Native Windows paths, like the sibling harnesses: MSYS bash reads a `;`-separated
// PATH as a Windows PATH only while a backslash is still in it.
const SEP = process.platform === "win32" ? ";" : ":";

const KILL_MS = 30_000;

// The fake box's monotonic clock, in seconds. Every age in every scenario is
// derived from THIS number rather than from the wall clock, because the script
// measures ages off /proc/uptime: a scenario that computed an age from Date.now()
// would be asserting a number the script can never read.
const UPTIME_S = 100_000;

let ROOT;
let BIN;

beforeAll(() => {
  ROOT = mkdtempSync(join(tmpdir(), "care-stalled-daemon-"));
  BIN = join(ROOT, "bin");
  mkdirSync(BIN, { recursive: true });
  for (const name of STUB_NAMES) {
    // The stubs are bash, so they must be LF on disk even from a CRLF checkout.
    const body = readFileSync(join(STUB_SRC, name), "utf8").replace(/\r\n/g, "\n");
    const file = join(BIN, name);
    writeFileSync(file, body);
    execFileSync("bash", ["-c", `chmod 755 "${file}"`]);
    // chmod is a no-op on Windows; on Linux CI the bit is what puts the stub on
    // PATH at all, so assert it took rather than assuming it did.
    if (process.platform !== "win32") {
      const mode = execFileSync("bash", ["-c", `stat -c %a "${file}"`], { encoding: "utf8" }).trim();
      if (!mode.endsWith("5")) throw new Error(`stub ${name} is not executable (${mode})`);
    }
  }
});

afterAll(() => {
  if (ROOT) rmSync(ROOT, { recursive: true, force: true });
});

function sandbox() {
  const root = mkdtempSync(join(ROOT, "s-"));
  const s = {
    root,
    world: join(root, "world"),
    proc: join(root, "proc"),
    logs: join(root, "logs"),
    lock: join(root, "lock"),
    calls: join(root, "calls"),
  };
  for (const d of [s.world, s.proc, s.logs, s.lock]) mkdirSync(d, { recursive: true });
  writeFileSync(s.calls, "");
  writeFileSync(join(s.proc, "uptime"), `${UPTIME_S}.4242 250000.00\n`);
  writeFileSync(join(s.proc, "loadavg"), "3.50 4.20 5.10 1/2087 9999\n");
  return s;
}

/**
 * One `/proc/<pid>/stat` line: 23 fields, with the state, the accumulated CPU
 * jiffies (14+15) and the start tick (22) placed where the kernel puts them,
 * because the script reads them by FIELD NUMBER, not by name.
 */
function statLine(pid, { state = "S", ageS, utime = 2000, stime = 300 }) {
  const f = new Array(23).fill("0");
  f[0] = String(pid);
  f[1] = "(dockerd)";
  f[2] = state;
  for (let i = 3; i <= 12; i++) f[i] = "1";
  f[13] = String(utime);
  f[14] = String(stime);
  for (let i = 15; i <= 20; i++) f[i] = "1";
  f[21] = String((UPTIME_S - ageS) * 100);
  return `${f.join(" ")}\n`;
}

/**
 * Run the script once against a fake box.
 *
 * `age` creates the /proc entry for $mainpid, so it means "a daemon process
 * EXISTS and has been running this long". `dormant` sets the unit's
 * InactiveEnter tick, so it means "the unit has had NO process for this long".
 * Passing both is incoherent and no scenario does.
 */
function run(s, o = {}) {
  const {
    mainpid = "0", age = null, dormant = null, omitInactiveEnter = false,
    activeState = "activating", subState = "start", result = "success",
    hz = "502", hzRc = "0", sock = "000", sockRc = "7",
    dockerVersionRc = "1", dockerPsRc = null,
    act = false, lock = null, escalatedAgo = null, env = {},
  } = o;

  const w = (k, v) => writeFileSync(join(s.world, k), String(v));
  w("prop.MainPID", mainpid);
  w("prop.ActiveState", activeState);
  w("prop.SubState", subState);
  w("prop.Result", result);
  if (omitInactiveEnter) {
    w("omit.InactiveEnterTimestampMonotonic", "1");
  } else if (dormant !== null) {
    w("prop.InactiveEnterTimestampMonotonic", String((UPTIME_S - dormant) * 1_000_000));
  } else {
    w("prop.InactiveEnterTimestampMonotonic", "0");
  }
  w("hz.code", hz); w("hz.rc", hzRc);
  w("sock.code", sock); w("sock.rc", sockRc);
  w("docker.version.rc", dockerVersionRc);
  if (dockerPsRc !== null) w("docker.ps.rc", dockerPsRc);

  if (age !== null) {
    mkdirSync(join(s.proc, String(mainpid)), { recursive: true });
    writeFileSync(join(s.proc, String(mainpid), "stat"), statLine(mainpid, { ageS: age }));
  }
  if (lock) mkdirSync(join(s.lock, `care-${lock}.lock`), { recursive: true });
  if (escalatedAgo !== null) {
    writeFileSync(join(s.logs, "stalled-daemon-last-escalation"), `${Math.floor(Date.now() / 1000) - escalatedAgo}\n`);
  }

  const res = spawnSync("bash", [SCRIPT, ...(act ? ["--act"] : [])], {
    encoding: "utf8",
    timeout: KILL_MS,
    env: {
      ...process.env,
      PATH: `${BIN}${SEP}${process.env.PATH}`,
      WORLD: s.world,
      CALLS: s.calls,
      DAEMON_PROC_DIR: s.proc,
      DAEMON_LOG_DIR: s.logs,
      DAEMON_LOCK_DIR: s.lock,
      DOCKER_BIN: join(BIN, "docker"),
      DAEMON_RECOVER_SCRIPT: join(BIN, "recover-handoff"),
      DAEMON_CLI_TIMEOUT_S: "2",
      DOCKER_SOCKET: join(s.root, "not-a-socket"),
      ...env,
    },
  });
  return {
    rc: res.status ?? -1,
    hung: res.status === null || res.error !== undefined,
    out: `${res.stdout || ""}${res.stderr || ""}`,
    calls: readFileSync(s.calls, "utf8"),
  };
}

/** Every scenario asserts this: the stubs were reached, so the answer is theirs. */
function expectStubbed(r, { systemctl = true } = {}) {
  expect(r.hung, "the script hung — a timeout leg is not wrapped").toBe(false);
  expect(r.calls).toContain("curl ");
  if (systemctl) expect(r.calls).toContain("systemctl show");
  else expect(r.calls).not.toContain("systemctl ");
}
const neverRestarted = (r) => expect(r.calls).not.toMatch(/systemctl .*restart/);
const restarted = (r) => expect(r.calls).toMatch(/systemctl .*restart/);

describe("recover-stalled-daemon.sh: which bound applies, and to what", () => {
  it("S1: a loading instance inside the load bound does nothing", () => {
    const s = sandbox();
    const r = run(s, { mainpid: 18109, age: 240 });
    expectStubbed(r);
    expect(r.rc).toBe(4);
    expect(r.out).toContain("Inside the load bound: 240s < 4500s");
    expect(r.out).toContain("present=1");
    neverRestarted(r);
  });

  it("S2: a loading instance past the load bound escalates only with --act", () => {
    const s = sandbox();
    const r = run(s, { mainpid: 18109, age: 4600 });
    expectStubbed(r);
    expect(r.rc).toBe(6);
    expect(r.out).toContain("MainPID 18109 has been failing to finish starting for 4600s");
    expect(r.out).toContain("--act");
    neverRestarted(r);
  });

  it("S3: no daemon process is NOT a load — the absent bound answers, not the load bound", () => {
    const s = sandbox();
    // MainPID=0 exactly as the box reported it at 09:36:19 on 2026-11-30, and the
    // unit went inactive 3 s ago, which is Restart=always/RestartUSec=2s working.
    const r = run(s, { mainpid: "0", dormant: 3 });
    expectStubbed(r);
    expect(r.rc).toBe(4);
    expect(r.out).toContain("Inside the absent bound: 3s < 300s");
    // THE REGRESSION PIN. The old code fell into the load-bound branch here and
    // told a person, mid-outage, that a daemon they could not see was still
    // loading. Revert section 3 and this assertion goes red.
    expect(r.out).not.toContain("Inside the load bound");
    expect(r.out).toContain("present=0");
    neverRestarted(r);
  });

  it("S4: a unit with no process past the absent bound is confirmed, in diagnose mode", () => {
    const s = sandbox();
    // failed + no process for 400 s: StartLimitBurst=3/60s has been hit, so
    // nothing will revive it and waiting is not conservatism, it is an outage.
    const r = run(s, { mainpid: "0", dormant: 400, activeState: "failed", subState: "failed", result: "exit-code" });
    expectStubbed(r);
    expect(r.rc).toBe(6);
    expect(r.out).toContain("NO daemon process for 400s");
    expect(r.out).toContain("systemd has hit StartLimitBurst=3/60s");
    expect(r.out).not.toContain("MainPID 0 has been failing to finish starting");
    neverRestarted(r);
  });

  it("S5: --act past the absent bound restarts the unit and hands off", () => {
    const s = sandbox();
    const r = run(s, { mainpid: "0", dormant: 400, activeState: "failed", subState: "failed", act: true, dockerPsRc: "0" });
    expectStubbed(r);
    restarted(r);
    expect(r.out).toContain("The daemon answers again");
    expect(r.calls).toContain("handoff --fix");
    // The ERP stays 502 in this scenario, which is a DIFFERENT fault than the one
    // this script escalates for, and says so with 7 rather than claiming 0.
    expect(r.rc).toBe(7);
    expect(r.out).toContain("final /api/healthz -> 502");
  });

  it("S6: with no MainPID and no readable InactiveEnter tick it refuses to guess", () => {
    const s = sandbox();
    const r = run(s, { mainpid: "0", omitInactiveEnter: true });
    expectStubbed(r);
    expect(r.rc).toBe(4);
    expect(r.out).toContain("cannot be measured");
    expect(r.out).toContain("Not escalating on a guess");
    neverRestarted(r);
  });

  it("S7: an absent bound is a real knob, not a description of the 2 s revival", () => {
    const s = sandbox();
    // Same box as S3 (3 s without a process) and the SAME tick would escalate at a
    // 2 s bound — which is what makes S3's 300 s default a decision rather than a
    // constant nobody can see the edge of.
    const r = run(s, { mainpid: "0", dormant: 3, env: { DAEMON_ABSENT_BOUND_S: "2" } });
    expectStubbed(r);
    expect(r.rc).toBe(6);
    expect(r.out).toContain("NO daemon process for 3s");
    neverRestarted(r);
  });

  it("S8: one escalation per cooldown, even past the absent bound", () => {
    const s = sandbox();
    const r = run(s, { mainpid: "0", dormant: 400, escalatedAgo: 60 });
    expectStubbed(r);
    expect(r.rc).toBe(4);
    expect(r.out).toContain("Already escalated");
    neverRestarted(r);
  });

  it("S9: the ERP answering ends the run before systemd is ever asked", () => {
    const s = sandbox();
    // Measured live 09:42 IST on 2026-11-30: /api/healthz answered 200 in 2.5 ms
    // while the unit was still `activating`, so the right output is "nothing to do"
    // and NOT a restart of a daemon that is loading normally.
    const r = run(s, { mainpid: "0", dormant: 400, hz: "200" });
    expectStubbed(r, { systemctl: false });
    expect(r.rc).toBe(5);
    expect(r.out).toContain("The ERP is answering");
    neverRestarted(r);
  });

  it("S10: a daemon that answers makes it the DNS half, so the unit is not restarted", () => {
    const s = sandbox();
    const r = run(s, { mainpid: 18109, age: 4600, sock: "200", sockRc: "0" });
    // Answering on the socket ends the run at section 2, so systemd is never asked
    // for a MainPID — which is the point: a daemon that serves must not be
    // restarted however far past the bound its own age would have read.
    expectStubbed(r, { systemctl: false });
    expect(r.rc).toBe(4);
    expect(r.out).toContain("The daemon answers");
    expect(r.out).toContain("Hand-off:");
    // In diagnose mode it names the hand-off and stops; it does not run it.
    expect(r.calls).not.toContain("handoff --fix");
    neverRestarted(r);
  });

  it("S11: --act refuses outright while a deploy holds the lock", () => {
    const s = sandbox();
    const r = run(s, { mainpid: "0", dormant: 400, act: true, lock: "deploy" });
    expect(r.hung).toBe(false);
    expect(r.rc).toBe(3);
    expect(r.out).toContain("REFUSED");
    expect(r.calls).toBe("");
    neverRestarted(r);
  });

  it("S12: diagnose warns about a held lock and still answers", () => {
    const s = sandbox();
    const r = run(s, { mainpid: 18109, age: 240, lock: "recover" });
    expectStubbed(r);
    expect(r.rc).toBe(4);
    expect(r.out).toContain("diagnosing anyway");
    expect(r.out).toContain("an --act run would refuse here");
    neverRestarted(r);
  });

  it("S13: a MainPID systemd still reports, with no /proc entry, counts as absent", () => {
    const s = sandbox();
    // GuessMainPID=yes and a raced exit leave `MainPID=18109` pointing at nothing.
    // Timing it as if it were loading would reintroduce the S3 bug through a
    // different door, so the existence test is the /proc entry, not the property.
    const r = run(s, { mainpid: 18109, dormant: 400 });
    expectStubbed(r);
    expect(r.rc).toBe(6);
    expect(r.out).toContain("present=0");
    expect(r.out).toContain("NO daemon process for 400s");
    expect(r.out).not.toContain("Inside the load bound");
    neverRestarted(r);
  });
});
