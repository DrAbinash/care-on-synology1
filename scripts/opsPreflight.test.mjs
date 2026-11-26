// ============================================================================
// I12-A — the ops preflight gate, tested as a decision-maker, not a printer.
//
// Every scenario here is one synthetic production state: a box whose backup is
// thirty hours old, whose DATABASE_URL points at the wrong clinic's schema,
// whose compose file lost the ENABLE_SCHEDULERS line, whose .env still carries a
// placeholder password, whose HOPE instance still acknowledges films it cannot
// store. The claim under test is not "the script produced output" but "the
// script reached the correct verdict, and refused to treat missing evidence as a
// pass".
//
// The fixture is a real directory of real files, because the gate's own job is
// to read and parse them; only the external commands it shells out to (git,
// psql, docker, and the node scripts it reuses rather than re-implements) are
// answered by a router. Nothing here touches a real database, a real NAS or a
// real patient row.
// ============================================================================
import {
  mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
  CARE_EMITTED_EVENTS,
  EVIDENCE_FILE,
  FAIL,
  HOPE_UNSUPPORTED_EVENTS,
  INSUFFICIENT_EVIDENCE,
  NOT_APPLICABLE,
  NOT_READY,
  PASS,
  READY,
  REQUIRED_CHECK_IDS,
  REQUIRED_ENV,
  UNKNOWN,
  DRIFT_EXEMPT,
  checkConfigDrift,
  configCopies,
  censusTableCount,
  CENSUS_LINE_RE,
  makeContext,
  auditSidecar,
  credentialShaped,
  hopeEventContractHolds,
  main,
  renderText,
  runPreflight,
} from "./ops-preflight.mjs";

const GOOD_SECRET = "synthetic-strong-value-never-a-real-one-32ch";
const SENTINEL = "SENTINEL-SECRET-DO-NOT-PRINT-9b2c1d";
const NOW = Date.UTC(2026, 9, 15, 12, 0, 0);
// seedTree stamps the artifact this many hours before NOW unless a case asks for a
// different age. See the note in seedTree for why the stamp is never the wall clock.
const DEFAULT_ARTIFACT_AGE_HOURS = 6;
const HEAD_SHA = "a".repeat(40);

/** The Container Manager identity a healthy production box reports. */
const TOPOLOGY = { project: "care-erp-github", dbVolume: "care_main_db_data" };
const DATABASE_URL = "postgresql://erp@127.0.0.1:59999/diagnostic_erp";

const ENV_TEMPLATE = {
  DB_USER: "erp",
  DB_PASSWORD: GOOD_SECRET,
  DB_NAME: "diagnostic_erp",
  JWT_SECRET: GOOD_SECRET,
  SESSION_SECRET: GOOD_SECRET,
  CRON_SECRET: GOOD_SECRET,
  INTERNAL_API_KEY: GOOD_SECRET,
  ENABLE_SCHEDULERS: "1",
  OBJECT_STORAGE_DIR: "/app/data/object-storage",
  PUBLIC_BASE_URL: "https://care.example",
  INTEGRATION_HOPE_CALLBACK_URL: "http://hope.example:7080/api/integration/care-callback",
  INTEGRATION_HOPE_SIGNING_SECRET: GOOD_SECRET,
  HOPE_PARTNER_KEY: GOOD_SECRET,
  HOPE_CARE_INTEGRATION_FORCE: "1",
  GIT_COMMIT: HEAD_SHA,
  GIT_BRANCH: "main",
  BUILD_DATE: "2026-10-15T03:00:00Z",
  ERP_VERSION: "2.0.0",
  BUILD_NUMBER: "41",
};

const COMPOSE = [
  "services:",
  "  db:",
  "    image: postgres:16",
  "  db-patch-v2:",
  "    build: .",
  "  schema-verify:",
  "    build: .",
  "  api:",
  "    environment:",
  "      ENABLE_SCHEDULERS: ${ENABLE_SCHEDULERS:-}",
  "      CRON_SECRET: ${CRON_SECRET:-}",
  "  web:",
  "    image: node:22",
  "",
  "volumes:",
  "  db_data:",
  "    external: true",
  "    name: care_main_db_data",
  "  object_storage:",
  "  uploads_data:",
  "",
].join("\n");

/** The live deploy program, as the drift scan sees it. */
const LIVE_DEPLOY_SH = "#!/bin/bash\n# live deploy program\ngit fetch origin main\n";
const LIVE_DOCKERFILE = "FROM node:22-bookworm-slim AS base\n";

/** The real emit sites, so the registry check is testing something true. */
const EMIT_SITES = {
  "artifacts/api-server/src/services/integration/emitReportToHope.ts":
    // CARE's actual form is a conditional — a scanner that only reads
    // `eventType: "literal"` misses both halves of it.
    'eventType: amendment ? "diagnostic_report.amended" : "diagnostic_report.finalised",\n',
  "artifacts/api-server/src/services/integration/outbox.ts":
    'if (row.eventType === "diagnostic_electronic_film.available") {\n',
  "artifacts/api-server/src/services/integration/criticalEscalation.ts":
    'eventType: "diagnostic_result.escalated",\neventType: "diagnostic_result.critical",\neventType: "diagnostic_order.created",\n',
  "artifacts/api-server/src/services/electronicFilm/hopeEmitter.ts":
    'eventType: "diagnostic_electronic_film.available",\n',
  "artifacts/api-server/src/services/integration/referralIngest.ts":
    'eventType: "diagnostic_referral.received",\neventType: "diagnostic_referral.cancelled",\n'
    + 'eventType: "diagnostic_sample.collected",\neventType: "diagnostic_study.completed",\n'
    + 'eventType: "diagnostic_order.item_status_changed",\neventType: "diagnostic_order.created",\n',
};

/**
 * The DSM side of the box, as `scripts/host-posture.mjs` reads it.
 *
 * Measured shapes from the 2026-11-26 outage probes, reduced to what the parsers
 * need: a `Command:` value whose punctuation DSM backslash-escapes, a readable
 * `CmdArgv:` twin, a multi-line bracket value, and the `[Line 426] get status for
 * task [N] failed.` warning that DSM prints ahead of every block and that is not a
 * field. The crontab is tab-separated like the real `/etc/crontab`.
 *
 * The root job's script path is the one this box really runs, and nothing here
 * creates it: `rootJobsOnWritableScripts` only stats it, and on Windows `stat.mode`
 * reports 0666 for any file that exists, so a seeded script would read as
 * world-writable there and not on Linux. Absent is the only answer the same on both.
 */
const HOST_DIR = "host";
const crontabLine = (schedule, user, command) => `${schedule}\t${user}\t${command}`;
const HEALTHY_CRONTAB = [
  'MAILTO=""',
  "PATH=/sbin:/bin:/usr/sbin:/usr/bin:/usr/syno/sbin:/usr/syno/bin:/usr/local/sbin:/usr/local/bin",
  crontabLine("*/5 * * * *", "root", "/volume1/docker/care-erp-github/recover-guard.sh >> /volume1/docker/care-deploy-logs/recover-guard.log 2>&1"),
  crontabLine("45 2 * * *", "root", "/usr/syno/bin/synoschedtask --run id=16"),
  "",
].join("\n");

/** `synoschedtask --get id=N`, verbatim in shape. */
const HEALTHY_TASKS = {
  1: [
    "[Line 426] get status for task [1] failed. ",
    "             User: [root]",
    "               ID: [1]",
    "             Name: [DSM Auto Update]",
    "            State: [disabled]",
    "            Owner: [root]",
    "              App: [SYNO.Update Center]",
    "          AppName: [Update Center]",
    "             Type: [weekly]",
    "     Days of week: [Sun,Thr]",
    "       Start date: [0/0/0]",
    "         Run time: [1]:[30]",
    "     Next Trigger: [2026-11-29 01:30]",
    "          CmdArgv: ['/usr/syno/sbin/synoupgrade' '--autoupdate']",
    "          Command: [\\/u\\s\\r\\/s\\y\\n\\o\\/s\\b\\i\\n\\/s\\y\\n\\o\\u\\p\\g\\r\\a\\d\\e\\ \\-\\-\\a\\u\\t\\o\\u\\p\\d\\a\\t\\e]",
    "",
  ].join("\n"),
  16: [
    "               ID: [16]",
    "             Name: [hope ERP nightly dump]",
    "            State: [enabled]",
    "            Owner: [root]",
    "              App: [SYNO.SDS.TaskScheduler.Script]",
    "          AppName: [#common:command_line#]",
    "             Type: [daily]",
    "       Start date: [0/0/0]",
    "         Run time: [2]:[45]",
    "     Next Trigger: [2026-11-27 02:45]",
    "          CmdArgv: []",
    "          Command: [docker exec hope_hospital_db \\",
    "pg_dump -U postgres -d hospital_erp -Fc \\",
    "> /volume1/docker/backups/postgres/hope/hope_erp_$(date +%F_%H-%M).dump]",
    "",
  ].join("\n"),
};

/** Counts, not layers: `docker system df` is never run by this gate, and the
 *  numbers here are the box's measured ones (26 Nov evening, after #1460). */
const lines = (n, make) => Array.from({ length: n }, (_, i) => make(i)).join("\n");
const HEALTHY_DOCKER = {
  images: lines(82, (i) => `img${String(i).padStart(3, "0")}`),
  dangling: lines(2, (i) => `dang${i}`),
  tags: [
    "care-erp-github-api:latest",
    "care-erp-github-web:latest",
    "care-erp-github-api:rollback-20261126T184512Z",
    "care-erp-github-web:rollback-20261126T184512Z",
    "care-erp-github-api:rollback-20261125T211804Z",
    "hope-hospital-api:latest",
  ].join("\n"),
  containers: lines(42, (i) => `ctr${String(i).padStart(3, "0")}`),
  exited: lines(7, (i) => `exi${i}`),
  volumes: lines(410, (i) => `vol${String(i).padStart(4, "0")}`),
};
// Task Scheduler blocks the box answers, rewritable per case by `seedTree`.
let hostTasks = HEALTHY_TASKS;
let hostDocker = HEALTHY_DOCKER;

/** What an operator who has actually done the work records. Dates are relative
 *  to the frozen NOW so freshness is exercised, not assumed. */
const HEALTHY_EVIDENCE = {
  restore_verification: {
    artifact: "caredeoghar_20261014_030000.sql.gz",
    verified_at: new Date(NOW - 6 * 3_600_000).toISOString(),
    passed: true,
    // The gate only calls a restore proof complete when the artifact's sidecar
    // bracketed it at dump time. The control box is one where that is true; the
    // cases where it is not are below, and they answer UNKNOWN.
    censusAttested: true,
    tables: 439,
    patients: 8123,
  },
  hope_receiver: {
    unsupported_event_refused: true,
    event_type: "diagnostic_electronic_film.available",
    checked_at: new Date(NOW - 20 * 86_400_000).toISOString(),
  },
  rollback: {
    previous_commit: HEAD_SHA,
    api_image: "sha256:aaaa",
    web_image: "sha256:bbbb",
    irreversible_migrations: [],
  },
};

/**
 * The census block `scripts/synology-nas-backup.sh` takes around its own dump and
 * writes into the `.meta` sidecar: one line per core table, per edge.
 *
 * The healthy fixture has to carry these lines because `restore.evidence` derives
 * its attestation from them and from nothing else — anyone can type
 * `"censusAttested": true` into the evidence file, so the gate reads the file the
 * 03:00 job produced instead. A fixture without them is a fixture for a box whose
 * backup job predates the census, and the control has to reach PASS.
 *
 * The table list is read out of the backup job rather than copied, so the fixture
 * cannot quietly census a table the job no longer does. The four numbers are
 * computed, not remembered: the ids are taken to run 1..n, so min=1, max=n,
 * sum=n(n+1)/2, and the after-edge is three rows longer because the clinic keeps
 * writing while a dump runs.
 */
const BACKUP_SH = readFileSync(new URL("./synology-nas-backup.sh", import.meta.url), "utf8");
const CENSUS_TABLES = (BACKUP_SH.match(/^CENSUS_TABLES_DEFAULT="([^"]+)"/m) ?? [])[1]?.trim().split(/\s+/) ?? [];

const censusEdge = (n) => `${n}|1|${n}|${(n * (n + 1)) / 2}`;

function censusSidecarLines(baseRows = 40) {
  const lines = [];
  CENSUS_TABLES.forEach((t, i) => {
    lines.push(`census_before.${t}=${censusEdge(baseRows + i)}`);
    lines.push(`census_after.${t}=${censusEdge(baseRows + i + 3)}`);
  });
  lines.push(`census_tables=${CENSUS_TABLES.join(" ")}`);
  return lines;
}

const SIDECAR_LINES = [
  "artifact=caredeoghar_20261014_030000.sql.gz",
  "created_utc=2026-10-14T03:00:00Z",
  "source_container=care-db",
  "source_database=diagnostic_erp",
  "server_version=PostgreSQL 16.14",
  "exporter=pg_dump",
  "schema_complete=true",
  "create_tables=439",
  "encrypted=no",
  `sha256_artifact=${"0".repeat(64)}`,
  ...censusSidecarLines(),
];

let root;
let backupDir;
let artifactPath;

function write(rel, text) {
  const full = path.join(root, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, text, "utf8");
  return full;
}

/**
 * Lay down a healthy tree. `knobs` is the whole test surface:
 *   env          — .env contents (undefined deletes a key)
 *   compose      — replacement docker-compose.yml text
 *   emitSites    — replacement emit-site map (used by T10)
 *   ageHours     — mtime of the newest backup artifact, hours before NOW
 *   withSidecar  — false to remove the .meta the backup job writes
 *   sidecarLines — replacement `.meta` lines (the job's `bytes=` line is still appended)
 *   evidence     — replacement ops-evidence.json object (null to remove it)
 *   ledger       — filenames the migration ledger claims are applied
 *   crontab      — replacement /etc/crontab text (null to make it unreadable)
 *   tasks        — replacement `synoschedtask --get` block map, keyed by id
 *   docker       — replacement census answers (null = docker did not answer)
 *   cores        — names to write into the fake volume root, stamped `coreAgeDays`
 */
function seedTree(knobs = {}) {
  const env = { ...ENV_TEMPLATE, ...(knobs.env ?? {}) };
  if (knobs.env) for (const [k, v] of Object.entries(knobs.env)) if (v === undefined) delete env[k];
  write(".env", Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  write("docker-compose.yml", knobs.compose ?? COMPOSE);
  write("deploy-synology.sh", knobs.deployScript ?? LIVE_DEPLOY_SH);
  write("Dockerfile", knobs.dockerfile ?? LIVE_DOCKERFILE);
  if (knobs.copies) for (const [rel, text] of Object.entries(knobs.copies)) write(rel, text);
  write("version.json", JSON.stringify({ version: "2.0.0", buildNumber: 41 }));
  write("migrations/20260101_a.sql", "CREATE TABLE public.thing (id int);\n");
  write("migrations/20260102_b.sql", "CREATE INDEX thing_id ON public.thing (id);\n");
  for (const [f, body] of Object.entries(knobs.emitSites ?? EMIT_SITES)) write(f, body);

  // The host surfaces `scripts/host-posture.mjs` reads. The router answers the
  // scheduler from `hostTasks`, which is reset here rather than passed in, so the
  // 20 per-id probes a run makes all see one fixture.
  hostTasks = knobs.tasks ?? HEALTHY_TASKS;
  if (knobs.crontab === null) rmSync(path.join(root, HOST_DIR, "crontab"), { force: true });
  else write(path.join(HOST_DIR, "crontab"), knobs.crontab ?? HEALTHY_CRONTAB);
  write(path.join(HOST_DIR, "synoinfo.conf"), knobs.synoinfo ?? 'enable_pkg_autoupdate_all="no"\npkg_autoupdate_all="no"\npkg_autoupdate_important="no"\n');
  mkdirSync(path.join(root, HOST_DIR, "volume1"), { recursive: true });
  for (const c of knobs.cores ?? []) {
    // Either a bare name (stamped `coreAgeDays`) or a [name, ageDays] pair, so one
    // fixture can hold a crash from this month beside one from before the cut.
    const [name, age] = Array.isArray(c) ? c : [c, knobs.coreAgeDays ?? 90];
    const full = path.join(root, HOST_DIR, "volume1", name);
    writeFileSync(full, "synthetic core bytes");
    const when = new Date(NOW - age * 86_400_000);
    utimesSync(full, when, when);
  }
  hostDocker = knobs.docker === null ? null : (knobs.docker ?? HEALTHY_DOCKER);

  artifactPath = path.join(backupDir, "caredeoghar_20261014_030000.sql.gz");
  writeFileSync(artifactPath, Buffer.from("synthetic gzip bytes"));
  if (knobs.withSidecar === false) {
    rmSync(`${artifactPath}.meta`, { force: true });
  } else {
    writeFileSync(`${artifactPath}.meta`, [...(knobs.sidecarLines ?? SIDECAR_LINES), `bytes=${readFileSync(artifactPath).length}`, ""].join("\n"));
  }
  // The mtime is pinned to the frozen NOW rather than left at the wall clock, and
  // always pinned — not only when a test asks for an age. `makeCtx().now()` is a
  // fixed instant, so an artifact stamped "when the test ran" ages backwards once
  // the real clock passes that instant, and any case that orders two artifacts by
  // mtime flips on its own. T6c did exactly that: green in CI before 11:00 UTC on
  // 2026-10-15, red after it, with no code change between the two runs.
  const when = new Date(NOW - (knobs.ageHours ?? DEFAULT_ARTIFACT_AGE_HOURS) * 3_600_000);
  utimesSync(artifactPath, when, when);
  const evidence = knobs.evidence === undefined ? HEALTHY_EVIDENCE : knobs.evidence;
  if (evidence === null) rmSync(path.join(root, EVIDENCE_FILE), { force: true });
  else write(EVIDENCE_FILE, JSON.stringify(evidence, null, 2));
  if (knobs.templateOnly) {
    // The laptop case: no live .env, only the committed deploy template. The
    // five build-identity keys are genuinely absent there — deploy-synology.sh
    // Step 2 writes them into the live .env — so the template mirrors that.
    rmSync(path.join(root, ".env"), { force: true });
    const { GIT_COMMIT, GIT_BRANCH, BUILD_DATE, ERP_VERSION, BUILD_NUMBER, ...templateEnv } = env;
    write(path.join("deploy", "synology", "care.env"),
      Object.entries({ ...templateEnv, HOPE_PARTNER_KEY: "", INTEGRATION_HOPE_SIGNING_SECRET: "" })
        .map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  }
}

/** Canned answers for the external commands the gate calls. */
function router(over = {}) {
  const table = {
    "git rev-parse HEAD": { stdout: `${HEAD_SHA}\n` },
    "git rev-parse origin/main": { stdout: `${HEAD_SHA}\n` },
    "git branch --show-current": { stdout: "main\n" },
    "git status --porcelain": { stdout: "" },
    "check-migration-order.cjs": { stdout: '{"violations":[],"checkedFiles":2}\n' },
    "audit-external-result-links.mjs": { stdout: "No duplicates found: the constraint can be added without touching a single existing row.\n" },
    // The identity a real checkout of this tree would resolve at build time.
    "build-identity.mjs": {
      stdout: JSON.stringify({
        imageBuiltAt: "2026-10-15T02:51:49Z",
        commit: HEAD_SHA,
        identitySource: "build-context-git",
        gitBranch: "main",
        gitRef: "refs/heads/main",
        declaredGitCommit: HEAD_SHA,
        staleStampDetected: false,
        version: "2.0.0",
        buildNumber: "1",
      }) + "\n",
    },
    // The image IDs a rollback record needs, as `docker inspect care-api
    // --format {{.Image}}` answers it.
    "{{.Image}}": { stdout: "sha256:4a8f03cc7246024b198dc1b9a9549660cd79254c3f364353a82d740733380052\n" },
    // The three docker reads the topology checks make. Order matters as much as
    // content: the labels command also names care-api, so its more specific needle
    // has to be tried first or the mount answer would be returned for it.
    "com.docker.compose.project": { stdout: `${TOPOLOGY.project}|${path.resolve(root)}\n` },
    "inspect care-db": {
      stdout: "volume care_main_db_data /volume1/@docker/volumes/care_main_db_data/_data->/var/lib/postgresql/data;",
    },
    "inspect care-api": {
      stdout: "volume care-erp-github_uploads_data /volume1/@docker/volumes/care-erp-github_uploads_data/_data->/app/data/uploads;"
        + "volume care-erp-github_object_storage /volume1/@docker/volumes/care-erp-github_object_storage/_data->/app/data/object-storage;",
    },
    "docker compose ls": {
      stdout: `${TOPOLOGY.project}|running(4)|${path.resolve(root)}/docker-compose.yml\nhope|running(3)|/volume1/docker/hope/docker-compose.yml\n`,
    },
    "docker compose": { stdout: "" },
    current_database: { stdout: "diagnostic_erp\n" },
    system_database_identity: { stdout: "care-erp|production\n" },
    schema_migrations_log: { stdout: "20260101_a.sql\n20260102_b.sql\n" },
    restore_verification: { stdout: "" },
    // The money gate: every statement carries `financial-integrity:<id>` in a comment,
    // and the healthy box answers each with a marked zero row.
    "financial-integrity:": { stdout: "FI|0|\n" },
    // The host posture rows. Same ordering rule as above — the more specific
    // filter first, or the unfiltered answer is returned for the filtered call
    // and every count reads the same.
    "synoschedtask --get id=": (joined) => {
      const id = Number(/id=(\d+)/.exec(joined)?.[1]);
      const text = hostTasks[id];
      // DSM exits non-zero with no block for an id that does not exist, which is
      // how `collect()` distinguishes "no such task" from "empty task".
      return text === undefined ? { code: 1, stdout: "" } : { stdout: text };
    },
    "docker images -q --filter": () => (hostDocker ? { stdout: hostDocker.dangling } : { code: 127, stdout: "", missing: true }),
    "docker images -q": () => (hostDocker ? { stdout: hostDocker.images } : { code: 127, stdout: "", missing: true }),
    "docker images --format": () => (hostDocker ? { stdout: hostDocker.tags } : { code: 127, stdout: "", missing: true }),
    "docker ps -aq --filter": () => (hostDocker ? { stdout: hostDocker.exited } : { code: 127, stdout: "", missing: true }),
    "docker ps -aq": () => (hostDocker ? { stdout: hostDocker.containers } : { code: 127, stdout: "", missing: true }),
    "docker volume ls -q": () => (hostDocker ? { stdout: hostDocker.volumes } : { code: 127, stdout: "", missing: true }),
    ...over,
  };
  return (cmd, args) => {
    const joined = [cmd, ...(args ?? [])].join(" ");
    for (const [needle, value] of Object.entries(table)) {
      const hit = typeof value === "function" ? value(joined) : value;
      if (hit) {
        if (joined.includes(needle)) {
          return { code: hit.code ?? 0, stdout: hit.stdout ?? "", stderr: hit.stderr ?? "", missing: !!hit.missing };
        }
      }
    }
    return { code: 0, stdout: "", stderr: "", missing: false };
  };
}

function makeCtx(extra = {}) {
  return makeContext({
    repo: root,
    // The PREFLIGHT_* knobs pin the host surfaces scripts/host-posture.mjs reads to
    // the seeded tree. Without them a run would read the machine it happens to sit
    // on — and a GitHub runner has its own /etc/crontab, which is not this box.
    env: {
      BACKUP_DIR: backupDir,
      DATABASE_URL,
      PREFLIGHT_CRONTAB: path.join(root, HOST_DIR, "crontab"),
      PREFLIGHT_SYNOINFO: path.join(root, HOST_DIR, "synoinfo.conf"),
      PREFLIGHT_VOLUME_ROOT: path.join(root, HOST_DIR, "volume1"),
      ...(extra.env ?? {}),
    },
    exec: extra.exec ?? router(),
    statfs: extra.statfs ?? (() => ({ blocks: 1000, bavail: 400 })),
    now: () => NOW,
  });
}

function build(knobs = {}, cmdOverrides = {}, ctxExtra = {}) {
  seedTree(knobs);
  const report = runPreflight({ ctx: makeCtx({ exec: router(cmdOverrides), ...ctxExtra }) });
  return { report, by: Object.fromEntries(report.checks.map((c) => [c.id, c])) };
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "i12-pre-"));
  backupDir = path.join(root, "backups");
  mkdirSync(backupDir, { recursive: true });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("the control: a box with real evidence reaches READY", () => {
  test("every check is PASS or explicitly NOT_APPLICABLE", () => {
    const { report } = build();
    const problems = report.checks
      .filter((c) => c.status !== PASS && c.status !== NOT_APPLICABLE)
      .map((c) => `${c.id}=${c.status} ${c.detail}`);
    expect(problems).toEqual([]);
    expect(report.verdict).toBe(READY);
  });

  test("no check is unreachable decoration", () => {
    // The quiet way a gate becomes theatre is a check that can only ever answer
    // UNKNOWN. The control must be able to reach every one of them.
    const { report } = build();
    for (const id of REQUIRED_CHECK_IDS) {
      const c = report.checks.find((x) => x.id === id);
      expect(c, `${id} must exist`).toBeTruthy();
      expect(c.status, `${id} must be reachable`).toBeOneOf([PASS, NOT_APPLICABLE]);
    }
  });
});

describe("T1–T4 — deployment configuration", () => {
  test("T1 a missing required variable is FAIL and NOT_READY", () => {
    const { by, report } = build({ env: { CRON_SECRET: undefined } });
    expect(REQUIRED_ENV).toContain("CRON_SECRET");
    expect(by["env.required"].status).toBe(FAIL);
    expect(by["env.required"].detail).toContain("CRON_SECRET");
    expect(report.verdict).toBe(NOT_READY);
  });

  test("T2 a placeholder credential is FAIL, and its value is never printed", () => {
    const { by, report } = build({ env: { INTERNAL_API_KEY: "changeme" } });
    expect(by["credentials.safe"].status).toBe(FAIL);
    expect(by["credentials.safe"].detail).toMatch(/placeholder/);
    expect(by["credentials.safe"].detail).not.toContain("changeme");
    expect(report.verdict).toBe(NOT_READY);
  });

  test("T3 a database that answers with the wrong name is FAIL", () => {
    // The staging trap: `db_data` is patient-shaped with a different history.
    const { by, report } = build({}, { current_database: { stdout: "db_data\n" } });
    expect(by["database.identity"].status).toBe(FAIL);
    expect(by["database.identity"].detail).toMatch(/db_data/);
    expect(report.verdict).toBe(NOT_READY);
  });

  test("T3b a database that cannot be reached is UNKNOWN, never a clean bill", () => {
    const { by, report } = build({}, {}, { env: { DATABASE_URL: "" } });
    expect(by["database.identity"].status).toBe(UNKNOWN);
    expect(report.verdict).toBe(INSUFFICIENT_EVIDENCE);
  });

  test("T3c the committed template is not the live .env, so value checks say UNKNOWN", () => {
    // deploy/synology/care.env lists every key with example values. A gate that
    // read it would print "9 required variables present" on a box that has none,
    // and that is the exact false green this check exists to prevent.
    const { by, report } = build({ templateOnly: true });
    expect(by["env.required"].status).toBe(UNKNOWN);
    expect(by["env.required"].detail).toMatch(/template/);
    expect(by["credentials.safe"].status).toBe(UNKNOWN);
    // Build identity is deliberately NOT one of the .env value checks: it comes
    // from the checkout's git refs, which a template cannot fake either way.
    expect(by["deploy.metadata"].status).toBe(PASS);
    expect(report.envIsTemplate).toBe(true);
    expect(report.verdict).toBe(INSUFFICIENT_EVIDENCE);
    expect(renderText(report)).toMatch(/the live \.env was not found/);
  });

  test("T3d a template that is missing a key is still FAIL — absence is a fact either way", () => {
    const { by, report } = build({ templateOnly: true, env: { CRON_SECRET: undefined } });
    expect(by["env.required"].status).toBe(FAIL);
    expect(by["env.required"].detail).toContain("CRON_SECRET");
    expect(report.verdict).toBe(NOT_READY);
  });

  test("T4 duplicate external-result links are FAIL and are not repaired here", () => {
    const { by, report } = build({}, {
      "audit-external-result-links.mjs": { stdout: "3 duplicate (referral_id, care_report_id) group(s) exist. The migration WILL refuse.\n" },
    });
    expect(by["links.external_result_duplicates"].status).toBe(FAIL);
    expect(by["links.external_result_duplicates"].remediation).toMatch(/hand/i);
    expect(report.verdict).toBe(NOT_READY);
  });

  test("T4b an audit that could not run reports UNKNOWN, not 'no duplicates'", () => {
    const { by, report } = build({}, {
      "audit-external-result-links.mjs": { code: 1, stdout: "", stderr: "audit failed: connection terminated" },
    });
    expect(by["links.external_result_duplicates"].status).toBe(UNKNOWN);
    expect(report.verdict).toBe(INSUFFICIENT_EVIDENCE);
  });

  test("T4c money invariants that hold make both financial gates PASS", () => {
    const { by, report } = build({}, {});
    expect(by["financial.money_identity"].status).toBe(PASS);
    expect(by["financial.day_close_identity"].status).toBe(PASS);
    expect(by["financial.money_identity"].detail).toContain("11 bills, payments and vouchers invariants hold");
    expect(by["financial.day_close_identity"].detail).toContain("5 clinic and staff day close invariants hold");
    expect(report.verdict).toBe(READY);
  });

  test("T4d a violated money invariant is FAIL and NOT_READY — a failed integrity check blocks the deploy", () => {
    const { by, report } = build({}, { "financial-integrity:": { stdout: "FI|2|17,9184\n" } });
    expect(by["financial.money_identity"].status).toBe(FAIL);
    expect(by["financial.money_identity"].detail).toMatch(/2 violations \(rows 17, 9184/);
    expect(by["financial.day_close_identity"].status).toBe(FAIL);
    expect(report.verdict).toBe(NOT_READY);
  });

  test("T4e an unreachable database is UNKNOWN with a critical flag, never a pass", () => {
    const { by, report } = build({}, { "financial-integrity:": { code: 2, stdout: "", stderr: "psql: error: connection to server failed" } });
    expect(by["financial.money_identity"].status).toBe(UNKNOWN);
    expect(by["financial.money_identity"].critical).toBe(true);
    expect(by["financial.money_identity"].detail).toMatch(/could not be evaluated/);
    expect(report.verdict).toBe(INSUFFICIENT_EVIDENCE);
  });

  test("T4f an empty answer is not zero violations", () => {
    // The router's default for an unmatched command is exit 0 with empty stdout, so a
    // gate that read emptiness as cleanliness would be green on a box that ran nothing.
    const { by, report } = build({}, { "financial-integrity:": { stdout: "" } });
    expect(by["financial.money_identity"].status).toBe(UNKNOWN);
    expect(report.verdict).toBe(INSUFFICIENT_EVIDENCE);
  });

  test("T4g no DATABASE_URL means the money checks name that instead of judging nothing", () => {
    const { by, report } = build({}, {}, { env: { DATABASE_URL: undefined } });
    expect(by["financial.money_identity"].status).toBe(UNKNOWN);
    expect(by["financial.money_identity"].detail).toContain("no DATABASE_URL");
    expect(by["financial.money_identity"].critical, "an unrun money gate must be able to stop READY").toBe(true);
    expect(by["financial.day_close_identity"].detail).toContain("no DATABASE_URL");
    expect(report.verdict).toBe(INSUFFICIENT_EVIDENCE);
  });

  test("T4h no UNVERIFIED leaks out of the money tool into the gate's vocabulary", () => {
    const { report } = build({}, {});
    const financial = report.checks.filter((c) => c.id.startsWith("financial."));
    expect(financial.length).toBe(2);
    for (const c of financial) expect([PASS, FAIL, UNKNOWN, NOT_APPLICABLE]).toContain(c.status);
  });
});

describe("T5–T8 — backup and restore evidence", () => {
  test("T5 a backup directory that holds nothing is FAIL", () => {
    seedTree({});
    rmSync(artifactPath, { force: true });
    rmSync(`${artifactPath}.meta`, { force: true });
    const report = runPreflight({ ctx: makeCtx() });
    const by = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    expect(by["backup.artifacts_present"].status).toBe(FAIL);
    expect(by["backup.freshness"].status).toBe(UNKNOWN);
    expect(by["backup.metadata"].status).toBe(UNKNOWN);
    expect(report.verdict).toBe(NOT_READY);
  });

  test("T5b a backup directory that is not this box's is UNKNOWN", () => {
    seedTree({});
    const report = runPreflight({ ctx: makeCtx({ env: { BACKUP_DIR: path.join(root, "nowhere") } }) });
    expect(report.checks.find((c) => c.id === "backup.artifacts_present").status).toBe(UNKNOWN);
  });

  test("T6 a 30-hour-old artifact is FAIL against the 26-hour limit", () => {
    const { by, report } = build({ ageHours: 30 });
    expect(by["backup.freshness"].status).toBe(FAIL);
    expect(by["backup.freshness"].detail).toMatch(/30\.0h/);
    expect(report.verdict).toBe(NOT_READY);
  });

  test("T6b the limit is the operator's, not a constant nobody can change", () => {
    const { by } = build({ ageHours: 30 }, {}, { env: { PREFLIGHT_MAX_BACKUP_AGE_HOURS: "36" } });
    expect(by["backup.freshness"].status).toBe(PASS);
  });

  // A zero-byte artifact is the worst kind of green: the dump job exits 0, the log
  // says success, the file exists with today's name, and there is nothing in it.
  // This is not hypothetical on this NAS — the dated dumps in
  // /volume1/docker/backups/postgres/care hold 20 empty files out of 62, including
  // six consecutive nights (2026-10-10 to 2026-10-15), measured 2026-10-15 read-only.
  const addEmptyNewer = (name = "caredeoghar_20261015_030000.sql.gz", ageMs = 3_600_000) => {
    const empty = path.join(backupDir, name);
    writeFileSync(empty, Buffer.alloc(0));
    const when = new Date(NOW - ageMs);
    utimesSync(empty, when, when);
    return empty;
  };

  test("T6c a 0-byte newest artifact is never the thing freshness is measured against", () => {
    seedTree({});
    addEmptyNewer();
    const by = Object.fromEntries(runPreflight({ ctx: makeCtx() }).checks.map((c) => [c.id, c]));
    expect(by["backup.artifacts_present"].status).toBe(PASS);
    expect(by["backup.artifacts_present"].detail).toMatch(/1 of them are 0 bytes/);
    expect(by["backup.freshness"].status).toBe(PASS);
    expect(by["backup.freshness"].detail).toMatch(/newest restorable/);
    expect(by["backup.freshness"].detail).toMatch(/the MOST RECENT file caredeoghar_20261015_030000\.sql\.gz is 0 bytes and was not counted/);
    expect(by["backup.freshness"].remediation).toMatch(/exit status/);
  });

  test("T6d a directory whose every artifact is 0 bytes is FAIL, not a box with backups", () => {
    seedTree({});
    writeFileSync(artifactPath, Buffer.alloc(0));
    const report = runPreflight({ ctx: makeCtx() });
    const by = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    expect(by["backup.artifacts_present"].status).toBe(FAIL);
    expect(by["backup.artifacts_present"].detail).toMatch(/EVERY one is 0 bytes/);
    expect(by["backup.freshness"].status).toBe(FAIL);
    expect(by["backup.metadata"].status).toBe(UNKNOWN);
    expect(report.verdict).toBe(NOT_READY);
  });

  test("T6e a fresh empty write does not rescue a stale restorable backup", () => {
    seedTree({ ageHours: 30 });
    addEmptyNewer();
    const by = Object.fromEntries(runPreflight({ ctx: makeCtx() }).checks.map((c) => [c.id, c]));
    // The old code would have reported the 1-hour-old file as fresh and passed.
    expect(by["backup.freshness"].status).toBe(FAIL);
    expect(by["backup.freshness"].detail).toMatch(/30\.0h/);
  });

  test("T7 a sidecar that contradicts the artifact is FAIL, naming every mismatch", () => {
    seedTree({});
    writeFileSync(`${artifactPath}.meta`, [
      "source_database=db_data", "exporter=fallback", "schema_complete=false",
      "create_tables=0", "bytes=999999", "sha256_artifact=not-a-hash", "",
    ].join("\n"));
    const c = runPreflight({ ctx: makeCtx() }).checks.find((x) => x.id === "backup.metadata");
    expect(c.status).toBe(FAIL);
    expect(c.detail).toMatch(/schema_complete=false/);
    expect(c.detail).toMatch(/create_tables=0/);
    expect(c.detail).toMatch(/bytes=999999/);
    expect(c.detail).toMatch(/sha256_artifact is malformed/);
  });

  test("T7b a sidecar naming the wrong source database is FAIL on its own", () => {
    seedTree({});
    writeFileSync(`${artifactPath}.meta`, [...SIDECAR_LINES, `bytes=${readFileSync(artifactPath).length}`, "source_database=db_data", ""].join("\n"));
    const c = runPreflight({ ctx: makeCtx() }).checks.find((x) => x.id === "backup.metadata");
    expect(c.status).toBe(FAIL);
    expect(c.detail).toMatch(/db_data/);
  });

  test("T7c a sidecar that audits clean still cannot make the gate print a credential", () => {
    // `auditSidecar` accepts any `exporter` containing "remote" (that is what a dump pulled
    // from a partner host looks like), so a hand-edited sidecar can carry a connection string
    // in a field the audit passes — and the PASS branch of `backup.metadata` prints those very
    // fields as its detail. Redacting only the failure path would hide a password in one
    // branch and print it in the other.
    const lines = SIDECAR_LINES.map((l) =>
      l.startsWith("exporter=") ? `exporter=remote-postgresql://erp:${SENTINEL}@10.0.0.5:5432/diagnostic_erp` : l,
    );
    const { by, report } = build({ sidecarLines: lines });
    expect(by["backup.metadata"].status).toBe(PASS);
    expect(by["backup.metadata"].detail).toMatch(/exporter=\[redacted\]/);
    for (const surface of [renderText(report), JSON.stringify(report)]) {
      expect(surface).not.toContain(SENTINEL);
      expect(surface).not.toMatch(/postgres(ql)?:\/\//i);
    }
    // The pass is still a pass with readable fields, not a blank one.
    expect(by["backup.metadata"].detail).toMatch(/source_database=diagnostic_erp/);
    expect(by["backup.metadata"].detail).toMatch(/create_tables=439/);
  });

  test("T8 an artifact with no sidecar is UNKNOWN, never PASS", () => {
    const { by, report } = build({ withSidecar: false });
    expect(by["backup.metadata"].status).toBe(UNKNOWN);
    expect(by["backup.metadata"].critical).toBe(true);
    expect(report.verdict).toBe(INSUFFICIENT_EVIDENCE);
  });

  test("T8b a restore never proven anywhere is UNKNOWN and blocks READY", () => {
    const { report } = build({ evidence: null });
    const by = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    expect(by["restore.evidence"].status).toBe(UNKNOWN);
    expect(by["backup.artifacts_present"].status).toBe(PASS);
    expect(report.verdict).toBe(INSUFFICIENT_EVIDENCE);
    expect(report.insufficientEvidence.join(" ")).toMatch(/restore/);
    expect(existsSync(path.join(root, EVIDENCE_FILE))).toBe(false);
  });

  test("T8c a recorded FAILED restore is FAIL, not a shrug", () => {
    const ev = { ...HEALTHY_EVIDENCE, restore_verification: { ...HEALTHY_EVIDENCE.restore_verification, passed: false } };
    const { by, report } = build({ evidence: ev });
    expect(by["restore.evidence"].status).toBe(FAIL);
    expect(report.verdict).toBe(NOT_READY);
  });

  test("T8d proof from 200 days ago is not proof", () => {
    const ev = { ...HEALTHY_EVIDENCE, restore_verification: { ...HEALTHY_EVIDENCE.restore_verification, verified_at: new Date(NOW - 200 * 86_400_000).toISOString() } };
    const { by } = build({ evidence: ev });
    expect(by["restore.evidence"].status).toBe(UNKNOWN);
    expect(by["restore.evidence"].detail).toMatch(/200d old/);
  });

  test("T8e the database's own record wins over an operator's older note", () => {
    const { by } = build({}, { restore_verification: { stdout: "fail|2026-10-15 02:00:00+00\n" } });
    expect(by["restore.evidence"].status).toBe(FAIL);
    expect(by["restore.evidence"].detail).toMatch(/in-app/);
  });

  test("T8f an unparseable evidence file is reported, never treated as clean", () => {
    seedTree({});
    write(EVIDENCE_FILE, "{ this is not json");
    const report = runPreflight({ ctx: makeCtx() });
    const by = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    expect(by["restore.evidence"].status).toBe(UNKNOWN);
    expect(report.verdict).toBe(INSUFFICIENT_EVIDENCE);
  });
});

describe("T9–T12 — platform, integration and metadata", () => {
  test("T9 4% free disk is FAIL", () => {
    const { by, report } = build({}, {}, { statfs: () => ({ blocks: 1000, bavail: 40 }) });
    expect(by["disk.space"].status).toBe(FAIL);
    expect(report.verdict).toBe(NOT_READY);
  });

  test("T9b a platform that will not answer statfs is UNKNOWN", () => {
    const { by, report } = build({}, {}, { statfs: () => null });
    expect(by["disk.space"].status).toBe(UNKNOWN);
    expect(report.verdict).toBe(INSUFFICIENT_EVIDENCE);
  });

  test("T10 an emitted event type outside the registry is FAIL", () => {
    const sites = { ...EMIT_SITES, "artifacts/api-server/src/services/integration/invoicing.ts": 'eventType: "diagnostic_invoice.issued",\n' };
    const { by, report } = build({ emitSites: sites });
    expect(by["hope.integration"].status).toBe(FAIL);
    expect(by["hope.integration"].detail).toMatch(/diagnostic_invoice\.issued/);
    expect(report.verdict).toBe(NOT_READY);
  });

  test("T10b the film event is named as the one HOPE cannot interpret", () => {
    const { by } = build();
    expect(HOPE_UNSUPPORTED_EVENTS).toContain("diagnostic_electronic_film.available");
    expect(CARE_EMITTED_EVENTS).toContain("diagnostic_electronic_film.available");
    expect(by["hope.integration"].status).toBe(PASS);
  });

  test("T10c an unrecorded receiver version is UNKNOWN — code merged is not code deployed", () => {
    const { by, report } = build({ evidence: { ...HEALTHY_EVIDENCE, hope_receiver: undefined } });
    expect(by["hope.receiver_version"].status).toBe(UNKNOWN);
    expect(by["hope.receiver_version"].detail).toMatch(/191|not observable/i);
    expect(report.verdict).toBe(INSUFFICIENT_EVIDENCE);
  });

  test("T10d a recorded refusal-check that FAILED is a FAIL, not a footnote", () => {
    const ev = { ...HEALTHY_EVIDENCE, hope_receiver: { unsupported_event_refused: false, event_type: "diagnostic_electronic_film.available", checked_at: new Date(NOW - 86_400_000).toISOString() } };
    const { by, report } = build({ evidence: ev });
    expect(by["hope.receiver_version"].status).toBe(FAIL);
    expect(report.verdict).toBe(NOT_READY);
  });

  test("T10e an unarmed integration is NOT_APPLICABLE, not a pass and not a failure", () => {
    const { by, report } = build({ env: { HOPE_PARTNER_KEY: undefined, INTEGRATION_HOPE_CALLBACK_URL: undefined, HOPE_CARE_INTEGRATION_FORCE: undefined, INTEGRATION_HOPE_SIGNING_SECRET: undefined } });
    expect(by["hope.integration"].status).toBe(NOT_APPLICABLE);
    expect(report.verdict).not.toBe(NOT_READY);
  });

  test("T10f a conditional emit is read — the form CARE actually uses", () => {
    // `eventType: amendment ? "…amended" : "…finalised"` is on one line and is
    // how every report leaves the box. A scanner that requires `eventType: "…"`
    // misses both halves and the registry goes unchecked in practice.
    const sites = {
      ...EMIT_SITES,
      "artifacts/api-server/src/services/integration/resultsEmitter.ts":
        'eventType: urgent ? "diagnostic_result.escalated" : "diagnostic_invoice.issued",\n',
    };
    const { by, report } = build({ emitSites: sites });
    expect(by["hope.integration"].status).toBe(FAIL);
    expect(by["hope.integration"].detail).toMatch(/diagnostic_invoice\.issued/);
    expect(by["hope.integration"].detail).not.toMatch(/diagnostic_result\.escalated/);
    expect(report.verdict).toBe(NOT_READY);
  });

  test("T10g a reader of eventType is not mistaken for a writer of it", () => {
    // outbox.ts compares against the film type to decide what to retry. Counting
    // readers would flag types nothing sends, and the check would be wrong in
    // the other direction — so this must stay PASS.
    const sites = {
      ...EMIT_SITES,
      "artifacts/api-server/src/services/integration/retention.ts":
        'if (row.eventType === "diagnostic_archive.requested") return "not sent";\n',
    };
    const { by } = build({ emitSites: sites });
    expect(by["hope.integration"].status).toBe(PASS);
    const contract = hopeEventContractHolds(makeCtx());
    expect(contract.emitted).toContain("diagnostic_report.amended");
    expect(contract.emitted).not.toContain("diagnostic_archive.requested");
    expect(by["hope.integration"].detail).toMatch(/across \d+ source file/);
  });

  test("T10h a dependency whose output shape changed reports UNKNOWN, not a quiet PASS", () => {
    seedTree({});
    const ctx = makeCtx({ exec: router({ "check-migration-order.cjs": { stdout: '{"ok":true}\n' } }) });
    const by = Object.fromEntries(runPreflight({ ctx }).checks.map((c) => [c.id, c]));
    expect(by["migrations.static"].status).toBe(UNKNOWN);
    expect(by["migrations.static"].detail).toMatch(/violations list/);
  });

  test("T11 a compose file that stopped forwarding ENABLE_SCHEDULERS is FAIL", () => {
    const compose = COMPOSE.replace("      ENABLE_SCHEDULERS: ${ENABLE_SCHEDULERS:-}\n", "");
    const { by, report } = build({ compose });
    expect(by["schedulers.consistent"].status).toBe(FAIL);
    expect(report.verdict).toBe(NOT_READY);
  });

  test("T11b ENABLE_SCHEDULERS empty is UNKNOWN — off may be intended, the gate cannot know", () => {
    // A box whose backups come from a DSM task legitimately leaves this off, so
    // FAIL would be a guess. UNKNOWN is the honest answer, and it still blocks
    // READY: nobody should deploy while unsure whether the jobs are running.
    const { by, report } = build({ env: { ENABLE_SCHEDULERS: "" } });
    expect(by["schedulers.consistent"].status).toBe(UNKNOWN);
    expect(by["schedulers.consistent"].detail).toMatch(/nothing is scheduled/i);
    expect(report.verdict).toBe(INSUFFICIENT_EVIDENCE);
  });

  test("T11c schedulers on both api and worker is FAIL (jobs double-fire)", () => {
    const compose = COMPOSE.replace("  web:", '  worker:\n    environment:\n      ENABLE_SCHEDULERS: "1"\n  web:');
    const { by } = build({ compose });
    expect(by["schedulers.consistent"].status).toBe(FAIL);
    expect(by["schedulers.consistent"].detail).toMatch(/double-fires/);
  });

  test("T12 build identity comes from the checkout, so an empty .env no longer hides it", () => {
    const { by, report } = build({ env: { GIT_COMMIT: undefined, BUILD_NUMBER: "" } });
    expect(by["deploy.metadata"].status).toBe(PASS);
    expect(by["deploy.metadata"].detail).toContain(HEAD_SHA.slice(0, 12));
    expect(report.verdict).toBe(READY);
  });

  test("T12e a checkout that cannot resolve its own commit FAILS, critically", () => {
    // This is the lying-stamp condition: if the tree cannot name its commit, the
    // image can only repeat whatever .env said, and a rollback becomes unattributable.
    const unresolved = JSON.stringify({ commit: null, identitySource: "build-arg-declared", gitResolveReason: "no HEAD file", declaredGitCommit: "2d51e8d7" });
    const { by, report } = build({}, { "build-identity.mjs": { stdout: `${unresolved}\n` } });
    expect(by["deploy.metadata"].status).toBe(FAIL);
    expect(by["deploy.metadata"].critical).toBe(true);
    expect(by["deploy.metadata"].detail).toMatch(/no HEAD file/);
    expect(report.verdict).toBe(NOT_READY);
  });

  test("T12f a stale .env stamp is reported as overridden, not as a conflict to fix first", () => {
    const drift = JSON.stringify({ commit: HEAD_SHA, identitySource: "build-context-git", gitBranch: "main", version: "2.0.0", buildNumber: "1", declaredGitCommit: "2d51e8d7", staleStampDetected: true });
    const { by } = build({ env: { GIT_COMMIT: "2d51e8d7" } }, { "build-identity.mjs": { stdout: `${drift}\n` } });
    expect(by["deploy.metadata"].status).toBe(PASS);
    expect(by["deploy.metadata"].detail).toMatch(/\.env still declares 2d51e8d7/);
  });

  test("T12g with no node, the identity is unknown rather than assumed", () => {
    const { by } = build({}, { "build-identity.mjs": { missing: true } });
    expect(by["deploy.metadata"].status).toBe(UNKNOWN);
    expect(by["deploy.metadata"].critical).toBe(true);
  });

  test("T15 a second compose project on this checkout is FAIL before it can strand the uploads", () => {
    // The failure is silent and total: the external patient DB is reused, while a
    // new project creates its own empty uploads/object volumes. docker-compose.yml
    // declares db_data as `external: true, name: care_main_db_data` and leaves the
    // other two project-prefixed, which is what makes the split possible.
    const two = [
      `${TOPOLOGY.project}|running(4)|${path.resolve(root)}/docker-compose.yml`,
      `care-on-synology1|running(2)|${path.resolve(root)}/docker-compose.yml`,
    ].join("\n");
    const { by, report } = build({}, { "docker compose ls": { stdout: `${two}\n` } });
    expect(by["deploy.project_identity"].status).toBe(FAIL);
    expect(by["deploy.project_identity"].critical).toBe(true);
    expect(by["deploy.project_identity"].detail).toContain("care-on-synology1");
    expect(report.verdict).toBe(NOT_READY);
  });

  test("T15b the running stack composed from a different checkout is FAIL", () => {
    const { by } = build({}, { "com.docker.compose.project": { stdout: `${TOPOLOGY.project}|/volume1/docker/usg-reports\n` } });
    expect(by["deploy.project_identity"].status).toBe(FAIL);
    expect(by["deploy.project_identity"].detail).toMatch(/usg-reports/);
  });

  test("T15c a wrong project name is FAIL and names the project to rebuild", () => {
    const { by } = build({}, { "com.docker.compose.project": { stdout: `care-on-synology1|${path.resolve(root)}\n` } });
    expect(by["deploy.project_identity"].status).toBe(FAIL);
    expect(by["deploy.project_identity"].remediation).toContain("care-erp-github");
  });

  test("T15d with no docker the topology is UNKNOWN, never a clean bill", () => {
    // Docker missing is not one unreadable command: every docker read the topology
    // checks make has to fail, or the mount half would still look proven.
    const { by, report } = build({}, {
      "com.docker.compose.project": { missing: true },
      "docker compose ls": { missing: true },
      "inspect care-db": { missing: true },
      "inspect care-api": { missing: true },
    });
    expect(by["deploy.project_identity"].status).toBe(UNKNOWN);
    expect(by["deploy.volume_identity"].status).toBe(UNKNOWN);
    expect(report.verdict).toBe(INSUFFICIENT_EVIDENCE);
  });

  test("T15e db_data declared without external is FAIL — a new project means an empty database", () => {
    const compose = COMPOSE.replace("    external: true\n    name: care_main_db_data\n", "");
    const { by } = build({ compose });
    expect(by["deploy.volume_identity"].status).toBe(FAIL);
    expect(by["deploy.volume_identity"].detail).toMatch(/not `external`/);
  });

  test("T15f db_data external but pointed at another volume is FAIL and names both", () => {
    const compose = COMPOSE.replace("name: care_main_db_data", "name: care-erp-github_db_data");
    const { by } = build({ compose });
    expect(by["deploy.volume_identity"].status).toBe(FAIL);
    expect(by["deploy.volume_identity"].detail).toContain("care-erp-github_db_data");
    expect(by["deploy.volume_identity"].detail).toContain("not care_main_db_data");
  });

  test("T15g uploads mounted from another project's volume is FAIL", () => {
    // The exact shape of the mistake: the right database, the wrong document store.
    const { by } = build({}, {
      "inspect care-api": { stdout: "volume care-on-synology1_uploads_data /volume1/@docker/volumes/care-on-synology1_uploads_data/_data->/app/data/uploads;volume care-on-synology1_object_storage /x->/app/data/object-storage;" },
    });
    expect(by["deploy.volume_identity"].status).toBe(FAIL);
    expect(by["deploy.volume_identity"].detail).toMatch(/does not mount the care-erp-github_uploads_data/);
    expect(by["deploy.volume_identity"].remediation).toMatch(/STOP/);
  });

  test("T15h --record-rollback --auto reads the IDs instead of asking for them", () => {
    seedTree({ evidence: null });
    const ctx = makeCtx();
    const written = [];
    // Capture AND write: the claim under test is that a later run of the gate can
    // read the record back, which a capture-only stub would silently fake.
    const code = main(["--record-rollback", "--auto", "--no-rerun"], {
      ctx,
      writeFile: (f, t) => { written.push([f, t]); writeFileSync(f, t); },
    });
    expect(code).toBe(0);
    expect(written).toHaveLength(1);
    const data = JSON.parse(written[0][1]);
    expect(data.rollback.previous_commit).toBe(HEAD_SHA);
    expect(data.rollback.api_image).toBe("sha256:4a8f03cc7246024b198dc1b9a9549660cd79254c3f364353a82d740733380052");
    expect(data.rollback.db_image).toBe(data.rollback.api_image);
    // The whole point of recording it: the reader must now call rollback possible.
    const by = Object.fromEntries(runPreflight({ ctx }).checks.map((c) => [c.id, c]));
    expect(by["rollback.prerequisites"].status).toBe(PASS);
  });

  test("T15i --auto records nothing when an image ID cannot be read", () => {
    // A rollback record with a guessed ID is worse than none: it reads as complete
    // and points at an image that does not exist.
    seedTree({ evidence: null });
    const ctx = makeCtx({ exec: router({ "{{.Image}}": { code: 1, stdout: "", stderr: "error: No such object: care-api" } }) });
    const written = [];
    const err = [];
    const real = process.stderr.write;
    process.stderr.write = (chunk) => { err.push(String(chunk)); return true; };
    let code;
    try {
      code = main(["--record-rollback", "--auto", "--no-rerun"], { ctx, writeFile: (f, t) => written.push([f, t]) });
    } finally {
      process.stderr.write = real;
    }
    expect(code).toBe(1);
    expect(written).toEqual([]);
    expect(err.join("")).toMatch(/Nothing was written/);
  });

  test("T15j an explicit flag still wins over what --auto read", () => {
    seedTree({ evidence: null });
    const ctx = makeCtx();
    const written = [];
    const code = main(["--record-rollback", "--auto", "--previous-commit", "b".repeat(40), "--no-rerun"], { ctx, writeFile: (f, t) => written.push([f, t]) });
    expect(code).toBe(0);
    expect(JSON.parse(written[0][1]).rollback.previous_commit).toBe("b".repeat(40));
  });

  test("T12h the recorder writes what the reader reads — evidence survives a reload", () => {
    // The operator's path is a one-line shell command, not hand-written JSON. A
    // recorder whose output the reader could not parse would leave the gate at
    // UNKNOWN forever, which is indistinguishable from "nobody did the restore".
    seedTree({ evidence: null });
    const ctx = makeCtx();
    const code = main(
      ["--record-restore", "--artifact", "caredeoghar_20261014_030000.sql.gz", "--tables", "439", "--patients", "8123", "--no-rerun"],
      { ctx, writeFile: (f, t) => writeFileSync(f, t, "utf8") },
    );
    expect(code).toBe(0);
    const by = Object.fromEntries(runPreflight({ ctx }).checks.map((c) => [c.id, c]));
    expect(by["restore.evidence"].status).toBe(PASS);
    expect(by["restore.evidence"].detail).toMatch(/8123 patients/);
    // Sections the operator has not recorded stay absent, not blanked.
    const data = JSON.parse(readFileSync(path.join(root, EVIDENCE_FILE), "utf8"));
    expect(data.hope_receiver).toBeUndefined();
  });

  test("T12c1 the census line the gate counts is the line the backup job writes", () => {
    // A census has three definitions in this system: the shell that writes it, the
    // TypeScript verifier that grades it, and this gate that derives the deploy
    // PASS from it. Two of those three drift here. Each `${var}` is planted with a
    // DIFFERENT number, so a job that emits the fields in a different order than
    // psql returned them changes the parsed census instead of sliding through a
    // shape-only regex.
    const template = (BACKUP_SH.match(/AS census_table[\s\S]*?FROM "@T@"/) ?? [""])[0];
    expect([...template.matchAll(/AS (\w+)/g)].map((m) => m[1]))
      .toEqual(["census_table", "row_count", "id_min", "id_max", "id_sum"]);
    const read = (BACKUP_SH.match(/while IFS='\|' read -r (\w+) (\w+) (\w+) (\w+) (\w+)/) ?? []).slice(1);
    expect(read).toEqual(["t", "r", "mn", "mx", "s"]);
    const digits = { r: "41", mn: "7", mx: "9301", s: "41288350" };
    const emit = BACKUP_SH.match(/^\s*echo "census_\$\{which\}\.\$\{t\}=([^"]+)"/m);
    expect(emit, "the backup job must write a census_<edge>.<table> line").toBeTruthy();
    const line = `census_before.audit_logs=` + emit[1].replace(/\$\{(\w+)\}/g, (_, v) => digits[v] ?? `<<${v}>>`);
    expect(line).toBe("census_before.audit_logs=41|7|9301|41288350");
    expect(line.match(CENSUS_LINE_RE)?.slice(1)).toEqual(["audit_logs", "41", "7", "9301", "41288350"]);
    // And the fixture this file builds is the same shape, not a private dialect.
    for (const l of censusSidecarLines()) if (l.startsWith("census_before.")) expect(l).toMatch(CENSUS_LINE_RE);
  });

  test("T12c2 the census tables the fixture censes are the tables the job censes", () => {
    // Nothing here is allowed to invent its own table list, or this file would keep
    // passing against a job that quietly stopped bracketing half the record.
    expect(CENSUS_TABLES).toEqual(expect.arrayContaining(["patient_reports", "audit_logs", "radiology_worklist"]));
    expect(CENSUS_TABLES.length).toBeGreaterThanOrEqual(5);
    expect(new Set(CENSUS_TABLES).size).toBe(CENSUS_TABLES.length);
  });

  test("T12c3 the attestation counts dump-time edges, and only those", () => {
    seedTree({});
    const ctx = makeCtx();
    const ART = "caredeoghar_20261014_030000.sql.gz";
    expect(censusTableCount(ctx, ART)).toBe(CENSUS_TABLES.length);
    // An `after` with no `before` is a half bracket and proves nothing.
    const half = censusSidecarLines().filter((l) => !l.startsWith("census_before."));
    seedTree({ sidecarLines: [...SIDECAR_LINES.filter((l) => !l.startsWith("census")), ...half] });
    expect(censusTableCount(makeCtx(), ART)).toBe(0);
    // A census the job could not take is reported, not counted.
    seedTree({ sidecarLines: [...SIDECAR_LINES.filter((l) => !l.startsWith("census")), "census_error=psql exited 1"] });
    expect(censusTableCount(makeCtx(), ART)).toBe(0);
    // A census line whose numbers are not numbers is not a measurement.
    seedTree({ sidecarLines: [...SIDECAR_LINES.filter((l) => !l.startsWith("census")), "census_before.audit_logs=N/A|?|?|?"] });
    expect(censusTableCount(makeCtx(), ART)).toBe(0);
    // And a line that only MENTIONS a census is not one either: the sidecar is a
    // key=value file, and a note field that quotes the format must not be read as
    // the measurement it describes.
    seedTree({ sidecarLines: [...SIDECAR_LINES.filter((l) => !l.startsWith("census")), "note=census_before.audit_logs=1|2|3|4"] });
    expect(censusTableCount(makeCtx(), ART)).toBe(0);
    // No sidecar at all, and no artifact named at all.
    seedTree({ withSidecar: false });
    expect(censusTableCount(makeCtx(), ART)).toBe(0);
    expect(censusTableCount(makeCtx(), "   ")).toBe(0);
    expect(censusTableCount(makeCtx(), null)).toBe(0);
    // A path, not a bare name: the sidecar lives next to the artifact.
    seedTree({});
    expect(censusTableCount(makeCtx(), path.join(backupDir, ART))).toBe(CENSUS_TABLES.length);
  });

  test("T12c4 an operator cannot type the strongest claim in the evidence file", () => {
    // The whole point of deriving the census from the sidecar: a recorder that
    // accepted `--census-attested`, or a reader that believed a hand-edited flag,
    // would make PASS the easiest field in the file to produce.
    const censusFree = SIDECAR_LINES.filter((l) => !l.startsWith("census"));
    seedTree({ evidence: null, sidecarLines: censusFree });
    const chunks = [];
    const realWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (c) => { chunks.push(String(c)); return true; };
    let code;
    try {
      code = main(["--record-restore", "--artifact", "caredeoghar_20261014_030000.sql.gz", "--census-attested", "true", "--no-rerun"],
        { ctx: makeCtx(), writeFile: (f, t) => writeFileSync(f, t, "utf8") });
    } finally { process.stdout.write = realWrite; }
    expect(code).toBe(0);
    const data = JSON.parse(readFileSync(path.join(root, EVIDENCE_FILE), "utf8"));
    expect(data.restore_verification.censusAttested).toBe(false);
    expect(chunks.join("")).toMatch(/NOTE:.*no backup-time census/);
    const by = Object.fromEntries(runPreflight({ ctx: makeCtx() }).checks.map((c) => [c.id, c]));
    expect(by["restore.evidence"].status).toBe(UNKNOWN);
    expect(by["restore.evidence"].detail).toMatch(/no dump-time census/);
    expect(by["restore.evidence"].remediation).toMatch(/census-bearing/);
    // The recovery the refusal names is the one this repo has: the script exists,
    // and the flag it is told to use is the flag the binary accepts.
    expect(existsSync(new URL("./verify-backup-restore.sh", import.meta.url))).toBe(true);
    expect(by["restore.evidence"].remediation).toContain("--record-restore");
    // And with the census present, the same command records the attestation on its
    // own and says nothing about it.
    seedTree({ evidence: null });
    const said = [];
    process.stdout.write = (c) => { said.push(String(c)); return true; };
    try {
      main(["--record-restore", "--artifact", "caredeoghar_20261014_030000.sql.gz", "--no-rerun"],
        { ctx: makeCtx(), writeFile: (f, t) => writeFileSync(f, t, "utf8") });
    } finally { process.stdout.write = realWrite; }
    expect(JSON.parse(readFileSync(path.join(root, EVIDENCE_FILE), "utf8")).restore_verification.censusAttested).toBe(true);
    expect(said.join("")).not.toMatch(/NOTE/);
  });

  test("T12c5 the reader re-reads the artifact and does not inherit the file's claim", () => {
    const censusFree = SIDECAR_LINES.filter((l) => !l.startsWith("census"));
    // A forged attestation: the JSON says the census exists, the artifact's sidecar
    // says it does not. The artifact is the evidence, so it wins.
    seedTree({ sidecarLines: censusFree });
    let by = Object.fromEntries(runPreflight({ ctx: makeCtx() }).checks.map((c) => [c.id, c]));
    expect(by["restore.evidence"].status).toBe(UNKNOWN);
    expect(by["restore.evidence"].detail).toMatch(/although the evidence file claims one/);
    // The other direction, which is the one that must not cost a clinic a deploy:
    // a proof recorded before this field existed, against an artifact that does
    // carry a census. The completeness argument is in the sidecar right now, so the
    // gate reads it and PASSes without being told.
    seedTree({ evidence: { ...HEALTHY_EVIDENCE, restore_verification: { ...HEALTHY_EVIDENCE.restore_verification, censusAttested: undefined } } });
    by = Object.fromEntries(runPreflight({ ctx: makeCtx() }).checks.map((c) => [c.id, c]));
    expect(by["restore.evidence"].status).toBe(PASS);
  });

  test("T12c6 the in-app route holds the same bar as the operator's record", () => {
    // Two routes to PASS with two evidence bars is how a gate teaches people to
    // route around the harder one.
    const db = (stdout) => build({}, { restore_verification: { stdout } }).by["restore.evidence"];
    expect(db("pass|2026-10-15 02:00:00+00|true\n").status).toBe(PASS);
    const absent = db("pass|2026-10-15 02:00:00+00|absent\n");
    expect(absent.status).toBe(UNKNOWN);
    expect(absent.detail).toMatch(/not recorded by the version that produced this proof/);
    expect(absent.remediation).toMatch(/census-bearing scripts\/synology-nas-backup\.sh/);
    const odd = db("pass|2026-10-15 02:00:00+00|maybe\n");
    expect(odd.status).toBe(UNKNOWN);
    expect(odd.detail).toMatch(/reported as "maybe"/);
    // A census cannot rescue a failed restore.
    expect(db("fail|2026-10-15 02:00:00+00|true\n").status).toBe(FAIL);
  });

  test("T12c7 a census claim in the verifier's own row is not read as a boolean", () => {
    // `detail->>'censusAttested'` is JSON text: `true`, `false`, or absent. A check
    // written as a string comparison against anything else lands on UNKNOWN, which
    // is the honest answer; the day it lands on PASS is the day the gate is lying.
    const { by } = build({}, { restore_verification: { stdout: "pass|2026-10-15 02:00:00+00|false\n" } });
    expect(by["restore.evidence"].status).toBe(UNKNOWN);
    expect(by["restore.evidence"].detail).toMatch(/reported as "false"/);
  });

  test("T12i a recorder refuses to invent the one field that makes the proof mean something", () => {
    seedTree({ evidence: null });
    const written = [];
    const code = main(["--record-restore"], { ctx: makeCtx(), writeFile: (f) => written.push(f) });
    expect(code).toBe(1);
    expect(written).toEqual([]);
    expect(existsSync(path.join(root, EVIDENCE_FILE))).toBe(false);
  });

  test("T12p a malformed count is refused, not stored as null next to a success banner", () => {
    // `--tables abc` used to write `tables: null` and print "Recorded". The file then
    // looked like a completed proof, and nothing in it said the number had never been
    // measured — which is the same failure shape as a backup tool reporting success on
    // a zero-byte dump.
    seedTree({ evidence: null });
    const written = [];
    for (const args of [["--record-restore", "--artifact", "caredeoghar_20261014_030000.sql.gz", "--tables", "abc"],
      ["--record-restore", "--artifact", "caredeoghar_20261014_030000.sql.gz", "--tables=12.5"],
      ["--record-restore", "--artifact", "caredeoghar_20261014_030000.sql.gz", "--patients", "-3"]]) {
      expect(main(args, { ctx: makeCtx(), writeFile: (f) => written.push(f) })).toBe(1);
    }
    expect(written).toEqual([]);
    expect(existsSync(path.join(root, EVIDENCE_FILE))).toBe(false);
    const ok = main(["--record-restore", "--artifact", "caredeoghar_20261014_030000.sql.gz", "--tables", "439", "--patients", "8123", "--no-rerun"], { ctx: makeCtx(), writeFile: (f, t) => writeFileSync(f, t, "utf8") });
    expect(ok).toBe(0);
    const data = JSON.parse(readFileSync(path.join(root, EVIDENCE_FILE), "utf8"));
    expect(data.restore_verification).toMatchObject({ tables: 439, patients: 8123 });
  });

  test("T12q an artifact of only spaces names no artifact", () => {
    seedTree({ evidence: null });
    const written = [];
    expect(main(["--record-restore", "--artifact", "   ", "--no-rerun"], { ctx: makeCtx(), writeFile: (f) => written.push(f) })).toBe(1);
    expect(written).toEqual([]);
    expect(existsSync(path.join(root, EVIDENCE_FILE))).toBe(false);
  });

  test("T12j recording is additive: an existing section is merged, not overwritten", () => {
    seedTree({});
    const before = JSON.parse(readFileSync(path.join(root, EVIDENCE_FILE), "utf8"));
    main(["--record-hope-probe", "--refused", "--no-rerun"], { ctx: makeCtx(), writeFile: (f, t) => writeFileSync(f, t, "utf8") });
    const after = JSON.parse(readFileSync(path.join(root, EVIDENCE_FILE), "utf8"));
    expect(after.restore_verification).toEqual(before.restore_verification);
    expect(after.hope_receiver.unsupported_event_refused).toBe(true);
    // Fields the operator recorded earlier in the SAME section survive a later
    // recording that does not mention them — replacing the section would silently
    // drop the event type the probe was actually run against.
    expect(after.hope_receiver.event_type).toBe(before.hope_receiver.event_type);
  });

  test("T12o a re-recorded probe keeps the event type it was run against", () => {
    seedTree({
      evidence: {
        ...HEALTHY_EVIDENCE,
        hope_receiver: { unsupported_event_refused: true, event_type: "diagnostic_order.created", checked_at: new Date(NOW - 40 * 86_400_000).toISOString() },
      },
    });
    main(["--record-hope-probe", "--refused", "--no-rerun"], { ctx: makeCtx(), writeFile: (f, t) => writeFileSync(f, t, "utf8") });
    const after = JSON.parse(readFileSync(path.join(root, EVIDENCE_FILE), "utf8"));
    expect(after.hope_receiver.event_type).toBe("diagnostic_order.created");
    expect(new Date(after.hope_receiver.checked_at).getTime()).toBe(NOW);
  });

  test("T12k recording the probe as NOT refused is a FAIL, and saying so beats silence", () => {
    seedTree({ evidence: null });
    main(["--record-hope-probe", "--not-refused", "--no-rerun"], { ctx: makeCtx(), writeFile: (f, t) => writeFileSync(f, t, "utf8") });
    const by = Object.fromEntries(runPreflight({ ctx: makeCtx() }).checks.map((c) => [c.id, c]));
    expect(by["hope.receiver_version"].status).toBe(FAIL);
    expect(by["hope.receiver_version"].detail).toMatch(/acknowledges|discarded/);
  });

  test("T12l --help names only what this binary accepts", () => {
    // An operator pastes from --help in the middle of an incident. Every command
    // the runbook tells them to type is asserted here, so the help text and the
    // document cannot drift apart from the code that answers them.
    seedTree({});
    const chunks = [];
    const realWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (c) => { chunks.push(String(c)); return true; };
    let code;
    try { code = main(["--help"]); } finally { process.stdout.write = realWrite; }
    expect(code).toBe(0);
    const help = chunks.join("");
    for (const named of ["--record-restore", "--record-hope-probe", "--record-rollback", "--env-file", "--json", "ops-evidence.json"]) {
      expect(help, `help documents ${named}`).toContain(named);
    }
    expect(help).toContain("INSUFFICIENT_EVIDENCE");
    expect(help).toMatch(/never prints a credential/);
  });

  test("T12m a recorder with no answer recorded writes nothing rather than guessing", () => {
    seedTree({ evidence: null });
    const written = [];
    const code = main(["--record-hope-probe"], { ctx: makeCtx(), writeFile: (f) => written.push(f) });
    expect(code).toBe(1);
    expect(written).toEqual([]);
    expect(existsSync(path.join(root, EVIDENCE_FILE))).toBe(false);
  });

  test("T12n re-recording a section keeps the fields already recorded in it", () => {
    // An operator proves a restore, records it, then a week later records the
    // next one with only the new artifact name. The counts they typed the first
    // time must not vanish — and the artifact they just named must win.
    seedTree({ evidence: null });
    const wr = (f, t) => writeFileSync(f, t, "utf8");
    main(["--record-restore", "--artifact", "old_20261001.sql.gz", "--tables", "439", "--no-rerun"], { ctx: makeCtx(), writeFile: wr });
    main(["--record-restore", "--artifact", "new_20261014.sql.gz", "--no-rerun"], { ctx: makeCtx(), writeFile: wr });
    const data = JSON.parse(readFileSync(path.join(root, EVIDENCE_FILE), "utf8"));
    expect(data.restore_verification.artifact).toBe("new_20261014.sql.gz");
    expect(data.restore_verification.tables).toBe(439);
  });

  test("T12f build metadata read off the live .env is PASS", () => {
    const { by } = build();
    expect(by["deploy.metadata"].status).toBe(PASS);
    expect(by["deploy.metadata"].detail).toMatch(/a{12}/);
  });

  test("T12b a compose file missing a required service is FAIL", () => {
    const compose = COMPOSE.replace("  db-patch-v2:\n    build: .\n", "");
    const { by, report } = build({ compose });
    expect(by["compose.services_required"].status).toBe(FAIL);
    expect(by["compose.services_required"].detail).toMatch(/db-patch-v2/);
    expect(report.verdict).toBe(NOT_READY);
  });

  test("T12c docker absent means UNKNOWN, because the file was never validated", () => {
    const { by, report } = build({}, { "docker compose": { missing: true } });
    expect(by["compose.valid"].status).toBe(UNKNOWN);
    expect(report.verdict).toBe(INSUFFICIENT_EVIDENCE);
  });

  test("T12d an incomplete rollback record is FAIL; absence alone is UNKNOWN", () => {
    const ev = { ...HEALTHY_EVIDENCE, rollback: { previous_commit: HEAD_SHA } };
    const { by, report } = build({ evidence: ev });
    expect(by["rollback.prerequisites"].status).toBe(FAIL);
    expect(by["rollback.prerequisites"].detail).toMatch(/api_image/);
    expect(report.verdict).toBe(NOT_READY);

    const absent = build({ evidence: { ...HEALTHY_EVIDENCE, rollback: undefined } });
    expect(absent.by["rollback.prerequisites"].status).toBe(UNKNOWN);
    // Not critical: a missing rollback note degrades the deploy, it does not
    // silently destroy data. The verdict must stay READY.
    expect(absent.report.verdict).toBe(READY);
  });
});

describe("T13 — deployment-configuration drift (§7)", () => {
  test("T13 a second runnable copy of a deployment file is FAIL and names it", () => {
    const { by, report } = build({
      copies: { "SOP/RECOVERY/01_INFRASTRUCTURE/deploy-synology.sh": "#!/bin/bash\npnpm install\npnpm db:deploy\n" },
    });
    expect(by["deploy.config_single_source"].status).toBe(FAIL);
    expect(by["deploy.config_single_source"].detail).toMatch(/SOP\/RECOVERY\/01_INFRASTRUCTURE\/deploy-synology\.sh/);
    expect(report.verdict).toBe(NOT_READY);
  });

  test("T13b a copy that declares itself retired is not a runnable second path", () => {
    const { by } = build({
      copies: { "SOP/RECOVERY/01_INFRASTRUCTURE/deploy-synology.sh": "#!/bin/bash\n# RETIRED — DO NOT RUN\nexit 1\n" },
    });
    expect(by["deploy.config_single_source"].status).toBe(PASS);
    expect(by["deploy.config_single_source"].detail).toMatch(/retired/);
  });

  test("T13c a byte-identical mirror is drift-free but still not the live file", () => {
    const { by } = build({
      copies: { "SOP/RECOVERY/16_RUNBOOKS/docker-compose.yml": COMPOSE },
    });
    expect(by["deploy.config_single_source"].status).toBe(PASS);
  });

  test("T13d the exemption is a different program, not an unchecked copy", () => {
    // deploy/windows-emergency/overlay/docker-compose.yml is the DS225+ stack,
    // which is deliberately smaller. A copy under an exempt prefix must still be
    // invisible to the scan — and that must be a named list, not a silent skip.
    const { by } = build({ copies: { "deploy/windows-emergency/overlay/docker-compose.yml": "services:\n  x:\n" } });
    expect(by["deploy.config_single_source"].status).toBe(PASS);
    expect(DRIFT_EXEMPT.length).toBeGreaterThan(0);
  });

  test("T13e the real repository tree has no runnable second deployment path", () => {
    // The guard the brief asks for: if anyone re-adds a stale deploy script,
    // compose file or Dockerfile to the recovery binder without retiring it,
    // CI fails here rather than the clinic finding it during an incident.
    const copies = configCopies(makeContext(), "deploy-synology.sh");
    expect(copies.length).toBeGreaterThan(1); // root + binder pointers, or the guard is vacuous
    const check = checkConfigDrift(makeContext());
    expect(check.detail, check.detail).not.toMatch(/drifted duplicate/);
    expect(check.status).toBe(PASS);
  });

  test("T13f the binder pointers say what they replace and why", () => {
    const copies = configCopies(makeContext(), "deploy-synology.sh");
    const retired = copies.filter((c) => c.rel !== "deploy-synology.sh");
    expect(retired.length).toBeGreaterThan(0);
    for (const c of retired) {
      expect(c.text, `${c.rel} must mark itself retired`).toMatch(/RETIRED — DO NOT RUN/);
      expect(c.text, `${c.rel} must name the live script`).toMatch(/deploy-synology\.sh/);
      expect(c.text, `${c.rel} must preflight first`).toMatch(/ops-preflight/);
    }
  });
});

describe("T14–T16 — verdict contract and output hygiene", () => {  test("T14 FAIL outranks UNKNOWN when both are present", () => {
    const { report } = build({ ageHours: 30, evidence: null });
    expect(report.verdict).toBe(NOT_READY);
    expect(report.counts.FAIL).toBeGreaterThan(0);
    expect(report.counts.UNKNOWN).toBeGreaterThan(0);
  });

  test("T14b a drifted checkout is FAIL", () => {
    const { by, report } = build({}, { "git rev-parse origin/main": { stdout: `${"b".repeat(40)}\n` } });
    expect(by["repo.commit"].status).toBe(FAIL);
    expect(report.verdict).toBe(NOT_READY);
  });

  test("T14c uncommitted changes to deployment-critical files are FAIL", () => {
    const { by, report } = build({}, { "git status --porcelain": { stdout: " M docker-compose.yml\n?? stray.txt\n" } });
    expect(by["repo.clean_deployment_config"].status).toBe(FAIL);
    expect(report.verdict).toBe(NOT_READY);
  });

  test("T14d a critical UNKNOWN alone never says READY", () => {
    const { report } = build({ evidence: null });
    expect(report.verdict).toBe(INSUFFICIENT_EVIDENCE);
    const text = renderText(report);
    expect(text).toMatch(/INSUFFICIENT_EVIDENCE/);
    expect(text).toMatch(/UNKNOWN is not a pass/);
  });

  test("T15 Orthanc image backup is NOT_APPLICABLE and never PASS", () => {
    const { by, report } = build();
    const c = by["backup.orthanc_images"];
    expect(c.status).toBe(NOT_APPLICABLE);
    expect(c.critical).toBe(false);
    expect(c.detail).toMatch(/NOT a pass/i);
    expect(report.checks.map((x) => x.id)).toContain("backup.orthanc_images");
    const stale = build({ ageHours: 30 });
    expect(stale.by["backup.orthanc_images"].status).toBe(NOT_APPLICABLE);
  });

  test("T16 no credential value and no patient field appears in any output mode", () => {
    seedTree({ env: { JWT_SECRET: SENTINEL, SESSION_SECRET: SENTINEL, CRON_SECRET: SENTINEL, INTERNAL_API_KEY: SENTINEL, HOPE_PARTNER_KEY: SENTINEL } });
    write("clinical-note.txt", "Ramesh Kumar 9999999999 impression: acute infarct\n");
    const report = runPreflight({ ctx: makeCtx() });
    for (const surface of [renderText(report), JSON.stringify(report)]) {
      expect(surface).not.toContain(SENTINEL);
      expect(surface).not.toContain("Ramesh");
      expect(surface).not.toContain("9999999999");
      expect(surface).not.toContain("acute infarct");
    }
  });

  test("the JSON contract carries the verdict and the reason for it", () => {
    const { report } = build({}, { "audit-external-result-links.mjs": { stdout: "2 duplicate (referral_id, care_report_id) group(s) exist.\n" } });
    expect(report.verdict).toBe(NOT_READY);
    expect(report.blocking.join(" ")).toMatch(/duplicate/);
    expect(report.checks.every((c) => [PASS, FAIL, UNKNOWN, NOT_APPLICABLE].includes(c.status))).toBe(true);
    expect(report.checks.every((c) => typeof c.id === "string" && typeof c.detail === "string")).toBe(true);
  });
});

describe("auditSidecar prints the value it rejects, unless that value is a credential", () => {
  test("an ordinary wrong value is quoted so the operator can see it", () => {
    const bad = auditSidecar({ source_database: "db_data", created_utc: "x", sha256_artifact: "0".repeat(64) }, { expectedDatabase: "diagnostic_erp" });
    expect(bad.join(" ")).toMatch(/source_database=db_data but this host is diagnostic_erp/);
  });

  test("a credential-shaped value is redacted in the message, not just in the manifest", () => {
    // A hand-edited sidecar for a remote dump often puts the connection string in
    // `source_database`. `sanitizeManifest` hides it there; the same value is interpolated into
    // the problem line by `auditSidecar`, which the gate and the inventory both print. One
    // predicate has to cover both, or the tool redacts the field and prints the password.
    const meta = {
      source_database: `postgresql://erp:${SENTINEL}@127.0.0.1:5432/diagnostic_erp`,
      exporter: `intgk_${SENTINEL}`,
      created_utc: "x",
      sha256_artifact: "0".repeat(64),
    };
    const bad = auditSidecar(meta, { expectedDatabase: "diagnostic_erp" });
    const text = bad.join(" ");
    expect(text).not.toContain(SENTINEL);
    expect(text).not.toMatch(/postgres(ql)?:\/\//i);
    expect(text).toMatch(/source_database=\[redacted\]/);
    expect(text).toMatch(/exporter=\[redacted\]/);
    // The predicate itself, so a shape added here is added for both readers at once.
    // The PEM header is assembled at run time: written as one literal it is itself a
    // committed PEM string, and `check-no-committed-secrets.mjs` counts that pattern
    // per file on a shrink-only ratchet. A test fixture has no business raising it.
    const pemHead = ["-----BEGIN RSA", "PRIVATE KEY-----"].join(" ");
    expect(credentialShaped(pemHead)).toBe(true);
    expect(credentialShaped("diagnostic_erp")).toBe(false);
  });
});

describe("the count the runbook tells the operator", () => {
  test("the runbook's check count is the count the gate runs", () => {
    // §6 asks whether a documented claim holds in the environment it targets. The runbook
    // states how many checks the gate will run, and that figure drifts the moment a check is
    // added — nothing executes prose, so it had quietly gone stale ("all four below and 17
    // more" against a gate that emits 22). Assert it against the module, not against memory.
    const runbook = readFileSync(path.join(makeContext().repo, "docs", "CARE_ERP_DEPLOYMENT_RUNBOOK.md"), "utf8");
    const stated = [...runbook.matchAll(/\(all (\d+) checks;/g)].map((m) => Number(m[1]));
    expect(stated.length, "the runbook must state the gate's check count where the operator reads it").toBeGreaterThan(0);
    const { report } = build({});
    for (const n of stated) {
      expect(n).toBe(REQUIRED_CHECK_IDS.length);
      expect(n).toBe(report.checks.length);
    }
    expect(REQUIRED_CHECK_IDS.length).toBeGreaterThan(1); // the pin is not vacuous
  });

  test("every document that quotes the count quotes the same one", () => {
    // A second document renumbering the same gate is the same lie in a different
    // place: the operator follows whichever one they happen to open.
    const repo = makeContext().repo;
    const docs = [
      ["docs/CARE_ERP_NAS_VALIDATION_CHECKLIST.md", /(\d+) readiness answers/g],
      ["docs/CARE_ERP_DEPLOYMENT_RUNBOOK.md", /all (\d+) checks/g],
    ];
    let seen = 0;
    for (const [rel, pattern] of docs) {
      const text = readFileSync(path.join(repo, ...rel.split("/")), "utf8");
      for (const m of text.matchAll(pattern)) {
        seen += 1;
        expect(Number(m[1]), `${rel} states ${m[1]}`).toBe(REQUIRED_CHECK_IDS.length);
      }
    }
    expect(seen, "at least one other document must quote the count, or this test guards nothing").toBeGreaterThan(0);
  });
});

describe("T-HR — hope.route: does the callback address answer from inside the container?", () => {
  // The measured production state, as the probe reports it: the URL `care.env` ships
  // returns 401 from the NAS host (HOPE answering an unsigned request) and times out
  // from inside `care-api`, because a container on this DSM cannot reach its own host's
  // published port. `hope.integration` reads the configuration and is satisfied. Every
  // report CARE has ever sent through that address has failed silently.
  const blocked = {
    "hope-route-probe.mjs": {
      code: 1,
      stdout: "CARE→HOPE route probe — from this host and from inside care-api\n"
        + "  CONFIGURED [this host] http://hope.example:7080/api/integration/care-callback\n"
        + "      kind=lan-ip outcome=reachable — HTTP 401\n"
        + "  CONFIGURED [inside care-api] http://hope.example:7080/api/integration/care-callback\n"
        + "      kind=lan-ip outcome=refused — TimeoutError — no answer before the 5 s deadline\n"
        + "verdict: blocked\n",
    },
  };

  test("T-HR1 the route is opt-in and visible, never silently skipped", () => {
    const { by, report } = build({});
    expect(by["hope.route"].status).toBe(NOT_APPLICABLE);
    // Not "pass": the gate has to say it did not look, and name the way to make it look.
    expect(by["hope.route"].detail).toMatch(/ROUTE was not measured/i);
    expect(by["hope.route"].remediation).toMatch(/PREFLIGHT_CHECK_HOPE_ROUTE=1/);
    expect(report.verdict).not.toBe(NOT_READY);
  });

  test("T-HR2 opted in, the configured URL answering from inside the container is PASS", () => {
    const { by } = build({ env: { PREFLIGHT_CHECK_HOPE_ROUTE: "1" } }, {
      "hope-route-probe.mjs": { code: 0, stdout: "verdict: reachable\n  CONFIGURED [inside care-api] http://hope_hospital_app:5000/api/integration/care-callback\n      kind=container-dns outcome=reachable — HTTP 401\n" },
    });
    expect(by["hope.route"].status).toBe(PASS);
    expect(by["hope.route"].detail).toMatch(/answers from inside care-api/);
  });

  test("T-HR3 opted in, a route that dies inside the container is FAIL and names the fix", () => {
    const { by, report } = build({ env: { PREFLIGHT_CHECK_HOPE_ROUTE: "1" } }, blocked);
    expect(by["hope.route"].status).toBe(FAIL);
    expect(by["hope.route"].detail).toMatch(/does NOT answer from inside care-api/);
    expect(by["hope.route"].remediation).toMatch(/care-hope-network\.override\.yml/);
    expect(by["hope.route"].critical).toBe(false);
    expect(report.verdict).toBe(NOT_READY);
  });

  test("T-HR4 the container-IP and bridge-gateway forms are named as not-a-fix", () => {
    // Both answer today. Both change when a container is recreated, which on this box
    // is every Container Manager update — so a remedy that suggested them would trade a
    // broken route for a intermittently broken one.
    const { by } = build({ env: { PREFLIGHT_CHECK_HOPE_ROUTE: "1" } }, blocked);
    expect(by["hope.route"].remediation).toMatch(/not a fix|next recreate/i);
    expect(by["hope.route"].remediation).not.toMatch(/192\.168\.64\.1|192\.168\.48\.4/);
  });

  test("T-HR5 exit 2 is UNKNOWN, and a non-critical UNKNOWN does not stop a deploy", () => {
    const { by, report } = build({ env: { PREFLIGHT_CHECK_HOPE_ROUTE: "1" } }, {
      "hope-route-probe.mjs": { code: 2, stdout: "verdict: unknown\n" },
    });
    expect(by["hope.route"].status).toBe(UNKNOWN);
    expect(report.verdict).toBe(READY);
  });

  test("T-HR6 the probe not being runnable is UNKNOWN, not a blocked route", () => {
    // A laptop has no `care-api` container. Reporting FAIL there would be the gate
    // inventing a production finding out of its own missing environment.
    const { by, report } = build({ env: { PREFLIGHT_CHECK_HOPE_ROUTE: "1" } }, {
      "hope-route-probe.mjs": { code: null, missing: true, stdout: "" },
    });
    expect(by["hope.route"].status).toBe(UNKNOWN);
    expect(by["hope.route"].detail).toMatch(/could not run/);
    expect(report.verdict).toBe(READY);
  });

  test("T-HR7 the EXIT CODE decides, not the probe's prose", () => {
    // A probe that prints "reachable" and exits 1 is a broken probe, and the gate must
    // follow the code — the same rule the deploy health gate uses for every child script.
    const { by } = build({ env: { PREFLIGHT_CHECK_HOPE_ROUTE: "1" } }, {
      "hope-route-probe.mjs": { code: 1, stdout: "verdict: reachable\n" },
    });
    expect(by["hope.route"].status).toBe(FAIL);
  });

  test("T-HR8 PREFLIGHT_CHECK_HOPE_ROUTE=0 and =false stay opt-out", () => {
    for (const off of ["0", "false", "FALSE", ""]) {
      const { by } = build({ env: { PREFLIGHT_CHECK_HOPE_ROUTE: off } }, blocked);
      expect(by["hope.route"].status, `value ${JSON.stringify(off)}`).toBe(NOT_APPLICABLE);
    }
  });

  test("T-HR9 an unarmed integration emits the row as NOT_APPLICABLE and runs no probe", () => {
    const calls = [];
    seedTree({ env: { HOPE_PARTNER_KEY: undefined, INTEGRATION_HOPE_CALLBACK_URL: undefined, HOPE_CARE_INTEGRATION_FORCE: undefined, INTEGRATION_HOPE_SIGNING_SECRET: undefined } });
    const report = runPreflight({
      ctx: makeCtx({
        exec: (cmd, args) => { calls.push([cmd, ...(args ?? [])].join(" ")); return router()("git", ["rev-parse", "HEAD"]); },
      }),
    });
    const row = report.checks.find((c) => c.id === "hope.route");
    expect(row.status).toBe(NOT_APPLICABLE);
    expect(row.detail).toMatch(/no callback URL/i);
    expect(calls.some((c) => c.includes("hope-route-probe.mjs"))).toBe(false);
  });
});

describe("L1–L6 — the DSM nightly dump lineages, each directory judged alone", () => {
  // Why these sit beside, not inside, the backup rows above: `care` and `hope` are written by
  // two DSM scheduled tasks whose command is an inline `docker exec … pg_dump -Fc > file`.
  // A redirection creates its output file before Docker is asked anything, so a dump that never
  // reached the daemon still leaves a today-dated artifact. Measured 2026-11-22 in
  // /volume1/docker/backups/postgres/care: 62 files, 23 of them 0 bytes, and this morning's
  // write was one of the empties — while the directory beside it wrote 691 KB every night.
  // So the claim under test is not "an empty file is noticed" but "the dead directory is named
  // and the healthy one cannot vouch for it".
  const HOUR = 3_600_000;

  function lineageDir(name, files) {
    const dir = path.join(root, "lineages", name);
    mkdirSync(dir, { recursive: true });
    for (const [fname, bytes, ageHours] of files) {
      const p = path.join(dir, fname);
      writeFileSync(p, Buffer.alloc(bytes));
      const when = new Date(NOW - ageHours * HOUR);
      utimesSync(p, when, when);
    }
    return dir;
  }

  function buildLineages(care, hope, knobs = {}) {
    const careDir = lineageDir("care", care);
    const hopeDir = lineageDir("hope", hope);
    // The roots are a ctx.env override, not a .env key: `dumpLineageRoots` reads the
    // environment the deploy will actually use, the same channel PREFLIGHT_MAX_BACKUP_AGE_HOURS
    // uses (see the third `build()` argument at T6c), so putting it in the seeded .env
    // would test a path the gate never takes.
    return build(
      knobs,
      {},
      { env: { ...(knobs.env ?? {}), PREFLIGHT_DUMP_LINEAGE_DIRS: `${careDir},${hopeDir}` } },
    );
  }

  // The age comes from the date in the filename, not from a constant. Every fixture
  // sharing age 6h puts two nightly files on the same mtime, and the tie-break then
  // decides which one is "newest" — L1's 0-byte write would sort behind a healthy
  // older file and the rule would test nothing. Filenames dated 15/14/13 Oct are
  // 6/30/54 h before the frozen NOW, exactly as the DSM job names them nightly.
  const ageFromDay = (day) => (NOW - Date.parse(`${day}T02:15:00Z`)) / HOUR;
  const GOOD = (day) => [`care_erp_${day}_02-15.dump`, 700 * 1024, ageFromDay(day)];
  const EMPTY = (day) => [`care_erp_${day}_02-15.dump`, 0, ageFromDay(day)];

  test("L1 tonight's write is 0 bytes: FAIL, the file is named, and the deploy stops", () => {
    const { by, report } = buildLineages(
      [EMPTY("2026-10-15"), GOOD("2026-10-14"), GOOD("2026-10-13")],
      [["hope_erp_2026-10-15_02-45.dump", 691 * 1024, 6]],
    );
    expect(by["backup.dump_lineages"].status).toBe(FAIL);
    expect(by["backup.dump_lineages"].detail).toContain("care_erp_2026-10-15_02-15.dump");
    expect(by["backup.dump_lineages"].detail).toContain("0 bytes");
    expect(report.verdict).toBe(NOT_READY);
    // The remediation has to name the mechanism, not just the symptom.
    expect(by["backup.dump_lineages"].remediation).toMatch(/\.part/);
    expect(by["backup.dump_lineages"].remediation).toMatch(/PGDMP/);
    // And it has to name the producer that actually does it, at a path the
    // operator can type. PR #1416 shipped `…/care-erp-github/scripts/…`, but on
    // this NAS that directory does not exist: `/volume1/docker/care-erp-github`
    // holds loose runtime scripts and the checkout lives one level deeper, which
    // is exactly what `deploy.sh`'s own `DEPLOY_DIR` default says. So the prefix
    // is READ from deploy.sh instead of repeated here — a handover that drifts
    // from the deploy root fails this test rather than failing the operator at
    // 02:15 with "No such file or directory".
    const deploySh = readFileSync(new URL("../deploy.sh", import.meta.url), "utf8");
    const declared = deploySh.match(/^DEPLOY_DIR="\$\{DEPLOY_DIR:-([^}]+)\}"/m);
    expect(declared, "deploy.sh declares no DEPLOY_DIR default to check against").toBeTruthy();
    const named = by["backup.dump_lineages"].remediation.match(/bash (\/volume1[^\s`]+\.sh) care/);
    expect(named, "the remediation must name an absolute NAS script to run").toBeTruthy();
    expect(named[1], "handover path must be the deploy root plus the shipped script")
      .toBe(`${declared[1]}/scripts/synology-nightly-dumps.sh`);
    // …and the tail must be a file this repo actually ships, resolved through the
    // same root the prefix claims, so neither half of the path can be invented.
    const rel = named[1].slice(declared[1].length + 1);
    expect(rel).toBe("scripts/synology-nightly-dumps.sh");
    expect(existsSync(new URL(`../${rel}`, import.meta.url)), rel).toBe(true);
    // The producer never deletes; retention is the DSM task's own leg, so the
    // remediation must not let the operator replace it away.
    expect(by["backup.dump_lineages"].remediation).toMatch(/-mtime \+60 -delete/);
  });

  test("L2 the healthy directory cannot vouch for the dead one", () => {
    const { by } = buildLineages(
      [GOOD("2026-10-15"), GOOD("2026-10-14")],
      [["hope_erp_2026-10-15_02-45.dump", 0, 6], ["hope_erp_2026-10-14_02-45.dump", 691 * 1024, 30]],
    );
    const row = by["backup.dump_lineages"];
    expect(row.status).toBe(FAIL);
    expect(row.detail).toContain("hope:");
    expect(row.detail).not.toMatch(/care:.*0 bytes/);
  });

  test("L3 both lineages restorable today: PASS, and older empties are still counted", () => {
    const { by, report } = buildLineages(
      [GOOD("2026-10-15"), EMPTY("2026-10-14"), EMPTY("2026-10-13"), GOOD("2026-10-12")],
      [["hope_erp_2026-10-15_02-45.dump", 691 * 1024, 6]],
    );
    expect(by["backup.dump_lineages"].status).toBe(PASS);
    expect(by["backup.dump_lineages"].detail).toMatch(/2 older empty file\(s\)/);
    expect(report.verdict).toBe(READY);
  });

  test("L4 a retry that left both files at the same instant is not read as broken", () => {
    // The tie-break is what makes this safe on a box where someone re-ran the job by hand: the
    // real file wins the tie, so the directory reports what the night actually produced.
    const { by } = buildLineages(
      [["care_erp_2026-10-15_02-15.dump", 0, 6], ["care_erp_2026-10-15_02-15-manual.dump", 5 * 1024 * 1024, 6]],
      [["hope_erp_2026-10-15_02-45.dump", 691 * 1024, 6]],
    );
    expect(by["backup.dump_lineages"].status).toBe(PASS);
  });

  test("L5 a directory that stopped producing anything restorable fails on age, not empties", () => {
    // Both files here are real bytes; the job just stopped. Nothing in the directory is
    // empty, so the only thing this rule can be reporting is staleness — the branch that
    // would otherwise never be exercised, and the one a box on holiday depends on.
    const { by } = buildLineages(
      [[`care_erp_2026-10-14_02-15.dump`, 700 * 1024, 31]],
      [["hope_erp_2026-10-15_02-45.dump", 691 * 1024, 6]],
    );
    const row = by["backup.dump_lineages"];
    expect(row.status).toBe(FAIL);
    expect(row.detail).toMatch(/31\.0h old/);
    expect(row.detail).not.toContain("0 bytes");
  });

  test("L6 a box with no DSM dump directories is NOT_APPLICABLE, not a blocked deploy", () => {
    // The dev/CI case. Treating an absent directory as a failure would stop every deploy on a
    // laptop and teach the operator to reach for --force, which is how a gate dies.
    const { by, report } = build();
    const row = by["backup.dump_lineages"];
    expect(row.status).toBe(NOT_APPLICABLE);
    expect(row.detail).toContain("/volume1/docker/backups/postgres/care");
    expect(report.verdict).toBe(READY);
  });
});

describe("H1–H5 — the host rows: what this box will do to itself tonight", () => {
  // These four rows exist because of a measured outage: DSM's own `DSM Auto Update`
  // task rebooted the NAS at 01:30 on 2026-11-26 and the ERP stayed down until a
  // person raised it at 02:44 IST. Nothing the gate read could have said so — every
  // other check looks at the checkout, the database or the stack, and the reboot
  // lived in /etc/crontab and in /usr/syno/bin/synoschedtask.
  //
  // The cases below are the real fixture, not a paraphrase: `Command:` arrives
  // backslash-escaped with `CmdArgv: []`, so an implementation that trusted the
  // escaped field alone would never match /synoupgrade/ — and every other test in
  // this file pins the two knobs that keep a GitHub runner's own /etc/crontab out of
  // the answer (see makeCtx).
  test("H1 the control box answers PASS on all four, from measurements it names", () => {
    const { by, report } = build();
    for (const id of ["host.dsm_reboot_window", "host.night_tasks", "host.crash_cores", "host.data_root_census"]) {
      expect(by[id].status, `${id}: ${by[id].detail}`).toBe(PASS);
    }
    // Each row has to say what it saw, or a PASS and an unexamined box look alike.
    expect(by["host.dsm_reboot_window"].detail).toMatch(/none enabled/i);
    expect(by["host.dsm_reboot_window"].detail).toMatch(/DSM Auto Update: disabled/);
    expect(by["host.night_tasks"].detail).toMatch(/hope ERP nightly dump @daily 02:45/);
    expect(by["host.crash_cores"].detail).toMatch(/no \*\.core/);
    expect(by["host.data_root_census"].detail).toMatch(/82 images \(2 dangling\)/);
    expect(by["host.data_root_census"].detail).toMatch(/3 rollback tag\(s\)/);
    expect(by["host.data_root_census"].detail).toMatch(/7 exited of 42 containers/);
    expect(report.verdict).toBe(READY);
  });

  test("H2 an enabled auto-update task is FAIL, names its next trigger, and blocks READY", () => {
    const enabled = HEALTHY_TASKS[1].replace("State: [disabled]", "State: [enabled]");
    const { by, report } = build({ tasks: { 1: enabled, 16: HEALTHY_TASKS[16] } });
    const row = by["host.dsm_reboot_window"];
    expect(row.status).toBe(FAIL);
    expect(row.detail).toMatch(/DSM Auto Update is enabled/);
    expect(row.detail).toMatch(/weekly Sun,Thr 01:30/);
    expect(row.detail).toMatch(/next trigger 2026-11-29 01:30/);
    expect(row.detail).toMatch(/synoupgrade --autoupdate/);
    expect(row.remediation).toMatch(/Update & Restore/);
    expect(report.verdict).toBe(NOT_READY);
    expect(report.blocking.join("\n")).toContain("host.dsm_reboot_window");
    // Non-critical by decision: this row tells the operator the box is unsafe to
    // deploy onto; it must not also masquerade as a missing-evidence verdict.
    expect(row.critical).toBe(false);
    expect(renderText(report)).toMatch(/↳ .*Update & Restore/);
  });

  test("H2b package auto-update flags are reported, never invented", () => {
    const { by } = build({
      tasks: { 1: HEALTHY_TASKS[1].replace("State: [disabled]", "State: [enabled]"), 16: HEALTHY_TASKS[16] },
      synoinfo: 'enable_pkg_autoupdate_all="yes"\npkg_autoupdate_all="yes"\npkg_autoupdate_important="no"\n',
    });
    expect(by["host.dsm_reboot_window"].detail).toMatch(/enable_pkg_autoupdate_all=yes, pkg_autoupdate_all=yes/);
    expect(by["host.dsm_reboot_window"].detail).not.toMatch(/pkg_autoupdate_important=yes/);
  });

  test("H3 an image build scheduled inside the night band is FAIL — it is a measured stall cause", () => {
    const { by, report } = build({
      crontab: [
        HEALTHY_CRONTAB.trimEnd(),
        crontabLine("0 3 * * *", "root", "/usr/local/bin/docker build -t care-erp /volume1/docker/care-erp-github"),
        "",
      ].join("\n"),
    });
    const row = by["host.night_tasks"];
    expect(row.status).toBe(FAIL);
    expect(row.detail).toMatch(/scheduled IMAGE BUILD\(s\) inside the band/);
    expect(row.remediation).toMatch(/stalled daemon/);
    expect(report.verdict).toBe(NOT_READY);
  });

  test("H4 a core dump written this month is FAIL: the box has been crashing", () => {
    const { by, report } = build({ cores: [["@node.synology_r1000.core.gz", 11], ["@Orthanc.synology_r1000.core.gz", 120]] });
    const row = by["host.crash_cores"];
    expect(row.status).toBe(FAIL);
    expect(row.detail).toMatch(/2 core dump\(s\)/);
    expect(row.detail).toMatch(/newest node 11\.0 days ago/);
    expect(row.detail).toMatch(/1 written inside 30 days/);
    expect(row.remediation).toMatch(/operator's call/);
    expect(report.verdict).toBe(NOT_READY);
  });

  test("H4b a box whose crashes all predate the cut is PASS, not a clean bill either way", () => {
    const { by } = build({ cores: [["@node.synology_r1000.core.gz", 45]] });
    expect(by["host.crash_cores"].status).toBe(PASS);
    expect(by["host.crash_cores"].detail).toMatch(/1 core dump\(s\)/);
    expect(by["host.crash_cores"].detail).toMatch(/0 written inside 30 days/);
  });

  test("H5 a box with no DSM at all is four UNKNOWNs, and READY is still reachable", () => {
    // The laptop and CI case, and the one that decides whether this whole leg is
    // usable: host facts are unreadable off the NAS, so they must report unknown
    // WITHOUT holding the deployment verdict hostage. Four UNKNOWNs that are not
    // critical leave READY intact; four FAILs would stop every deploy on a box that
    // has nothing to do with this one.
    const { by, report } = build(
      { crontab: null, tasks: {}, docker: null },
      {},
      { env: { PREFLIGHT_VOLUME_ROOT: path.join(root, "no-such-volume") } },
    );
    for (const id of ["host.dsm_reboot_window", "host.night_tasks", "host.crash_cores", "host.data_root_census"]) {
      expect(by[id].status, `${id}: ${by[id].detail}`).toBe(UNKNOWN);
      expect(by[id].critical, `${id} must not be critical`).toBe(false);
    }
    expect(by["host.data_root_census"].detail).toMatch(/docker did not answer/);
    expect(by["host.data_root_census"].remediation).toMatch(/system df/);
    expect(report.verdict).toBe(READY);
    expect(report.counts.UNKNOWN).toBe(4);
  });
});
