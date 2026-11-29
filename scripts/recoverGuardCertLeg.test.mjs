// ============================================================================
// recover-guard.sh's cert leg executed for real, then fed through the REAL
// interpretation layer: parseCertFreshnessState and the ops.cert_freshness
// check imported from artifacts/api-server/src/lib/operationsChecks.ts.
//
// WHY THIS FILE EXISTS NEXT TO THE TS UNIT TESTS
// The leg and the light deploy by different routes: the shell reaches the NAS by
// a cron symlink, the TS by a container rebuild, and nothing forces them to
// change together. Every failure mode of that drift is silent in the same
// direction — a renamed key, a dropped tally, a value the parser does not know —
// and each one lands as a permanently UNKNOWN light on the page the clinic opens
// first, which is precisely the outcome the leg was written to replace. So the
// scenarios below assert on what the SCRIPT WRITES, not on a fixture someone
// typed: if the producer stops emitting `renew_age_h`, M2 below is that red.
//
// The block is sliced out of the shipped file between its own banner comment and
// its invocation, and run verbatim under `bash` with a prologue that supplies the
// two things the parent script owns (`log`, and the directories). Not the whole
// guard: a cert check must never be able to restart a container in a test.
//
// Nothing here touches a certificate, a socket, DSM, or the NAS.
// ============================================================================
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  CHECK_DEFS, DEFAULT_THRESHOLDS, parseCertFreshnessState,
} from "../artifacts/api-server/src/lib/operationsChecks.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const GUARD_SRC = join(REPO, "recover-guard.sh");
const TMP_ROOT = mkdtempSync(join(tmpdir(), "certleg-"));
const NOW = new Date();

const START = "# ── the LAN certificates' own expiry";
const END = "catch_cert_freshness\n";

/** The cert block exactly as shipped, plus the parent's two globals. */
function extractBlock(source) {
  const from = source.indexOf(START);
  const through = source.indexOf(`\n${END}`, from);
  if (from < 0 || through < 0) {
    throw new Error("recover-guard.sh no longer contains the cert leg between its banner and its call");
  }
  return [
    "set -u",
    "# Supplied by the parent script in production; the leg only ever logs through it.",
    `log() { printf 'LOG %s\\n' "$*"; }`,
    source.slice(from, through + 1 + END.length),
  ].join("\n");
}

let BLOCK = "";
beforeAll(() => {
  BLOCK = extractBlock(readFileSync(GUARD_SRC, "utf8").replace(/\r\n/g, "\n"));
});
afterAll(() => rmSync(TMP_ROOT, { recursive: true, force: true }));

/**
 * Run one tick of the leg. `record` is the renewal job's verdict file (written
 * unless null, whose absence `makeDir` also models), and CERT_STATE lands in a
 * per-scenario directory so one tick's verdict never becomes another's history.
 */
function tick(caseName, { record, makeDir = true, env = {}, block, mtimeHoursAgo } = {}) {
  const root = mkdtempSync(join(TMP_ROOT, `${caseName}-`));
  const certDir = join(root, "hope-lan");
  const guardDir = join(root, "deploy-logs");
  mkdirSync(guardDir, { recursive: true });
  if (makeDir) mkdirSync(certDir, { recursive: true });
  const statusPath = join(certDir, "last-renew-status.txt");
  if (record !== null && record !== undefined) {
    writeFileSync(statusPath, typeof record === "function" ? record() : record);
  }
  // The filesystem's claim, set deliberately: GNU `touch -d` on CI and MSYS touch
  // here both take the same ISO the renewal job writes.
  if (mtimeHoursAgo !== undefined) {
    const stamp = new Date(NOW.getTime() - mtimeHoursAgo * 3600000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const r = spawnSync("bash", ["-c", `touch -d "$1" "$2"`, "_", stamp, statusPath], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`touch -d failed: ${r.stderr}`);
  }
  const file = join(root, "block.sh");
  writeFileSync(file, (block ?? BLOCK).replace(/\r\n/g, "\n"));
  const res = spawnSync("bash", [file], {
    encoding: "utf8",
    timeout: 30000,
    env: { ...process.env, CERT_DIR: certDir, RENEW_STATUS: statusPath, GUARD_DIR: guardDir, ...env },
  });
  const statePath = join(guardDir, "cert-freshness-state");
  const text = existsSync(statePath) ? readFileSync(statePath, "utf8") : null;
  return {
    code: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    wrote: text !== null,
    text,
    state: text === null ? null : parseCertFreshnessState(text),    field: (k) => {
      const m = new RegExp(`^${k}=(.*)$`, "m").exec(text ?? "");
      return m ? m[1] : null;
    },
  };
}

/** A verdict file in the renewal job's own format: the path, the UTC stamp, then rows. */
function renewRecord(hoursAgo, rows) {
  const iso = new Date(NOW.getTime() - hoursAgo * 3600000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const path = "/volume1/docker/hope-lan/last-renew-status.txt";
  return `${path}:${iso} ${rows.join(" ")}\n`;
}

const LIVE_ROWS = [
  "hope.caredeoghar.com=OK(89 d)",
  "ohif.caredeoghar.com=OK(89 d)",
  "caredeoghar.com=OK(89 d)",
  "hope.caredeoghar.com=200",
  "caredeoghar.com=200",
];

const def = CHECK_DEFS.find((d) => d.id === "ops.cert_freshness");
async function light(state) {
  return def.run({ now: NOW, thresholds: DEFAULT_THRESHOLDS, certFreshness: () => state });
}

describe("recover-guard.sh cert leg → parser → ops.cert_freshness, end to end", () => {
  // Captured from the NAS 2026-11-29: one line, the file's own path prefixed, the
  // three names scored, and two of them repeated as bare HTTP codes. The dupe is
  // the whole hazard — a key=value map over this text would grade an HTTP status
  // as an expiry verdict, and the apex name is a substring of its own subdomains.
  it("reads the live record shape as three names, 89 d, and greens the light", async () => {
    const t = tick("live", { record: renewRecord(19, LIVE_ROWS) });
    expect(t.code, t.stderr).toBe(0);
    expect(t.stderr).toBe("");
    expect(t.wrote).toBe(true);
    // The two app-answer rows must not become verdict rows.
    expect(t.field("names")).toBe("3");
    expect(t.field("bad")).toBe("0");
    expect(t.field("min_days_left")).toBe("89");
    expect(t.state).not.toBeNull();
    expect(t.state.status).toBe("ok");
    expect(t.state.renewAtSource).toBe("record");
    // Ceil-divided hours, so the boundary sits inside the hour the fixture was
    // stamped in: the load-bearing fact is "this week's cycle", not the second.
    expect(t.state.renewAgeHours).toBeGreaterThanOrEqual(19);
    expect(t.state.renewAgeHours).toBeLessThanOrEqual(20);
    expect(Object.keys(t.state.names)).toEqual(["hope.caredeoghar.com", "ohif.caredeoghar.com", "caredeoghar.com"]);
    expect(t.state.names["hope.caredeoghar.com"]).toEqual({ verdict: "OK", daysLeft: 89 });
    const c = await light(t.state);
    expect(c.status).toBe("PASS");
    expect(c.message).toContain("caredeoghar.com=OK(89 d)");
  });

  // The failure this leg was built for: OK is only installed==served, so a dead
  // Cloudflare token keeps printing OK while the bracketed number walks down.
  it("an OK(4 d) row reaches the light as FAIL, whatever word the leg wrote beside it", async () => {
    const t = tick("low", {
      record: renewRecord(19, LIVE_ROWS.map((r) => (r.startsWith("hope.") && r.includes("=OK(") ? "hope.caredeoghar.com=OK(4 d)" : r))),
    });
    expect(t.field("min_days_left")).toBe("4");
    expect(t.state.status).toBe("low-days");
    const c = await light(t.state);
    expect(c.status).toBe("FAIL");
    expect(c.message).toContain("hope.caredeoghar.com=OK(4 d)");
    expect(c.recommendedAction).toContain("renew-certs.sh");
  });

  it("a FAIL row is timed as a two-store fault, not as an expiry", async () => {
    const t = tick("fail", {
      record: renewRecord(19, LIVE_ROWS.map((r) => (r === LIVE_ROWS[0] ? "hope.caredeoghar.com=FAIL(89 d)" : r))),
    });
    expect(t.field("bad")).toBe("1");
    expect(t.field("hope.caredeoghar.com_verdict")).toBe("FAIL");
    expect(t.state.status).toBe("bad-verdict");
    const c = await light(t.state);
    expect(c.status).toBe("FAIL");
    expect(c.recommendedAction).toMatch(/TWO stores/);
  });

  // `OK( d)` — nothing to strip to a number — is what the job writes when its own
  // handshake returned no certificate. Absence, and the leg must not turn it into
  // a zero-day expiry.
  it("a row with no measurable life survives the pipe as unknown, never as 0", async () => {
    const t = tick("unknown", {
      record: renewRecord(19, LIVE_ROWS.map((r) => (r === LIVE_ROWS[0] ? "hope.caredeoghar.com=OK( d)" : r))),
    });
    expect(t.field("hope.caredeoghar.com_days_left")).toBe("unknown");
    expect(t.field("bad")).toBe("1");
    expect(t.state.names["hope.caredeoghar.com"].daysLeft).toBeNull();
    const c = await light(t.state);
    expect(c.status).toBe("FAIL");
    expect(c.message).toContain("hope.caredeoghar.com=OK(unknown d)");
    // The distinction that decides where he looks: an unmeasurable life with an
    // OK verdict is a listener that answered nothing, not a store left behind.
    expect(c.message).toMatch(/gave the job's own handshake no certificate/);
    expect(c.message).not.toMatch(/is not what is on disk/);
    expect(c.message).not.toMatch(/\(0 d\)/);
  });

  it("a record stamped 300 h ago is stale evidence and the light says so", async () => {
    const t = tick("stale", { record: renewRecord(300, LIVE_ROWS) });
    expect(Number(t.field("renew_age_h"))).toBeGreaterThan(DEFAULT_THRESHOLDS.certRenewStaleHours);
    expect(t.state.status).toBe("stale-record");
    const c = await light(t.state);
    expect(c.status).toBe("FAIL");
    expect(c.message).toMatch(/looks fine/);
    // The command that actually runs the job: plain --run answers rc=0 and skips.
    expect(c.recommendedAction).toContain("synoschedtask --run id=3 check_time=0 check_status=0");
  });

  it("a record with only app answers scores no certificate and FAILs rather than passing on silence", async () => {
    const t = tick("apps", { record: renewRecord(19, ["hope.caredeoghar.com=200", "caredeoghar.com=200"]) });
    expect(t.field("names")).toBe("0");
    expect(t.state.status).toBe("no-verdicts");
    const c = await light(t.state);
    expect(c.status).toBe("FAIL");
    expect(c.message).toMatch(/scores no certificate/);
  });

  it("no verdict file at all is no-record, and still writes a dated record", async () => {
    const t = tick("missing", { record: null });
    expect(t.field("status")).toBe("no-record");
    expect(t.field("renew_at")).toBe("0");
    expect(t.state.renewAtSeconds).toBeNull();
    const c = await light(t.state);
    expect(c.status).toBe("FAIL");
    expect(c.message).toMatch(/has never written its verdict file/);
  });

  // The no-cert-host case: a developer box, or a NAS where hope-lan was never
  // built. Writing a record here would be the panel inventing a fact, so the leg
  // writes nothing and the light cannot rise above UNKNOWN.
  it("a host with no hope-lan directory writes nothing, so the light stays UNKNOWN", async () => {
    const t = tick("nocert", { record: null, makeDir: false });
    expect(t.code).toBe(0);
    expect(t.wrote).toBe(false);
    expect(t.stdout).toBe("");
    const c = await light(null);
    expect(c.status).toBe("UNKNOWN");
  });

  // No ISO stamp inside the file (an older job format): the leg falls back to the
  // filesystem and says which source it used, because an age whose provenance is
  // invisible is not evidence.
  it("falls back to mtime and records that it did", async () => {
    const t = tick("mtime", {
      record: () => "/volume1/docker/hope-lan/last-renew-status.txt hope.caredeoghar.com=OK(89 d)\n",
      mtimeHoursAgo: 3,
    });
    expect(t.field("renew_at_src")).toBe("mtime");
    const c = await light(t.state);
    expect(c.status).toBe("PASS");
  });

  // The leg logs only on a fault and once on the way back, which needs the
  // PREVIOUS tick's verdict. Read after the rename, that comparison is always
  // against itself and a recovery is never announced — a real bug this harness
  // caught while the leg was being written.
  it("announces a recovery exactly once", async () => {
    const root = mkdtempSync(join(TMP_ROOT, "recover-"));
    const certDir = join(root, "hope-lan");
    const guardDir = join(root, "deploy-logs");
    mkdirSync(certDir, { recursive: true });
    mkdirSync(guardDir, { recursive: true });
    const file = join(root, "block.sh");
    writeFileSync(file, BLOCK.replace(/\r\n/g, "\n"));
    const statusPath = join(certDir, "last-renew-status.txt");
    const env = { ...process.env, CERT_DIR: certDir, RENEW_STATUS: statusPath, GUARD_DIR: guardDir };
    const run = (rows) => {
      writeFileSync(statusPath, renewRecord(19, rows));
      return spawnSync("bash", [file], { encoding: "utf8", timeout: 30000, env }).stdout;
    };
    const first = run(["hope.caredeoghar.com=OK(2 d)", "ohif.caredeoghar.com=OK(89 d)"]);
    const second = run(["hope.caredeoghar.com=OK(2 d)", "ohif.caredeoghar.com=OK(89 d)"]);
    const third = run(LIVE_ROWS);
    const fourth = run(LIVE_ROWS);
    expect(first).toMatch(/CERT — low-days/);
    expect(second).toMatch(/CERT — low-days/);
    expect(third).toMatch(/CERT — back to ok/);
    expect(fourth).not.toMatch(/CERT —/);
  });
});

// Each mutant is one deliberate break to one named protection, applied to an
// in-memory copy of the block (the repo file is never written). A mutant the
// suite survives means that protection's assertion was decoration.
const MUTANTS = [
  {
    id: "M1",
    cuts: `    printf 'names=%s\\n' "$names"\n`,
    why: "the tally is what tells a complete record from a truncated rename",
    outcome: "unparsable",
  },
  {
    id: "M2",
    cuts: `    printf 'renew_age_h=%s\\n' "$age_h"\n`,
    why: "the renewal age is the only thing that catches a deleted schedule",
    outcome: "warning",
  },
  {
    id: "M3",
    cuts: `printf "%s_verdict=%s\\n%s_days_left=%s\\n", $1, $2, $1, $3`,
    why: "the verdict/days pairing, which is where a name's whole fact lives",
    outcome: "unparsable",
  },
];

describe("the record's keys are load-bearing, not decoration", () => {
  for (const m of MUTANTS) {
    it(`${m.id} (${m.why}) does not leave the light green`, async () => {
      expect(BLOCK, `anchor gone from the block: ${m.id}`).toContain(m.cuts);
      const t = tick(m.id, { record: renewRecord(19, LIVE_ROWS), block: BLOCK.replace(m.cuts, "") });
      if (m.outcome === "unparsable") {
        // Losing a tally or a row makes the file describe a certificate set it
        // never measured, so the parser discards it and the light says UNKNOWN
        // rather than carrying on with a green built on an absent key.
        expect(t.state).toBeNull();
        expect((await light(t.state)).status).toBe("UNKNOWN");
        return;
      }
      expect(t.state).not.toBeNull();
      expect(t.state.renewAgeHours).toBeNull();
      expect((await light(t.state)).status).toBe("WARNING");
    });
  }
});
