#!/usr/bin/env node
/**
 * host-posture.mjs — read the DSM side of this box, which no other gate can see.
 * ==============================================================================
 *
 * WHY THIS EXISTS (measured 2026-11-26)
 *   The clinic went dark twice in one day, and the second time the reason was
 *   printed by a tool nobody ran. DSM rewrote its own /etc/VERSION at 01:40:25,
 *   the box booted at 01:49:12, dockerd answered at 01:52:17, and the four ERP
 *   containers were still `exited` at 02:20 — raised at 02:44 by a person with a
 *   root shell. The instrument that names the cause is `synoschedtask --get id=1`,
 *   which says, unasked and unreadable-by-anything-in-this-repository:
 *
 *     Name: [DSM Auto Update]  State: [enabled]  Type: [weekly]
 *     Days of week: [Sun,Thr]  Run time: [1]:[30]
 *     Next Trigger: [2026-11-29 01:30]
 *     CmdArgv: ['/usr/syno/sbin/synoupgrade' '--autoupdate']
 *
 *   That trigger fires on Sunday, in the same window every deploy of this project
 *   has ever used. A deploy plan that cannot see it is a plan that gets rebooted.
 *
 * WHY THE FACTS LIVE HERE AND THE ROWS LIVE THERE
 *   Every check ops-preflight had before this reads one of three surfaces: the
 *   checkout, the database, or the running stack. DSM is none of those. It lives in
 *   `/etc/crontab` and in `/usr/syno/bin/synoschedtask`, and it can reboot the box
 *   mid-deploy. So the reading of the box is gathered here, as pure functions a test
 *   can drive without a NAS, and `ops-preflight.mjs` calls `postureRows()` for its
 *   four `host.*` rows. This file also runs alone (`node scripts/host-posture.mjs`)
 *   because the census is useful at 21:00 when no deploy is happening.
 *
 * WHAT IT READS — four surfaces, all of them proven readable on this box as
 * `abinash`, with no sudo:
 *   /etc/crontab                    644 root:root. The index of everything that
 *                                   fires: it carries both hand-written jobs and
 *                                   one `/usr/syno/bin/synoschedtask --run id=N`
 *                                   line per Task Scheduler entry DSM has enabled.
 *   synoschedtask --get id=N        755 root:root, works unprivileged. `--list` is
 *                                   NOT an option on DSM 7.3, so the ids come from
 *                                   the crontab lines that reference them rather
 *                                   than from an enumeration the tool does not
 *                                   offer.
 *   a listing of the volume root    readdir + stat on `/volume1`, used only for the
 *                                   `*.core.gz` inventory. No `du`, no `find`, and
 *                                   nothing under `/volume1/@docker` — the data root
 *                                   is `drwx--x---` and unreadable, and walking it is
 *                                   the shape that has stalled dockerd here.
 *   docker images / ps / volume ls  COUNTS ONLY. `docker system df` is never run: it
 *                                   walks every layer and image, and on this box that
 *                                   walk is a measured cause of daemon stalls
 *                                   (2026-11-22: 69 dockerd threads in D; 2026-11-26:
 *                                   854).
 *
 * WHAT IT NEVER DOES
 *   It never enables, disables, runs or deletes a task, never writes a file, never
 *   restarts anything, and never prints a crontab line verbatim: task commands on
 *   this box embed connection strings and dump paths, so a command is reduced to a
 *   summary with credential-shaped values replaced (see `safeCommand`). Patient
 *   data appears nowhere in the output.
 *
 * USAGE
 *   node scripts/host-posture.mjs              the census, as text
 *   node scripts/host-posture.mjs --json       the same, machine-readable
 *   node scripts/host-posture.mjs --repo .     where to find .env for the knobs
 *
 *   Knobs (all optional, all so a laptop or CI run stays deterministic):
 *     PREFLIGHT_CRONTAB=/path             default /etc/crontab
 *     PREFLIGHT_TASK_IDS=1,2,7            ids to read even if the crontab omits them
 *     PREFLIGHT_TASK_PROBE=20             how many ids to try unconditionally
 *     PREFLIGHT_VOLUME_ROOT=/volume1      where the core dumps land
 *     PREFLIGHT_SYNOINFO=/path            default /etc/synoinfo.conf
 *     PREFLIGHT_CORE_MAX_AGE_DAYS=30      a core newer than this is a live crash
 *     PREFLIGHT_DANGLING_IMAGE_CEILING=20 measured: 22 leaves after two deploys on
 *                                     26 Nov; 1,658 on 27 Oct is the state that made
 *                                     nas-prune-dangling.sh; 2 after #1460 shipped
 *     PREFLIGHT_ROLLBACK_TAG_CEILING=10   measured: 5 on 26 Nov across 7 projects
 *     PREFLIGHT_EXITED_CONTAINER_CEILING=10  measured: 7, five of them one dead stack
 *     NIGHT_FROM=0 NIGHT_TO=6             the window a deploy shares with DSM
 *
 * EXIT CODE
 *   0 nothing failing · 1 at least one FAIL · 2 nothing readable (UNKNOWN, never a
 *   pass — a laptop has no /etc/crontab and no synoschedtask, and must not report
 *   that as "the box is fine").
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const PASS = "PASS";
export const FAIL = "FAIL";
export const UNKNOWN = "UNKNOWN";

/** The four ids the preflight emits. Exported so ops-preflight's
 *  REQUIRED_CHECK_IDS and its test suite cannot drift from this list. */
export const POSTURE_CHECK_IDS = [
  "host.dsm_reboot_window",
  "host.night_tasks",
  "host.crash_cores",
  "host.data_root_census",
];

/** The nightly band. 0..6 is where this box's DSM update (01:30), dump retention
 *  (02:15/02:45), security scan (03:25) and telrad backup (05:00) all live, and it
 *  is the band a deploy window is chosen to land inside. */
export const NIGHT_FROM = 0;
export const NIGHT_TO = 6;

/** A task command that can take the box down by itself. `synoupgrade --autoupdate`
 *  is the one that caused the 2026-11-26 outage; reboot/shutdown are the same class
 *  wherever they come from. */
export const REBOOT_PATTERNS = [/synoupgrade/i, /--autoupdate/i, /\breboot\b/i, /\bshutdown\b/i];

/** A command that removes data it did not create. Reported, never judged: the two
 *  `-mtime +60 -delete` dump-retention tasks are deliberate, and a gate that called
 *  them a failure would be wrong. */
export const DESTRUCTIVE_PATTERNS = [
  /-delete\b/,
  /\brm\s+-[a-z]*[rf][a-z]*\b/,
  /docker\s+compose?\s+down/,
  /\bprune\b/,
  /systemctl\s+restart/,
  /rsync\b[^\n]*--delete/,
];

/** A task that builds an image, i.e. the load this box cannot absorb. */
export const BUILD_PATTERNS = [/docker\s+build/, /compose[^\n]*--build/, /buildx\s+build/];

const SYNOSCHEDTASK = "/usr/syno/bin/synoschedtask";

/** Ids read even when `/etc/crontab` does not reference them, because DSM writes a
 *  crontab line only for a task it has ENABLED. Enumerating only the crontab ids
 *  would make "DSM Auto Update, disabled" and "DSM Auto Update, absent" identical,
 *  and the second must not be reported as a pass. Measured 2026-11-26: real ids on
 *  this box run 1–18, so this probes 1–20. */
export const DEFAULT_TASK_PROBE = 20;

// ─── parsing: DSM's own text ─────────────────────────────────────────────────

/**
 * DSM escapes every punctuation character in the `Command:` field
 * (`\/\u\s\r\/\s\y\n\o\...`), so a pattern match against it silently misses.
 * `CmdArgv:` is the readable twin and is preferred; this is the fallback, not a
 * cosmetic cleanup — without it the auto-update task does not look like a reboot.
 */
export function unescapeDsm(value) {
  return String(value ?? "").replace(/\\(.)/g, "$1");
}

/** Reduce a scheduled command to something safe to print. */
export function safeCommand(text, max = 110) {
  const oneLine = unescapeDsm(text).replace(/\s+/g, " ").trim();
  const redacted = oneLine
    .replace(/postgres(ql)?:\/\/\S+/gi, "postgres://[redacted]")
    .replace(/([\w-]*(?:password|passwd|secret|token|api[-_]?key|pin)\w*\s*[=:]\s*)\S+/gi, "$1[redacted]")
    .replace(/(-[-\w]*(?:password|secret|token|key)\s+)(\S+)/gi, "$1[redacted]");
  return redacted.length > max ? `${redacted.slice(0, max - 1)}…` : redacted;
}

/** `@Orthanc.synology_r1000_1522+.86009.<sha>.core.gz` → `Orthanc`.
 *  The comm field is truncated at 15 chars by the kernel, which is why `obsidian`
 *  is `obsidian` and `schema-engine-d` is not `schema-engine-daemon`. */
export function coreVictim(name) {
  const m = /^@?([^./]+)\./.exec(String(name ?? ""));
  return m ? m[1] : String(name ?? "").slice(0, 16);
}

/** A cron field → the set of values it can match: an exact list (`0,5`), a range
 *  (`1-4`), a wildcard, or a wildcard/list with a step (written as star-slash-N).
 *  Returns null when a token is unparseable, which callers treat as "unknown",
 *  never as "does not fire": a silent miss here is a night task that goes
 *  unreported. */
export function cronValues(field, min, max) {
  const out = new Set();
  for (const part of String(field ?? "").split(",")) {
    const [spec, stepRaw] = part.split("/");
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step < 1) return null;
    let lo, hi;
    if (spec === "*") { lo = min; hi = max; }
    else if (/^\d+$/.test(spec)) {
      lo = Number(spec);
      hi = stepRaw === undefined ? lo : max;
    } else {
      const r = /^(\d+)-(\d+)$/.exec(spec);
      if (!r) return null;
      lo = Number(r[1]);
      hi = Number(r[2]);
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out.size ? [...out].sort((a, b) => a - b) : null;
}

/** One `/etc/crontab` line. `null` for comments, env assignments, and anything that
 *  is not a 5-field + user + command system-crontab line. */
export function parseCrontabLine(line) {
  const raw = String(line ?? "").replace(/\r$/, "");
  const text = raw.trim();
  if (!text || text.startsWith("#")) return null;
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(text)) return null; // MAILTO="", PATH=…
  const tokens = text.split(/\s+/);
  if (tokens.length < 7) return null;
  const [minute, hour, dom, month, dow, user, ...cmd] = tokens;
  const hours = cronValues(hour, 0, 23);
  const minutes = cronValues(minute, 0, 59);
  const days = cronValues(dow, 0, 6);
  const runId = /synoschedtask\s+--run\s+id=(\d+)/.exec(text);
  return {
    source: "crontab",
    user,
    command: cmd.join(" "),
    minute,
    hour,
    dom,
    month,
    dow,
    hours,
    minutes,
    dowSet: days,
    /** Fires at least 12 times a day, so it is a probe rather than a nightly job
     *  and belongs in a different line of the census. */
    frequent: hours !== null && hours.length >= 12,
    taskIds: runId ? [Number(runId[1])] : [],
    // Only a single hour AND a single minute can be called a clock time. "0,30 2
    // * * *" has two minutes, and writing 02:00 for it would report a time the job
    // does not run at; an unparseable field is left unknown (null) and the label
    // falls back to the raw `minute hour`, which is what the crontab actually says.
    at: hours && hours.length === 1 && minutes && minutes.length === 1
      ? `${String(hours[0]).padStart(2, "0")}:${String(minutes[0]).padStart(2, "0")}`
      : null,
  };
}

export function parseCrontab(text) {
  return String(text ?? "").split(/\r?\n/).map(parseCrontabLine).filter(Boolean);
}

/** The `synoschedtask --get id=N` block. Multi-line values are the reason this is a
 *  scanner and not a per-line regex: task 15's `Command:` is a three-line shell
 *  script (dump, then `find … -delete`), and DSM also prefixes the block with a
 *  `[Line 426] get status for task [N] failed.` warning that is not a field.
 *
 *  `askedId` is load-bearing, not a convenience: the block DSM prints for
 *  `--get id=1` names no ID field at all (measured 2026-11-26, quoted verbatim in
 *  `docs/CARE_ERP_DEPLOYMENT_RUNBOOK.md` §1a-i), so without it every task arrives
 *  with `id: null`, the crontab line for a job and that job's task block are counted
 *  as two different jobs, and the census double-books the nightly dumps. A block that
 *  does print an ID keeps its own. */
export function parseSchedTask(text, askedId) {
  const src = String(text ?? "").replace(/\r\n/g, "\n");
  if (!src.trim()) return null;
  const lines = src.split("\n");
  const fields = {};
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^\s*([A-Za-z][A-Za-z ()]{1,20}):\s*\[/.exec(lines[i]);
    if (!m) continue;
    const key = m[1].trim();
    let acc = lines[i].slice(m.index + m[0].length);
    let j = i;
    while (!acc.includes("]") && j + 1 < lines.length) {
      j += 1;
      acc += `\n${lines[j]}`;
    }
    const close = acc.indexOf("]");
    fields[key] = (close >= 0 ? acc.slice(0, close) : acc).trim();
    i = j;
  }
  if (!fields.ID && !fields.Name) return null;
  const run = /Run time:\s*\[(\d+)\]:\[(\d+)\]/.exec(src);
  const repeat = /Repeat every\s*\[(\d+)\]\s*(min|hour)s?[^[]*\[(\d+)\]:\[(\d+)\]/i.exec(src);
  const command = fields.CmdArgv || fields.Command || "";
  const readable = fields.CmdArgv
    ? fields.CmdArgv.replace(/'/g, "").trim()
    : unescapeDsm(fields.Command ?? "");
  return {
    source: "schedtask",
    id: Number(fields.ID) || Number(askedId) || null,
    name: fields.Name || `Task ${fields.ID ?? "?"}`,
    state: (fields.State || "").toLowerCase() || null,
    owner: fields.Owner || fields.User || null,
    app: fields.App || null,
    type: (fields.Type || "").toLowerCase() || null,
    days: fields["Days of week"] || null,
    hour: run ? Number(run[1]) : null,
    minute: run ? Number(run[2]) : null,
    nextTrigger: fields["Next Trigger"] || null,
    command: readable,
    commandRaw: command,
    repeat: repeat ? { every: Number(repeat[1]), unit: repeat[2].toLowerCase(), until: `${repeat[3]}:${repeat[4]}` } : null,
    statusError: /\[Line \d+\] get status for task/.test(src) ? true : undefined,
  };
}

// ─── classification ──────────────────────────────────────────────────────────

export function commandText(item) {
  return `${item?.command ?? ""} ${item?.commandRaw ?? ""} ${item?.name ?? ""} ${item?.app ?? ""}`;
}

export function isRebootCapable(item) {
  return REBOOT_PATTERNS.some((re) => re.test(commandText(item)));
}

export function isDestructive(item) {
  return DESTRUCTIVE_PATTERNS.some((re) => re.test(commandText(item)));
}

export function buildsImages(item) {
  return BUILD_PATTERNS.some((re) => re.test(commandText(item)));
}

/** Enabled, or (for a bare crontab line) simply present. A disabled task is
 *  reported in the census and never counted as risk. */
export function isActive(item) {
  if (item?.source === "schedtask") return item.state === "enabled";
  return true;
}

/** Does it fire inside the nightly band? A schedtask answers from its own
 *  Run time; a crontab line answers from its hour field, a stepped one included. */
export function firesInTheNight(item, from = NIGHT_FROM, to = NIGHT_TO) {
  const band = (h) => h !== null && h >= from && h < to;
  if (item?.source === "schedtask") return band(item.hour);
  if (item?.hours === null || item?.hours === undefined) return null;
  return item.hours.some(band);
}

/** DSM spells a daily task as a weekly one listing all seven days, which reads as
 *  noise in a census. */
const ALL_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thr", "Fri", "Sat"];
function dayPhrase(item) {
  const days = String(item.days ?? "").split(",").map((d) => d.trim()).filter(Boolean);
  if (days.length === ALL_DAYS.length && ALL_DAYS.every((d) => days.includes(d))) return "every day";
  if (days.length) return days.join(",");
  return null;
}

export function scheduleLabel(item) {
  if (item?.source === "schedtask") {
    const at = item.hour === null ? "?" : `${String(item.hour).padStart(2, "0")}:${String(item.minute ?? 0).padStart(2, "0")}`;
    const days = dayPhrase(item);
    const when = item.type === "weekly" && days ? `weekly ${days}` : item.type ?? "task";
    const rep = item.repeat ? ` +every ${item.repeat.every} ${item.repeat.unit}s` : "";
    return `${when} ${at}${rep}`;
  }
  if (item?.at) return item.at + (item.dow && item.dow !== "*" ? ` dow ${item.dow}` : "");
  const dow = item?.dow && item.dow !== "*" ? ` dow ${item.dow}` : "";
  return `${item?.minute ?? "?"} ${item?.hour ?? "?"}${dow}`;
}

/** A job's display name: the Task Scheduler name when there is one, else the script
 *  the crontab line runs (basename, without its redirections). Printing a whole
 *  crontab command makes the census unreadable and copies shell quoting into a
 *  report an operator will paste. */
export function shortName(row) {
  if (row.task?.name) return row.task.name;
  const cmd = String(row.entry?.command ?? "").trim();
  const script = /([^\s]+\/([^\s/]+\.sh))/.exec(cmd);
  if (script) return script[2];
  return cmd.split(/\s+/)[0] ?? cmd;
}

/**
 * A root-run crontab job whose script any user can edit is local privilege
 * escalation on a schedule. Measured on this box: `/volume1/docker/care-studio/
 * nightly-backup.sh` is `-rwxrwxrwx`, owned by `abinash`, and fired by
 * `/etc/crontab` as root at 02:00 — so anyone with a shell on the NAS owns the
 * 02:00 backup. It is checked here rather than in a security audit because the
 * inventory already has to read these lines for the nightly census, and because
 * the fix is a `chmod` the operator can make while reading this row.
 */
export function rootJobsOnWritableScripts(ctx, entries) {
  const out = [];
  for (const e of entries ?? []) {
    if (e.user !== "root") continue;
    const m = /(\S+\/[^\s]+\.sh)/.exec(e.command ?? "");
    if (!m) continue;
    const st = ctx.stat(m[1]);
    const mode = Number(st?.mode);
    if (!Number.isFinite(mode) || (mode & 0o002) === 0) continue;
    out.push({ script: m[1], mode: `${(mode & 0o777).toString(8).padStart(4, "0")}`, at: scheduleLabel(e) });
  }
  return out;
}

/** Merge the two schedulers into one census, so an operator sees the night as it
 *  actually is: some of it is /etc/crontab and some of it is Task Scheduler, and a
 *  crontab line and its schedtask block are the SAME job seen twice. */
export function nightCensus({ entries = [], tasks = [], from = NIGHT_FROM, to = NIGHT_TO } = {}) {
  const byId = new Map(tasks.filter((t) => t?.id !== null).map((t) => [t.id, t]));
  const rows = [];
  const seenTaskIds = new Set();
  for (const e of entries) {
    if (e.taskIds.length) {
      for (const id of e.taskIds) {
        if (seenTaskIds.has(id)) continue;
        seenTaskIds.add(id);
        const task = byId.get(id);
        if (task) {
          rows.push({ via: "crontab+schedtask", task, entry: e, night: firesInTheNight(task, from, to), label: scheduleLabel(task), frequent: e.frequent });
        } else {
          // The crontab fires a task whose block could not be read: named by id
          // only, which is an honest UNKNOWN rather than an invented name.
          rows.push({ via: "crontab", task: null, taskId: id, entry: e, night: e.frequent ? null : (e.hours ? e.hours.some((h) => h >= from && h < to) : null), label: `id=${id} (block unreadable)`, frequent: e.frequent });
        }
      }
      continue;
    }
    rows.push({ via: "crontab", task: null, entry: e, night: e.frequent ? null : firesInTheNight(e, from, to), label: scheduleLabel(e), frequent: e.frequent });
  }
  for (const t of tasks) {
    if (t?.id !== null && seenTaskIds.has(t.id)) continue;
    rows.push({ via: "schedtask", task: t, entry: null, night: firesInTheNight(t, from, to), label: scheduleLabel(t), frequent: !!t?.repeat });
  }
  return rows
    .map((r) => {
      const item = r.task ?? r.entry;
      const active = r.task ? isActive(r.task) : true;
      return {
        ...r,
        active,
        name: shortName(r),
        summary: safeCommand(r.task?.command ?? "", 60),
        reboot: isRebootCapable(item),
        destructive: isDestructive(item),
        builds: buildsImages(item),
      };
    })
    .sort((a, b) => (b.active - a.active) || (b.reboot - a.reboot) || (a.name > b.name ? 1 : -1));
}

// ─── collection: the only part that touches a machine ────────────────────────

const int = (v, d) => (Number.isFinite(Number(v)) && String(v ?? "").trim() !== "" ? Number(v) : d);

/** One `docker …` count, or null when the daemon could not be asked. A daemon that
 *  does not answer is UNKNOWN: reporting 0 images would be the same kind of lie
 *  that let a 5-minute watchdog print "healthy" for 45 dead minutes. */
function countLines(ctx, args, { needle } = {}) {
  const r = ctx.exec("docker", args, { timeout: 15_000 });
  if (r.missing || r.code !== 0 || r.code === null) return null;
  const lines = String(r.stdout || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return needle ? lines.filter((l) => l.includes(needle)) : lines;
}

export function dataRootCensus(ctx) {
  const images = countLines(ctx, ["images", "-q"]);
  const dangling = countLines(ctx, ["images", "-q", "--filter", "dangling=true"]);
  const tags = countLines(ctx, ["images", "--format", "{{.Repository}}:{{.Tag}}"]);
  const ps = countLines(ctx, ["ps", "-aq"]);
  const exited = countLines(ctx, ["ps", "-aq", "--filter", "status=exited"]);
  const volumes = countLines(ctx, ["volume", "ls", "-q"]);
  const projects = countLines(ctx, ["compose", "ls", "--format", "{{.Name}}"]);
  const readable = [images, dangling, tags, ps, exited, volumes].some((v) => v !== null);
  return {
    readable,
    images: images?.length ?? null,
    dangling: dangling?.length ?? null,
    rollbackTags: tags ? tags.filter((t) => t.toLowerCase().includes("rollback")) : null,
    containers: ps?.length ?? null,
    exited: exited?.length ?? null,
    volumes: volumes?.length ?? null,
    projects: projects ?? null,
  };
}

export function crashCores(ctx, root, now) {
  const names = ctx.listDir(root);
  if (names === null) return null;
  const cores = [];
  for (const name of names) {
    if (!/\.core(\.gz)?$/i.test(name)) continue;
    const st = ctx.stat(path.join(root, name));
    if (!st) continue;
    cores.push({
      name,
      victim: coreVictim(name),
      bytes: Number(st.size) || 0,
      mtimeMs: st.mtimeMs,
      ageDays: now !== null && Number.isFinite(st.mtimeMs) ? (now - st.mtimeMs) / 86_400_000 : null,
    });
  }
  cores.sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0));
  const byVictim = {};
  for (const c of cores) byVictim[c.victim] = (byVictim[c.victim] ?? 0) + 1;
  return {
    root,
    count: cores.length,
    bytes: cores.reduce((s, c) => s + c.bytes, 0),
    newest: cores[0] ?? null,
    byVictim: Object.entries(byVictim).sort((a, b) => b[1] - a[1]),
    fresh: cores.filter((c) => c.ageDays !== null && c.ageDays <= int(ctx.env.PREFLIGHT_CORE_MAX_AGE_DAYS, 30)),
    unreadableSome: cores.length !== names.filter((n) => /\.core(\.gz)?$/i.test(n)).length,
  };
}

/**
 * Read the box. Nothing here is required to exist: on a laptop there is no
 * `/etc/crontab` to parse and no `synoschedtask` to ask, and the caller gets
 * `available: false` with the reason, which becomes UNKNOWN rather than a pass.
 */
export function collect(ctx, options = {}) {
  const env = { ...(ctx.env ?? {}), ...(options.env ?? {}) };
  const now = options.now ?? (Number.isFinite(ctx.now?.()) ? ctx.now() : Date.now());
  const crontabPath = env.PREFLIGHT_CRONTAB || "/etc/crontab";
  const volumeRoot = env.PREFLIGHT_VOLUME_ROOT || "/volume1";
  const nightFrom = int(env.NIGHT_FROM, NIGHT_FROM);
  const nightTo = int(env.NIGHT_TO, NIGHT_TO);

  const crontabText = ctx.readFile(crontabPath);
  const entries = crontabText === null ? [] : parseCrontab(crontabText);
  const ids = new Set(entries.flatMap((e) => e.taskIds));
  for (const raw of String(env.PREFLIGHT_TASK_IDS || "").split(",")) {
    const n = Number(raw.trim());
    if (Number.isInteger(n) && n > 0) ids.add(n);
  }
  const probeLimit = int(env.PREFLIGHT_TASK_PROBE, DEFAULT_TASK_PROBE);
  for (let n = 1; n <= probeLimit; n += 1) ids.add(n);
  const taskList = [...ids].sort((a, b) => a - b);

  const tasks = [];
  let taskProbe = "untested";
  for (const id of taskList) {
    const r = ctx.exec(SYNOSCHEDTASK, ["--get", `id=${id}`], { timeout: 10_000 });
    if (r.missing) { taskProbe = "absent"; break; }
    if (r.code !== 0 && !String(r.stdout || "").trim()) continue;
    const parsed = parseSchedTask(r.stdout, id);
    if (parsed) tasks.push(parsed);
  }
  if (taskProbe === "untested") taskProbe = tasks.length ? "readable" : "answered, no task blocks parsed";

  const cores = crashCores(ctx, volumeRoot, now);
  const census = dataRootCensus(ctx);
  const pkgAuto = pkgAutoupdate(ctx, env.PREFLIGHT_SYNOINFO || "/etc/synoinfo.conf");

  return {
    now,
    available: crontabText !== null || tasks.length > 0 || cores !== null || census.readable,
    reasons: {
      crontab: crontabText === null ? `${crontabPath} is not readable here` : "read",
      schedtask: taskProbe === "absent" ? `${SYNOSCHEDTASK} is not on this machine` : tasks.length ? `${tasks.length} task block(s) read` : "no task ids referenced by the crontab",
      volumeRoot: cores === null ? `${volumeRoot} could not be listed` : "listed",
      docker: census.readable ? "answered" : "did not answer",
    },
    crontabPath,
    entries,
    taskIds: taskList,
    tasks,
    nightFrom,
    nightTo,
    censusRows: nightCensus({ entries, tasks, from: nightFrom, to: nightTo }),
    cores,
    census,
    pkgAuto,
    writableRootJobs: rootJobsOnWritableScripts(ctx, entries),
    knobs: {
      coreMaxAgeDays: int(env.PREFLIGHT_CORE_MAX_AGE_DAYS, 30),
      danglingCeiling: int(env.PREFLIGHT_DANGLING_IMAGE_CEILING, 20),
      rollbackCeiling: int(env.PREFLIGHT_ROLLBACK_TAG_CEILING, 10),
      exitedCeiling: int(env.PREFLIGHT_EXITED_CONTAINER_CEILING, 10),
    },
  };
}

// ─── the rows ops-preflight emits ────────────────────────────────────────────

const gib = (n) => (Number.isFinite(n) ? `${(n / 1024 ** 3).toFixed(n >= 1024 ** 3 ? 2 : 0)} GiB` : "unknown size");

/** Which enabled job could reboot the box, and when it will next try. Both
 *  schedulers count: a Task Scheduler entry and a hand-written `/sbin/reboot` line
 *  in /etc/crontab are the same risk seen through different doors. */
export function rebootRow(posture) {
  const fromTasks = posture.tasks.filter((t) => isRebootCapable(t));
  const fromCrontab = posture.entries.filter((e) => !e.taskIds.length && isRebootCapable(e));
  const enabledTasks = fromTasks.filter((t) => isActive(t));
  if (!posture.tasks.length && !posture.entries.length) {
    return {
      id: "host.dsm_reboot_window",
      status: UNKNOWN,
      critical: false,
      detail: `neither DSM's scheduler (${posture.reasons.schedtask}) nor ${posture.crontabPath} (${posture.reasons.crontab}) could be read, so nothing here can say whether this box reboots itself`,
      remediation: "Run on the NAS: node scripts/host-posture.mjs — or read one task directly: /usr/syno/bin/synoschedtask --get id=1",
    };
  }
  if (enabledTasks.length) {
    const t = enabledTasks[0];
    return {
      id: "host.dsm_reboot_window",
      status: FAIL,
      critical: false,
      detail: `${t.name} is enabled and can reboot this box mid-window: ${scheduleLabel(t)}, next trigger ${t.nextTrigger || "unstated"} (${safeCommand(t.command, 60)}). Measured 2026-11-26: the 01:30 pass left the ERP dark until a person raised it at 02:44.${posture.pkgAuto?.length ? ` Package auto-update is on too (${posture.pkgAuto.join(", ")}).` : ""}`,
      remediation: "DSM Control Panel → Update & Restore: set DSM updates to notify-only/manual, and clear package auto-update for Container Manager. Re-read `synoschedtask --get id=1` and confirm State: [disabled] before a night deploy. Backup jobs are separate tasks — do not disable those by mistake.",
    };
  }
  if (fromCrontab.length) {
    return {
      id: "host.dsm_reboot_window",
      status: FAIL,
      critical: false,
      detail: `${fromCrontab.length} /etc/crontab line(s) run a reboot/shutdown directly: ${fromCrontab.map((e) => `${safeCommand(e.command, 50)} @${e.hour} ${e.minute}`).join("; ")}`,
      remediation: "A crontab reboot has no DSM screen behind it. Read the line and its owner before scheduling anything overnight.",
    };
  }
  return {
    id: "host.dsm_reboot_window",
    status: PASS,
    critical: false,
    detail: `${posture.tasks.length} scheduled task(s) read, ${fromTasks.length} reboot-capable, none enabled`
      + `${fromTasks.length ? ` (${fromTasks.map((t) => `${t.name}: ${t.state}`).join("; ")})` : ""}`
      + `${posture.pkgAuto ? `; package auto-update flags on: ${posture.pkgAuto.join(", ") || "none"}` : ""}`,
    remediation: "",
  };
}

/** Item 5, made permanent: the night is enumerated from the box, not from prose. */
export function nightRow(posture) {
  if (!posture.entries.length && !posture.tasks.length) {
    return {
      id: "host.night_tasks",
      status: UNKNOWN,
      critical: false,
      detail: `neither ${posture.crontabPath} nor DSM's Task Scheduler could be read, so the nightly band is unnamed`,
      remediation: "Run on the NAS: node scripts/host-posture.mjs",
    };
  }
  const live = posture.censusRows.filter((r) => r.active);
  const scheduled = live.filter((r) => !r.frequent);
  const night = scheduled.filter((r) => r.night === true);
  const destructive = night.filter((r) => r.destructive);
  const building = night.filter((r) => r.builds);
  const probes = live.filter((r) => r.frequent);
  const disabled = posture.censusRows.length - live.length;
  const writable = posture.writableRootJobs ?? [];
  const list = (rows, n = 6) => `${rows.slice(0, n).map((r) => `${r.name} @${r.label}`).join(", ")}${rows.length > n ? `, +${rows.length - n} more` : ""}`;
  const problems = [];
  if (building.length) problems.push(`${building.length} scheduled IMAGE BUILD(s) inside the band (${list(building, 3)}) — building on this box is a measured cause of a stalled daemon`);
  if (writable.length) problems.push(`${writable.length} root crontab job(s) run a world-writable script (${writable.map((w) => `${w.script} mode ${w.mode} at ${w.at}`).join(", ")})`);
  return {
    id: "host.night_tasks",
    status: problems.length ? FAIL : PASS,
    critical: false,
    detail: `${night.length} enabled job(s) fire in ${String(posture.nightFrom).padStart(2, "0")}:00–${String(posture.nightTo).padStart(2, "0")}:00: ${list(night) || "none"}`
      + `${probes.length ? `; ${probes.length} job(s) run all night as probes/repeaters (${list(probes, 3)})` : ""}`
      + `${destructive.length ? `; ${destructive.length} delete data in their own command line (${list(destructive, 3)})` : ""}`
      + `${disabled ? `; ${disabled} task(s) exist but are disabled and excluded from this count` : ""}`
      // A FAIL row that only states the count is a row an operator cannot act on:
      // the preflight table prints `detail`, so the reason has to live there.
      + `${problems.length ? `; PROBLEM: ${problems.join("; ")}` : ""}`,
    remediation: problems.length
      ? "Resolve before scheduling work into the night. Building on this box is a measured cause of a stalled daemon (2026-11-22, 2026-11-26), so move image builds off it; a world-writable script run by root is scheduled privilege escalation, so `chmod 755` it. A deletion inside a script rather than on the crontab line is invisible here, so read the retention jobs' files too."
      : "Nothing to fix: this row exists so a deploy window is chosen against the jobs that really fire. Note that a script's own deletions are not visible from its crontab line.",
  };
}

/** Crashes leave evidence at the volume root, and nobody had read it. */
export function coreRow(posture) {
  const cores = posture.cores;
  if (!cores) {
    return {
      id: "host.crash_cores",
      status: UNKNOWN,
      critical: false,
      detail: `${posture.reasons.volumeRoot}, so the crash inventory could not be taken`,
      remediation: "Run on the NAS: node scripts/host-posture.mjs (listing /volume1 is read-only; nothing under /volume1/@docker is touched)",
    };
  }
  if (!cores.count) {
    return { id: "host.crash_cores", status: PASS, critical: false, detail: `no *.core/.core.gz under ${cores.root}`, remediation: "" };
  }
  const fresh = cores.fresh.length;
  const listed = cores.byVictim.slice(0, 4).map(([v, n]) => `${v}×${n}`).join(", ");
  return {
    id: "host.crash_cores",
    status: fresh ? FAIL : PASS,
    critical: false,
    detail: `${cores.count} core dump(s) at ${cores.root}, ${gib(cores.bytes)} total, by victim ${listed}`
      + `${cores.newest ? `; newest ${cores.newest.victim} ${cores.newest.ageDays !== null ? `${cores.newest.ageDays.toFixed(1)} days ago` : "at an unknown time"}` : ""}`
      + `; ${fresh} written inside ${posture.knobs.coreMaxAgeDays} days`,
    remediation: fresh
      ? `A core dump is a process that died, not a log line. Read the newest one's name against the outage timeline before adding load to this box, then move the set off the volume root. They are root-owned 0600: deleting them is the operator's call, not this gate's.`
      : "",
  };
}

/** Item 6, as a measurement rather than a to-do. The cleanup itself stays a human
 *  decision because it needs a verified backup first. */
export function censusRow(posture) {
  const c = posture.census;
  if (!c.readable) {
    return {
      id: "host.data_root_census",
      status: UNKNOWN,
      critical: false,
      detail: "docker did not answer, so the data root cannot be counted",
      remediation: "Run on the NAS: node scripts/host-posture.mjs. Never `docker system df` here — that walk is a measured cause of a stalled daemon on this box.",
    };
  }
  const rollbackCount = c.rollbackTags ? c.rollbackTags.length : null;
  const over = [];
  if (c.dangling !== null && c.dangling > posture.knobs.danglingCeiling) over.push(`${c.dangling} dangling images (ceiling ${posture.knobs.danglingCeiling})`);
  if (rollbackCount !== null && rollbackCount > posture.knobs.rollbackCeiling) over.push(`${rollbackCount} rollback tags (ceiling ${posture.knobs.rollbackCeiling})`);
  if (c.exited !== null && c.exited > posture.knobs.exitedCeiling) over.push(`${c.exited} exited containers (ceiling ${posture.knobs.exitedCeiling})`);
  return {
    id: "host.data_root_census",
    status: over.length ? FAIL : PASS,
    critical: false,
    detail: `${c.images ?? "?"} images (${c.dangling ?? "?"} dangling), ${rollbackCount ?? "?"} rollback tag(s)`
      + `${c.rollbackTags?.length ? ` [${c.rollbackTags.slice(0, 3).join(", ")}${c.rollbackTags.length > 3 ? ", …" : ""}]` : ""}`
      + `, ${c.exited ?? "?"} exited of ${c.containers ?? "?"} containers, ${c.volumes ?? "?"} volumes`
      + (c.projects?.length ? `, ${c.projects.length} compose project(s)` : ""),
    remediation: over.length
      ? `Data root is past its own measured ceiling (${over.join("; ")}). Cleanup is scripts/nas-prune-dangling.sh: batched (default 4 images, 20 s apart, 300 s budget), it refuses an image a container still references instead of forcing it, and it never names a volume. It is still a decision for a person with a verified backup, not an unattended gate.`
      : "",
  };
}

export function postureRows(posture) {
  return [rebootRow(posture), nightRow(posture), coreRow(posture), censusRow(posture)];
}

/**
 * `/etc/synoinfo.conf` holds the package auto-update switches. Measured on this box:
 * `enable_pkg_autoupdate_all="yes"`, `pkg_autoupdate_all="yes"`,
 * `pkg_autoupdate_important="no"`. There is NO `auto_update=` key here for DSM
 * itself — that state lives in the Task Scheduler block, which is why guessing a
 * config key would have produced a check that always passed.
 */
export function pkgAutoupdate(ctx, file = "/etc/synoinfo.conf") {
  const text = ctx.readFile(file);
  if (text === null) return null;
  const on = [];
  for (const m of text.matchAll(/^(enable_pkg_autoupdate_all|pkg_autoupdate_all|pkg_autoupdate_important|show_autoupdatetype_notify)="([^"]*)"/gm)) {
    if (m[2] === "yes") on.push(`${m[1]}=yes`);
  }
  return on;
}

// ─── the standalone door ─────────────────────────────────────────────────────

export function render(posture) {
  const lines = [];
  lines.push(`CARE host posture — ${new Date(posture.now).toISOString()} (read-only)`);
  lines.push(`crontab: ${posture.reasons.crontab} · scheduler: ${posture.reasons.schedtask} · ${posture.reasons.volumeRoot} · docker: ${posture.reasons.docker}`);
  lines.push("");
  lines.push(`Reboot-capable DSM tasks`);
  for (const t of posture.tasks.filter(isRebootCapable)) {
    lines.push(`  ${(isActive(t) ? "ENABLED" : t.state).padEnd(8)} id=${String(t.id).padEnd(3)} ${t.name} · ${scheduleLabel(t)} · next ${t.nextTrigger || "?"} · ${safeCommand(t.command, 70)}`);
  }
  if (!posture.tasks.filter(isRebootCapable).length) lines.push("  none named (see the reason line above)");
  lines.push("");
  lines.push(`The night, ${String(posture.nightFrom).padStart(2, "0")}:00–${String(posture.nightTo).padStart(2, "0")}:00 (enabled jobs first; ${posture.censusRows.filter((r) => !r.active).length} disabled task(s) listed last)`);
  for (const r of posture.censusRows) {
    const flags = [r.reboot && "REBOOT", r.destructive && "deletes", r.builds && "BUILDS"].filter(Boolean).join(" ");
    const kind = !r.active ? "off" : r.frequent ? "probe" : r.night ? "night" : "day";
    const via = r.via === "schedtask" ? "scheduler only" : r.via === "crontab" ? "crontab only" : "crontab+scheduler";
    lines.push(`  ${kind.padEnd(5)} ${String(r.name).padEnd(32).slice(0, 32)} ${String(r.label).padEnd(28).slice(0, 28)} ${via.padEnd(19)} ${flags}`);
  }
  lines.push("");
  const c = posture.cores;
  lines.push("Crash dumps at the volume root");
  if (!c) lines.push(`  ${posture.reasons.volumeRoot}`);
  else if (!c.count) lines.push(`  none under ${c.root}`);
  else {
    lines.push(`  ${c.count} file(s), ${gib(c.bytes)}, newest ${c.newest.victim} (${c.newest.ageDays?.toFixed(1) ?? "?"} d) — ${c.fresh.length} inside ${posture.knobs.coreMaxAgeDays} d`);
    lines.push(`  by victim: ${c.byVictim.map(([v, n]) => `${v}×${n}`).join(", ")}`);
  }
  lines.push("");
  const d = posture.census;
  lines.push("Data root counters (no docker system df, no du, no find)");
  if (!d.readable) lines.push("  docker did not answer");
  else lines.push(`  images ${d.images ?? "?"} · dangling ${d.dangling ?? "?"} · rollback tags ${d.rollbackTags?.length ?? "?"} · exited containers ${d.exited ?? "?"}/${d.containers ?? "?"} · volumes ${d.volumes ?? "?"} · projects ${d.projects?.length ?? "?"}`);
  lines.push("");
  for (const row of postureRows(posture)) lines.push(`  ${row.status.padEnd(7)} ${row.id.padEnd(26)} ${row.detail}`);
  return lines.join("\n");
}

export function parseArgs(argv = []) {
  return {
    json: argv.includes("--json"),
    help: argv.includes("--help") || argv.includes("-h"),
  };
}

export function main(argv = process.argv.slice(2), options = {}) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write("node scripts/host-posture.mjs [--json]\n\nRead-only DSM posture: reboot-capable scheduled tasks, the nightly job census, the volume-root core inventory, and the data root's counters.\nExit 0 clean · 1 something FAILs · 2 nothing readable (UNKNOWN, never a pass).\n\n");
    return 0;
  }
  const ctx = options.ctx ?? (options.makeCtx ? options.makeCtx() : null);
  const posture = options.posture ?? collect(ctx ?? defaultContext(), options);
  const rows = postureRows(posture);
  if (!posture.available) {
    if (args.json) process.stdout.write(JSON.stringify({ posture: summarise(posture), rows }, null, 2) + "\n");
    else process.stdout.write(render(posture) + "\n\nNOTHING READ — this host is not the NAS. No claim about the box is made.\n");
    return 2;
  }
  if (args.json) process.stdout.write(JSON.stringify({ posture: summarise(posture), rows }, null, 2) + "\n");
  else process.stdout.write(render(posture) + "\n");
  return rows.some((r) => r.status === FAIL) ? 1 : 0;
}

/** What `--json` prints: the census without the raw task text. */
function summarise(posture) {
  return {
    now: new Date(posture.now).toISOString(),
    available: posture.available,
    reasons: posture.reasons,
    tasks: posture.tasks.map((t) => ({ id: t.id, name: t.name, state: t.state, schedule: scheduleLabel(t), nextTrigger: t.nextTrigger, reboot: isRebootCapable(t), destructive: isDestructive(t), builds: buildsImages(t), command: safeCommand(t.command) })),
    night: posture.censusRows.map((r) => ({ name: safeCommand(r.name), label: r.label, via: r.via, night: r.night, frequent: r.frequent, reboot: r.reboot, destructive: r.destructive, builds: r.builds })),
    cores: posture.cores ? { count: posture.cores.count, bytes: posture.cores.bytes, newest: posture.cores.newest?.name ?? null, newestAgeDays: posture.cores.newest?.ageDays ?? null, fresh: posture.cores.fresh.length, byVictim: posture.cores.byVictim } : null,
    census: posture.census,
    knobs: posture.knobs,
  };
}

/** A context over the real machine. ops-preflight passes its own, so a test's
 *  fake file/exec layer drives this module too. */
function defaultContext() {
  return {
    env: process.env,
    now: () => Date.now(),
    readFile: (p) => (existsSync(p) ? readFileSync(p, "utf8") : null),
    listDir: (p) => { try { return existsSync(p) ? readdirSync(p) : null; } catch { return null; } },
    stat: (p) => { try { return statSync(p); } catch { return null; } },
    exec: (cmd, args, opts = {}) => {
      const r = spawnSync(cmd, args, { encoding: "utf8", timeout: opts.timeout ?? 15_000 });
      return { code: r.status, stdout: r.stdout || "", stderr: r.stderr || "", missing: r.error !== undefined };
    },
  };
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) process.exitCode = main();
