/**
 * operationsChecks.ts — the concrete deployment smoke-test checks (categories
 * A–H of the operations spec) on top of the pure runner in operationsHealth.ts.
 *
 * Every capability a check needs (DB query, HTTP probe, env, resolved
 * Orthanc/OHIF config, version) is INJECTED via OpsCtx, so this module never
 * imports @workspace/db and stays unit-testable with fakes. The admin route and
 * the `smoke:production` CLI each build a real OpsCtx and call
 * buildOperationsReport().
 */

import {
  runAllChecks, aggregateOverall, summarize,
  type OpsCheck, type OpsCheckDef, type OpsHealthReport, type OpsVersionInfo, type OpsRunTrigger,
} from "./operationsHealth";
import { classifyRestoreVerifyDashboardStatus } from "./restoreVerifyStatus";
import {
  RESTORE_VERIFY_SCHEDULE_DEFAULT,
  normalizeRestoreVerifySchedule,
  restoreVerifyStaleHours,
} from "./restoreVerifySchedulePure";
import { DEFAULT_ANNOUNCE_GRACE_MINUTES, summarizeDeskBillWitnesses } from "./deskBillAnnouncements";

export interface ProbeResult {
  /** true when a response arrived with status < 500 (reachable, not erroring). */
  ok: boolean;
  /** HTTP status, or null on a network-level error / timeout. */
  status: number | null;
  ms: number;
  json?: unknown;
  error?: string;
}

export interface OpsThresholds {
  /** "no DICOM in N minutes" only WARNs, and only if a study was ever received. */
  dicomStaleMinutes: number;
  syncStaleMinutes: number;
  backupMaxAgeHours: number;
  pendingStudiesWarn: number;
  syncWorkerStaleMinutes: number;
  diskWarnFreePercent: number;
  /** How far back the Orthanc→ERP delivery comparison looks at StudyDate. */
  syncDivergenceWindowHours: number;
  /**
   * The recovery guard is a cron entry, so its tick record going quiet means the
   * entry is gone. 15 min = three missed ticks at the armed 5-minute interval —
   * loose enough to survive one slow tick, tight enough to be red before the
   * next overnight incident rather than after it.
   */
  guardStaleMinutes: number;
  /**
   * Consecutive lock-blocked ticks that stop being "a deploy is running" and
   * start being "the lock is stale and has quietly disabled the guard". Mirrors
   * LOCK_STUCK_AFTER in recover-guard.sh (default 20 = 100 min at a 5-minute
   * interval); if that default changes, this must change with it.
   *
   * It used to be 6 = 30 min, which made this tile red for the last hour of any
   * real deploy: deploy.sh holds the lock across the whole build, and the builds
   * measured on 2026-11-29 ran 70 min and 55+ min. A light that is guaranteed
   * red during the operation it is reporting on gets dismissed, and then it
   * misses the stale lock it exists to catch.
   */
  guardLockStuckTicks: number;
  /**
   * The daemon probe is a crontab line too, so the same silence that means the
   * guard's entry was deleted means this one's was. 15 min = three missed ticks
   * at the armed 5-minute interval, matching guardStaleMinutes: the two lights
   * must go red on the same morning for the same reason, not one behind the
   * other.
   */
  daemonStaleMinutes: number;
  /**
   * How long the bystander freshness gate may go without writing a record.
   * Unlike the two lights above it, this one is NOT a 5-minute crontab: it is a
   * container loop that re-checks every FRESHNESS_INTERVAL_MINUTES (compose
   * default 30, measured 2026-11-23), so 90 min is the same "three missed ticks"
   * that makes guardStaleMinutes and daemonStaleMinutes 15. If that interval is
   * ever changed in compose, this must change with it — the same coupling
   * guardLockStuckTicks has to recover-guard.sh's LOCK_STUCK_AFTER.
   */
  backupFreshnessStaleMinutes: number;
  /**
   * How long a recorded daemon incident stays on the page. Every incident on
   * record landed after clinic close — 21:03, 21:37, 02:21, 00:04, 01:42 IST —
   * so the person who has to act on it arrives 6-11 hours later. 24 h covers
   * "something bad last night" on any morning and then retires itself, instead
   * of amber for a fortnight until someone switches it off.
   */
  daemonIncidentNoticeHours: number;
  /**
   * How far past an announcement the desk is still allowed to be "in flight"
   * before the unmatched bill counts as outstanding. One literal source with the
   * API route that answers the same question (lib/deskBillAnnouncements.ts), so
   * the page's number and this light's cannot disagree.
   */
  deskBillGraceMinutes: number;
  /**
   * How long a bill may sit announced-but-undelivered before the light goes red
   * instead of amber. The replay is automatic and takes seconds, so anything
   * still open at 4 h survived a whole clinic morning without reaching the
   * ledger — that is money in a drawer with no record, which is what this light
   * exists to make impossible.
   */
  deskBillFailAfterMinutes: number;
  /**
   * Shortest remaining life, in days, that still counts as healthy for a LAN
   * certificate. 21 d = three of the weekly cycles this box runs, so the light
   * goes red while the fix is still "look at the Cloudflare token" rather than
   * "the bill desk is showing a certificate error at 08:30".
   *
   * Mirrors CERT_WARN_DAYS_LEFT in recover-guard.sh, which is the number that
   * decides the guard's own log line; move them together or the tile and the
   * cron log disagree about the same certificate.
   */
  certWarnDaysLeft: number;
  /**
   * How old the renewal job's record may be before its reassuring number stops
   * meaning anything. The job is weekly (DSM Task Scheduler id=3, Sun 04:30 IST,
   * measured 2026-11-29), so 240 h is that cycle plus three days for a missed
   * Sunday — past that the record is a claim about last month and the schedule
   * has to be treated as gone until proved otherwise.
   */
  certRenewStaleHours: number;
}

export const DEFAULT_THRESHOLDS: OpsThresholds = {
  dicomStaleMinutes: 180,
  syncStaleMinutes: 60,
  backupMaxAgeHours: 48,
  pendingStudiesWarn: 25,
  syncWorkerStaleMinutes: 30,
  diskWarnFreePercent: 10,
  syncDivergenceWindowHours: 48,
  guardStaleMinutes: 15,
  guardLockStuckTicks: 20,
  daemonStaleMinutes: 15,
  backupFreshnessStaleMinutes: 90,
  daemonIncidentNoticeHours: 24,
  deskBillGraceMinutes: DEFAULT_ANNOUNCE_GRACE_MINUTES,
  deskBillFailAfterMinutes: 240,
  certWarnDaysLeft: 21,
  certRenewStaleHours: 240,
};

/**
 * Cap on the Orthanc study window a single delivery comparison reads. The
 * details panel polls with a 4.5-second budget, so the window is bounded by
 * what one check can carry rather than by whatever page size the server
 * happens to allow.
 */
const SYNC_DIVERGENCE_LIMIT = 100;

/** One row set from a read-only query (array of plain objects). */
export type QueryFn = (text: string, params?: unknown[]) => Promise<Array<Record<string, unknown>>>;
export type ProbeFn = (url: string, opts?: { headers?: Record<string, string>; parseJson?: boolean; method?: string; timeoutMs?: number }) => Promise<ProbeResult>;

/** One tick record written by recover-guard.sh on the NAS. */
export interface OpsGuardState {
  /** Exit code of the guard's last COMPLETED tick ("0", "3", "5" …). */
  rc: string;
  /** Unix seconds at which that tick finished. */
  atSeconds: number;
  /** Consecutive ticks blocked by the deploy lock. */
  lockStreak: number;
}

/**
 * `rc <epoch-seconds> <streak>` — the three-field line recover-guard.sh writes
 * after every tick it attempts. Anything that is not exactly that shape returns
 * null, so a half-written or unexpected file can never be read as "armed": the
 * failure this check exists to catch is a confident green light over a guard
 * that stopped running.
 */
export function parseGuardState(text: string): OpsGuardState | null {
  const f = text.trim().split(/\s+/);
  if (f.length !== 3) return null;
  if (!/^\d+$/.test(f[0]) || !/^\d+$/.test(f[1]) || !/^\d+$/.test(f[2])) return null;
  const at = Number(f[1]);
  if (at <= 0) return null;
  return { rc: f[0], atSeconds: at, lockStreak: Number(f[2]) };
}

/** One sample written by docker-daemon-probe.sh on the NAS. */
export interface OpsDaemonEvent {
  /** When the incident happened (restart instant, or window open/close). Null = never. */
  atSeconds: number | null;
  /**
   * `boot` = the NAS itself came up, `daemon` = dockerd restarted, `stall` = it
   * stopped answering without becoming a new process. `none` = the probe has
   * recorded nothing yet.
   */
  kind: "boot" | "daemon" | "stall" | "none";
  /** True while the daemon is still not answering. */
  open: boolean;
  /** Measured unavailability; null when the probe never saw the daemon refuse. */
  darkSeconds: number | null;
  /**
   * ERP containers whose start stamp changed across the incident, out of how
   * many could be compared on both sides. Null = the probe could not compare,
   * which is NOT the same as 0/4: a stamp comparison needs a readable sample
   * before and after, and dark ticks may not have one.
   */
  stamps: { changed: number; compared: number } | null;
  liveRestore: "on" | "off" | "unknown";
  serverVersion: string | null;
}

export interface OpsDaemonState {
  /** Unix seconds of this sample. */
  atSeconds: number;
  /** `down` is only ever a PROVED refusal; `unknown` means the probe could not tell. */
  ping: "ok" | "down" | "unknown";
  pingRc: number | null;
  pingMs: number | null;
  /** Start instant of the daemon running now; null = not determinable. */
  daemonStart: number | null;
  hostBoot: number | null;
  /** Start of the current window of non-answer; null when the daemon answers. */
  downSince: number | null;
  liveRestore: "on" | "off" | "unknown";
  serverVersion: string | null;
  /** ERP containers the daemon reported running / readable; null on an unreadable tick. */
  containersRunning: number | null;
  containersSeen: number | null;
  /** Newest incident, carried forward by the probe so a 01:42 restart is readable at 08:30. */
  event: OpsDaemonEvent;
}

/**
 * The `key=value` lines docker-daemon-probe.sh renames into place. Two fields
 * must be present and well-formed for this to return anything at all: `at` and
 * `ping`. Everything else is optional, because a probe that could not read the
 * engine version still knows whether the daemon answered, and the light's job is
 * to report the daemon — not to grade its own instrumentation.
 *
 * The strictness on those two is deliberate and mirrors parseGuardState: the
 * failure this check exists to prevent is a confident green over a host nobody
 * sampled, so a file missing `at` or carrying a `ping` this script never writes
 * (a truncated rename, a hand-edited file, a future format) is unparsable and
 * surfaces as UNKNOWN, never as PASS.
 */
export function parseDaemonState(text: string): OpsDaemonState | null {
  const fields = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq > 0) fields.set(line.slice(0, eq), line.slice(eq + 1));
  }
  const intOf = (key: string): number | null => {
    const v = fields.get(key);
    return v !== undefined && /^\d+$/.test(v) ? Number(v) : null;
  };
  const wordOf = <T extends string>(key: string, allowed: readonly T[]): T | null => {
    const v = fields.get(key);
    return v !== undefined && (allowed as readonly string[]).includes(v) ? (v as T) : null;
  };
  /**
   * A free-text field the probe could not read. `unknown` is the script's own
   * word for that, so it is read as the ABSENCE of the fact: kept as a string it
   * would render as "engine unknown" in a sentence on the clinic's page, where it
   * reads as a version number rather than as a gap in the evidence.
   */
  const textOf = (key: string): string | null => {
    const v = (fields.get(key) || "").trim();
    return v === "" || v === "unknown" ? null : v;
  };

  const atSeconds = intOf("at");
  if (atSeconds === null || atSeconds <= 0) return null;
  const ping = wordOf("ping", ["ok", "down", "unknown"] as const);
  if (!ping) return null;

  // `ev_at=0` is the probe's own "never happened", not a 1970 incident.
  const evAt = intOf("ev_at");
  // Same convention for `down_since=0`: the daemon is answering, so there is no
  // window open. Reading that 0 as an instant would date an outage to 1970.
  const downSinceRaw = intOf("down_since");
  const stamps = /^(0|[1-9]\d*)\/(0|[1-9]\d*)$/.exec(fields.get("ev_stamps") || "");

  return {
    atSeconds,
    ping,
    pingRc: intOf("ping_rc"),
    pingMs: intOf("ping_ms"),
    daemonStart: intOf("daemon_start"),
    hostBoot: intOf("host_boot"),
    downSince: downSinceRaw !== null && downSinceRaw > 0 ? downSinceRaw : null,
    liveRestore: wordOf("live_restore", ["on", "off", "unknown"] as const) || "unknown",
    serverVersion: textOf("server_version"),
    containersRunning: intOf("containers_running"),
    containersSeen: intOf("containers_seen"),
    event: {
      atSeconds: evAt && evAt > 0 ? evAt : null,
      kind: wordOf("ev_kind", ["boot", "daemon", "stall", "none"] as const) || "none",
      open: intOf("ev_open") === 1,
      darkSeconds: intOf("ev_dark_s"),
      stamps: stamps ? { changed: Number(stamps[1]), compared: Number(stamps[2]) } : null,
      liveRestore: wordOf("ev_live_restore", ["on", "off", "unknown"] as const) || "unknown",
      serverVersion: textOf("ev_server_version"),
    },
  };
}

/**
 * One verdict per app in a backup-freshness record. `ageHours` is null when the
 * writer could not identify a dump file at all, which is NOT the same as 0 hours:
 * the file is missing, not new.
 */
export interface OpsDumpVerdict {
  verdict:
    | "fresh"
    | "stale"
    | "no-dump"
    | "no-hash"
    | "empty"
    | "unreadable";
  ageHours: number | null;
}

export interface OpsBackupFreshnessState {
  /** Unix seconds of this sample, stamped by the gate itself. */
  atSeconds: number;
  /** The gate's own exit code: 0 = every app passed, 1 = at least one breached. */
  rc: number;
  /** The limit the gate applied, so the page can quote the number that was in force. */
  limitHours: number;
  /** Keyed by app name as the gate wrote it — not a hardcoded list. */
  apps: Record<string, OpsDumpVerdict>;
}

/**
 * The `key=value` record the bystander freshness gate renames into the deploy-log
 * directory every time it runs. That container holds no credentials and mounts the
 * dump tree read-only, and CARE's own side of this mount is read-only too, so the
 * ERP can read the verdict that decides whether its backups left the box but
 * cannot write it.
 *
 * The app names are read FROM the file rather than hardcoded, because the gate's
 * own list is configuration (`FRESHNESS_APPS`); a record that adds a third app must
 * not silently stop being read here. `at`, `rc` and `limit_hours` are required and
 * strictly shaped, for the reason parseDaemonState gives: the failure this light
 * exists to prevent is a confident green over dumps nobody actually checked, so a
 * truncated or hand-edited file is unparsable and surfaces as UNKNOWN, not PASS.
 */
export function parseBackupFreshnessState(text: string): OpsBackupFreshnessState | null {
  const fields = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq > 0) fields.set(line.slice(0, eq), line.slice(eq + 1));
  }

  const at = fields.get("at");
  if (at === undefined || !/^\d+$/.test(at) || Number(at) <= 0) return null;
  const rc = fields.get("rc");
  if (rc === undefined || !/^[01]$/.test(rc)) return null;
  const limit = fields.get("limit_hours");
  if (limit === undefined || !/^\d+$/.test(limit)) return null;

  const VERDICTS = ["fresh", "stale", "no-dump", "no-hash", "empty", "unreadable"] as const;
  const isWord = (v: string): v is OpsDumpVerdict["verdict"] =>
    (VERDICTS as readonly string[]).includes(v);

  const apps: Record<string, OpsDumpVerdict> = {};
  for (const [key, value] of fields) {
    // `<app>_age_hours` is the second half of a verdict, not a verdict of its own,
    // and at/rc/limit_hours are the record's own metadata.
    if (key === "at" || key === "rc" || key === "limit_hours" || key.endsWith("_age_hours")) continue;
    if (!isWord(value)) return null;
    const rawAge = fields.get(`${key}_age_hours`);
    const age = rawAge !== undefined && /^\d+$/.test(rawAge) ? Number(rawAge) : null;
    apps[key] = { verdict: value, ageHours: age };
  }
  if (Object.keys(apps).length === 0) return null;

  return { atSeconds: Number(at), rc: Number(rc), limitHours: Number(limit), apps };
}

/** The verdicts recover-guard.sh's cert leg is allowed to write. */
export type OpsCertStatus =
  | "ok"
  | "low-days"
  | "bad-verdict"
  | "no-verdicts"
  | "no-record"
  | "stale-record"
  | "unknown-time";

/** One certificate row in that record. */
export interface OpsCertName {
  /** The renewal job's own installed-vs-served comparison for this name. */
  verdict: "OK" | "FAIL";
  /**
   * Days left as the job measured them. Null is its `unknown`, which it writes
   * when its own TLS handshake returned no certificate at all — the absence of
   * the fact, never a zero.
   */
  daysLeft: number | null;
}

export interface OpsCertFreshnessState {
  /** When the guard leg wrote this record. */
  atSeconds: number;
  /** The leg's own one-word summary, kept for cross-checking the rows below. */
  status: OpsCertStatus;
  renewAtSeconds: number | null;
  /** `record` = the timestamp inside the file, `mtime` = the filesystem's claim. */
  renewAtSource: "record" | "mtime" | "unknown";
  /** Hours between the renewal cycle and this record. Null = not establishable. */
  renewAgeHours: number | null;
  /** Keyed by the FQDN the renewal job scored, not by a list written here. */
  names: Record<string, OpsCertName>;
  namesCount: number;
  badCount: number;
}

/**
 * The `key=value` record recover-guard.sh renames into the deploy-log directory
 * every tick, derived from the renewal job's own verdict file.
 *
 * Strict in the same way as parseGuardState and parseDaemonState, on three
 * things: `at`, `status`, and the `names`/`bad` tallies agreeing with the rows
 * they summarise. A file that carries a status word this script never writes, or
 * that claims three names while naming two, is not this record — and a light that
 * guessed in that case would be reporting the instrument rather than the clinic.
 *
 * The names are read from the file rather than matched against a fixed list, so
 * adding a fourth hostname to the renewal job needs no change here; the price is
 * that a name silently REMOVED from that job cannot be caught by this file alone.
 * The PASS message therefore lists what it saw, so the omission stays visible.
 */
export function parseCertFreshnessState(text: string): OpsCertFreshnessState | null {
  const fields = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq > 0) fields.set(line.slice(0, eq), line.slice(eq + 1));
  }

  const at = fields.get("at");
  if (at === undefined || !/^\d+$/.test(at) || Number(at) <= 0) return null;
  const STATUS_WORDS = ["ok", "low-days", "bad-verdict", "no-verdicts", "no-record", "stale-record", "unknown-time"] as const;
  const status = fields.get("status");
  if (status === undefined || !(STATUS_WORDS as readonly string[]).includes(status)) return null;

  const src = fields.get("renew_at_src");
  if (src !== undefined && src !== "record" && src !== "mtime" && src !== "unknown") return null;
  const renewAtRaw = fields.get("renew_at");
  // Same convention as the daemon probe's `ev_at=0`: zero is the leg's own word
  // for "no timestamp", and reading it as an instant would date a renewal to 1970.
  const renewAtSeconds = renewAtRaw && /^\d+$/.test(renewAtRaw) && Number(renewAtRaw) > 0 ? Number(renewAtRaw) : null;
  const ageRaw = fields.get("renew_age_h");
  const renewAgeHours = ageRaw && /^\d+$/.test(ageRaw) ? Number(ageRaw) : null;

  const names: Record<string, OpsCertName> = {};
  for (const [key, value] of fields) {
    if (!key.endsWith("_verdict")) continue;
    if (value !== "OK" && value !== "FAIL") return null;
    const host = key.slice(0, -"_verdict".length);
    if (!host) return null;
    const daysRaw = fields.get(`${host}_days_left`);
    const daysLeft = daysRaw !== undefined && /^-?\d+$/.test(daysRaw) ? Number(daysRaw) : null;
    names[host] = { verdict: value, daysLeft };
  }

  // The tally fields must agree with the rows, or the record was assembled by
  // something other than this leg.
  const namesCount = Number(fields.get("names") ?? "-1");
  const badCount = Number(fields.get("bad") ?? "-1");
  const computedBad = Object.values(names).filter((n) => n.verdict === "FAIL" || n.daysLeft === null).length;
  if (!Number.isInteger(namesCount) || namesCount !== Object.keys(names).length) return null;
  if (!Number.isInteger(badCount) || badCount !== computedBad) return null;

  return {
    atSeconds: Number(at),
    status: status as OpsCertStatus,
    renewAtSeconds,
    renewAtSource: (src ?? "unknown") as OpsCertFreshnessState["renewAtSource"],
    renewAgeHours,
    names,
    namesCount,
    badCount,
  };
}

/**
 * What recover-guard.sh's pin leg found when it compared
 * docker-compose.override.yml against the containers compose actually built.
 *
 * The failure this describes is invisible from every other angle on the box: the
 * file is committed, `docker ps` is green, and the ERP answers, because a
 * container that never received its `extra_hosts` simply falls back to Docker's
 * embedded DNS and keeps working — right up to the tick dockerd wedges, which is
 * the exact event the file exists to survive. So the light reads the container
 * config, not the file and not the HTTP surface.
 */
export interface OpsStaticPinsState {
  /** When the guard leg wrote this record. */
  atSeconds: number;
  /** The leg's own one-word summary, kept for cross-checking the counts below. */
  status: OpsPinStatus;
  /** The override file the expectations were read out of. */
  file: string;
  project: string;
  /** Containers the project has, running or not — the denominator of coverage. */
  containers: number;
  /** Declared pins whose service has a RUNNING container, i.e. the graded set. */
  rows: number;
  /** Declared pins for services with no container at all (the one-shot helpers). */
  skipped: number;
  /**
   * Declared pins for a service whose container exists but is not running. Measured
   * on the NAS: the two patch helpers sit "Exited (0) 10 days ago" with empty
   * ExtraHosts forever, so grading them would keep the tile red on a healthy box.
   * Not zero-risk either — `docker start` brings such a container back unpinned —
   * which is why the names are carried rather than dropped.
   */
  stale: number;
  missing: number;
  wrong: number;
  /** `service/TYPE/name` for each absent pin, in the file's own order. */
  missingRows: string[];
  wrongRows: string[];
  staleRows: string[];
}

const PIN_STATUS_WORDS = [
  "ok",
  "unpinned",
  "wrong-address",
  "no-file",
  "no-expectations",
  "no-running-pins",
  "docker-unavailable",
  "no-tally",
] as const;
export type OpsPinStatus = (typeof PIN_STATUS_WORDS)[number];

function pinList(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  const t = raw.trim();
  return t === "" ? [] : t.split(",").filter(Boolean);
}

/**
 * Strict in the same way as parseCertFreshnessState, and for the same reason: a
 * record this script cannot recognise must produce UNKNOWN, not a guess. Three
 * cross-checks carry the weight — `at` must be a real instant, `status` must be a
 * word the leg writes, and every count must match the list beside it. The last one
 * is what catches the drift that matters: if the shell starts emitting `missing=5`
 * with three names in `missing_rows`, a light that trusted the number would hide
 * two dropped pins behind a red that still names them.
 */
export function parseStaticPinsState(text: string): OpsStaticPinsState | null {
  const fields = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq > 0) fields.set(line.slice(0, eq), line.slice(eq + 1));
  }

  const at = fields.get("at");
  if (at === undefined || !/^\d+$/.test(at) || Number(at) <= 0) return null;
  const status = fields.get("status");
  if (status === undefined || !(PIN_STATUS_WORDS as readonly string[]).includes(status as OpsPinStatus)) {
    return null;
  }

  const whole = (key: string): number | null => {
    const raw = fields.get(key);
    return raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : null;
  };
  const containers = whole("containers");
  const rows = whole("rows");
  const skipped = whole("skipped");
  const missing = whole("missing");
  const wrong = whole("wrong");
  if (containers === null || rows === null || skipped === null || missing === null || wrong === null) {
    return null;
  }

  const missingRows = pinList(fields.get("missing_rows"));
  const wrongRows = pinList(fields.get("wrong_rows"));
  if (missingRows.length !== missing || wrongRows.length !== wrong) return null;

  // `stale` is the one field allowed to be absent, and only because the leg ships by
  // cron symlink while this parser ships by container rebuild: a box running last
  // week's leg has no stopped-helper number to give, and inventing UNKNOWN for that
  // would be a third light colour caused by a deploy order rather than a fault. When
  // the field IS there it must be a count that matches its own list, like the others.
  const staleRaw = fields.get("stale");
  const stale = staleRaw === undefined ? 0 : whole("stale");
  if (stale === null) return null;
  const staleRows = pinList(fields.get("stale_rows"));
  if (staleRows.length !== stale) return null;

  return {
    atSeconds: Number(at),
    status: status as OpsPinStatus,
    file: fields.get("file") ?? "",
    project: fields.get("project") ?? "",
    containers,
    rows,
    skipped,
    stale,
    missing,
    wrong,
    missingRows,
    wrongRows,
    staleRows,
  };
}

export interface OpsCtx {
  now: Date;
  mode: "server" | "cli";
  /** Base URL of the running API for CLI self-probes (null in server mode). */
  baseUrl: string | null;
  query: QueryFn;
  probe: ProbeFn;
  env: (key: string) => string | undefined;
  version: OpsVersionInfo;
  /** Live pool stats, server mode only. */
  poolStats: (() => { total: number; idle: number; waiting: number } | null) | null;
  orthanc: { baseUrl: string | null; headers: Record<string, string>; configured: boolean };
  /** On-prem Ollama LLM endpoint + the configured/default reporting model. */
  ollama: { baseUrl: string | null; model: string; configured: boolean };
  /**
   * Vendor-neutral local OpenAI-compatible server (Settings → AI Providers).
   * Checked with GET <endpoint>/models — it is NOT an Ollama server and must
   * never be probed with /api/tags. `configured` is false when no endpoint is
   * saved, which is the normal state while every route points at Ollama.
   */
  localOpenAi: {
    baseUrl: string | null;
    model: string | null;
    configured: boolean;
    enabled: boolean;
  };
  ohifUrl: string | null;
  publicBaseUrl: string | null;
  displayToken: string | null;
  n8nUrl: string | null;
  paymentGatewayConfigured: boolean | null; // null = couldn't determine
  storageDir: string | null;
  diskFree: (() => { freeBytes: number; totalBytes: number } | null) | null;
  /**
   * Reads the host-side recovery guard's own tick record, or null when that file
   * is missing or unreadable. A null CONTEXT FIELD (not a null result) means this
   * host has no guard directory at all — local dev, CI — which is SKIPPED, not a
   * false alarm about the clinic being unprotected.
   */
  guardState: (() => OpsGuardState | null) | null;
  /**
   * Reads the host-side Docker daemon probe's sample, or null when this host has
   * no mounted probe directory at all (local dev, CI) — which is SKIPPED, not a
   * false alarm about the clinic's daemon. Null is a *shape* statement; the
   * reader inside returns null for a file that is there but unreadable, and that
   * distinction is what makes the light say "not installed here" rather than
   * "cannot tell" on a developer's laptop.
   */
  daemonState: (() => OpsDaemonState | null) | null;
  /**
   * Reads the bystander freshness gate's own record, or null when this host has no
   * mounted deploy-log directory at all (local dev, CI) — which is SKIPPED, not an
   * alarm about the clinic's backups. Unlike the two lights above this one is
   * written by a container, not a crontab line, so its silence means a stopped
   * container rather than a deleted schedule; the check's wording says which.
   */
  backupFreshness: (() => OpsBackupFreshnessState | null) | null;
  /**
   * Reads the recovery guard's certificate-freshness record, or null when this
   * host has no mounted deploy-log directory at all (local dev, CI) — SKIPPED,
   * not an alarm. This one is the only light on the page about the LAN HTTPS path
   * the desks are pinned to, and that path has no fallback: a pinned PC with an
   * expired certificate gets a hard TLS error rather than quietly reaching the
   * tunnel, so an unreadable record here cannot be treated as a non-event.
   */
  certFreshness: (() => OpsCertFreshnessState | null) | null;
  /**
   * The guard's read-only pin leg, which diffs docker-compose.override.yml against
   * the container config every tick. Null on a host with no deploy-log mount, which
   * is any box that never runs the CARE stack.
   *
   * This is the only light about how the containers were BUILT, as opposed to what
   * they answer. Every other probe on the page returns 200 across a stack that lost
   * its static addressing, because the fallback to embedded DNS works — until the
   * daemon that serves that DNS wedges, which is the fault the pins exist to survive.
   */
  staticPins: (() => OpsStaticPinsState | null) | null;
  thresholds: OpsThresholds;
}

// ── small helpers ────────────────────────────────────────────────────────────
async function countRows(ctx: OpsCtx, table: string): Promise<number> {
  // `table` is always a fixed string literal from CHECK defs — never user input.
  const rows = await ctx.query(`SELECT count(*)::int AS c FROM ${table}`);
  return Number(rows[0]?.c ?? 0);
}

function minutesSince(now: Date, iso: string | null): number | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.round((now.getTime() - t) / 60000));
}

function humanAge(mins: number): string {
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

/**
 * Seconds, the way a daemon outage is actually talked about: "34 m 49 s" is the
 * measured reload time on this box and the number that decides whether anyone
 * could have done anything about it.
 */
function humanDuration(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} m ${seconds % 60} s`;
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return m ? `${h} h ${m} m` : `${h} h`;
}

/** One value out of a DICOMweb (QIDO-RS) JSON attribute; "" when absent or bulk-referenced. */
function dicomWebValue(entry: unknown, tag: string): string {
  if (typeof entry !== "object" || entry === null) return "";
  const v = (entry as Record<string, { Value?: unknown[] }>)[tag]?.Value?.[0];
  return typeof v === "string" || typeof v === "number" ? String(v) : "";
}

/** DICOM DA as written by a modality: YYYYMMDD, no zone. */
function dicomDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

/**
 * Whether an Orthanc study is overdue for the ERP, from its DICOM StudyDate
 * (0008,0020) + StudyTime (0008,0030) — the only timestamps the native study
 * list carries.
 *
 * Both are read as wall-clock in the same local zone the ERP's own clock uses:
 * the scanner writes no offset, so pairing it against a local-time ctx.now is
 * the only interpretation that does not invent a phantom hours-skew.
 *
 * This is what keeps the delivery check from crying wolf. A study scanned
 * seconds ago is legitimately absent from radiology_worklist — Orthanc marks a
 * study stable, then care-erp-sync walks /changes on its next 60-second poll.
 * Calling that a fault would flash red during every examination, so anything
 * still inside the polling grace is simply not compared.
 */
function studyDueForErp(studyDate: string, studyTime: string, now: Date, graceMinutes: number): boolean {
  const day = new Date(
    Number(studyDate.slice(0, 4)),
    Number(studyDate.slice(4, 6)) - 1,
    Number(studyDate.slice(6, 8)),
  );
  const m = /^(\d{2})(\d{2})/.exec(studyTime);
  if (m) {
    day.setHours(Number(m[1]), Number(m[2]), 0, 0);
    return day.getTime() < now.getTime() - graceMinutes * 60000;
  }
  // Day precision only: anything dated today could still be in flight.
  return day.getTime() < new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

const CRITICAL_TABLES = [
  "users", "portal_sessions", "patients", "bills",
  "radiology_worklist", "radiology_report_drafts", "patient_reports",
];

// ── the checks ───────────────────────────────────────────────────────────────
export const CHECK_DEFS: Array<OpsCheckDef<OpsCtx>> = [
  // ── A. APPLICATION ─────────────────────────────────────────────────────────
  {
    id: "app.responding", name: "API Health", category: "application", required: true,
    run: async (ctx) => {
      if (ctx.mode === "server") {
        return { status: "PASS", message: `API process responding (uptime ${Math.round(ctx.version.uptimeSeconds ?? 0)}s)` };
      }
      if (!ctx.baseUrl) return { status: "UNKNOWN", message: "no --base-url provided for the API liveness probe" };
      const r = await ctx.probe(`${ctx.baseUrl}/health`, { parseJson: true });
      if (!r.ok) {
        return {
          status: "FAIL",
          message: r.status == null ? `API unreachable at ${ctx.baseUrl}/health` : `API /health returned ${r.status}`,
          recommendedAction: "Check the care-api container is running and healthy in Container Manager.",
        };
      }
      const j = (r.json ?? {}) as { version?: string; commit?: string; build?: string };
      return { status: "PASS", message: `API responding (${r.ms}ms)`, metadata: { version: j.version, commit: j.commit, build: j.build } };
    },
  },
  {
    id: "app.version", name: "Version / Git commit", category: "application", required: false,
    run: async (ctx) => {
      const v = ctx.version;
      const commitKnown = v.commit && v.commit !== "unknown";
      return {
        status: commitKnown ? "PASS" : "WARNING",
        message: `v${v.version} build ${v.build}${v.releaseName ? ` "${v.releaseName}"` : ""} · commit ${v.commit}${v.buildTime ? ` · built ${v.buildTime}` : ""}`,
        metadata: { version: v.version, build: v.build, releaseName: v.releaseName, commit: v.commit, branch: v.branch, buildTime: v.buildTime },
        recommendedAction: commitKnown ? undefined : "Set GIT_COMMIT / BUILD_DATE at image build time so deployments are traceable.",
      };
    },
  },
  {
    id: "app.production_mode", name: "Production mode", category: "application", required: false,
    run: async (ctx) => {
      const env = ctx.version.nodeEnv;
      return env === "production"
        ? { status: "PASS", message: "NODE_ENV=production" }
        : { status: "WARNING", message: `NODE_ENV=${env || "(unset)"} — not running in production mode`, metadata: { nodeEnv: env } };
    },
  },
  {
    id: "app.config", name: "Required configuration", category: "application", required: true,
    run: async (ctx) => {
      // Presence only — values are NEVER read into the message/metadata.
      const required = ["DATABASE_URL", "JWT_SECRET", "SESSION_SECRET"];
      const missing = required.filter((k) => !ctx.env(k));
      return missing.length === 0
        ? { status: "PASS", message: `all ${required.length} required config values present`, metadata: { present: required } }
        : {
            status: "FAIL",
            message: `missing required config: ${missing.join(", ")}`,
            metadata: { missing },
            recommendedAction: "Set the missing environment variables in the Container Manager environment for care-api and redeploy.",
          };
    },
  },

  // ── B. DATABASE ────────────────────────────────────────────────────────────
  {
    id: "db.connect", name: "PostgreSQL connection", category: "database", required: true,
    run: async (ctx) => {
      const t0 = Date.now();
      await ctx.query("SELECT 1 AS ok");
      return { status: "PASS", message: `connection succeeded (${Date.now() - t0}ms)` };
    },
  },
  {
    id: "db.read", name: "Read-only query", category: "database", required: true,
    run: async (ctx) => {
      const rows = await ctx.query("SELECT count(*)::int AS c FROM users");
      return { status: "PASS", message: `read query succeeded (users rows: ${rows[0]?.c ?? 0})` };
    },
  },
  {
    id: "db.critical_tables", name: "Critical tables present", category: "database", required: true,
    run: async (ctx) => {
      const rows = await ctx.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name = ANY($1)",
        [CRITICAL_TABLES],
      );
      const found = new Set(rows.map((r) => String(r.table_name)));
      const missing = CRITICAL_TABLES.filter((t) => !found.has(t));
      return missing.length === 0
        ? { status: "PASS", message: `all ${CRITICAL_TABLES.length} critical tables exist` }
        : { status: "FAIL", message: `missing tables: ${missing.join(", ")}`, metadata: { missing }, recommendedAction: "Re-run the care-db-patch-v2 migration container." };
    },
  },
  {
    id: "db.schema_verify", name: "Schema verification state", category: "database", required: false,
    run: async (ctx) => {
      let rows: Array<Record<string, unknown>>;
      try {
        rows = await ctx.query("SELECT key, value FROM public.schema_deploy_state");
      } catch {
        return { status: "UNKNOWN", message: "schema_deploy_state not present (container migration pipeline not used in this environment)" };
      }
      const state: Record<string, string> = {};
      for (const r of rows) state[String(r.key)] = String(r.value);
      const patchOk = state["db_patch_ok"] === "true";
      const verify = state["schema_verify_status"];
      if (!patchOk) return { status: "FAIL", message: "db-patch-v2 did not complete (db_patch_ok≠true)", recommendedAction: "Inspect the care-db-patch-v2 container logs from the last deploy." };
      // "full_fail" is the legacy value; "failed" is the current one (see
      // classifySchemaStatus in scripts/db-schema-verify.cjs) — both accepted
      // so an already-persisted legacy value isn't misreported as UNKNOWN.
      if (verify === "failed" || verify === "full_fail") return { status: "WARNING", message: `schema_verify_status=${verify} — schema drift detected`, metadata: { verify } };
      if (verify === "sql_pass" || verify === "full_pass") return { status: "PASS", message: `db_patch_ok=true, schema_verify_status=${verify}` };
      if (verify === "pass_with_warnings") return { status: "WARNING", message: "db_patch_ok=true, schema_verify_status=pass_with_warnings — non-blocking schema drift, startup is safe", metadata: { verify } };
      return { status: "UNKNOWN", message: `db_patch_ok=true, schema_verify_status=${verify ?? "missing"}` };
    },
  },
  {
    id: "db.pool", name: "Connection pool", category: "database", required: false, optional: true,
    run: async (ctx) => {
      if (ctx.mode !== "server" || !ctx.poolStats) return { status: "SKIPPED", message: "pool stats only available in-process (server mode)" };
      const s = ctx.poolStats();
      if (!s) return { status: "UNKNOWN", message: "pool stats unavailable" };
      const status = s.waiting > 5 ? "WARNING" : "PASS";
      return { status, message: `pool total=${s.total} idle=${s.idle} waiting=${s.waiting}`, metadata: s };
    },
  },

  // ── C. AUTHENTICATION ──────────────────────────────────────────────────────
  {
    id: "auth.tables", name: "Auth service readiness", category: "authentication", required: true,
    run: async (ctx) => {
      const rows = await ctx.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name = ANY($1)",
        [["users", "portal_sessions"]],
      );
      const found = new Set(rows.map((r) => String(r.table_name)));
      const missing = ["users", "portal_sessions"].filter((t) => !found.has(t));
      return missing.length === 0
        ? { status: "PASS", message: "auth tables (users, portal_sessions) present and readable" }
        : { status: "FAIL", message: `auth tables missing: ${missing.join(", ")}` };
    },
  },
  {
    id: "auth.admin_guard", name: "Admin endpoint rejects anon", category: "authentication", required: true,
    run: async (ctx) => {
      // Probes the admin health endpoint with NO auth header (works from the
      // CLI and from the server itself over loopback) — expects a 401/403.
      if (!ctx.baseUrl) {
        return { status: "SKIPPED", message: "no base URL available to probe the admin guard" };
      }
      const r = await ctx.probe(`${ctx.baseUrl}/api/admin/operations/health`, { parseJson: false });
      if (r.status === 401 || r.status === 403) return { status: "PASS", message: `admin health endpoint correctly rejects anonymous access (${r.status})` };
      if (r.status === 200) return { status: "FAIL", message: "admin health endpoint returned 200 WITHOUT auth — it is not protected!", recommendedAction: "The admin operations endpoint must be behind requireStaffAuth + requireAdminRole." };
      if (r.status == null) return { status: "UNKNOWN", message: `could not reach ${ctx.baseUrl} to verify the admin guard` };
      return { status: "WARNING", message: `admin endpoint returned unexpected ${r.status} for an anonymous request` };
    },
  },

  // ── D. CORE ERP (read-only service probes) ─────────────────────────────────
  {
    id: "erp.patient_search", name: "Patient service", category: "core_erp", required: true,
    run: async (ctx) => ({ status: "PASS", message: `patient service callable (patients: ${await countRows(ctx, "patients")})` }),
  },
  {
    id: "erp.billing", name: "Billing service", category: "core_erp", required: true,
    run: async (ctx) => ({ status: "PASS", message: `billing service callable (bills: ${await countRows(ctx, "bills")})` }),
  },
  {
    id: "erp.worklist", name: "Radiology worklist", category: "core_erp", required: true,
    run: async (ctx) => ({ status: "PASS", message: `worklist service callable (entries: ${await countRows(ctx, "radiology_worklist")})` }),
  },
  {
    id: "erp.draft", name: "Report draft service", category: "core_erp", required: true,
    run: async (ctx) => ({ status: "PASS", message: `draft service callable (drafts: ${await countRows(ctx, "radiology_report_drafts")})` }),
  },
  {
    id: "erp.finalized", name: "Finalized report service", category: "core_erp", required: true,
    run: async (ctx) => ({ status: "PASS", message: `finalized-report service callable (reports: ${await countRows(ctx, "patient_reports")})` }),
  },

  // ── D2. DESK BILL WITNESS — printed at the counter, absent from the ledger ─
  // When POST /api/billing/save refuses (LAN drop, NAS reboot, a deploy's 5xx
  // window) the desk queues the bill in that browser's localStorage and prints a
  // PROVISIONAL receipt anyway. Until the announcement table existed the only
  // trace of a queue that never replayed was the paper in the patient's hand: no
  // order row, no bill row, so the bills register, Reconciliation and Books
  // Sanity all correctly reported nothing and an un-counted drawer showed
  // variance zero while the cash sat there. The desk now announces what it is
  // holding on every sync tick BEFORE it replays, and delivery is DERIVED by
  // joining client_ref to bills — so this reading means "printed, and the ledger
  // has never heard of it", which is precisely the blind spot.
  {
    id: "billing.unreplayed_desk_bills", name: "Desk bills not delivered", category: "core_erp", required: false,
    run: async (ctx) => {
      const s = await summarizeDeskBillWitnesses(ctx.query, {
        graceMinutes: ctx.thresholds.deskBillGraceMinutes,
      });
      if (!s.tablePresent) {
        return {
          status: "UNKNOWN",
          message: "desk_bill_announcements is not present, so nothing can be checked about bills the desk printed offline",
          recommendedAction: "Apply migrations/add_desk_bill_announcements.sql (the NAS runs the Docker migration+verify pipeline, not db:push).",
        };
      }
      const metadata = {
        announcedTotal: s.announcedTotal,
        outstandingCount: s.outstandingCount,
        outstandingAmount: Math.round(s.outstandingAmount * 100) / 100,
        oldestMinutes: s.oldestMinutes,
        graceMinutes: ctx.thresholds.deskBillGraceMinutes,
        // Which PC to walk to. Capped and hostname-only — no patient, no bill
        // lines; this whole table is ids and amounts.
        workstations: [...new Set(s.rows.map((r) => r.workstation).filter((w): w is string => !!w))].slice(0, 3),
      };

      if (s.outstandingCount === 0) {
        // Two different greens. "Nothing outstanding" over zero announcements
        // would also be true on a box where no desk has ever lost connection —
        // saying so is what keeps this light from looking like it works when it
        // has no data to work from.
        return {
          status: "PASS",
          message: s.announcedTotal === 0
            ? "no offline bill has ever been announced from a desk"
            : `every desk bill announced since this table was created (${s.announcedTotal}) has reached the ledger`,
          metadata,
        };
      }

      const oldest = s.oldestMinutes ?? 0;
      const where = metadata.workstations.length ? ` on ${metadata.workstations.join(", ")}` : "";
      const summary = `${s.outstandingCount} bill${s.outstandingCount === 1 ? "" : "s"} printed at the desk but never delivered${where} (₹${s.outstandingAmount.toFixed(2)}), oldest ${humanAge(oldest)}`;
      if (oldest >= ctx.thresholds.deskBillFailAfterMinutes) {
        return {
          status: "FAIL",
          message: `${summary} — past ${Math.round(ctx.thresholds.deskBillFailAfterMinutes / 60)} h, so the automatic replay is not going to fix this one`,
          recommendedAction:
            "Open the billing desk on that PC and read the sync panel; if the browser profile was cleared or the PC reimaged, the queue is gone and the bill has to be re-entered against the printed provisional number.",
          metadata,
        };
      }
      return {
        status: "WARNING",
        message: `${summary} — still inside the window where the next reconnect replays them`,
        recommendedAction: "Check the desk's sync panel on that PC; the queue replays automatically once the API answers.",
        metadata,
      };
    },
  },

  // ── E. RADIOLOGY / ORTHANC ─────────────────────────────────────────────────
  {
    id: "orthanc.reachable", name: "Orthanc connectivity", category: "radiology_pacs", required: true,
    run: async (ctx) => {
      if (!ctx.orthanc.configured || !ctx.orthanc.baseUrl) {
        return { status: "SKIPPED", message: "Orthanc not configured (ORTHANC_URL / pacs_settings orthanc_url unset)" };
      }
      const r = await ctx.probe(`${ctx.orthanc.baseUrl}/system`, { headers: ctx.orthanc.headers, parseJson: true });
      if (r.status == null) return { status: "FAIL", message: "Orthanc unavailable — no response (network/DNS/container down)", recommendedAction: "Check the care-orthanc container and ORTHANC_INTERNAL_URL." };
      if (r.status === 401 || r.status === 403) return { status: "FAIL", message: `Orthanc reachable but authentication failed (${r.status})`, recommendedAction: "Verify ORTHANC_USERNAME / ORTHANC_PASSWORD." };
      if (r.status >= 500) return { status: "FAIL", message: `Orthanc reachable but returned ${r.status}` };
      if (!r.ok) return { status: "WARNING", message: `Orthanc returned ${r.status} for /system` };
      const version = (r.json as { Version?: string } | undefined)?.Version ?? "unknown";
      return { status: "PASS", message: `Orthanc reachable, version ${version} (${r.ms}ms)`, metadata: { version } };
    },
  },
  {
    id: "orthanc.sync_divergence", name: "Orthanc → ERP delivery", category: "radiology_pacs", required: false,
    run: async (ctx) => {
      if (!ctx.orthanc.configured || !ctx.orthanc.baseUrl) {
        return { status: "SKIPPED", message: "Orthanc not configured — no study list to compare the worklist against" };
      }
      // Orthanc's study list has no documented "newest first" contract and the
      // archive is far too large to read whole, so the window is bounded by a
      // DICOMweb StudyDate range. This is the study-list form this codebase
      // already exercises (radiologyDeploymentDiagnostics probes
      // /dicom-web/studies, the care-pacs validation docs curl it); the native
      // ?query=&value= form is not, and a light that cannot tell "400 Bad
      // Request" from "no studies" is not a light.
      const url =
        `${ctx.orthanc.baseUrl}/dicom-web/studies?StudyDate=` +
        `${dicomDate(new Date(ctx.now.getTime() - ctx.thresholds.syncDivergenceWindowHours * 3600000))}-${dicomDate(ctx.now)}` +
        `&limit=${SYNC_DIVERGENCE_LIMIT}`;
      const r = await ctx.probe(url, {
        headers: { Accept: "application/dicom+json", ...ctx.orthanc.headers },
        parseJson: true,
      });
      if (r.status == null) {
        return { status: "UNKNOWN", message: `Orthanc did not answer the study window query (${r.error ?? "no response"})` };
      }
      if (r.status >= 400) {
        return { status: "UNKNOWN", message: `Orthanc returned ${r.status} for the study window query` };
      }
      if (!Array.isArray(r.json)) {
        return { status: "UNKNOWN", message: "Orthanc study window query did not return a study list" };
      }

      const window = `${ctx.thresholds.syncDivergenceWindowHours}h`;
      const dated: Array<{ uid: string; studyDate: string; studyTime: string }> = [];
      let undated = 0;
      for (const item of r.json) {
        const uid = dicomWebValue(item, "0020000D").trim();
        const studyDate = dicomWebValue(item, "00080020").trim();
        if (!uid || !/^\d{8}$/.test(studyDate)) {
          undated++;
          continue;
        }
        dated.push({ uid, studyDate, studyTime: dicomWebValue(item, "00080030").trim() });
      }
      // A study is comparable only if it has both a UID and a StudyDate; a list
      // where none qualify means the response is not the study metadata we asked
      // for, and reporting "0 missing" against an empty comparison is the most
      // convincing kind of lie.
      if (undated === r.json.length && r.json.length > 0) {
        return { status: "UNKNOWN", message: `${undated} Orthanc studies returned without a readable StudyInstanceUID + StudyDate — delivery cannot be compared` };
      }
      const due = dated.filter((s) => studyDueForErp(s.studyDate, s.studyTime, ctx.now, ctx.thresholds.syncStaleMinutes));
      if (due.length === 0) {
        // An empty (or fully-in-flight) window is the one state that could read
        // as healthy when it is not: a StudyDate range this Orthanc does not
        // understand answers with nothing, which looks exactly like a quiet PACS.
        // The ERP side settles it — if a study arrived here inside the window,
        // Orthanc cannot genuinely have none to show.
        const windowMinutes = ctx.thresholds.syncDivergenceWindowHours * 60;
        let arrivedMinutes: number | null = null;
        if (r.json.length === 0) {
          const latest = await ctx.query("SELECT max(created_at) AS m FROM radiology_worklist");
          const m = latest[0]?.m ? new Date(latest[0].m as string).toISOString() : null;
          arrivedMinutes = m ? minutesSince(ctx.now, m) : null;
        }
        if (r.json.length === 0 && arrivedMinutes != null && arrivedMinutes <= windowMinutes) {
          return {
            status: "UNKNOWN",
            message:
              `Orthanc listed no study dated in the last ${window} but the ERP received one ${humanAge(arrivedMinutes)} ago — ` +
              "either that StudyDate range is not answering as expected, or what arrived here carries a DICOM date outside the window",
            metadata: { window, undated, arrivedMinutes },
          };
        }
        return {
          status: "SKIPPED",
          message: r.json.length === 0
            ? `no Orthanc study dated in the last ${window}`
            : `no Orthanc study in the last ${window} is due for the ERP yet`,
          metadata: { window, seen: r.json.length, undated },
        };
      }

      const uids = due.map((s) => s.uid);
      // Radiology_worklist is the only table this pathway writes: the external
      // care-erp-sync container POSTs to the internal intake, which upserts a
      // worklist row keyed on study_instance_uid. dicom_studies belongs to the
      // manual DICOM-study-manager ingest and is never touched by Orthanc.
      const rows = await ctx.query(
        "SELECT study_instance_uid FROM radiology_worklist WHERE study_instance_uid = ANY($1::text[])",
        [uids],
      );
      const present = new Set(rows.map((row) => String(row.study_instance_uid ?? "")));
      const missing = due.filter((s) => !present.has(s.uid));
      const capped = r.json.length >= SYNC_DIVERGENCE_LIMIT;
      const scope = `${due.length} Orthanc stud${due.length === 1 ? "y" : "ies"} due from the last ${window}${capped ? " (window capped)" : ""}`;
      // "all of them arrived" is only true of the ones that could be matched, so
      // the ones Orthanc returned without a readable UID + date are said out loud
      // rather than dropped from the denominator in silence.
      const excluded = undated > 0 ? `; ${undated} returned without a readable UID + StudyDate were not compared` : "";

      if (missing.length === 0) {
        return {
          status: "PASS",
          message: `all ${scope} are in the ERP worklist${excluded}`,
          metadata: { window, due: due.length, delivered: due.length, missing: 0, undated, capped },
        };
      }
      const names = missing.slice(0, 3).map((s) => `${s.studyDate.slice(0, 4)}-${s.studyDate.slice(4, 6)}-${s.studyDate.slice(6, 8)}${s.studyTime ? ` ${s.studyTime.slice(0, 2)}:${s.studyTime.slice(2, 4)}` : ""}`).join(", ");
      return {
        status: "FAIL",
        message: `${missing.length} of ${scope} never reached the ERP worklist (${names}${missing.length > 3 ? ", …" : ""})${excluded}`,
        metadata: { window, due: due.length, delivered: due.length - missing.length, missing: missing.length, undated, capped },
        recommendedAction:
          "Studies are in Orthanc but not in the ERP. Check the care-erp-sync container: `docker logs care-erp-sync` — a held cursor is logged at ERROR " +
          "with 'holding cursor' and means the bridge is refusing to advance rather than losing studies.",
      };
    },
  },
  {
    id: "orthanc.sync_fresh", name: "Orthanc → ERP sync freshness", category: "radiology_pacs", required: false,
    run: async (ctx) => {
      // radiology_worklist, not dicom_studies: care-erp-sync POSTs the internal
      // intake, which inserts a worklist row. dicom_studies.sync_status/last_sync_at
      // is only ever set by the manual "sync retry" button in the DICOM study
      // manager, so reading it measured a road the clinic does not drive on and
      // the check reported SKIPPED forever.
      const rows = await ctx.query(
        "SELECT max(created_at) AS m, count(*)::int AS n FROM radiology_worklist WHERE upper(coalesce(source_pacs, '')) = 'ORTHANC'",
      );
      const n = Number(rows[0]?.n ?? 0);
      const m = rows[0]?.m ? new Date(rows[0].m as string).toISOString() : null;
      if (n === 0 || !m) return { status: "SKIPPED", message: "no study has arrived from Orthanc yet (nothing to measure)" };
      const age = minutesSince(ctx.now, m)!;
      // Deliberately NOT on the ribbon: a quiet clinic and a dead bridge look
      // identical here, and only the delivery check can tell them apart.
      return age > ctx.thresholds.syncStaleMinutes
        ? { status: "WARNING", message: `no Orthanc delivery for ${humanAge(age)} (quiet clinic, or the bridge stopped)`, metadata: { lastSyncAt: m, ageMinutes: age, delivered: n } }
        : { status: "PASS", message: `last Orthanc delivery ${humanAge(age)} ago`, metadata: { lastSyncAt: m, ageMinutes: age, delivered: n } };
    },
  },
  {
    id: "radiology.last_dicom", name: "Last DICOM received", category: "radiology_pacs", required: false,
    run: async (ctx) => {
      // The intake row IS the receipt. On the Orthanc path nothing writes
      // dicom_studies, so the old query could only report a table the clinic
      // never fills.
      const rows = await ctx.query("SELECT max(created_at) AS m FROM radiology_worklist");
      const m = rows[0]?.m ? new Date(rows[0].m as string).toISOString() : null;
      if (!m) return { status: "SKIPPED", message: "no study received yet (nothing has been sent)" };
      const age = minutesSince(ctx.now, m)!;
      // "no recent study" is NEVER a failure — only a WARNING past the threshold.
      return age > ctx.thresholds.dicomStaleMinutes
        ? { status: "WARNING", message: `last study received into the ERP ${humanAge(age)} ago (> ${ctx.thresholds.dicomStaleMinutes}m threshold)`, metadata: { lastReceivedAt: m, ageMinutes: age } }
        : { status: "PASS", message: `last study received into the ERP ${humanAge(age)} ago`, metadata: { lastReceivedAt: m, ageMinutes: age } };
    },
  },
  {
    id: "radiology.pending_studies", name: "Pending / unmatched studies", category: "radiology_pacs", required: false,
    run: async (ctx) => {
      const rows = await ctx.query("SELECT count(*)::int AS c FROM radiology_worklist WHERE patient_id IS NULL");
      const c = Number(rows[0]?.c ?? 0);
      return c > ctx.thresholds.pendingStudiesWarn
        ? { status: "WARNING", message: `${c} unmatched studies awaiting patient match (> ${ctx.thresholds.pendingStudiesWarn})`, metadata: { unmatched: c } }
        : { status: "PASS", message: `${c} unmatched studies`, metadata: { unmatched: c } };
    },
  },
  {
    id: "radiology.sync_failures", name: "PACS errors reported to the ERP", category: "radiology_pacs", required: false,
    run: async (ctx) => {
      // dicom_studies.sync_status is written only by the study manager's manual
      // retry button, so the old query counted failures of a pathway the clinic
      // does not run. pacs_logs is what the PACS agents actually report into.
      const rows = await ctx.query(
        "SELECT count(*)::int AS c FROM pacs_logs WHERE severity = 'error' AND created_at >= $1",
        [new Date(ctx.now.getTime() - 24 * 3600000).toISOString()],
      );
      const c = Number(rows[0]?.c ?? 0);
      return c > 0
        ? { status: "WARNING", message: `${c} PACS error${c === 1 ? "" : "s"} reported in the last 24h`, metadata: { errors: c }, recommendedAction: "Review pacs_logs (severity=error); Orthanc → ERP losses show under 'Orthanc → ERP delivery'." }
        : { status: "PASS", message: "no PACS errors reported in the last 24h" };
    },
  },
  {
    id: "radiology.sync_worker", name: "Sync worker activity", category: "radiology_pacs", required: false,
    run: async (ctx) => {
      const pollerOn = (ctx.env("PACS_PROVIDER") ?? "").toLowerCase() === "orthanc" && !!ctx.env("INTERNAL_API_KEY") && ctx.env("ORTHANC_CHANGES_POLLER") !== "false";
      // Off by design on the Synology deployment (care-orthanc does not resolve
      // from care-api), so this must not read as "worker missing".
      if (!pollerOn) return { status: "SKIPPED", message: "in-process poller off by design — delivery is done by the external care-erp-sync container (see 'Orthanc → ERP delivery')" };
      let m: string | null = null;
      try {
        const rows = await ctx.query("SELECT max(created_at) AS m FROM pacs_logs WHERE log_type = 'sync'");
        m = rows[0]?.m ? new Date(rows[0].m as string).toISOString() : null;
      } catch {
        return { status: "UNKNOWN", message: "pacs_logs not queryable" };
      }
      if (!m) return { status: "UNKNOWN", message: "poller enabled but no sync activity recorded yet" };
      const age = minutesSince(ctx.now, m)!;
      return age > ctx.thresholds.syncWorkerStaleMinutes
        ? { status: "WARNING", message: `poller last logged activity ${humanAge(age)} ago`, metadata: { lastActivityAt: m, ageMinutes: age } }
        : { status: "PASS", message: `poller active (last log ${humanAge(age)} ago)`, metadata: { lastActivityAt: m, ageMinutes: age } };
    },
  },
  {
    id: "ohif.reachable", name: "OHIF viewer", category: "radiology_pacs", required: false,
    run: async (ctx) => {
      if (!ctx.ohifUrl) return { status: "SKIPPED", message: "OHIF not configured" };
      const r = await ctx.probe(ctx.ohifUrl, { parseJson: false });
      return r.ok
        ? { status: "PASS", message: `OHIF reachable (${r.ms}ms)` }
        : { status: "WARNING", message: r.status == null ? "OHIF unreachable" : `OHIF returned ${r.status}`, recommendedAction: "Check the OHIF container; reporting can continue via Weasis/other viewers." };
    },
  },
  {
    id: "radiology.workspace", name: "Radiology workspace API", category: "radiology_pacs", required: false,
    run: async (ctx) => {
      if (!ctx.baseUrl) return { status: "SKIPPED", message: "no base URL available to probe" };
      // Any non-5xx (200 or an auth 401) proves the radiology router is mounted.
      const r = await ctx.probe(`${ctx.baseUrl}/api/radiology-ops/health`, { parseJson: false });
      if (r.status == null) return { status: "WARNING", message: "radiology API unreachable" };
      return r.status < 500
        ? { status: "PASS", message: `radiology API mounted (${r.status})` }
        : { status: "WARNING", message: `radiology API returned ${r.status}` };
    },
  },

  // ── E2. AI (Ollama / CARE AI Gateway) + radiology operational queues ────────
  {
    id: "ai.ollama", name: "Ollama AI endpoint + model", category: "radiology_pacs", required: false, optional: true,
    run: async (ctx) => {
      if (!ctx.ollama.configured || !ctx.ollama.baseUrl) return { status: "SKIPPED", message: "Ollama not configured (OLLAMA_URL unset) — AI reporting off, manual reporting unaffected" };
      const r = await ctx.probe(`${ctx.ollama.baseUrl}/api/tags`, { parseJson: true });
      if (r.status == null) return { status: "WARNING", message: "Ollama unreachable — AI controls show unavailable; manual reporting continues", recommendedAction: "Check the Ollama host is up and LAN-reachable (ALLOW_PRIVATE_IPS=true)." };
      if (!r.ok) return { status: "WARNING", message: `Ollama returned ${r.status}` };
      const models = ((r.json as { models?: Array<{ name?: string; model?: string }> } | undefined)?.models ?? []).map((m) => m.name || m.model || "");
      const has = models.some((n) => n === ctx.ollama.model || n.startsWith(ctx.ollama.model));
      return has
        ? { status: "PASS", message: `Ollama reachable; configured model ${ctx.ollama.model} available (${models.length} model(s))`, metadata: { model: ctx.ollama.model, modelCount: models.length } }
        : { status: "WARNING", message: `Ollama reachable but configured model ${ctx.ollama.model} is NOT pulled`, recommendedAction: `On the Ollama host run: ollama pull ${ctx.ollama.model}`, metadata: { model: ctx.ollama.model, available: models.slice(0, 5) } };
    },
  },
  {
    id: "ai.local_openai_compatible",
    name: "Local OpenAI-compatible endpoint",
    category: "radiology_pacs",
    required: false,
    optional: true,
    run: async (ctx) => {
      if (!ctx.localOpenAi.configured || !ctx.localOpenAi.baseUrl) {
        return { status: "SKIPPED", message: "no local OpenAI-compatible server configured — Composer/OCR routes stay on Ollama" };
      }
      if (!ctx.localOpenAi.enabled) {
        return {
          status: "SKIPPED",
          message: `${ctx.localOpenAi.baseUrl} is configured but switched off in Settings — any route pointing at it will fail`,
          metadata: { baseUrl: ctx.localOpenAi.baseUrl },
        };
      }
      // OpenAI wire format asks GET <baseURL>/models; /api/tags would 404 and be
      // read as "AI down". The key is deliberately NOT sent here — an ops probe
      // must not touch the decrypted secret (inference paths do), and many local
      // servers require none at all.
      const r = await ctx.probe(`${ctx.localOpenAi.baseUrl}/models`, { parseJson: true });
      const endpoint = ctx.localOpenAi.baseUrl;
      if (r.status == null) {
        return {
          status: "WARNING",
          message: `${endpoint} unreachable — routes on this provider will fail (manual reporting unaffected)`,
          recommendedAction: "Start the local server, or route the affected task back to Ollama in Settings → Model Routing.",
          metadata: { baseUrl: endpoint },
        };
      }
      if (r.status === 401 || r.status === 403) {
        return {
          status: "PASS",
          message: `server alive; GET /models needs a key (${r.status}) — saved key is used by inference, not by this probe`,
          metadata: { baseUrl: endpoint, httpStatus: r.status, modelListing: "auth_required" },
        };
      }
      if (r.status >= 400) {
        return {
          status: "WARNING",
          message: `GET /models returned ${r.status}${r.status === 404 ? " — server speaks /v1 but does not list models" : ""}`,
          recommendedAction: "Confirm the endpoint URL includes the versioned base (…/v1) and that the server exposes GET /models.",
          metadata: { baseUrl: endpoint, httpStatus: r.status },
        };
      }
      const rows = (r.json as { data?: Array<{ id?: string; name?: string }>; models?: Array<{ id?: string; name?: string }> } | undefined)?.data
        ?? (r.json as { models?: Array<{ id?: string; name?: string }> } | undefined)?.models
        ?? [];
      const served = rows.map((m) => String(m?.id ?? m?.name ?? "").trim()).filter(Boolean);
      const wanted = (ctx.localOpenAi.model ?? "").trim();
      if (!wanted || served.length === 0) {
        return {
          status: "PASS",
          message: `reachable (${r.ms}ms), ${served.length} model(s) listed${wanted ? "" : "; no saved default model to match"}`,
          metadata: { baseUrl: endpoint, modelCount: served.length, served: served.slice(0, 5) },
        };
      }
      return served.includes(wanted)
        ? {
            status: "PASS",
            message: `reachable; saved model ${wanted} is served (${served.length} model(s))`,
            metadata: { baseUrl: endpoint, model: wanted, modelCount: served.length },
          }
        : {
            status: "WARNING",
            message: `reachable but saved model ${wanted} is NOT served (have: ${served.slice(0, 4).join(", ")}${served.length > 4 ? "…" : ""})`,
            recommendedAction: `Load ${wanted} on the server, or save a served model id in Settings → AI Providers.`,
            metadata: { baseUrl: endpoint, model: wanted, served: served.slice(0, 8) },
          };
    },
  },
  {
    id: "ai.job_queue", name: "AI job queue (LEGACY)", category: "radiology_pacs", required: false,
    run: async (ctx) => {
      // LEGACY: overnight MRI uses dicom_retry_queue / ai_shadow_pipeline.
      // Keep this check informational only — do not treat ai_job_queue as the live draft path.
      let rows: Array<Record<string, unknown>>;
      try { rows = await ctx.query("SELECT count(*)::int AS n FROM ai_job_queue WHERE status IN ('failed','error') AND retry_count >= COALESCE(max_retries, 3)"); }
      catch { return { status: "SKIPPED", message: "ai_job_queue not present (legacy table)" }; }
      const n = Number(rows[0]?.n ?? 0);
      return n > 0
        ? { status: "WARNING", message: `${n} permanently-failed LEGACY ai_job_queue row(s) — overnight drafts use dicom_retry_queue`, recommendedAction: "Ignore for overnight MRI; review Admin → AI jobs only if still using legacy workflow CRUD.", metadata: { failed: n, legacy: true } }
        : { status: "PASS", message: "legacy ai_job_queue has no permanently-failed rows (overnight uses shadow pipeline)" };
    },
  },
  {
    id: "radiology.pacs_return", name: "PACS-return (SR) queue", category: "radiology_pacs", required: false,
    run: async (ctx) => {
      let rows: Array<Record<string, unknown>>;
      try { rows = await ctx.query("SELECT count(*)::int AS n FROM dicom_sr_export_queue WHERE export_status IN ('failed','error')"); }
      catch { return { status: "UNKNOWN", message: "dicom_sr_export_queue not present" }; }
      const n = Number(rows[0]?.n ?? 0);
      return n > 0
        ? { status: "WARNING", message: `${n} failed PACS-return export(s) — finalized reports are safe; retry from Admin`, recommendedAction: "Fix the PACS destination, then retry the export queue from Admin.", metadata: { failed: n } }
        : { status: "PASS", message: "no failed PACS-return exports" };
    },
  },
  {
    id: "radiology.study_locks", name: "Stale study locks", category: "radiology_pacs", required: false,
    run: async (ctx) => {
      let rows: Array<Record<string, unknown>>;
      try { rows = await ctx.query("SELECT count(*)::int AS n FROM radiology_study_locks WHERE COALESCE(last_activity_at, lock_time) < now() - interval '2 hours'"); }
      catch { return { status: "UNKNOWN", message: "radiology_study_locks not present" }; }
      const n = Number(rows[0]?.n ?? 0);
      return n > 0
        ? { status: "WARNING", message: `${n} study lock(s) idle >2h — may block reporting`, recommendedAction: "Clear stale locks from Admin (study locks) once confirmed idle.", metadata: { stale: n } }
        : { status: "PASS", message: "no stale study locks" };
    },
  },

  // ── F. QUEUE DISPLAYS ──────────────────────────────────────────────────────
  ...(["usg", "mri", "ct"] as const).map((room): OpsCheckDef<OpsCtx> => ({
    id: `queue.${room}`, name: `Queue ${room.toUpperCase()}`, category: "queue_displays", required: false,
    run: async (ctx) => {
      if (!ctx.baseUrl) return { status: "SKIPPED", message: "no base URL available to probe" };
      const tokenQ = ctx.displayToken ? `?displayToken=${encodeURIComponent(ctx.displayToken)}` : "";
      const r = await ctx.probe(`${ctx.baseUrl}/api/settings/queue-display/${room}${tokenQ}`, { parseJson: false });
      if (r.status == null) return { status: "WARNING", message: `queue/${room} route unreachable` };
      if (r.status >= 500) return { status: "WARNING", message: `queue/${room} returned ${r.status}`, recommendedAction: "Check the queue-display settings route and DB." };
      // 200 = fully working; 401/403 = mounted but token rejected (still "responds").
      return { status: "PASS", message: `queue/${room} responds (${r.status})` };
    },
  })),

  // ── G. OPTIONAL INTEGRATIONS (SKIPPED unless configured) ───────────────────
  {
    id: "integ.ocr_worker", name: "OCR worker (Paddle)", category: "integrations", required: false, optional: true,
    run: async (ctx) => {
      const engine = (ctx.env("OCR_ENGINE") ?? "paddle").toLowerCase();
      if (engine !== "paddle") {
        return { status: "SKIPPED", message: `OCR_ENGINE=${engine} — Paddle worker check skipped (not using paddle worker)` };
      }
      const base = (ctx.env("OCR_WORKER_URL") ?? "http://127.0.0.1:8090").replace(/\/+$/, "");
      const r = await ctx.probe(`${base}/health`, { parseJson: true, timeoutMs: 4000 });
      if (r.status == null) {
        return {
          status: "FAIL",
          message: "OCR worker unreachable — Form F / ID scan OCR will fail",
          recommendedAction: "Start the Paddle OCR worker and verify OCR_WORKER_URL from the API container.",
        };
      }
      if (!r.ok) return { status: "WARNING", message: `OCR worker returned HTTP ${r.status}` };
      const j = (r.json ?? {}) as { ok?: boolean; paddle_loaded?: boolean; last_error?: string | null };
      if (j.ok && j.paddle_loaded) {
        return { status: "PASS", message: `OCR worker reachable, Paddle loaded (${r.ms}ms)` };
      }
      return {
        status: "WARNING",
        message: j.last_error ? `OCR worker up but not ready: ${j.last_error}` : "OCR worker reachable but Paddle not loaded",
      };
    },
  },
  {
    id: "integ.icici_orange", name: "ICICI Orange Pay", category: "integrations", required: false, optional: true,
    run: async (ctx) => {
      let enabled = false;
      let merchantFromDb = "";
      try {
        const rows = await ctx.query(
          "SELECT icici_enabled, active_payment_gateway, icici_merchant_id FROM clinic_settings LIMIT 1",
        );
        const row = rows[0];
        const gateway = String(row?.active_payment_gateway ?? "").toLowerCase();
        enabled = row?.icici_enabled === true || gateway === "icici";
        merchantFromDb = String(row?.icici_merchant_id ?? "").trim();
      } catch {
        return { status: "UNKNOWN", message: "could not read clinic_settings for ICICI" };
      }
      if (!enabled) {
        return { status: "SKIPPED", message: "ICICI Orange Pay not enabled (optional)" };
      }
      const merchant = (ctx.env("ICICI_MERCHANT_ID") ?? merchantFromDb).trim();
      const secret = (ctx.env("ICICI_SECRET_KEY") ?? "").trim();
      if (!merchant || !secret) {
        return {
          status: "FAIL",
          message: "ICICI enabled but merchant ID or secret key missing",
          recommendedAction: "Set ICICI_MERCHANT_ID and ICICI_SECRET_KEY in .env or Settings → Payments.",
        };
      }
      const base = (ctx.env("ICICI_BASE_URL") ?? "").replace(/\/+$/, "");
      if (base) {
        const r = await ctx.probe(base, { parseJson: false, timeoutMs: 5000 });
        if (r.status == null) {
          return {
            status: "WARNING",
            message: "ICICI credentials present but gateway host unreachable from API",
            recommendedAction: "Check LAN/firewall to ICICI PG host and ICICI_BASE_URL.",
          };
        }
        if (r.status >= 500) {
          return { status: "WARNING", message: `ICICI gateway host returned ${r.status}` };
        }
      }
      return { status: "PASS", message: `ICICI Orange Pay configured (merchant ${merchant.slice(0, 4)}…)` };
    },
  },
  {
    id: "integ.n8n", name: "n8n", category: "integrations", required: false, optional: true,
    run: async (ctx) => {
      if (!ctx.n8nUrl) return { status: "SKIPPED", message: "n8n not configured (set N8N_HEALTH_URL to enable this check)" };
      const r = await ctx.probe(ctx.n8nUrl, { parseJson: false });
      return r.ok ? { status: "PASS", message: `n8n reachable (${r.ms}ms)` } : { status: "WARNING", message: r.status == null ? "n8n unreachable" : `n8n returned ${r.status}` };
    },
  },
  {
    id: "integ.payment", name: "Payment gateway config", category: "integrations", required: false, optional: true,
    run: async (ctx) => {
      if (ctx.paymentGatewayConfigured == null) return { status: "SKIPPED", message: "payment gateway status not determinable" };
      return ctx.paymentGatewayConfigured
        ? { status: "PASS", message: "an active payment gateway is configured" }
        : { status: "SKIPPED", message: "no payment gateway configured (optional)" };
    },
  },
  {
    id: "integ.public_site", name: "Public website / reverse proxy", category: "integrations", required: false, optional: true,
    run: async (ctx) => {
      if (!ctx.publicBaseUrl) return { status: "SKIPPED", message: "public base URL not configured" };
      const r = await ctx.probe(ctx.publicBaseUrl, { parseJson: false });
      return r.ok ? { status: "PASS", message: `public site reachable (${r.ms}ms)` } : { status: "WARNING", message: r.status == null ? "public site unreachable from the API host" : `public site returned ${r.status}` };
    },
  },

  // ── H. STORAGE & BACKUP ────────────────────────────────────────────────────
  {
    id: "storage.dir", name: "Object storage path", category: "storage_backup", required: false,
    run: async (ctx) => {
      if (!ctx.storageDir || !ctx.diskFree) return { status: "SKIPPED", message: "storage path / disk stats not available in this environment" };
      const d = ctx.diskFree();
      if (!d) return { status: "WARNING", message: `object storage path not accessible: ${ctx.storageDir}`, recommendedAction: "Verify the object_storage volume is mounted." };
      const freePct = d.totalBytes > 0 ? Math.round((d.freeBytes / d.totalBytes) * 100) : 0;
      const status = freePct < ctx.thresholds.diskWarnFreePercent ? "WARNING" : "PASS";
      return { status, message: `storage accessible, ${freePct}% free`, metadata: { freePercent: freePct, freeBytes: d.freeBytes, totalBytes: d.totalBytes } };
    },
  },
  {
    id: "backup.age", name: "Latest backup", category: "storage_backup", required: false,
    run: async (ctx) => {
      let rows: Array<Record<string, unknown>>;
      try {
        rows = await ctx.query("SELECT created_at, size_bytes FROM backup_job_logs WHERE status = 'success' ORDER BY id DESC LIMIT 1");
      } catch {
        return { status: "UNKNOWN", message: "backup_job_logs not present" };
      }
      const latest = rows[0];
      if (!latest?.created_at) return { status: "UNKNOWN", message: "no successful backup recorded in backup_job_logs (the Synology pull path may record elsewhere)" };
      const iso = new Date(latest.created_at as string).toISOString();
      const ageHours = Math.round((ctx.now.getTime() - new Date(iso).getTime()) / 3600000);
      const sizeBytes = Number(latest.size_bytes ?? 0);
      if (sizeBytes <= 0) return { status: "WARNING", message: `latest backup ${ageHours}h ago but reported 0 bytes`, metadata: { ageHours, sizeBytes } };
      return ageHours > ctx.thresholds.backupMaxAgeHours
        ? { status: "WARNING", message: `latest successful backup was ${ageHours}h ago (> ${ctx.thresholds.backupMaxAgeHours}h)`, metadata: { ageHours, sizeBytes } }
        : { status: "PASS", message: `latest backup ${ageHours}h ago (${sizeBytes} bytes)`, metadata: { ageHours, sizeBytes } };
    },
  },
  {
    id: "backup.restore_verified", name: "Backup restore verified", category: "storage_backup", required: false,
    run: async (ctx) => {
      let rows: Array<Record<string, unknown>>;
      try {
        rows = await ctx.query(
          `SELECT status, detail, ran_at FROM radiology_ops_checks WHERE check_name = 'restore_verification' ORDER BY ran_at DESC LIMIT 1`,
        );
      } catch {
        return { status: "UNKNOWN", message: "radiology_ops_checks table not present" };
      }
      const latest = rows[0];
      if (!latest?.ran_at) {
        return {
          status: "UNKNOWN",
          message: "no restore-verification has ever been run — click 'Verify Backup' in My Daily Summary to prove your backups actually restore",
        };
      }
      const detail = latest.detail as { steps?: Array<{ name: string; ok: boolean; detail: string }> } | null;
      const stepCount = detail?.steps?.length ?? 0;
      const failedSteps = detail?.steps?.filter((s) => !s.ok).map((s) => s.name) ?? [];
      // How old a proof may be before it stops counting as current is a property of the cadence the
      // admin configured, not of a constant: a check that now runs every day must not stay PASS for
      // a week after it stopped. Unreadable settings fall back to the shipped default cadence.
      let cadence = RESTORE_VERIFY_SCHEDULE_DEFAULT;
      try {
        const [row] = await ctx.query(
          `SELECT value FROM pacs_settings WHERE category = 'backup' AND key = 'restore_verify_schedule' LIMIT 1`,
        );
        cadence = normalizeRestoreVerifySchedule(row?.value);
      } catch {
        // Keep the default window rather than making the whole check UNKNOWN.
      }
      return classifyRestoreVerifyDashboardStatus({
        status: String(latest.status ?? "unknown"),
        ranAt: new Date(latest.ran_at as string),
        now: ctx.now,
        failedSteps,
        stepCount,
        staleHours: restoreVerifyStaleHours(cadence, ctx.now),
      });
    },
  },

  // ── BACKUP DUMP FRESHNESS (bystander gate record; still section H) ─────────
  // backup.age reads CARE's own backup ledger — the table the producer writes.
  // Measured 2026-11-23: the host-side producer sat Exited(130) from 19 Nov
  // 17:23 while that ledger stayed green, Duplicati reported "Errors: []" on
  // both destinations, and the runner's own compose healthcheck never fired
  // because a dead container is never health-checked. Duplicati faithfully
  // shipped a 4-day-old database to two off-box copies and called it success.
  //
  // The gate that caught it is a separate container holding no credentials, no
  // database connection and a read-only view of the dump tree, and it writes
  // its verdict into the deploy-log directory care-api already mounts
  // read-only. So this light is the only backup signal on the page that
  // outlives the thing it watches.
  //
  // Its claim stays deliberately narrow: a fresh, non-empty dump with its
  // .sha256 sidecar EXISTS IN THE DIRECTORY. It does not prove a copy left the
  // box — that is still Duplicati's console, linked from Backup & Replication.
  {
    id: "ops.backup_freshness", name: "Backup dump freshness", category: "storage_backup", required: false,
    run: async (ctx) => {
      if (!ctx.backupFreshness) {
        return { status: "SKIPPED", message: "no backup-freshness gate record on this host (this light is for the NAS deploy)" };
      }
      const s = ctx.backupFreshness();
      if (!s) {
        return {
          status: "UNKNOWN",
          message: "the deploy-log directory is mounted but holds no readable backup-freshness record — erp-backup-freshness has never finished a pass, or its /deploylogs bind is not in the compose file",
          recommendedAction: "As abinash on the NAS: docker ps -a --filter name=erp-backup-freshness --format '{{.Status}}', then cat /volume1/docker/care-deploy-logs/backup-freshness-state. A stopped tile here is the failure this light exists to catch, so start it and read the line the gate prints.",
        };
      }

      const nowS = Math.round(ctx.now.getTime() / 1000);
      const ageMinutes = Math.max(0, Math.round((nowS - s.atSeconds) / 60));
      const breached = Object.entries(s.apps)
        .filter(([, v]) => v.verdict !== "fresh")
        .map(([k, v]) => `${k}=${v.verdict}${v.ageHours === null ? "" : ` (${v.ageHours} h)`}`);
      const metadata = {
        ageMinutes,
        // Carried for the daily summary, same reason as the daemon light: only
        // this check knows its own staleness threshold, and a 3-day-old
        // "fresh" verdict must not be shown as a current green.
        stale: ageMinutes > ctx.thresholds.backupFreshnessStaleMinutes,
        gateRc: s.rc,
        limitHours: s.limitHours,
        apps: Object.fromEntries(
          Object.entries(s.apps).map(([k, v]) => [k, v.ageHours === null ? v.verdict : `${v.verdict}:${v.ageHours}h`]),
        ),
      };

      // Staleness FIRST: an old record is a claim about the past, and for this
      // light the silence IS the incident — the 19→23 Nov breach is exactly a
      // gate that stopped being sampled, not a dump that stopped being written.
      // A loop container, not a crontab line, so the wording names the tile an
      // operator has to look at rather than /etc/crontab.
      if (ageMinutes > ctx.thresholds.backupFreshnessStaleMinutes) {
        return {
          status: "FAIL",
          message: `the freshness gate has not written a record in ${humanAge(ageMinutes)}, so nothing here describes the dump tree any more — erp-backup-freshness is stopped or its loop died (restart: unless-stopped does not resurrect a container DSM stopped; that is how the 19 Nov breach stayed invisible)`,
          recommendedAction: "As abinash on the NAS: docker ps -a --filter name=erp-backup-freshness --format '{{.Status}} {{.Names}}', then bash -l -c \"docker start erp-backup-freshness\" if it is Exited, then cat /volume1/docker/care-deploy-logs/backup-freshness-state. Proof it is honest: docker exec erp-backup-freshness sh /scripts/freshness.sh prints the same verdict the file now holds.",
          metadata,
        };
      }

      // The gate's own list is configuration (FRESHNESS_APPS), so a record that
      // does not name care proves nothing about CARE. Say that rather than
      // falling through to a green built on an absent key.
      const care = s.apps["care"];
      if (!care) {
        return {
          status: "UNKNOWN",
          message: `the gate sampled ${humanAge(ageMinutes)} ago but its record names no "care" app (it checked ${Object.keys(s.apps).join(", ") || "nothing"}), so CARE's dumps were not examined`,
          recommendedAction: "As abinash on the NAS: grep FRESHNESS_APPS /volume1/docker/erp-backup-infrastructure/compose.yaml — care must be listed, and the dump dir must be /backups/care/database/intraday.",
          metadata,
        };
      }

      const othersBreached = breached.filter((b) => !b.startsWith("care="));
      const otherClause = othersBreached.length ? `; ${othersBreached.join(", ")} also breached` : "";

      if (care.verdict !== "fresh") {
        // Each verdict the gate can write is a different fault with a different
        // fix, so each gets its own sentence — "is stale" and "is no-dump"
        // would otherwise read as the same backup job being a bit late.
        const WHY: Record<Exclude<OpsDumpVerdict["verdict"], "fresh">, string> = {
          "no-dump": "There is no *.dump in the intraday directory at all, so the job that writes it has not run since that tree existed — not since the last hour.",
          unreadable: "The gate could not even stat the newest file, so the dump tree's permissions changed underneath it.",
          empty: "A zero-byte dump is a producer that started and could not finish: pg_dump wrote its header and lost the connection.",
          "no-hash": "A dump with no .sha256 beside it is not restore evidence — the producer wrote the file and died before its sidecar, or the two are not from the same run.",
          stale: "The job that writes this file has stopped, which is the 19→23 Nov failure this light was built for.",
        };
        return {
          status: "FAIL",
          message: `CARE's newest backup dump is ${care.verdict === "no-dump" ? "not there at all" : care.verdict}${
            care.verdict === "stale" ? ` — ${care.ageHours} h old against the gate's own ${s.limitHours} h limit` : ""
          }${otherClause}. ${WHY[care.verdict]}`,
          recommendedAction: "As abinash on the NAS: bash -l -c \"docker ps -a --filter name=erp-backup-runner --format '{{.Status}}'\" — Exited(130) is the 19 Nov cause, and a start is not a fix until the reason it died is read. Then ls -lt /volume1/docker/ERP-BACKUPS/care/database/intraday | head -5.",
          metadata,
        };
      }

      // CARE's own dumps are fine but the gate failed: the producer is healthy
      // for one app and broken for another, which is a real fault on the box
      // even though the clinic's data is currently safe.
      if (s.rc !== 0) {
        return {
          status: "WARNING",
          message: `care=fresh (${care.ageHours ?? "?"} h old, limit ${s.limitHours} h) but the gate exited 1${otherClause}`,
          recommendedAction: `Read the newest line of the gate's own log: bash -l -c "docker logs --tail 5 erp-backup-freshness".${othersBreached.length ? "" : " The record says a breach with no app named, which means the file was hand-edited or written by an older version of the script."}`,
          metadata,
        };
      }

      const appList = Object.entries(s.apps)
        .map(([k, v]) => `${k}=${v.ageHours === null ? v.verdict : `${v.verdict} ${v.ageHours}h`}`)
        .join(", ");
      return {
        status: "PASS",
        message: `the independent gate checked the dump tree ${humanAge(ageMinutes)} ago and CARE's newest dump is ${care.ageHours} h old (limit ${s.limitHours} h), non-empty and hashed; ${appList}. This proves the dumps exist on the box — not that a copy left it, which is Duplicati's own console.`,
        metadata,
      };
    },
  },

  // ── I. DOCKER DAEMON (host probe record) ───────────────────────────────────
  // dockerd is the one thing this clinic's outage history keeps pointing at that
  // nothing on this page could see. Five restart incidents, every one after
  // closing: 2026-10-30 21:03, 11-04 21:37, 11-07 02:21, 11-10 00:04, 11-12
  // 01:42 IST — each found by the desk in the morning, hours after the last
  // person who could act had gone home. Answering "did the daemon do something
  // bad last night?" took /var/run/docker.pid mtimes, systemd properties and
  // per-tick guard logs, which is exactly what it cost on 2026-11-13. The host
  // probe samples the daemon every 5 minutes so that question becomes a reading
  // on this page instead of a reconstruction.
  //
  // It reads the probe's file rather than the docker socket: the socket is root
  // over the whole box, and a file the HOST writes stays truthful when care-api
  // is itself the broken thing.
  {
    id: "ops.docker_daemon", name: "Docker daemon", category: "storage_backup", required: false,
    run: async (ctx) => {
      if (!ctx.daemonState) {
        return { status: "SKIPPED", message: "no docker-daemon probe record on this host (this light is for the NAS deploy)" };
      }
      const s = ctx.daemonState();
      if (!s) {
        return {
          status: "UNKNOWN",
          message: "the probe directory is mounted but holds no readable docker-daemon record — docker-daemon-probe.sh is not installed there, or has never finished a tick",
          recommendedAction: "On the NAS: ls -l /volume1/docker/care-deploy-logs/docker-daemon-state, then run sh /volume1/docker/care-erp-github/docker-daemon-probe.sh once and read the line it prints",
        };
      }

      const nowS = Math.round(ctx.now.getTime() / 1000);
      const ageMinutes = Math.max(0, Math.round((nowS - s.atSeconds) / 60));
      const darkSeconds = s.downSince === null ? null : Math.max(0, nowS - s.downSince);
      const eventAge = s.event.atSeconds === null
        ? null
        : Math.max(0, Math.round((nowS - s.event.atSeconds) / 60));
      const metadata = {
        ageMinutes,
        // Carried for the daily summary: only this check knows its own staleness
        // threshold, and the page must not turn a two-hour-old "down" record into
        // a live-outage alert when the truth is that nobody has sampled since.
        stale: ageMinutes > ctx.thresholds.daemonStaleMinutes,
        ping: s.ping,
        pingRc: s.pingRc,
        liveRestore: s.liveRestore,
        serverVersion: s.serverVersion,
        daemonUptimeSeconds: s.daemonStart === null ? null : Math.max(0, nowS - s.daemonStart),
        darkSeconds,
        eventKind: s.event.kind,
        eventAgeMinutes: eventAge,
        eventOpen: s.event.open,
        eventDarkSeconds: s.event.darkSeconds,
        eventStamps: s.event.stamps,
        containersRunning: s.containersRunning,
        containersSeen: s.containersSeen,
      };
      const engine = s.serverVersion ? `, engine ${s.serverVersion}` : "";

      // A sample this host stopped refreshing makes every other field a claim
      // about the past, so staleness is checked FIRST: the daemon may have come
      // back an hour ago and this file would still be saying it refused. The
      // guard's light dies the same way, so both thresholds are 15 min and both
      // go red on the same morning for the same reason.
      if (ageMinutes > ctx.thresholds.daemonStaleMinutes) {
        return {
          status: "FAIL",
          message: `the daemon probe has not written a sample in ${humanAge(ageMinutes)}, so nothing here describes dockerd any more — its crontab entry is gone (DSM rewrites /etc/crontab when a Task Scheduler job is saved)`,
          recommendedAction: "As root on the NAS: grep docker-daemon-probe /etc/crontab, re-add the */5 line, then synosystemctl restart crond. Proof it runs again: sh /volume1/docker/care-erp-github/docker-daemon-probe.sh && cat /volume1/docker/care-deploy-logs/docker-daemon-state",
          metadata,
        };
      }

      // "down" is a PROVED refusal to answer (curl could not connect, or timed
      // out), never a probe that could not tell — that is the UNKNOWN below.
      if (s.ping === "down") {
        return {
          status: "FAIL",
          message: `dockerd is not answering${darkSeconds === null ? "" : ` (no reply for ${humanDuration(darkSeconds)})`} — curl rc=${s.pingRc ?? "unknown"}. While the daemon is down the desk can still open pages served from disk, but /api/* fails: the embedded DNS that resolves "api" for care-web is served by dockerd, and every container can report Up (healthy) at the same time (measured 2026-11-12, ~1,000 failed lookups in 15 min).`,
          recommendedAction: "As abinash: /volume1/docker/care-erp-github/recover-after-daemon-restart.sh --check, then --fix only if it names a service that does not resolve. Expect a Container Manager daemon reload to take ~35 min of silence — that is the reload, not a hang, so do not start a second one.",
          metadata,
        };
      }
      if (s.ping === "unknown") {
        return {
          status: "UNKNOWN",
          message: `the probe could not tell whether dockerd answers (curl rc=${s.pingRc ?? "unknown"}) — that is not an outage and it is not health either`,
          recommendedAction: "Run sh /volume1/docker/care-erp-github/docker-daemon-probe.sh once as the user cron runs it, and read the line it prints: this light needs GNU curl with --unix-socket (7.86 measured on this box).",
          metadata,
        };
      }

      const kindPhrase =
        s.event.kind === "boot" ? "the NAS rebooted, and dockerd came up with it"
        : s.event.kind === "daemon" ? "dockerd restarted"
        : s.event.kind === "stall" ? "dockerd stopped answering and recovered without becoming a new process"
        : "the probe recorded a daemon event it cannot name";
      // Saying the length is unknown, rather than 0, is the whole point: an
      // unobserved outage is a gap in this probe's evidence, not a short outage.
      const darkClause = s.event.darkSeconds !== null
        ? ` and did not answer for ${humanDuration(s.event.darkSeconds)}`
        : " and the probe never saw it refuse, so how long it was dark is unknown (it came back between two ticks, or the probe was not running then)";
      const stampsClause = s.event.stamps
        ? `; ${s.event.stamps.changed}/${s.event.stamps.compared} ERP containers have a different start stamp across it — this probe cannot tell a daemon kill from the recovery script's own restart or a deploy's recreate, so it reports the change and names no cause`
        : "; the ERP container stamps could not be compared across it";
      const engineClause =
        s.serverVersion && s.event.serverVersion && s.serverVersion !== s.event.serverVersion
          ? `; the engine also changed (${s.event.serverVersion} at the event, ${s.serverVersion} now), which a Container Manager package upgrade explains`
          : "";
      const recentEvent =
        eventAge !== null && eventAge <= ctx.thresholds.daemonIncidentNoticeHours * 60 ? eventAge : null;

      // live-restore is the difference between a daemon restart costing the
      // clinic a dark window and costing it the whole morning: with it OFF every
      // container is stopped and stays stopped (2026-11-10: 20 containers across
      // 11 projects still exited hours later, found by the owner). Read from the
      // running daemon, so this is the fact and not the config file's intention —
      // and dockerd.json is root 0600, which nothing here needs.
      if (s.liveRestore === "off") {
        return {
          status: "FAIL",
          message: `live-restore is OFF in the running daemon${engine}, so the next dockerd restart stops every container and none of them come back on their own — that is the 2026-11-10 incident, 20 containers still down hours later.${recentEvent !== null ? ` And it happened: ${kindPhrase} ${humanAge(recentEvent)} ago${darkClause}${stampsClause}` : ""}`,
          recommendedAction: "Read-only first: as root, grep live-restore /var/packages/ContainerManager/etc/dockerd.json. Then plan instead of pasting: measured 2026-11-12, the restart that INSTALLS live-restore still stops every container, because the running daemon is the one that decides on shutdown — it needs an approved window, not a command typed into a terminal.",
          metadata,
        };
      }

      if (recentEvent !== null) {
        return {
          status: "WARNING",
          message: `${kindPhrase} ${humanAge(recentEvent)} ago${darkClause}${stampsClause}${engineClause}; live-restore was ${s.event.liveRestore} at the time${s.event.open ? ", and the probe still marks that window open although dockerd answers now — the tick that should have closed it never ran" : ""}`,
          recommendedAction: "Nothing to repair if the clinic is answering now. To see what happened and what was done: tail -5 /volume1/docker/care-deploy-logs/docker-daemon-events and the newest recover-*.log beside it.",
          metadata,
        };
      }

      const uptimeClause = s.daemonStart === null
        ? "the daemon's start instant was unreadable"
        : `dockerd has been up ${humanDuration(Math.max(0, nowS - s.daemonStart))}`;
      const lastKnown = eventAge === null
        ? "no daemon incident recorded yet"
        : `last daemon incident ${humanAge(eventAge)} ago, outside the ${ctx.thresholds.daemonIncidentNoticeHours} h notice window`;

      return {
        status: "PASS",
        message: `${uptimeClause}${engine}, live-restore ${s.liveRestore === "unknown" ? "unreadable (not assumed to be on)" : s.liveRestore}, ${
          s.containersRunning !== null && s.containersSeen !== null && s.containersSeen > 0
            ? `${s.containersRunning}/${s.containersSeen} ERP containers running`
            : "ERP containers unreadable on that tick"
        }, ${lastKnown}`,
        metadata,
      };
    },
  },

  // ── J. UNATTENDED RECOVERY ─────────────────────────────────────────────────
  // The daemon-restart recovery is armed by one hand-added line in the NAS's
  // /etc/crontab, and DSM's Task Scheduler rewrites that file from its own
  // database every time a scheduled task is added or edited in the UI. That is a
  // silent, total disable, so this reads the guard's own tick record instead of
  // trusting that the line typed at 22:43 is still there tomorrow night.
  {
    id: "ops.recovery_guard", name: "Unattended recovery guard", category: "storage_backup", required: false,
    run: async (ctx) => {
      if (!ctx.guardState) {
        return { status: "SKIPPED", message: "no recovery-guard status directory on this host (this light is for the NAS deploy)" };
      }
      const s = ctx.guardState();
      if (!s) {
        return {
          status: "UNKNOWN",
          message: "the guard directory is mounted but holds no readable tick record — recover-guard.sh is not installed there, or has never run",
          recommendedAction: "On the NAS: ls -l /volume1/docker/care-deploy-logs/recover-guard-state /volume1/docker/care-erp-github/recover-guard.sh",
        };
      }
      const ageMinutes = Math.max(0, Math.round((ctx.now.getTime() / 1000 - s.atSeconds) / 60));
      const metadata = { ageMinutes, rc: s.rc, lockStreak: s.lockStreak };

      // A recovery that RAN and FAILED stays failed: the guard refuses every
      // further tick until someone says otherwise, which also freezes its tick
      // record. Report that first — calling it mere staleness would send him
      // hunting a cron problem he does not have.
      if (s.rc === "5" || s.rc === "6" || s.rc === "7" || s.rc === "8") {
        return {
          status: "FAIL",
          message: `the last recovery attempt FAILED (rc=${s.rc}) ${humanAge(ageMinutes)} ago, so the guard is disarmed and will not touch the clinic again until recover-guard-ack exists`,
          recommendedAction: "Read the newest recover-*.log in /volume1/docker/care-deploy-logs, fix the cause, then as root: touch /volume1/docker/care-deploy-logs/recover-guard-ack",
          metadata,
        };
      }
      if (ageMinutes > ctx.thresholds.guardStaleMinutes) {
        return {
          status: "FAIL",
          message: `recovery guard has not ticked in ${humanAge(ageMinutes)} — its crontab entry is gone (DSM rewrites /etc/crontab when a Task Scheduler job is saved)`,
          recommendedAction: "As root on the NAS: grep recover-guard /etc/crontab, re-add the */5 line, then synosystemctl restart crond",
          metadata,
        };
      }
      switch (s.rc) {
        case "0":
          return { status: "PASS", message: `armed — last tick ${humanAge(ageMinutes)} ago, ERP healthy`, metadata };
        case "3":
          if (s.lockStreak >= ctx.thresholds.guardLockStuckTicks) {
            return {
              status: "FAIL",
              message: `the guard has been blocked by the deploy lock for ${s.lockStreak} ticks in a row (${humanAge(ageMinutes)} since its last look) — a stale lock disables it as completely as a deleted crontab line`,
              recommendedAction: "Check the holder's pid in /tmp/care-deploy.lock/pid; only if that pid is dead: rm -f /tmp/care-deploy.lock/pid && rmdir /tmp/care-deploy.lock",
              metadata,
            };
          }
          return {
            status: "PASS",
            message: `armed — standing down while a deploy holds the lock (${s.lockStreak}/${ctx.thresholds.guardLockStuckTicks} ticks)`,
            metadata,
          };
        case "4":
          return {
            status: "WARNING",
            message: `the guard found the ERP down for a DIFFERENT reason than a daemon restart (${humanAge(ageMinutes)} ago) — restarting the containers would not have helped`,
            recommendedAction: "Open Operational health and read the care-api logs; this guard deliberately does not act on it.",
            metadata,
          };
        case "9":
          return {
            status: "WARNING",
            message: `the guard could not run its own probe ${humanAge(ageMinutes)} ago (daemon still loading, or the port unreachable) — no action taken`,
            metadata,
          };
        // 11, 12 and 13 are the codes recover-guard.sh logs and this panel did
        // not know: each one landed on `default:` and read "unexpected rc=",
        // which is the same as telling him the guard misbehaved when it reported
        // exactly what it is built to report.
        case "11":
          // WARNING, not FAIL, and only because the daemon-down light above
          // already FAILs while dockerd is silent. Two reds for one outage would
          // make the summary look like two problems.
          return {
            status: "WARNING",
            message: `the guard stood down ${humanAge(ageMinutes)} ago because dockerd does not answer its socket — containers are up on live-restore and the ERP 502s from nginx's dead resolver, and every action this script family has is a daemon call, so none of them can run`,
            recommendedAction: "As root on the NAS: /volume1/docker/care-erp-github/recover-stalled-daemon.sh (read-only — it prints the daemon's age against its bound), then the same with --act only past the bound. Two bounds since 2026-11-30: 4,500 s for a MainPID that exists and is loading, 300 s for the unit having no process at all, which is not a load and never finishes. Deliberate restarts measure 18-33 min; unattended crash starts measured 41m45s, 61m15s and 64m19s, which is why escalating early restarts the hour-long clock from zero.",
            metadata,
          };
        case "12":
          return {
            status: "WARNING",
            message: `the ERP is answering again ${humanAge(ageMinutes)} ago but the imaging viewer will not serve /dicom-web, so no study opens. NOT disarmed: the billing desk is protected and a viewer restart cannot damage a database`,
            recommendedAction: "Read the imaging lines at the end of the newest recover-*.log in /volume1/docker/care-deploy-logs, then docker logs --tail 80 care-ohif. Inside clinic peak hours the guard holds the Orthanc restart on purpose — it cuts the C-STORE a scanner is mid-way through — so run the command that log prints by hand if films are needed now.",
            metadata,
          };
        case "13":
          return {
            status: "WARNING",
            message: `CARE is answering again ${humanAge(ageMinutes)} ago but the HOPE bill desk will not serve /api/health, so its patients cannot be billed. NOT disarmed: HOPE is a separate compose project on this daemon, and the disarm set is written around CARE's database, which this leg does not touch`,
            recommendedAction: "Read the HOPE lines at the end of the newest recover-*.log: they print what hope_hospital_app resolves, the reverse lookup that separates a missing alias from a dead network, and the database container id and volume before and after. If the log says the alias was NOT missing, restarting hope_hospital_db would bounce a working database — read docker logs --tail 80 hope_hospital_app instead.",
            metadata,
          };
        default:
          return { status: "UNKNOWN", message: `guard last ticked ${humanAge(ageMinutes)} ago with unexpected rc=${s.rc}`, metadata };
      }
    },
  },

  // ── LAN CERTIFICATE EXPIRY (the guard's own leg; still section H) ──────────
  // WHY THIS LIGHT EXISTS WHEN A RENEWAL JOB ALREADY RUNS WEEKLY
  // The renewal writes a verdict file whose verdict is OK or FAIL, and FAIL only
  // means "nginx is not serving the file on disk". `want` is read from the copied
  // certificate and `got` from a live handshake, so if the Cloudflare token dies
  // then acme.sh renews nothing, the copy step copies the SAME old certificate,
  // installed still equals served, and the record reads
  // hope.caredeoghar.com=OK(4 d) — a green word over a cert four days from
  // expiry. Nothing on the page read the number in the brackets, and nothing read
  // the age of the file it was written in. This light reads both.
  //
  // WHY THE PIN MAKES THIS WORSE THAN A NORMAL EXPIRY
  // The desk PCs resolve these names to the NAS through their own hosts file, so
  // a dead certificate here is not a redirect or a slow fallback — it is a hard
  // TLS error on a machine that can no longer find the tunnel. That is why this
  // light FAILs on a number rather than warning on a word.
  {
    id: "ops.cert_freshness", name: "LAN certificate expiry", category: "storage_backup", required: false,
    run: async (ctx) => {
      if (!ctx.certFreshness) {
        return { status: "SKIPPED", message: "no cert-freshness record directory on this host (this light is for the NAS deploy)" };
      }
      const s = ctx.certFreshness();
      if (!s) {
        return {
          status: "UNKNOWN",
          message: "the deploy-log directory is mounted but holds no readable cert-freshness record — the recover-guard.sh on this box predates this leg, or its cert block could not write",
          recommendedAction: "As root on the NAS: ls -l /volume1/docker/care-deploy-logs/cert-freshness-state /volume1/docker/hope-lan/last-renew-status.txt, then git -C /volume1/docker/care-erp-github/care-on-synology1 log --oneline -1 -- recover-guard.sh. The guard cron runs a SYMLINK into that checkout, so a branch that was never fetched simply has no cert leg to run.",
        };
      }
      const nowS = Math.round(ctx.now.getTime() / 1000);
      const legAgeMinutes = Math.max(0, Math.round((nowS - s.atSeconds) / 60));
      const entries = Object.entries(s.names);
      const numeric = entries.map(([, v]) => v.daysLeft).filter((d): d is number => d !== null);
      const shortest = numeric.length ? Math.min(...numeric) : null;
      const badNames = entries.filter(([, v]) => v.verdict === "FAIL" || v.daysLeft === null);
      const lowNames = entries.filter(([, v]) => v.daysLeft !== null && v.daysLeft < ctx.thresholds.certWarnDaysLeft);
      const show = (list: Array<[string, OpsCertName]>) =>
        list.map(([h, v]) => `${h}=${v.verdict === "FAIL" ? "FAIL" : "OK"}(${v.daysLeft ?? "unknown"} d)`).join(", ");
      const metadata = {
        legAgeMinutes,
        legStatus: s.status,
        renewAgeHours: s.renewAgeHours,
        renewAtSource: s.renewAtSource,
        shortestDaysLeft: shortest,
        warnDaysLeft: ctx.thresholds.certWarnDaysLeft,
        staleHours: ctx.thresholds.certRenewStaleHours,
        names: Object.fromEntries(entries.map(([h, v]) => [h, `${v.verdict}:${v.daysLeft ?? "unknown"}`])),
      };

      // The leg lives inside the guard's own 5-minute tick, so it goes quiet for
      // exactly the reason the guard light already reports. UNKNOWN rather than
      // FAIL here: two reds for one dead crontab line makes one outage look like
      // two faults, and a stale cert number must never be shown as a current one.
      if (legAgeMinutes > ctx.thresholds.guardStaleMinutes) {
        return {
          status: "UNKNOWN",
          message: `the cert leg has not written a record in ${humanAge(legAgeMinutes)}, so the expiry number it last stored is from ${humanAge(legAgeMinutes)} ago rather than from now — the recovery guard's own crontab entry is the thing that died`,
          recommendedAction: "As root on the NAS: grep recover-guard /etc/crontab, re-add the */5 line, then synosystemctl restart crond. DSM rewrites /etc/crontab whenever a Task Scheduler job is saved, which is how this entry has gone missing twice already.",
          metadata,
        };
      }

      if (entries.length === 0) {
        return {
          status: "FAIL",
          message: s.status === "no-record"
            ? "the renewal job has never written its verdict file, so nothing on this box proves any LAN certificate is still valid — the hope-lan directory is there and the record is not"
            : "the renewal record exists but scores no certificate, which means the job wrote its app-answer rows and never finished the installed-versus-served comparison for any name — the certificate question is unanswered, not answered well",
          recommendedAction: "As root on the NAS: synoschedtask --get id=3, then tail -40 /volume1/docker/hope-lan/renew.log. To run the cycle now: synoschedtask --run id=3 check_time=0 check_status=0 — without those two flags the command returns 0 and does nothing, which is how a dead schedule stays invisible for a month.",
          metadata,
        };
      }

      // A FAIL row is a different fault from a short life, and it is the more
      // urgent one: the renewal may have succeeded perfectly into the file while
      // DSM keeps serving the old certificate from the store nobody rewrote.
      //
      // The sentence is built from which kind of bad row this is, because they
      // need opposite answers. `FAIL` means the job compared two certificates and
      // they differed; an `unknown` life means its own handshake got nothing back,
      // which is nginx not answering for that name rather than a stale install.
      // Saying "serves something other than the file on disk" over the second
      // shape would send him to the certificate stores to fix a listener.
      if (badNames.length) {
        const unserved = badNames.filter(([, v]) => v.verdict === "FAIL").map(([h]) => h);
        const unmeasured = badNames.filter(([, v]) => v.daysLeft === null).map(([h]) => h);
        const fault = [
          unserved.length
            ? `what nginx serves for ${unserved.join(", ")} is not what is on disk`
            : "",
          unmeasured.length
            ? `${unmeasured.join(", ")} gave the job's own handshake no certificate, so it has no measurable life here at all`
            : "",
        ].filter(Boolean).join("; ");
        return {
          status: "FAIL",
          message: `${show(badNames)} — ${fault}${shortest === null ? "" : ` (the shortest measurable life elsewhere is ${shortest} d)`}, so the desk is trusting a certificate this box cannot prove`,
          recommendedAction: "DSM keeps a reverse-proxy certificate in TWO stores that must both be rewritten; getting this box's identifiers without guessing: grep -n 'SRV=\\|ARC=\\|U=' /volume1/docker/hope-lan/renew-certs.sh, compare the served date with echo | openssl s_client -connect 127.0.0.1:443 -servername <name> 2>/dev/null | openssl x509 -noout -enddate, then re-run the whole job rather than the install by hand: synoschedtask --run id=3 check_time=0 check_status=0. A `unknown d` row instead means its own handshake returned nothing at all, which is nginx not serving that name, not a certificate problem.",
          metadata,
        };
      }

      if (lowNames.length) {
        return {
          status: "FAIL",
          message: `${show(lowNames)} — under the ${ctx.thresholds.certWarnDaysLeft} d bound, which is three of this box's weekly renewal cycles, so renewals have been silently not happening. A pinned desk does not fall back when this expires: it stops loading, with a certificate error`,
          recommendedAction: "As root on the NAS: sh /volume1/docker/hope-lan/renew-certs.sh && cat /volume1/docker/hope-lan/last-renew-status.txt — that script issues, installs into both DSM stores and reloads nginx, so running it whole is the fix rather than acme.sh alone. If the days do not move, the token in /volume1/docker/hope-lan/.cf-token is the thing that died: test it against the Cloudflare API before touching acme.sh, and never print its contents.",
          metadata,
        };
      }

      // The numbers are fine and the evidence is old: this is the shape where a
      // deleted schedule reads as a healthy clinic for exactly 10 more days.
      if (s.renewAgeHours === null) {
        return {
          status: "WARNING",
          message: `${show(entries)} all clear, but the record carries no usable timestamp (source: ${s.renewAtSource}), so nothing here proves when the renewal last ran`,
          recommendedAction: "As root on the NAS: head -1 /volume1/docker/hope-lan/last-renew-status.txt — the leading stamp is what this light reads, and ls -l shows whether the file itself has a sane mtime.",
          metadata,
        };
      }
      if (s.renewAgeHours > ctx.thresholds.certRenewStaleHours) {
        return {
          status: "FAIL",
          message: `every certificate in the record looks fine (${show(entries)}) but the renewal job last finished ${humanAge(Math.round(s.renewAgeHours * 60))} ago, past its own weekly cycle plus slack — a schedule that stopped cannot renew a certificate that has not expired yet, and this number is a claim about the past`,
          recommendedAction: "As root on the NAS: synoschedtask --get id=3 (read Next Trigger — a past one with no new record is the proof), then synoschedtask --run id=3 check_time=0 check_status=0 to force a cycle. Plain --run id=3 answers rc=0 and skips the job.",
          metadata,
        };
      }

      return {
        status: "PASS",
        message: `${entries.length} LAN certificate(s) clear the ${ctx.thresholds.certWarnDaysLeft} d bound — ${show(entries)}, shortest ${shortest} d, measured ${humanAge(Math.round((s.renewAgeHours ?? 0) * 60))} ago by the renewal job`,
        metadata,
      };
    },
  },
  {
    // The pins in docker-compose.override.yml are the only thing standing between a
    // wedged dockerd and an ERP that cannot find its own database. Compose stops
    // merging that file the moment any -f argument is passed, so any hand-run
    // recreate through that form silently removes them while the file stays
    // committed, correct and right there in the deploy directory. Measured on the
    // NAS 2026-11-30: the plain form renders 4 pinned addresses and 4 extra_hosts
    // blocks, `-f docker-compose.yml` renders none of either — and a care-api
    // recreate at 21:19 on 2026-11-29, from an ad-hoc script that passed exactly
    // that, left both containers with an empty ExtraHosts list nothing reported for
    // a day.
    //
    // FAIL on a dropped pin rather than warning: the ERP answers normally across
    // the gap, so this light is the only place the fault surfaces at all, and the
    // outage it is preventing took 27 minutes off the billing desk last time.
    id: "ops.static_addressing",
    name: "Static container addressing",
    // The same group the other four host-side lights are in: this is a fact about
    // the NAS deploy box, not about a patient-visible service.
    category: "storage_backup",
    required: false,
    run: async (ctx) => {
      if (!ctx.staticPins) {
        return {
          status: "SKIPPED",
          message: "no deploy-log record directory on this host, so there is no pin record to read (this light is for the NAS deploy)",
        };
      }
      const s = ctx.staticPins();
      if (!s) {
        return {
          status: "UNKNOWN",
          message: "the deploy-log directory is mounted but holds no readable static-pins record — the recover-guard.sh on this box predates this leg, or its pin block could not write",
          recommendedAction: "As root on the NAS: ls -l /volume1/docker/care-deploy-logs/static-pins-state, then git -C /volume1/docker/care-erp-github/care-on-synology1 log --oneline -1 -- recover-guard.sh. The guard cron runs a SYMLINK into that checkout, so a branch that was never fetched has no pin leg to run.",
        };
      }
      const nowS = Math.round(ctx.now.getTime() / 1000);
      const legAgeMinutes = Math.max(0, Math.round((nowS - s.atSeconds) / 60));
      const metadata = {
        legAgeMinutes,
        legStatus: s.status,
        file: s.file,
        project: s.project,
        containers: s.containers,
        graded: s.rows,
        skipped: s.skipped,
        stale: s.stale,
        missing: s.missing,
        wrong: s.wrong,
        missingRows: s.missingRows,
        wrongRows: s.wrongRows,
        staleRows: s.staleRows,
      };

      // Same division the cert leg makes: one dead crontab line must not become two
      // reds, and a stale pin sample is not a current one.
      if (legAgeMinutes > ctx.thresholds.guardStaleMinutes) {
        return {
          status: "UNKNOWN",
          message: `the pin leg has not written a record in ${humanAge(legAgeMinutes)}, so the addressing it last stored describes a state from ${humanAge(legAgeMinutes)} ago rather than now — the recovery guard's own crontab entry is the thing that died`,
          recommendedAction: "As root on the NAS: grep recover-guard /etc/crontab, re-add the */5 line, then synosystemctl restart crond.",
          metadata,
        };
      }

      // Instrument faults first, and none of them is a clinic red: the leg could not
      // establish the comparison, so it has no verdict to fail on.
      if (s.status === "docker-unavailable") {
        return {
          status: "UNKNOWN",
          message: `the pin leg could not list any container for project ${s.project || "unknown"}, so it compared nothing — on this box that is usually the daemon being wedged rather than the project being gone, which the daemon light above reports on its own`,
          recommendedAction: `As the deploy user: docker ps -a --filter label=com.docker.compose.project=${s.project || "care-erp-github"} --format '{{.Names}}'. If that answers, the leg timed out rather than found nothing.`,
          metadata,
        };
      }
      if (s.status === "no-expectations" || s.status === "no-tally") {
        return {
          status: "UNKNOWN",
          message: `the override file at ${s.file || "the deploy path"} yielded ${s.rows} pin(s) for the leg to grade, which means it was unreadable or reshaped rather than emptied — the leg refuses to read an empty expectation list as a healthy stack`,
          recommendedAction: `As the deploy user: ls -l ${s.file}, then grep -n 'ipv4_address\\|extra_hosts' ${s.file}. The leg parses block-style YAML, so a flow-style rewrite of the networks map reads as no pins at all.`,
          metadata,
        };
      }
      if (s.status === "no-running-pins") {
        return {
          status: "UNKNOWN",
          message: `the override file declares pins but no container in project ${s.project || "?"} belongs to any of those services, so there was nothing to grade — either the stack is not deployed under this project name or the leg is pointed at the wrong project`,
          recommendedAction: `As the deploy user: docker ps -a --filter label=com.docker.compose.project=${s.project || "care-erp-github"} --format '{{.Names}} {{.Label "com.docker.compose.service"}}'.`,
          metadata,
        };
      }
      if (s.status === "no-file") {
        return {
          status: "FAIL",
          message: `docker-compose.override.yml is not at ${s.file || "the deploy path"} at all, so nothing on this box declares the static addresses or the per-container /etc/hosts entries — every service name is going through Docker's embedded DNS, which is served by dockerd`,
          recommendedAction: "As the deploy user: ls -l /volume1/docker/care-erp-github/care-on-synology1/, then git -C /volume1/docker/care-erp-github/care-on-synology1 status --short docker-compose.override.yml. It is a tracked file, so a missing copy comes back with git checkout -- docker-compose.override.yml, and it only takes effect through the plain compose form: docker compose -p care-erp-github up -d --no-deps api web.",
          metadata,
        };
      }

      const listed = (rows: string[]) => rows.join(", ");
      if (s.missing > 0) {
        return {
          status: "FAIL",
          message: `${s.missing} of ${s.rows} pin(s) the override file declares are absent from the running containers (${listed(s.missingRows)}), so those names resolve through Docker's embedded DNS — which dockerd serves, and which is what failed on 2026-11-22 while the api container itself stayed healthy. The ERP looks normal right now; that is the trap.`,
          recommendedAction: `From ${s.file.replace(/\/[^/]+$/, "")} as the deploy user, the PLAIN form with no -f argument: docker compose -p ${s.project || "care-erp-github"} up -d --no-deps api web. Any -f argument stops docker-compose.override.yml being merged, which is how the pins came off. Take the deploy lock first (mkdir /tmp/care-deploy.lock), and prove it after with: docker inspect --format '{{.HostConfig.ExtraHosts}}' care-api`,
          metadata,
        };
      }
      if (s.wrong > 0) {
        return {
          status: "FAIL",
          message: `${s.wrong} pin(s) are present in the containers but carry a different address than the override file declares (${listed(s.wrongRows)}) — one of the two has moved, and a container resolving a peer to an address nobody holds fails the same way a missing pin does, later and less obviously`,
          recommendedAction: `Decide which side is authoritative, then make them agree: cat ${s.file} against docker inspect --format '{{range .HostConfig.ExtraHosts}}{{.}} {{end}}' care-api. If the file is right, re-apply with the plain compose form (no -f). If the file is wrong, it is stale relative to the network and the next recreate will pin the wrong address.`,
          metadata,
        };
      }

      return {
        status: "PASS",
        message: `all ${s.rows} graded pin(s) are present in ${s.containers} container(s) of project ${s.project}, so no ERP request needs Docker's DNS${
          s.skipped > 0 ? ` (${s.skipped} declared for one-shot services with no container right now)` : ""
        }${
          s.stale > 0
            ? ` — and ${s.stale} more (${s.staleRows.join(", ")}) belong to a service whose container exists but is stopped, so nothing resolves through them today; the catch is that docker start brings such a helper back with whatever config it was created with`
            : ""
        }`,
        metadata,
      };
    },
  },
];

export interface BuildReportOptions {
  includeOptional: boolean;
  timeoutMs: number;
  trigger: OpsRunTrigger;
}

/** Run every check against the injected context and roll up to one report. */
export async function buildOperationsReport(ctx: OpsCtx, opts: BuildReportOptions): Promise<OpsHealthReport> {
  const started = Date.now();
  const checks: OpsCheck[] = await runAllChecks(CHECK_DEFS, ctx, {
    includeOptional: opts.includeOptional, timeoutMs: opts.timeoutMs, now: ctx.now,
  });
  return {
    overall: aggregateOverall(checks),
    generatedAt: ctx.now.toISOString(),
    durationMs: Date.now() - started,
    trigger: opts.trigger,
    version: ctx.version,
    checks,
    summary: summarize(checks),
  };
}
