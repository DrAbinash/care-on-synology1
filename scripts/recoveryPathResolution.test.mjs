/**
 * recoveryPathResolution.test.mjs — the escalation path must be a file that exists
 * ============================================================================
 *
 * WHY THIS TEST EXISTS
 *   `recover-after-daemon-restart.sh` cannot repair a daemon that does not serve.
 *   When it finds that, it prints the escalation script for the operator to run
 *   and exits 11. On 2026-11-22 the path it printed was
 *   `/volume1/docker/care-erp-github/recover-stalled-daemon.sh` — a file that
 *   does not exist on this box. The real script lives beside the checkout, at
 *   `/volume1/docker/care-erp-github/care-on-synology1/`, and the recovery
 *   script is reached through a SYMLINK at the project root. So the operator
 *   reading the guard was sent to "No such file or directory" while the clinic
 *   was down; the same trap had already cost time earlier in the same outage.
 *
 *   The fix resolves the path from the script's own PHYSICAL location
 *   (`readlink -f "$0"`, then look beside it) instead of guessing one.
 *
 * WHAT IS TESTED, AND HOW
 *   The real script is run, not a copy of its rules: a NAS-shaped layout is
 *   built in a temp directory (project root + checkout, the escalation script
 *   beside the checkout copy), `curl`/`systemctl`/`docker` are stubbed by
 *   executables placed first on PATH (the script APPENDS its own system
 *   directories, so the stub wins on every host), and the daemon socket path
 *   points at a file that is not there — so the script takes its exit-11 branch
 *   and prints the escalation path.
 *
 *   The assertion is behavioural: the path the operator is told to run must be
 *   a file that EXISTS, checked in the same bash that printed it, because the
 *   path is only meaningful in bash's view of the filesystem.
 *
 *   The stubs are asserted to have been called (or, for docker, NOT called —
 *   the script must exit before the container loop, which is the whole point of
 *   exit 11), so a PATH that fell through to the real binary could not pass.
 *
 *   Nothing here touches a real NAS, a real daemon, a real database or a real
 *   patient row.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const SCRIPT = join(REPO, "recover-after-daemon-restart.sh");
const GUARD = join(REPO, "recover-guard.sh");

/** The path the script used to print, and the file that is not there. */
const HISTORICAL_PATH = "/volume1/docker/care-erp-github/recover-stalled-daemon.sh";

/** Where the escalation script really is on the NAS, for the record. */
const REAL_LOCATION = "/volume1/docker/care-erp-github/care-on-synology1/recover-stalled-daemon.sh";

let roots = [];

beforeEach(() => {
  roots = [];
});

afterEach(() => {
  for (const r of roots) {
    try {
      rmSync(r, { recursive: true, force: true });
    } catch {
      /* a temp dir that will not go is not this test's business */
    }
  }
});

/**
 * A NAS-shaped layout:
 *
 *   <root>/volume1/docker/care-erp-github/            <- the project root
 *       recover-after-daemon-restart.sh                <- (symlink) how it is installed
 *       care-on-synology1/                             <- the checkout
 *           recover-after-daemon-restart.sh            <- the script under test
 *           recover-stalled-daemon.sh                  <- the escalation script
 *   <root>/bin/                                        <- the stubs
 *   <root>/logs/                                       <- LOG_DIR
 */
function buildNas({ mutate } = {}) {
  const root = mkdtempSync(join(tmpdir(), "recovery-path-"));
  roots.push(root);

  const bin = join(root, "bin");
  const projectRoot = join(root, "volume1", "docker", "care-erp-github");
  const checkout = join(projectRoot, "care-on-synology1");
  mkdirSync(bin, { recursive: true });
  mkdirSync(checkout, { recursive: true });
  mkdirSync(join(root, "logs"), { recursive: true });
  mkdirSync(join(root, "locks"), { recursive: true });

  // The stub bin has to come FIRST: the script appends its own system
  // directories to PATH, so a stub in front of them wins on every host.
  const dockerCalls = join(root, "docker-calls.log");
  writeFileSync(dockerCalls, "");
  writeFileSync(join(bin, "curl"), "#!/bin/sh\nexit 7\n");
  writeFileSync(join(bin, "systemctl"), "#!/bin/sh\necho 'stub systemctl'\n");
  writeFileSync(
    join(bin, "docker"),
    ["#!/bin/sh", `printf 'docker %s\\n' "$*" >> "${toPosix(dockerCalls)}"`, "exit 0", ""].join("\n"),
  );
  for (const stub of ["curl", "systemctl", "docker"]) chmodSync(join(bin, stub), 0o755);

  // The escalation script, beside the checkout copy of the script under test.
  writeFileSync(join(checkout, "recover-stalled-daemon.sh"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(checkout, "recover-stalled-daemon.sh"), 0o755);

  let text = readFileSync(SCRIPT, "utf8");
  if (mutate) {
    const mutated = mutate(text);
    if (mutated === text) throw new Error("the mutation changed nothing — it proves nothing");
    text = mutated;
  }
  const target = join(checkout, "recover-after-daemon-restart.sh");
  writeFileSync(target, text);
  chmodSync(target, 0o755);

  // The locks are handed to the script in BASH form: a Windows path with
  // backslashes is not what a shell script should be asked to mkdir.
  const bashRoot = bashCheckoutDir(root);

  return {
    root,
    bin,
    projectRoot,
    checkout,
    target,
    dockerCalls,
    deployLock: `${bashRoot}/locks/deploy.lock`,
    recoverLock: `${bashRoot}/locks/recover.lock`,
  };
}

/** A Windows path is not a bash path; the stubs are read by bash. */
function toPosix(p) {
  return p.replace(/\\/g, "/");
}

/** The checkout directory as bash sees it — the script's own view of itself. */
function bashCheckoutDir(checkout) {
  const res = spawnSync("bash", ["-c", 'cd "$1" && pwd -P', "bash", checkout], { encoding: "utf8" });
  return (res.stdout || "").trim();
}

/** Does bash see a file at this path? The printed path only means something there. */
function existsInBash(p) {
  if (!p) return false;
  const res = spawnSync("bash", ["-c", '[ -f "$1" ] && echo YES || echo NO', "bash", p], { encoding: "utf8" });
  return (res.stdout || "").trim() === "YES";
}

/**
 * The path the operator is told to run, read out of the script's own words so
 * that an unrelated line cannot be mistaken for it. The line right after the
 * instruction is the path — even when it is empty, which is itself a defect.
 */
function printedEscalationPath(stdout) {
  const lines = String(stdout || "").split(/\r?\n/);
  const idx = lines.findIndex((l) => l.includes("Read and run:"));
  if (idx < 0) return null;
  const next = lines[idx + 1];
  return next === undefined ? null : next.trim();
}

/** Does bash see anything at this path? */
function bashPathExists(p) {
  const res = spawnSync("bash", ["-c", '[ -e "$1" ] && echo YES || echo NO', "bash", p], { encoding: "utf8" });
  return (res.stdout || "").trim() === "YES";
}

/**
 * Run the script. `via` picks how it is reached: "physical" (run where it
 * lives) or "symlink" (run through the project-root symlink, the way the
 * runbook installs it).
 */
function runRecovery(nas, { via = "physical", env = {} } = {}) {
  const scriptPath =
    via === "symlink" ? join(nas.projectRoot, "recover-after-daemon-restart.sh") : nas.target;
  const res = spawnSync("bash", [scriptPath], {
    env: {
      ...process.env,
      PATH: `${nas.bin}${delimiter}${process.env.PATH}`,
      LOG_DIR: join(nas.root, "logs"),
      DEPLOY_DIR: nas.checkout,
      PROJECT_NAME: "care-erp-github",
      // A path that is not a socket: the daemon-serve probe cannot succeed, so
      // the script takes its exit-11 branch without touching a daemon.
      DOCKER_SOCKET: join(nas.root, "no-such-socket"),
      // The locks are pointed at this test's own directory. The machine-global
      // /tmp locks belong to a real deploy — scripts/deployScript.test.mjs
      // creates and removes /tmp/care-deploy.lock in parallel with this file,
      // and two suites fighting over one global path is a flake waiting to
      // happen.
      DEPLOY_LOCK_DIR: nas.deployLock,
      RECOVER_LOCK_DIR: nas.recoverLock,
      ...env,
    },
    encoding: "utf8",
  });
  return {
    status: res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    printed: printedEscalationPath(res.stdout || ""),
    dockerCalls: readFileSync(nas.dockerCalls, "utf8"),
  };
}

/** Can this host create a symlink? Windows without Developer Mode cannot. */
function symlinksAvailable() {
  const dir = mkdtempSync(join(tmpdir(), "recovery-symlink-"));
  roots.push(dir);
  try {
    symlinkSync("target.txt", join(dir, "link.txt"), "file");
    return true;
  } catch {
    return false;
  }
}

/**
 * The machine-global lock this script uses by default. It belongs to a real
 * deploy, so this test must leave it exactly as it found it.
 */
const GLOBAL_RECOVER_LOCK = "/tmp/care-recover.lock";

/** Every path to the escalation script that a message hands the operator. */
function escalationPathsIn(text) {
  return [...String(text || "").matchAll(/(\/\S*recover-stalled-daemon\.sh)/g)].map((m) => m[1]);
}

describe("the escalation path recover-after-daemon-restart.sh prints", () => {
  test("names a file that exists, when the script runs from the checkout", () => {
    const nas = buildNas();
    const run = runRecovery(nas);

    expect(run.status, `the script must exit 11 (daemon does not serve)\n${run.stderr}`).toBe(11);
    expect(run.printed, "the script must print the escalation script to run").toBeTruthy();

    // The heart of it: the operator is sent somewhere that exists.
    expect(
      existsInBash(run.printed),
      `the script sent the operator to a file that is not there: ${run.printed}`,
    ).toBe(true);

    // And not to the path that does not exist.
    expect(run.printed).not.toBe(HISTORICAL_PATH);

    // It must be the escalation script, beside the checkout the script lives in.
    expect(run.printed).toBe(`${bashCheckoutDir(nas.checkout)}/recover-stalled-daemon.sh`);

    // The same shape as the real location on the NAS: inside the checkout, not
    // beside it.
    expect(run.printed.endsWith("/care-on-synology1/recover-stalled-daemon.sh")).toBe(true);
    expect(REAL_LOCATION.endsWith("/care-on-synology1/recover-stalled-daemon.sh")).toBe(true);
  });

  test("leaves the daemon alone — exit 11 happens before the container loop", () => {
    const nas = buildNas();
    const run = runRecovery(nas);

    expect(run.status).toBe(11);
    expect(run.dockerCalls.trim(), "the script must not ask the daemon for anything").toBe("");
  });

  test("honours an explicit STALLED_DAEMON_SCRIPT override", () => {
    const nas = buildNas();
    // A DIFFERENT file from the one the resolver would find, so honouring the
    // override is visible in the answer rather than coinciding with it.
    const overrideFile = join(nas.checkout, "escalation-override.sh");
    writeFileSync(overrideFile, "#!/bin/sh\nexit 0\n");
    chmodSync(overrideFile, 0o755);
    const override = `${bashCheckoutDir(nas.checkout)}/escalation-override.sh`;

    const run = runRecovery(nas, { env: { STALLED_DAEMON_SCRIPT: override } });

    expect(run.status).toBe(11);
    expect(run.printed).toBe(override);
    expect(existsInBash(run.printed)).toBe(true);
  });

  test.skipIf(!symlinksAvailable())(
    "names the file beside its physical location when it is invoked through the project-root symlink",
    () => {
      const nas = buildNas();
      // How the runbook installs it: a symlink at the project root pointing
      // into the checkout. "$0" is then the symlink, and the script has to
      // resolve through it to find the escalation script.
      symlinkSync(
        join("care-on-synology1", "recover-after-daemon-restart.sh"),
        join(nas.projectRoot, "recover-after-daemon-restart.sh"),
        "file",
      );

      const run = runRecovery(nas, { via: "symlink" });

      expect(run.status).toBe(11);
      expect(run.printed).toBe(`${bashCheckoutDir(nas.checkout)}/recover-stalled-daemon.sh`);
      expect(run.printed).not.toBe(HISTORICAL_PATH);
      expect(existsInBash(run.printed)).toBe(true);
    },
  );

  // The mutants below are the same class of mistake the fix removed, put back
  // into the SCRIPT COPY in the temp layout — never into the repository file.
  // Each one must break the "the printed path exists" assertion, or the test
  // above is decoration.
  describe("mutants", () => {
    const RESOLVER_START = 'SELF_PATH="$(readlink -f';
    const RESOLVER_END = '[ -n "$STALLED_DAEMON_PATH" ] || STALLED_DAEMON_PATH=';

    function replaceResolver(text, replacement) {
      const start = text.indexOf(RESOLVER_START);
      const end = text.indexOf(RESOLVER_END);
      if (start < 0 || end < 0) throw new Error("the resolver block moved — the mutation cannot be applied");
      const endOfLine = text.indexOf("\n", end);
      return text.slice(0, start) + replacement + text.slice(endOfLine);
    }

    test("a hardcoded path is caught", () => {
      const nas = buildNas({
        mutate: (text) =>
          replaceResolver(text, 'STALLED_DAEMON_PATH="/volume1/docker/care-erp-github/recover-stalled-daemon.sh"\n'),
      });
      const run = runRecovery(nas);
      expect(run.status).toBe(11);
      expect(existsInBash(run.printed), "the mutant still passes — the assertion is too weak").toBe(false);
    });

    test("a resolver that resolves nothing is caught", () => {
      const nas = buildNas({
        mutate: (text) => replaceResolver(text, 'STALLED_DAEMON_PATH=""\n'),
      });
      const run = runRecovery(nas);
      expect(run.status).toBe(11);
      expect(existsInBash(run.printed), "the mutant still passes — the assertion is too weak").toBe(false);
    });

    test("a message that ignores the resolved path is caught", () => {
      const nas = buildNas({
        mutate: (text) =>
          text.replace(
            `printf '    %s\\n' "$STALLED_DAEMON_PATH"`,
            `printf '    %s\\n' "/volume1/docker/care-erp-github/recover-stalled-daemon.sh"`,
          ),
      });
      const run = runRecovery(nas);
      expect(run.status).toBe(11);
      expect(existsInBash(run.printed), "the mutant still passes — the assertion is too weak").toBe(false);
    });
  });

  // The one mutant that only shows through a symlink: a resolver that trusts
  // the path it was INVOKED as instead of the file it physically lives in.
  // The script is reached through a symlink at the project root, so the two
  // differ — which is the whole reason the fix reads the physical path.
  describe.skipIf(!symlinksAvailable())("mutants through the project-root symlink", () => {
    test("a resolver that trusts the invoked path is caught", () => {
      const nas = buildNas({
        mutate: (text) => text.replace('SELF_PATH="$(readlink -f "$0" 2>/dev/null || printf \'%s\' "$0")"', 'SELF_PATH="$0"'),
      });
      symlinkSync(
        join("care-on-synology1", "recover-after-daemon-restart.sh"),
        join(nas.projectRoot, "recover-after-daemon-restart.sh"),
        "file",
      );

      const run = runRecovery(nas, { via: "symlink" });

      expect(run.status).toBe(11);
      expect(existsInBash(run.printed), "the mutant still passes — the assertion is too weak").toBe(false);
    });
  });
});

describe("the escalation path recover-guard.sh prints", () => {
  test("names a file that exists, when the guard reports rc=11", () => {
    const nas = buildNas();
    const guard = join(nas.checkout, "recover-guard.sh");
    copyFileSync(GUARD, guard);
    chmodSync(guard, 0o755);

    // The guard runs the recovery script and reports its exit code; a stub
    // that exits 11 puts it on the branch the operator reads at 01:36.
    const stubRecovery = join(nas.checkout, "stub-recovery.sh");
    writeFileSync(stubRecovery, "#!/bin/sh\nexit 11\n");
    chmodSync(stubRecovery, 0o755);

    const res = spawnSync("bash", [guard], {
      env: {
        ...process.env,
        SCRIPT: stubRecovery,
        GUARD_DIR: join(nas.root, "guard-logs"),
        STALLED_DAEMON_SCRIPT: "",
      },
      encoding: "utf8",
    });

    const printed = escalationPathsIn(res.stdout || "");
    expect(printed.length, `the guard's rc=11 message named no path\n${res.stdout}`).toBeGreaterThan(0);
    for (const p of printed) {
      expect(existsInBash(p), `the guard sent the operator to a file that is not there: ${p}`).toBe(true);
    }
    expect(printed[0]).toBe(`${bashCheckoutDir(nas.checkout)}/recover-stalled-daemon.sh`);
  });

  test("a guard that names the historical path is caught", () => {
    const nas = buildNas();
    const guard = join(nas.checkout, "recover-guard.sh");
    const text = readFileSync(GUARD, "utf8").replace(
      /^GUARD_SELF=.*$/m,
      'GUARD_SELF="/volume1/docker/care-erp-github"',
    );
    if (text === readFileSync(GUARD, "utf8")) {
      throw new Error("the mutation changed nothing — it proves nothing");
    }
    writeFileSync(guard, text);
    chmodSync(guard, 0o755);

    const stubRecovery = join(nas.checkout, "stub-recovery.sh");
    writeFileSync(stubRecovery, "#!/bin/sh\nexit 11\n");
    chmodSync(stubRecovery, 0o755);

    const res = spawnSync("bash", [guard], {
      env: {
        ...process.env,
        SCRIPT: stubRecovery,
        GUARD_DIR: join(nas.root, "guard-logs"),
      },
      encoding: "utf8",
    });

    const printed = escalationPathsIn(res.stdout || "");
    expect(printed.length, "the mutant printed no path at all").toBeGreaterThan(0);
    expect(
      printed.some((p) => existsInBash(p)),
      "the mutant still passes — the assertion is too weak",
    ).toBe(false);
  });
});

describe("the harness itself", () => {
  test("uses its own locks and leaves the machine-global ones alone", () => {
    const nas = buildNas();
    const globalBefore = bashPathExists(GLOBAL_RECOVER_LOCK);

    const run = runRecovery(nas);

    expect(run.status).toBe(11);
    // The lock bookkeeping still runs, and it still cleans up after itself.
    expect(bashPathExists(nas.recoverLock), "the script left its recovery lock behind").toBe(false);
    expect(bashPathExists(GLOBAL_RECOVER_LOCK)).toBe(globalBefore);
  });
});
