#!/usr/bin/env node
/**
 * hostPosture.test.mjs — the DSM side of the preflight, proven against the box's own text.
 * =========================================================================================
 *
 * WHY THIS FILE EXISTS SEPARATELY FROM opsPreflight.test.mjs
 *   `opsPreflight.test.mjs` proves the four `host.*` rows reach the report and move the
 *   verdict. This file proves the part underneath it: that DSM's `synoschedtask --get`
 *   block, `/etc/crontab`, a volume-root listing and a handful of `docker` count queries
 *   are parsed into the right facts, because a row that reads a real box and classifies
 *   it wrongly is worse than no row — it tells an operator "nothing reboots this box"
 *   about a box that reboots itself every Sunday at 01:30.
 *
 * THE FIXTURES ARE MEASURED, NOT INVENTED (AbinashNAS, 2026-11-26, as `abinash`, no sudo)
 *   `CRONTAB` is the shape of the real /etc/crontab: env assignments, a 5-minute recovery
 *   watchdog, two `synoschedtask --run id=N` lines, and hand-written nightly jobs.
 *   `TASK_*` are the real blocks for id 1 (`DSM Auto Update`, the cause of the 26 Nov
 *   outage), 7 (a disabled weekly scan), 16 (the 02:45 ERP dump whose command is a
 *   multi-line script ending in `find … -mtime +60 -delete`), 17 (a telrad backup that
 *   `rsync --delete`s) and 18 (a `Repeat every [5] min` probe). Ids 2–6, 8–15, 19–20 do
 *   not answer, exactly as they do on the box.
 *
 *   Three of the hazards this file is really about:
 *   1. DSM escapes every punctuation character inside `Command:`, so a plain regex against
 *      it does not see `synoupgrade` and the auto-update task looks harmless (P2).
 *   2. A disabled task has no crontab line at all, so reading only the crontab would
 *      report "no auto-update task" — the same words as "the box cannot reboot itself" (N2).
 *   3. `docker system df`, `du` and `find` on the data root are measured causes of a
 *      stalled daemon here, so the read stays inside seven count-only queries and a
 *      one-level readdir of the volume root. S1–S3 assert that by recording every command
 *      this module asks the machine to run.
 *
 * RUN
 *   node ../care-on-synology1/node_modules/vitest/vitest.mjs run scripts/hostPosture.test.mjs
 */

import { describe, expect, test } from "vitest";
import {
  PASS,
  FAIL,
  UNKNOWN,
  POSTURE_CHECK_IDS,
  NIGHT_FROM,
  NIGHT_TO,
  DEFAULT_TASK_PROBE,
  unescapeDsm,
  safeCommand,
  coreVictim,
  cronValues,
  parseCrontabLine,
  parseCrontab,
  parseSchedTask,
  isRebootCapable,
  isDestructive,
  isActive,
  firesInTheNight,
  scheduleLabel,
  shortName,
  crashCores,
  collect,
  rebootRow,
  postureRows,
  render,
  parseArgs,
  main,
} from "./host-posture.mjs";

const NOW = Date.parse("2026-11-27T04:00:00.000Z");
const DAY = 86_400_000;

// ─── the box, as text ────────────────────────────────────────────────────────

/** Ten job lines. Two of them are `synoschedtask --run id=N`, which is how DSM exposes an
 *  ENABLED Task Scheduler entry to cron — and only an enabled one, which is why the module
 *  probes ids instead of trusting this file as an index. */
const CRONTAB = `SHELL=/bin/sh
PATH=/sbin:/bin:/usr/sbin:/usr/bin
MAILTO=""

*/5 * * * *    root /volume1/docker/care-erp-github/recover-guard.sh >> /volume1/docker/recover-guard.log 2>&1
45 2 * * *     root /usr/syno/bin/synoschedtask --run id=16 > /dev/null 2>&1
0 5 * * *      root /volume1/docker/care-studio/nightly-backup.sh >> /volume1/docker/care-studio/nightly.log 2>&1
15 3 * * 1-5   root /volume1/hope/scripts/sync-lan.sh
30 20 * * *    root /volume1/docker/care-erp-github/deploy-watch.sh
0 8 * * *      abinash /volume1/hope/scripts/mail-queue.sh
*/30 * * * *   root /volume1/docker/care-erp-github/health-probe.sh
0,15,30,45 9-18 * * * root /volume1/scripts/report-census.sh
20 22 * * 6    root /volume1/scripts/weekly-rotate.sh
5 4 * * 0      root /usr/syno/bin/synoschedtask --run id=17
`;

/** Task 1 as the box answered it on 2026-11-26 — disabled, which is the only reason the
 *  01:30 pass that night and this one are different states of the same task. Note the
 *  `[Line 426]` preamble (not a field) and the fully escaped `Command:`. */
const TASK_AUTO = `[Line 426] get status for task [1] failed.
Task:
	Name: [DSM Auto Update]
	Owner: [root]
	App: [ResourceMonitor]
	Type: [weekly]
	State: [disabled]
	Days of week: [Sun,Thr]
	Run time: [1]:[30]
	Next Trigger: [2026-11-29 01:30]
	Command: [\\/u\\s\\r\\/s\\y\\n\\/s\\b\\/s\\y\\n\\o\\u\\p\\g\\r\\a\\d\\e \\-\\-\\a\\u\\t\\o\\u\\p\\d\\a\\t\\e]
	CmdArgv: ['/usr/syno/sbin/synoupgrade' '--autoupdate']
`;

/** Only `State` differs from TASK_AUTO, so the pair under test is enabled-vs-disabled and
 *  nothing else — which is exactly the claim the runbook asks an operator to re-check. */
const TASK_AUTO_ENABLED = TASK_AUTO.replace("State: [disabled]", "State: [enabled]");

const TASK_SCAN_DISABLED = `Task:
	Name: [Synology Data Security scan]
	Owner: [root]
	App: [DataSecurity]
	Type: [weekly]
	State: [disabled]
	Days of week: [Sun,Mon,Tue,Wed,Thr,Fri,Sat]
	Run time: [3]:[25]
	Next Trigger: [2026-12-06 03:25]
	Command: [\/volume1\/scripts/security-scan.sh]
	CmdArgv: []
`;

/** Task 16: the crontab fires it, its `CmdArgv` is empty, and its `Command:` is a
 *  three-line script whose last line deletes retained dumps. A parser that reads only one
 *  line sees a pg_dump; the retention deletion is the part an operator needs to know. */
const TASK_DUMP = `Task:
	Name: [hope ERP nightly dump]
	Owner: [root]
	App: [ResourceMonitor]
	Type: [daily]
	State: [enabled]
	Run time: [2]:[45]
	Last Trigger: [2026-11-26 02:45]
	Next Trigger: [2026-11-27 02:45]
	Command: [docker\\ exec\\ -e\\ POSTGRES_PASSWORD=hunter2\\ care-db\\ pg\\_dump\\ -Fc\\ hope\\ \\
	>\\ /volume1/backup/care-erp/db/hope\\_$(date\\ +%F)\\_02-45.dump\\ 2>>\\ /volume1/backup/log.txt\\ ;\\ \\
	find\\ /volume1/backup/care-erp/db\\ -mtime\\ +60\\ -delete]
	CmdArgv: []
`;

const TASK_TELRAD = `Task:
	Name: [Telrad offsite backup]
	Owner: [root]
	App: [ResourceMonitor]
	Type: [weekly]
	State: [enabled]
	Days of week: [Sun]
	Run time: [4]:[05]
	Next Trigger: [2026-11-29 04:05]
	CmdArgv: ['/bin/sh' '-c' 'rsync -a --delete /volume1/telrad/ /volume2/telrad-mirror/']
`;

/** A `Repeat every` entry runs every 5 minutes until 23:55, so it is a repeater in the
 *  census rather than one more nightly job competing for the same window. */
const TASK_PROBE = `Task:
	Name: [hope route probe]
	Owner: [root]
	App: [ResourceMonitor]
	Type: [one]
	State: [enabled]
	Run time: [20]:[0]
	Repeat every [5] min (s) until [23]:[55]
	Next Trigger: [2026-11-26 23:55]
	CmdArgv: ['/volume1/hope/scripts/route-probe.sh']
`;

/** A reboot-capable task carrying a credential in the field that is readable: the only
 *  task shape `render()` prints, so this is what redaction is proven against (D2). */
const TASK_REBOOT_WITH_SECRET = `Task:
	Name: [manual db move]
	Owner: [root]
	App: [ResourceMonitor]
	Type: [one]
	State: [enabled]
	Run time: [1]:[15]
	Next Trigger: [2026-11-28 01:15]
	CmdArgv: ['/bin/sh -c psql postgres://erp:s3cr3t@127.0.0.1:5432/care -c VACUUM && /sbin/reboot']
`;

const TASKS = { 1: TASK_AUTO, 7: TASK_SCAN_DISABLED, 16: TASK_DUMP, 17: TASK_TELRAD, 18: TASK_PROBE };

/** Measured 2026-11-26: three of these four flags are on. There is no `auto_update=` key
 *  for DSM itself in this file — that state lives in the Task Scheduler block, which is why
 *  guessing a config key would have produced a check that always passes. */
const SYNOINFO = `enable_autowakeup="yes"
enable_pkg_autoupdate_all="yes"
pkg_autoupdate_all="yes"
pkg_autoupdate_important="no"
default_root_dir="/volume1"
support_ldap="yes"
`;

const VOL_NOISE = ["@docker", "@appstore", "docker", "backup", "homes", "video", "web"];
const CORES_OLD = [
  ["@node.synology_r1000_1522+.86009.4f2a1b9c.core.gz", 45, 756 * 1024 * 1024],
  ["@Orthanc.synology_r1000_1522+.86009.1c9e22aa.core.gz", 60, 900 * 1024 * 1024],
];
const CORES_FRESH = [
  ["@node.synology_r1000_1522+.86009.4f2a1b9c.core.gz", 2, 756 * 1024 * 1024],
  ["@hbbr.synology_r1000_1522+.86009.77ab12cd.core.gz", 12, 12 * 1024 * 1024],
  ["@Orthanc.synology_r1000_1522+.86009.1c9e22aa.core.gz", 20, 900 * 1024 * 1024],
  ["@synocontentextr.synology_r1000_1522+.86009.9901ff3b.core.gz", 45, 30 * 1024 * 1024],
];

const hex = (n, prefix) => Array.from({ length: n }, (_, i) => `${prefix}${i.toString(16).padStart(4, "0")}f00d`);
const DOCKER = {
  images: hex(82, "aa"),
  dangling: hex(2, "bb"),
  tags: [
    "care-erp-github-api:latest",
    "care-erp-github-web:latest",
    "care-api:rollback-20261118T203506Z",
    "care-web:rollback-20261118T203506Z",
    "care-api:rollback-20261126T152033Z",
    "care-web:rollback-20261126T152033Z",
    "hope-api:rollback-20261122T180729Z",
    "hope-web:rollback-20261122T180729Z",
  ],
  ps: hex(42, "c0ffee"),
  exited: hex(7, "deadbe"),
  volumes: hex(410, "vol"),
  projects: ["care-erp-github", "hope", "care-studio", "photoprism", "uptime-kuma", "watchtower", "filebrowser"],
};
const DOCKER_ARGS = {
  "images -q": "images",
  "images -q --filter dangling=true": "dangling",
  "images --format {{.Repository}}:{{.Tag}}": "tags",
  "ps -aq": "ps",
  "ps -aq --filter status=exited": "exited",
  "volume ls -q": "volumes",
  "compose ls --format {{.Name}}": "projects",
};

const base = (p) => String(p).split(/[\\/]/).pop();

/**
 * A machine that answers like AbinashNAS and nothing else.
 *
 * `readFile`/`stat` key off the basename. The volume root is a two-part knob: `volumeRoot`
 * is the directory that exists on this fake box (default VOLROOT, always listed at that
 * exact string), while `env.PREFLIGHT_VOLUME_ROOT` is the path the module is told to read —
 * pointing it anywhere else is how a test says "the root I was told to list is not there".
 * Keying paths by basename and the root by an exact string is what makes the fixture behave
 * the same on the Windows desk and on Linux CI, where `path.join` would otherwise spell the
 * same file two different ways.
 *
 * over: crontab | tasks | taskMode ("answered"|"missing") | synoinfo | cores | modes
 *       | docker | volumeRoot | env
 */
function fakeMachine(over = {}) {
  const exists = over.volumeRoot ?? "VOLROOT";
  const root = over.env?.PREFLIGHT_VOLUME_ROOT ?? exists;
  const cores = over.cores ?? CORES_OLD;
  const files = {
    crontab: over.crontab === undefined ? CRONTAB : over.crontab,
    "synoinfo.conf": over.synoinfo === undefined ? SYNOINFO : over.synoinfo,
  };
  const stats = {};
  for (const [name, ageDays, bytes] of cores) stats[name] = { mode: 0o600, size: bytes, mtimeMs: NOW - ageDays * DAY };
  for (const [name, mode] of Object.entries(over.modes ?? {})) {
    stats[name] = { ...(stats[name] ?? { size: 2048, mtimeMs: NOW - DAY }), mode };
  }
  const taskText = over.tasks ?? TASKS;
  const dockerAnswers = over.docker ?? DOCKER;
  const calls = [];
  const ctx = {
    env: {
      PREFLIGHT_CRONTAB: "host/crontab",
      PREFLIGHT_VOLUME_ROOT: root,
      PREFLIGHT_SYNOINFO: "host/synoinfo.conf",
      ...(over.env ?? {}),
    },
    now: () => NOW,
    readFile: (p) => (base(p) in files ? files[base(p)] : null),
    listDir: (p) => (String(p) === exists ? [...VOL_NOISE, ...cores.map(([n]) => n)] : null),
    stat: (p) => stats[base(p)] ?? null,
    exec: (cmd, args) => {
      const joined = [cmd, ...(args ?? [])].join(" ");
      calls.push(joined);
      if (cmd === "/usr/syno/bin/synoschedtask") {
        if (over.taskMode === "missing") return { code: null, stdout: "", stderr: "ENOENT: no such file or directory", missing: true };
        const m = /id=(\d+)/.exec(joined);
        const text = m ? taskText[Number(m[1])] : null;
        // An id DSM has never heard of exits non-zero with no stdout. That is the answer
        // this module must read as "no such task", not as an empty task.
        if (!text) return { code: 1, stdout: "", stderr: `get status for task [${m?.[1] ?? "?"}] failed`, missing: false };
        return { code: 0, stdout: text, stderr: "", missing: false };
      }
      if (cmd === "docker") {
        const field = DOCKER_ARGS[(args ?? []).join(" ")];
        if (over.docker === null) return { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock", missing: false };
        if (!field) return { code: 127, stdout: "", stderr: `unknown flag: ${(args ?? []).join(" ")}`, missing: false };
        return { code: 0, stdout: dockerAnswers[field].join("\n") + "\n", stderr: "", missing: false };
      }
      return { code: 127, stdout: "", stderr: `command not found: ${cmd}`, missing: true };
    },
  };
  const posture = () => collect(ctx, over.options ?? {});
  return {
    ctx,
    calls,
    posture,
    rows: () => postureRows(posture()),
    by: () => Object.fromEntries(postureRows(posture()).map((r) => [r.id, r])),
  };
}

function captureStdout(fn) {
  const original = process.stdout.write.bind(process.stdout);
  const chunks = [];
  process.stdout.write = (chunk) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
    return true;
  };
  try {
    return { code: fn(), out: chunks.join("") };
  } finally {
    process.stdout.write = original;
  }
}

// ─── P1–P8: DSM's own text ───────────────────────────────────────────────────

describe("P1-P8 — the block layer: DSM escapes, truncates and pads its own fields", () => {
  test("P1 unescapeDsm removes the backslash DSM puts before every punctuation character", () => {
    expect(unescapeDsm("\\/u\\s\\r\\/s\\y\\n\\o\\b\\i\\n\\/s\\y\\n\\o")).toBe("/usr/synobin/syno");
    expect(unescapeDsm("\\-\\-autoupdate")).toBe("--autoupdate");
    expect(unescapeDsm(undefined)).toBe("");
  });

  test("P2 without unescaping, the auto-update command does not look like a reboot at all", () => {
    // The exact silent miss that kept the 01:30 task invisible for months.
    const escaped = TASK_AUTO.split("Command: [")[1].split("]")[0];
    expect(/synoupgrade/.test(escaped)).toBe(false);
    expect(/synoupgrade/.test(unescapeDsm(escaped))).toBe(true);
  });

  test("P3 safeCommand redacts every credential shape a command on this box carries", () => {
    const cmd = "/bin/sh -c psql postgres://erp:s3cr3t@127.0.0.1:5432/care && pg_dump --password hunter2 -e POSTGRES_PASSWORD=hunter2 API_KEY=abc123";
    const out = safeCommand(cmd, 300);
    expect(out).not.toMatch(/s3cr3t|abc123|hunter2/);
    expect(out).toMatch(/postgres:\/\/\[redacted\]/);
    expect(out).toMatch(/--password \[redacted\]/);
    expect(out).toMatch(/POSTGRES_PASSWORD=\[redacted\]/);
    expect(out).toMatch(/API_KEY=\[redacted\]/);
  });

  test("P4 safeCommand flattens whitespace and truncates at the requested width", () => {
    expect(safeCommand("docker   exec\n\tcare-db   pg_dump")).toBe("docker exec care-db pg_dump");
    const long = safeCommand("x".repeat(300), 40);
    expect(long.length).toBe(40);
    expect(long.endsWith("…")).toBe(true);
  });

  test("P5 coreVictim names the process from a kernel-truncated 15-character comm field", () => {
    expect(coreVictim("@node.synology_r1000_1522+.86009.4f2a1b9c.core.gz")).toBe("node");
    expect(coreVictim("@Orthanc.synology_r1000_1522+.86009.1c9e22aa.core.gz")).toBe("Orthanc");
    expect(coreVictim("@synocontentextr.host.core.gz")).toBe("synocontentextr");
    expect(coreVictim("not-a-core")).toBe("not-a-core");
  });

  test("P6 parseSchedTask reads task 1 past its status-noise line and out of both command fields", () => {
    const t = parseSchedTask(TASK_AUTO, 1);
    expect(t).toMatchObject({
      id: 1,
      name: "DSM Auto Update",
      state: "disabled",
      type: "weekly",
      days: "Sun,Thr",
      hour: 1,
      minute: 30,
      nextTrigger: "2026-11-29 01:30",
      statusError: true,
    });
    expect(t.command).toBe("/usr/syno/sbin/synoupgrade --autoupdate");
    expect(isRebootCapable(t)).toBe(true);
    expect(isActive(t)).toBe(false);
  });

  test("P6b the asked id is what ties a block to a crontab line, because DSM prints no ID field", () => {
    // Measured: `synoschedtask --get id=1` names Name/State/Type/Days/Run time/Next
    // Trigger/CmdArgv and never an ID. A block that does print one keeps its own.
    expect(parseSchedTask(TASK_AUTO).id).toBeNull();
    expect(parseSchedTask(TASK_AUTO, 1).id).toBe(1);
    expect(parseSchedTask("Task:\n\tID: [9]\n\tName: [explicit]\n\tState: [enabled]\n", 3).id).toBe(9);
    const merged = fakeMachine().posture();
    expect(merged.censusRows.filter((r) => r.via === "crontab+schedtask").map((r) => r.task.id).sort()).toEqual([16, 17]);
  });

  test("P7 parseSchedTask keeps a multi-line command and falls back to it when CmdArgv is empty", () => {
    const t = parseSchedTask(TASK_DUMP, 16);
    expect(t.id).toBe(16);
    expect(t.state).toBe("enabled");
    expect(t.hour).toBe(2);
    expect(t.minute).toBe(45);
    expect(t.command).toContain("pg_dump -Fc hope");
    expect(t.command).toContain("-mtime +60 -delete");
    expect(t.command).toContain("/volume1/backup/care-erp/db");
    expect(isDestructive(t)).toBe(true);
    expect(isRebootCapable(t)).toBe(false);
  });

  test("P8 parseSchedTask answers null for no text and for a block naming neither an ID nor a task", () => {
    expect(parseSchedTask("")).toBeNull();
    expect(parseSchedTask(null)).toBeNull();
    expect(parseSchedTask("Task:\n\tOwner: [root]\n")).toBeNull();
  });
});

// ─── C1–C6: cron arithmetic ──────────────────────────────────────────────────

describe("C1-C6 — what fires in the nightly band, and what cannot be called a clock time", () => {
  test("C1 cronValues expands lists, ranges, wildcards and steps", () => {
    expect(cronValues("0,30", 0, 59)).toEqual([0, 30]);
    expect(cronValues("1-4", 0, 6)).toEqual([1, 2, 3, 4]);
    expect(cronValues("*", 0, 23).length).toBe(24);
    expect(cronValues("*/5", 0, 59)).toEqual([0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55]);
    expect(cronValues("9-18", 0, 23)).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
  });

  test("C2 an unparseable field is unknown, never does-not-fire, and the label keeps the raw text", () => {
    expect(cronValues("zz", 0, 59)).toBeNull();
    expect(cronValues("*/x", 0, 23)).toBeNull();
    expect(cronValues("25", 0, 23)).toBeNull(); // out of range for an hour
    expect(cronValues("5-2", 0, 23)).toBeNull(); // inverted range
    const e = parseCrontabLine("0 zz * * * root /volume1/x.sh");
    expect(e.hours).toBeNull();
    expect(e.at).toBeNull();
    expect(firesInTheNight(e)).toBeNull(); // ← unknown, not false
    expect(scheduleLabel(e)).toBe("0 zz"); // ← and it still says what the crontab says
  });

  test("C3 parseCrontabLine skips comments, env assignments and anything without a command", () => {
    expect(parseCrontabLine("# a note")).toBeNull();
    expect(parseCrontabLine('MAILTO=""')).toBeNull();
    expect(parseCrontabLine("PATH=/sbin:/bin")).toBeNull();
    expect(parseCrontabLine("")).toBeNull();
    expect(parseCrontabLine("*/5 * * * * root")).toBeNull(); // 5 fields + user, no command
  });

  test("C4 a crontab line is a task reference, a clock time, a repeater, or none of these", () => {
    const dump = parseCrontabLine("45 2 * * * root /usr/syno/bin/synoschedtask --run id=16 > /dev/null 2>&1");
    expect(dump.taskIds).toEqual([16]);
    expect(dump.at).toBe("02:45");
    expect(dump.frequent).toBe(false);
    const everyFive = parseCrontabLine("*/5 * * * * root /volume1/docker/care-erp-github/recover-guard.sh");
    expect(everyFive.frequent).toBe(true); // 24 hours → a watchdog, not a night job
    expect(everyFive.at).toBeNull();
    expect(scheduleLabel(everyFive)).toBe("*/5 *");
    const twoMinutes = parseCrontabLine("0,30 2 * * * root /volume1/x.sh");
    expect(twoMinutes.at).toBeNull(); // 02:00 AND 02:30 is not a single clock time
    expect(scheduleLabel(twoMinutes)).toBe("0,30 2");
    const weekday = parseCrontabLine("15 3 * * 1-5 root /volume1/hope/scripts/sync-lan.sh");
    expect(weekday.at).toBe("03:15");
    expect(scheduleLabel(weekday)).toBe("03:15 dow 1-5");
  });

  test("C5 parseCrontab counts the ten job lines, and neither of the two stepped ones is a night job", () => {
    const entries = parseCrontab(CRONTAB);
    expect(entries.length).toBe(10);
    expect(entries.filter((e) => e.taskIds.length).map((e) => e.taskIds[0])).toEqual([16, 17]);
    expect(entries.filter((e) => e.frequent).length).toBe(2);
    // Six lines have an hour inside the band; the two stepped wildcards are among them,
    // which is why the census re-buckets them as probes instead of listing them as night jobs.
    expect(entries.filter((e) => firesInTheNight(e) === true).length).toBe(6);
  });

  test("C6 scheduleLabel spells a seven-day weekly task as every day and keeps a repeat window", () => {
    expect(scheduleLabel(parseSchedTask(TASK_SCAN_DISABLED))).toBe("weekly every day 03:25");
    expect(scheduleLabel(parseSchedTask(TASK_TELRAD))).toBe("weekly Sun 04:05");
    expect(scheduleLabel(parseSchedTask(TASK_DUMP))).toBe("daily 02:45");
    expect(scheduleLabel(parseSchedTask(TASK_PROBE))).toBe("one 20:00 +every 5 mins");
    expect(parseSchedTask(TASK_PROBE).repeat).toEqual({ every: 5, unit: "min", until: "23:55" });
  });
});

// ─── N1–N5: one census from two schedulers ──────────────────────────────────

describe("N1-N5 — the merged nightly census", () => {
  const rows = fakeMachine().posture().censusRows;
  const named = (n) => rows.find((r) => r.name === n);

  test("N1 a crontab line and its task block are one job seen twice, merged into one row", () => {
    const dump = named("hope ERP nightly dump");
    expect(rows.filter((r) => r.name === "hope ERP nightly dump").length).toBe(1);
    expect(dump.via).toBe("crontab+schedtask");
    expect(dump.label).toBe("daily 02:45");
    expect(dump.night).toBe(true);
    expect(dump.active).toBe(true);
    expect(dump.destructive).toBe(true);
    expect(dump.reboot).toBe(false);
    expect(rows.filter((r) => r.via === "crontab" && /synoschedtask/.test(r.entry.command))).toEqual([]);
  });

  test("N2 a task with no crontab line still appears, and a disabled one is marked inactive", () => {
    const auto = named("DSM Auto Update");
    expect(auto.via).toBe("schedtask");
    expect(auto.active).toBe(false);
    expect(isActive(auto.task)).toBe(false);
    expect(auto.reboot).toBe(true);
    expect(auto.night).toBe(true); // 01:30 is in the band whether or not it fires
    const probe = named("hope route probe");
    expect(probe.via).toBe("schedtask");
    expect(probe.frequent).toBe(true); // a Repeat-every entry is a repeater
    expect(named("Synology Data Security scan").active).toBe(false);
  });

  test("N3 the census is ordered enabled-first and reboot-capable-first, so the risk is the top row", () => {
    const firstDisabled = rows.findIndex((r) => !r.active);
    expect(rows.slice(0, firstDisabled).every((r) => r.active)).toBe(true);
    expect(rows[firstDisabled].name).toBe("DSM Auto Update");
    expect(rows.slice(firstDisabled).every((r) => !r.active)).toBe(true);
    expect(rows.filter((r) => r.active).every((r) => !r.reboot)).toBe(true);
  });

  test("N4 a crontab job whose task block cannot be read is named by id and answers from the crontab hour", () => {
    const orphans = fakeMachine({ tasks: {} }).posture().censusRows.filter((r) => /block unreadable/.test(r.label));
    expect(orphans.length).toBe(2);
    expect(orphans.map((r) => r.label).sort()).toEqual(["id=16 (block unreadable)", "id=17 (block unreadable)"]);
    expect(orphans.every((r) => r.task === null)).toBe(true);
    expect(orphans.every((r) => r.name === "/usr/syno/bin/synoschedtask")).toBe(true);
    expect(orphans.every((r) => r.night === true)).toBe(true);
  });

  test("N5 shortName prefers the task name, then the script basename, then the first token", () => {
    expect(shortName({ task: { name: "Telrad offsite backup" }, entry: { command: "/x.sh" } })).toBe("Telrad offsite backup");
    expect(shortName({ task: null, entry: { command: "/volume1/docker/care-studio/nightly-backup.sh >> /volume1/x.log 2>&1" } })).toBe("nightly-backup.sh");
    expect(shortName({ task: null, entry: { command: "docker build -t x /volume1/build" } })).toBe("docker");
  });
});

// ─── M1–M5: collect ─────────────────────────────────────────────────────────

describe("M1-M5 — collect() reads the box and admits what it cannot", () => {
  test("M1 the control box is a DSM host: crontab parsed, five task blocks, cores, docker counts", () => {
    const p = fakeMachine().posture();
    expect(p.available).toBe(true);
    expect(p.entries.length).toBe(10);
    expect(p.tasks.map((t) => t.id)).toEqual([1, 7, 16, 17, 18]);
    expect(p.reasons).toEqual({ crontab: "read", schedtask: "5 task block(s) read", volumeRoot: "listed", docker: "answered" });
    expect(p.nightFrom).toBe(NIGHT_FROM);
    expect(p.nightTo).toBe(NIGHT_TO);
    expect(p.cores.count).toBe(2);
    expect(p.census).toMatchObject({ images: 82, dangling: 2, containers: 42, exited: 7, volumes: 410 });
    expect(p.pkgAuto).toEqual(["enable_pkg_autoupdate_all=yes", "pkg_autoupdate_all=yes"]);
    expect(p.writableRootJobs).toEqual([]);
    expect(p.taskIds).toEqual([...Array(DEFAULT_TASK_PROBE).keys()].map((i) => i + 1));
  });

  test("M2 probe ids rather than enumerate: --list is not an option on this DSM, so 1-20 is asked", () => {
    const machine = fakeMachine();
    machine.posture();
    const probes = machine.calls.filter((c) => c.startsWith("/usr/syno/bin/synoschedtask"));
    expect(probes.length).toBe(DEFAULT_TASK_PROBE);
    expect(probes[0]).toBe("/usr/syno/bin/synoschedtask --get id=1");
    expect(probes[probes.length - 1]).toBe("/usr/syno/bin/synoschedtask --get id=20");
  });

  test("M3 the probe count is a knob, and ids the crontab references are read even when it is off", () => {
    const machine = fakeMachine({ env: { PREFLIGHT_TASK_PROBE: "0", PREFLIGHT_TASK_IDS: "19,not-a-number" } });
    const p = machine.posture();
    expect(machine.calls.filter((c) => c.includes("synoschedtask --get"))).toEqual([
      "/usr/syno/bin/synoschedtask --get id=16",
      "/usr/syno/bin/synoschedtask --get id=17",
      "/usr/syno/bin/synoschedtask --get id=19",
    ]);
    expect(p.taskIds).toEqual([16, 17, 19]);
    expect(p.tasks.map((t) => t.id)).toEqual([16, 17]); // the fixture has blocks for 16/17 and none for 19
  });

  test("M4 a laptop answers nothing, and that is available:false rather than a clean bill of health", () => {
    const p = fakeMachine({ crontab: null, tasks: {}, taskMode: "missing", docker: null, env: { PREFLIGHT_VOLUME_ROOT: "NOPE" } }).posture();
    expect(p.available).toBe(false);
    expect(p.reasons).toEqual({
      crontab: "host/crontab is not readable here",
      schedtask: "/usr/syno/bin/synoschedtask is not on this machine",
      volumeRoot: "NOPE could not be listed",
      docker: "did not answer",
    });
    expect(p.entries).toEqual([]);
    expect(p.tasks).toEqual([]);
    expect(p.cores).toBeNull();
    expect(p.census.readable).toBe(false);
  });

  test("M5 a partial read stays a partial read: each surface answers for itself alone", () => {
    const p = fakeMachine({ docker: null, env: { PREFLIGHT_VOLUME_ROOT: "NOPE" } }).posture();
    expect(p.available).toBe(true);
    expect(p.reasons.crontab).toBe("read");
    expect(p.reasons.schedtask).toBe("5 task block(s) read");
    expect(p.reasons.docker).toBe("did not answer");
    expect(p.reasons.volumeRoot).toBe("NOPE could not be listed");
    expect(p.pkgAuto).toEqual(["enable_pkg_autoupdate_all=yes", "pkg_autoupdate_all=yes"]);
  });
});

// ─── R1–R10: the four rows ──────────────────────────────────────────────────

describe("R1-R10 — the rows and the evidence each one is allowed to claim", () => {
  test("R1 postureRows emits exactly the four ids ops-preflight lists", () => {
    const rows = fakeMachine().rows();
    expect(rows.map((r) => r.id)).toEqual([...POSTURE_CHECK_IDS]);
    expect(rows.every((r) => r.critical === false)).toBe(true);
    expect(rows.map((r) => r.status)).toEqual([PASS, PASS, PASS, PASS]);
  });

  test("R2 a disabled auto-update task names itself inside the PASS, so the row is evidence not reassurance", () => {
    const row = fakeMachine().by()["host.dsm_reboot_window"];
    expect(row.detail).toMatch(/5 scheduled task\(s\) read, 1 reboot-capable, none enabled/);
    expect(row.detail).toMatch(/DSM Auto Update: disabled/);
    expect(row.detail).toMatch(/package auto-update flags on: enable_pkg_autoupdate_all=yes, pkg_autoupdate_all=yes/);
    expect(row.remediation).toBe("");
  });

  test("R3 enabling that same task FAILs, and states the trigger and the hour it cost the clinic", () => {
    const row = fakeMachine({ tasks: { ...TASKS, 1: TASK_AUTO_ENABLED } }).by()["host.dsm_reboot_window"];
    expect(row.status).toBe(FAIL);
    expect(row.critical).toBe(false);
    expect(row.detail).toMatch(/DSM Auto Update is enabled and can reboot this box mid-window/);
    expect(row.detail).toMatch(/weekly Sun,Thr 01:30/);
    expect(row.detail).toMatch(/next trigger 2026-11-29 01:30/);
    expect(row.detail).toMatch(/synoupgrade --autoupdate/);
    expect(row.detail).toMatch(/left the ERP dark until a person raised it at 02:44/);
    expect(row.detail).toMatch(/Package auto-update is on too/);
    expect(row.remediation).toMatch(/Control Panel → Update & Restore/);
    expect(row.remediation).toMatch(/do not disable those by mistake/);
  });

  test("R4 a hand-written reboot in /etc/crontab is caught too, with no task block involved", () => {
    const row = fakeMachine({ tasks: {}, crontab: `${CRONTAB}0 3 * * *  root /sbin/shutdown -r now\n` }).by()["host.dsm_reboot_window"];
    expect(row.status).toBe(FAIL);
    expect(row.detail).toMatch(/1 \/etc\/crontab line\(s\) run a reboot\/shutdown directly/);
    expect(row.detail).toMatch(/\/sbin\/shutdown -r now @3 0/);
    expect(row.remediation).toMatch(/no DSM screen behind it/);
  });

  test("R5 the nightly census counts the band, the repeaters, the deletions and the excluded disabled tasks", () => {
    const row = fakeMachine().by()["host.night_tasks"];
    expect(row.status).toBe(PASS);
    expect(row.detail).toMatch(/4 enabled job\(s\) fire in 00:00–06:00:/);
    expect(row.detail).toMatch(/hope ERP nightly dump @daily 02:45/);
    expect(row.detail).toMatch(/Telrad offsite backup @weekly Sun 04:05/);
    expect(row.detail).toMatch(/3 job\(s\) run all night as probes\/repeaters/);
    expect(row.detail).toMatch(/2 delete data in their own command line/);
    expect(row.detail).toMatch(/2 task\(s\) exist but are disabled and excluded from this count/);
    expect(row.remediation).toMatch(/a script's own deletions are not visible/);
  });

  test("R6 a scheduled image build FAILs the night row, because building is what stalls this daemon", () => {
    const row = fakeMachine({ crontab: `${CRONTAB}0 1 * * *  root docker build -t hope /volume1/src 2>&1\n` }).by()["host.night_tasks"];
    expect(row.status).toBe(FAIL);
    expect(row.detail).toMatch(/1 scheduled IMAGE BUILD\(s\) inside the band \(docker @01:00\)/);
    expect(row.remediation).toMatch(/Building on this box is a measured cause of a stalled daemon/);
    expect(row.remediation).toMatch(/move image builds off it/);
    expect(row.remediation).toMatch(/read the retention jobs' files too/);
  });

  test("R7 a root crontab job running a world-writable script is privilege escalation on a schedule", () => {
    const row = fakeMachine({ modes: { "nightly-backup.sh": 0o777 } }).by()["host.night_tasks"];
    expect(row.status).toBe(FAIL);
    expect(row.detail).toMatch(/1 root crontab job\(s\) run a world-writable script/);
    expect(row.detail).toMatch(/\/volume1\/docker\/care-studio\/nightly-backup\.sh mode 0777 at 05:00/);
    expect(row.remediation).toMatch(/Resolve before scheduling work into the night/);
  });

  test("R7b the same permissions on an abinash-run script are not flagged: the rule is root AND writable", () => {
    const row = fakeMachine({ modes: { "mail-queue.sh": 0o777 } }).by()["host.night_tasks"];
    expect(row.status).toBe(PASS);
    expect(row.detail).not.toMatch(/world-writable/);
  });

  test("R8 a recent core dump FAILs the crash row and refuses to decide about deleting it", () => {
    const row = fakeMachine({ cores: CORES_FRESH }).by()["host.crash_cores"];
    expect(row.status).toBe(FAIL);
    expect(row.detail).toMatch(/4 core dump\(s\) at VOLROOT/);
    expect(row.detail).toMatch(/by victim node×1, hbbr×1, Orthanc×1, synocontentextr×1/);
    expect(row.detail).toMatch(/newest node 2\.0 days ago/);
    expect(row.detail).toMatch(/3 written inside 30 days/);
    expect(row.remediation).toMatch(/root-owned 0600: deleting them is the operator's call, not this gate's/);
  });

  test("R8b old cores PASS, and the age ceiling is a knob rather than a constant", () => {
    const control = fakeMachine().by()["host.crash_cores"];
    expect(control.status).toBe(PASS);
    expect(control.detail).toMatch(/2 core dump\(s\) at VOLROOT/);
    expect(control.detail).toMatch(/by victim node×1, Orthanc×1/);
    expect(control.detail).toMatch(/newest node 45\.0 days ago/);
    expect(control.detail).toMatch(/0 written inside 30 days/);
    expect(fakeMachine({ env: { PREFLIGHT_CORE_MAX_AGE_DAYS: "1" } }).by()["host.crash_cores"].detail).toMatch(/0 written inside 1 days/);
    expect(fakeMachine({ cores: [["@node.host.aa.core.gz", 10, 1024]] }).by()["host.crash_cores"].status).toBe(FAIL);
    expect(fakeMachine({ cores: [["@node.host.aa.core.gz", 10, 1024]], env: { PREFLIGHT_CORE_MAX_AGE_DAYS: "5" } }).by()["host.crash_cores"].status).toBe(PASS);
  });

  test("R9 the data root census prints counters, never sizes it cannot get without walking the array", () => {
    const row = fakeMachine().by()["host.data_root_census"];
    expect(row.status).toBe(PASS);
    expect(row.detail).toMatch(/^82 images \(2 dangling\), 6 rollback tag\(s\)/);
    expect(row.detail).toMatch(/, 7 exited of 42 containers, 410 volumes, 7 compose project\(s\)$/);
    expect(row.detail).not.toMatch(/GiB/);
    expect(row.remediation).toBe("");
  });

  test("R9b each ceiling is measured and individually overridable, and cleanup stays a human call", () => {
    const dangling = fakeMachine({ docker: { ...DOCKER, dangling: hex(21, "bb") } }).by()["host.data_root_census"];
    expect(dangling.status).toBe(FAIL);
    expect(dangling.detail).toMatch(/^82 images \(21 dangling\)/);
    expect(dangling.remediation).toMatch(/21 dangling images \(ceiling 20\)/);
    expect(dangling.remediation).toMatch(/nas-prune-dangling\.sh: batched \(default 4 images, 20 s apart, 300 s budget\)/);
    expect(dangling.remediation).toMatch(/it never names a volume/);
    expect(dangling.remediation).toMatch(/a person with a verified backup, not an unattended gate/);
    const lowered = fakeMachine({ env: { PREFLIGHT_DANGLING_IMAGE_CEILING: "1" } }).by()["host.data_root_census"];
    expect(lowered.status).toBe(FAIL);
    expect(lowered.remediation).toMatch(/2 dangling images \(ceiling 1\)/);
    const exited = fakeMachine({ docker: { ...DOCKER, exited: hex(11, "ee") } }).by()["host.data_root_census"];
    expect(exited.status).toBe(FAIL);
    expect(exited.remediation).toMatch(/11 exited containers \(ceiling 10\)/);
    const rollback = fakeMachine({ docker: { ...DOCKER, tags: hex(11, "rb").map((s) => `care-api:rollback-${s}`) } }).by()["host.data_root_census"];
    expect(rollback.status).toBe(FAIL);
    expect(rollback.remediation).toMatch(/11 rollback tags \(ceiling 10\)/);
  });

  test("R10 each unreadable surface is its own UNKNOWN, and none of them is allowed to pass", () => {
    const rows = fakeMachine({ crontab: null, tasks: {}, taskMode: "missing", docker: null, synoinfo: null, env: { PREFLIGHT_VOLUME_ROOT: "NOPE" } }).rows();
    expect(rows.map((r) => r.status)).toEqual([UNKNOWN, UNKNOWN, UNKNOWN, UNKNOWN]);
    expect(rows.every((r) => r.critical === false)).toBe(true);
    expect(rows[0].detail).toMatch(/synoschedtask is not on this machine/);
    expect(rows[0].remediation).toMatch(/synoschedtask --get id=1/);
    expect(rows[1].detail).toMatch(/the nightly band is unnamed/);
    expect(rows[2].detail).toMatch(/NOPE could not be listed/);
    expect(rows[3].remediation).toMatch(/Never `docker system df` here/);
    expect(rebootRow(fakeMachine({ crontab: null, tasks: {}, env: { PREFLIGHT_VOLUME_ROOT: "NOPE" } }).posture()).status).toBe(UNKNOWN);
  });
});

// ─── S1–S3: the read itself must not be the outage ──────────────────────────

describe("S1-S3 — the read is bounded: nothing here can stall the daemon", () => {
  test("S1 the whole census runs exactly 27 commands: 20 task reads and 7 docker counts", () => {
    const machine = fakeMachine();
    machine.posture();
    const docker = machine.calls.filter((c) => c.startsWith("docker ")).sort();
    expect(docker).toEqual([
      "docker compose ls --format {{.Name}}",
      "docker images --format {{.Repository}}:{{.Tag}}",
      "docker images -q",
      "docker images -q --filter dangling=true",
      "docker ps -aq",
      "docker ps -aq --filter status=exited",
      "docker volume ls -q",
    ]);
    expect(machine.calls.length).toBe(DEFAULT_TASK_PROBE + 7);
  });

  test("S2 the stall-shaped commands are never run, even when a task's own text contains them", () => {
    const machine = fakeMachine();
    machine.posture();
    const joined = machine.calls.join("\n");
    // TASK_DUMP's command carries `find … -delete`: that is data being read, not a command
    // this module runs. The distinction is the whole point of this test.
    expect(joined).not.toMatch(/system df/);
    expect(joined).not.toMatch(/(^|\s)du(\s|$)/);
    expect(joined).not.toMatch(/(^|\s)find(\s|$)/);
    expect(joined).not.toMatch(/@docker/);
    expect(machine.calls.every((c) => c.startsWith("/usr/syno/bin/synoschedtask ") || c.startsWith("docker "))).toBe(true);
  });

  test("S2b an unreadable task probe stops after one attempt instead of hammering DSM", () => {
    const machine = fakeMachine({ taskMode: "missing" });
    const p = machine.posture();
    expect(machine.calls.filter((c) => c.includes("synoschedtask"))).toEqual(["/usr/syno/bin/synoschedtask --get id=1"]);
    expect(p.reasons.schedtask).toMatch(/is not on this machine/);
  });

  test("S3 the volume root is listed one level deep: no descent into the data root", () => {
    const p = fakeMachine().posture();
    expect(p.cores.root).toBe("VOLROOT");
    expect(p.cores.count).toBe(2); // VOL_NOISE is not mistaken for a core
    expect(p.cores.unreadableSome).toBe(false);
    expect(p.cores.newest.victim).toBe("node");
    expect(crashCores({ listDir: () => null, stat: () => null, env: {} }, "VOLROOT", NOW)).toBeNull();
    const unreadable = crashCores(
      {
        listDir: () => ["@node.host.aa.core.gz", "@web.host.bb.core.gz"],
        stat: (p2) => (base(p2).startsWith("@node") ? { mode: 0o600, size: 10, mtimeMs: NOW } : null),
        env: {},
      },
      "VOLROOT",
      NOW,
    );
    expect(unreadable.count).toBe(1);
    expect(unreadable.unreadableSome).toBe(true);
  });
});

// ─── D1–D5: the standalone door ─────────────────────────────────────────────

describe("D1-D5 — render() and main() for the operator who runs this at 21:00", () => {
  test("D1 render states what was read, then the tasks, the night, the cores, the counters, the rows", () => {
    const machine = fakeMachine({ cores: CORES_FRESH, tasks: { ...TASKS, 1: TASK_AUTO_ENABLED } });
    const out = render(machine.posture());
    expect(out).toMatch(/crontab: read · scheduler: 5 task block\(s\) read · listed · docker: answered/);
    expect(out).toMatch(/ENABLED  id=1   DSM Auto Update · weekly Sun,Thr 01:30 · next 2026-11-29 01:30 · \/usr\/syno\/sbin\/synoupgrade --autoupdate/);
    expect(out).toMatch(/off   +Synology Data Security scan/);
    expect(out).toMatch(/night +hope ERP nightly dump +daily 02:45/);
    expect(out).toMatch(/4 file\(s\), .*GiB, newest node \(2\.0 d\) — 3 inside 30 d/);
    expect(out).toMatch(/by victim: node×1, hbbr×1, Orthanc×1, synocontentextr×1/);
    expect(out).toMatch(/images 82 · dangling 2 · rollback tags 6 · exited containers 7\/42 · volumes 410 · projects 7/);
    expect(out).toMatch(/FAIL    host\.dsm_reboot_window/);
    expect(out).toMatch(/PASS    host\.data_root_census/);
    expect(out).not.toMatch(/hunter2|s3cr3t/);
  });

  test("D2 a reboot-capable command is redacted before it reaches a terminal someone pastes", () => {
    const machine = fakeMachine({ tasks: { 19: TASK_REBOOT_WITH_SECRET }, env: { PREFLIGHT_TASK_PROBE: "0", PREFLIGHT_TASK_IDS: "19" } });
    const p = machine.posture();
    expect(p.tasks.map((t) => t.name)).toEqual(["manual db move"]);
    const out = render(p);
    expect(out).toMatch(/postgres:\/\/\[redacted\]/);
    expect(out).not.toMatch(/s3cr3t/);
    expect(postureRows(p).find((r) => r.id === "host.dsm_reboot_window").status).toBe(FAIL);
  });

  test("D3 a host that answered nothing says so and exits 2, never a green the box is fine", () => {
    const machine = fakeMachine({ crontab: null, tasks: {}, taskMode: "missing", docker: null, env: { PREFLIGHT_VOLUME_ROOT: "NOPE" } });
    const { code, out } = captureStdout(() => main([], { ctx: machine.ctx }));
    expect(code).toBe(2);
    expect(out).toMatch(/NOTHING READ — this host is not the NAS/);
    expect(out).toMatch(/No claim about the box is made/);
  });

  test("D4 exit codes follow the rows: 1 when something FAILs, 0 when the night is clean", () => {
    const bad = fakeMachine({ tasks: { ...TASKS, 1: TASK_AUTO_ENABLED } });
    expect(captureStdout(() => main([], { ctx: bad.ctx })).code).toBe(1);
    const clean = fakeMachine();
    const { code, out } = captureStdout(() => main(["--json"], { ctx: clean.ctx }));
    expect(code).toBe(0);
    const parsed = JSON.parse(out);
    expect(parsed.rows.map((r) => r.id)).toEqual([...POSTURE_CHECK_IDS]);
    expect(parsed.rows.every((r) => r.status === PASS)).toBe(true);
    expect(parsed.posture.tasks.find((t) => t.id === 1)).toMatchObject({ name: "DSM Auto Update", reboot: true });
    expect(parsed.posture.night.length).toBe(13);
    expect(parsed.posture.cores.byVictim).toEqual([["node", 1], ["Orthanc", 1]]);
    expect(parsed.posture.knobs).toEqual({ coreMaxAgeDays: 30, danglingCeiling: 20, rollbackCeiling: 10, exitedCeiling: 10 });
    expect(out).not.toMatch(/hunter2|s3cr3t|Command: \[/);
  });

  test("D5 --help is available with no machine at all", () => {
    expect(parseArgs(["--json"]).json).toBe(true);
    expect(parseArgs([]).json).toBe(false);
    expect(parseArgs(["-h"]).help).toBe(true);
    const { code, out } = captureStdout(() => main(["--help"], { ctx: fakeMachine().ctx }));
    expect(code).toBe(0);
    expect(out).toMatch(/node scripts\/host-posture\.mjs \[--json\]/);
    expect(out).toMatch(/2 nothing readable \(UNKNOWN, never a pass\)/);
  });
});
