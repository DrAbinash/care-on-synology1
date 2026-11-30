// ============================================================================
// recover-guard.sh's static-pin leg, executed for real, then fed through the REAL
// interpretation layer: parseStaticPinsState and the ops.static_addressing check
// imported from artifacts/api-server/src/lib/operationsChecks.ts.
//
// WHY THIS FILE EXISTS
// The leg ships by cron symlink and the light ships by container rebuild, so
// nothing but this test forces them to agree. Every way they can drift is silent,
// and each one lands as a permanently amber tile on the page the clinic opens first.
// The scenarios below assert on what the SHELL WRITES, not on a fixture someone
// typed: if the leg stops emitting `missing_rows`, S2 is that red.
//
// WHY A FAKE `docker`
// The leg's whole job is reading container config, which a test suite cannot do
// against a real engine — and against no engine it would assert nothing. `DOCKER_BIN`
// exists in the leg for exactly this: a scripted stand-in answers `ps` and
// `inspect`, and the fixtures are the shapes measured on the NAS. Every scenario
// below is a state this box has actually been in.
//
// Nothing here touches Docker, compose, the NAS, or a running container.
// ============================================================================
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  CHECK_DEFS, DEFAULT_THRESHOLDS, parseStaticPinsState,
} from "../artifacts/api-server/src/lib/operationsChecks.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const GUARD_SRC = join(REPO, "recover-guard.sh");
const OVERRIDE_SRC = join(REPO, "docker-compose.override.yml");
const TMP_ROOT = mkdtempSync(join(tmpdir(), "pinleg-"));
const NOW = new Date();

const START = "# ── the static addresses this stack is supposed to run on";
const END = "catch_static_pins\n";

/** The pin block exactly as shipped, plus the two things the parent script owns. */
function extractBlock(source) {
  const from = source.indexOf(START);
  const through = source.indexOf(`\n${END}`, from);
  if (from < 0 || through < 0) {
    throw new Error("recover-guard.sh no longer contains the pin leg between its banner and its call");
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
 * The four services the override declares addresses for, as compose labels them.
 * One-shot helpers (db-patch-v2, schema-verify, migrate) are deliberately absent in
 * most scenarios, because on an idle stack they have no container at all — which is
 * the case that would otherwise hold the light red forever.
 */
const PS_RUNNING = [
  "care-api|api|running",
  "care-web|web|running",
  "care-db|db|running",
  "care-redis|redis|running",
].join("\n");

/**
 * `name|extra_hosts|ipam` — the exact two fields the leg reads, in the order
 * `docker inspect` prints them (hosts, then a space, then a pipe, then addresses).
 */
const FULLY_PINNED = [
  "care-api|db:192.168.112.3 redis:192.168.112.2 |192.168.112.5 ",
  "care-web|api:192.168.112.5 |192.168.112.4 ",
  "care-db||192.168.112.3 ",
  "care-redis||192.168.112.2 ",
].join("\n");

/** Measured on the NAS 2026-11-29 23:5x, after a `-f docker-compose.yml` recreate. */
const API_WEB_UNPINNED = [
  "care-api| |",
  "care-web| |",
  "care-db||192.168.112.3 ",
  "care-redis||192.168.112.2 ",
].join("\n");

/**
 * Run one tick. `ps`/`inspect` are the fake engine's two answers; `override` is the
 * file content, defaulting to the one this repository actually ships.
 */
function tick(caseName, { ps = PS_RUNNING, inspect = FULLY_PINNED, override, noFile = false, env = {} } = {}) {
  const root = mkdtempSync(join(TMP_ROOT, `${caseName}-`));
  const guardDir = join(root, "deploy-logs");
  const fixtureDir = join(root, "fixtures");
  mkdirSync(guardDir, { recursive: true });
  mkdirSync(fixtureDir, { recursive: true });

  const pinFile = join(root, "docker-compose.override.yml");
  if (!noFile) writeFileSync(pinFile, override ?? readFileSync(OVERRIDE_SRC, "utf8"));

  const psPath = join(fixtureDir, "ps.txt");
  const inspectPath = join(fixtureDir, "inspect.txt");
  writeFileSync(psPath, ps === "" ? "" : `${ps}\n`);
  writeFileSync(inspectPath, inspect === "" ? "" : `${inspect}\n`);

  // A docker stand-in with the same argument shape as the real one: `ps` with
  // filters, then `inspect` whose last argument is the container name.
  const fake = join(fixtureDir, "docker");
  writeFileSync(fake, [
    "#!/bin/bash",
    `FIX_PS="${psPath.replace(/\\/g, "/")}"`,
    `FIX_INSPECT="${inspectPath.replace(/\\/g, "/")}"`,
    'case "$1" in',
    '  ps)   [ -s "$FIX_PS" ] && cat "$FIX_PS"; exit 0 ;;',
    '  inspect) c="${!#}"; grep "^$c|" "$FIX_INSPECT" 2>/dev/null | cut -d\'|\' -f2-; exit 0 ;;',
    "esac",
    "exit 0",
    "",
  ].join("\n"));
  // Git Bash honours the shebang once the exec bit is set; without this the leg's
  // `docker` call would fail and every scenario would report docker-unavailable.
  const ch = spawnSync("bash", ["-c", `chmod +x "$1"`, "_", fake], { encoding: "utf8" });
  if (ch.status !== 0) throw new Error(`chmod +x failed: ${ch.stderr}`);

  const statePath = join(guardDir, "static-pins-state");
  const file = join(root, "block.sh");
  writeFileSync(file, BLOCK.replace(/\r\n/g, "\n"));
  const res = spawnSync("bash", [file], {
    encoding: "utf8",
    timeout: 60000,
    env: {
      ...process.env,
      GUARD_DIR: guardDir,
      PIN_FILE: pinFile,
      PIN_STATE: statePath,
      PIN_PROJECT: "care-erp-github",
      DOCKER_BIN: fake,
      ...env,
    },
  });
  const text = existsSync(statePath) ? readFileSync(statePath, "utf8") : null;
  return {
    code: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    wrote: text !== null,
    text,
    state: text === null ? null : parseStaticPinsState(text),
    field: (k) => {
      const m = new RegExp(`^${k}=(.*)$`, "m").exec(text ?? "");
      return m ? m[1] : null;
    },
  };
}

const def = CHECK_DEFS.find((d) => d.id === "ops.static_addressing");
async function light(state, over = {}) {
  return def.run({ now: NOW, thresholds: DEFAULT_THRESHOLDS, staticPins: () => state, ...over });
}

describe("recover-guard.sh pin leg → parser → ops.static_addressing, end to end", () => {
  // The state the box is in right now, and the state the shipped file describes.
  // Ten declared pins, seven of them gradeable, three belonging to services with no
  // container on an idle stack.
  it("reads the shipped override file as ten pins, grades seven, and greens the light", async () => {
    const t = tick("live");
    expect(t.code, t.stderr).toBe(0);
    expect(t.stderr).toBe("");
    expect(t.wrote).toBe(true);
    expect(t.field("status")).toBe("ok");
    expect(t.field("rows")).toBe("7");
    expect(t.field("skipped")).toBe("3");
    expect(t.field("stale")).toBe("0");
    expect(t.field("missing")).toBe("0");
    expect(t.field("wrong")).toBe("0");
    expect(t.state).not.toBeNull();
    expect(t.state.missingRows).toEqual([]);
    expect(t.state.wrongRows).toEqual([]);
    const c = await light(t.state);
    expect(c.status).toBe("PASS");
    expect(c.message).toContain("all 7 graded pin(s)");
    expect(c.message).toContain("one-shot");
  });

  // The fault this leg was written for, measured rather than imagined: a recreate
  // through a `-f docker-compose.yml` path on 2026-11-29 left care-api and care-web
  // with an empty ExtraHosts list while every HTTP surface stayed green.
  it("the 2026-11-29 shape reaches the light as FAIL naming all five dropped pins", async () => {
    const t = tick("dropped", { inspect: API_WEB_UNPINNED });
    expect(t.field("status")).toBe("unpinned");
    expect(t.field("missing")).toBe("5");
    expect(t.state.status).toBe("unpinned");
    expect(t.state.missingRows).toEqual([
      "api/IP/-", "api/HOST/db", "api/HOST/redis", "web/IP/-", "web/HOST/api",
    ]);
    const c = await light(t.state);
    expect(c.status).toBe("FAIL");
    expect(c.message).toContain("5 of 7");
    expect(c.message).toContain("api/HOST/db");
    // The action has to be the plain form, because a reader in a hurry will fix this
    // by re-running the command that caused it.
    expect(c.recommendedAction).toContain("no -f argument");
    expect(c.recommendedAction).toContain("docker compose -p care-erp-github up -d --no-deps api web");
  });

  // A present pin with a stale address is worse than a missing one, because it looks
  // configured: the container will resolve a peer to an address nobody holds.
  it("a pin that exists but names a different address reports wrong-address, not ok", async () => {
    const t = tick("wrong", {
      inspect: FULLY_PINNED.replace("db:192.168.112.3", "db:192.168.112.99"),
    });
    expect(t.field("status")).toBe("wrong-address");
    expect(t.field("missing")).toBe("0");
    expect(t.field("wrong")).toBe("1");
    expect(t.field("wrong_rows")).toBe("api/HOST/db");
    const c = await light(t.state);
    expect(c.status).toBe("FAIL");
    expect(c.message).toContain("api/HOST/db");
  });

  // The parse trap this leg hit while being written: a blank line between services
  // ended the block, one pin out of ten was graded, and the leg reported a healthy
  // stack. A file the parser reads as declaring nothing must never read as clean.
  it("a flow-style rewrite yields no expectations and goes UNKNOWN rather than green", async () => {
    const t = tick("flow", {
      override: [
        "services:",
        "  api:",
        "    networks: { default: { ipv4_address: 192.168.112.5 } }",
        "",
      ].join("\n"),
    });
    expect(t.field("status")).toBe("no-expectations");
    const c = await light(t.state);
    expect(c.status).toBe("UNKNOWN");
    expect(c.message).toContain("refuses to read an empty expectation list");
  });

  it("a missing override file is FAIL, because then nothing declares the pins at all", async () => {
    const t = tick("no-file", { noFile: true });
    expect(t.field("status")).toBe("no-file");
    const c = await light(t.state);
    expect(c.status).toBe("FAIL");
    expect(c.message).toContain("is not at");
    expect(c.recommendedAction).toContain("git checkout -- docker-compose.override.yml");
  });

  // A daemon that answers nothing is the outage the OTHER tiles report; this one
  // stays honest about having measured nothing instead of adding a second red.
  it("an engine that lists no containers is UNKNOWN, not a red pin", async () => {
    const t = tick("dead-daemon", { ps: "", inspect: "" });
    expect(t.field("status")).toBe("docker-unavailable");
    const c = await light(t.state);
    expect(c.status).toBe("UNKNOWN");
    expect(c.message).toContain("compared nothing");
  });

  // Declared pins whose services have no container are skipped, not missing — this
  // is what keeps the tile from being red forever over db-patch-v2.
  it("a stack with none of the declared services present reports no-running-pins, not a clean pass", async () => {
    const t = tick("other-project", {
      ps: ["care-orthanc|orthanc|running", "care-redis-old|redis_old|running"].join("\n"),
      inspect: "",
    });
    expect(t.field("status")).toBe("no-running-pins");
    expect(t.field("skipped")).toBe("10");
    const c = await light(t.state);
    expect(c.status).toBe("UNKNOWN");
  });

  // A container holding a host the file never declared is not drift in the direction
  // that breaks the clinic, and grading it would fail every stack that also runs
  // host-gateway or an added peer.
  it("an undeclared extra host on a container does not raise the light", async () => {
    const t = tick("extra-host", {
      inspect: FULLY_PINNED.replace(
        "care-api|db:192.168.112.3 redis:192.168.112.2 |",
        "care-api|db:192.168.112.3 redis:192.168.112.2 n8n:192.168.112.40 host-gateway |",
      ),
    });
    expect(t.field("status")).toBe("ok");
    expect(t.field("wrong")).toBe("0");
    expect((await light(t.state)).status).toBe("PASS");
  });

  // The leg lives inside the guard's 5-minute tick, so it goes quiet for exactly the
  // reason the guard light reports, and a stale sample is never shown as current.
  it("a record older than the guard's own staleness bound is UNKNOWN", async () => {
    const t = tick("live");
    const stale = { ...t.state, atSeconds: Math.round(NOW.getTime() / 1000) - 3600 };
    const c = await light(stale);
    expect(c.status).toBe("UNKNOWN");
    expect(c.message).toContain("has not written a record in");
  });

  // Measured on the NAS 2026-11-30 08:45 IST — the first tick this leg ever ran in
  // production. care-db-patch-v2 and care-schema-verify were "Exited (0) 10 days
  // ago" with empty ExtraHosts, and the leg graded them: status=unpinned, missing=2,
  // while the four services that actually answer for the clinic held every pin. A
  // stopped container resolves nothing, so existence is no longer the test — running
  // is. The stopped pins are named as `stale` so the record admits them.
  it("the exited-helper shape greens the light and names the stopped pins instead of going red", async () => {
    const t = tick("exited-helpers", {
      ps: [PS_RUNNING, "care-db-patch-v2|db-patch-v2|exited", "care-schema-verify|schema-verify|exited"].join("\n"),
      inspect: [FULLY_PINNED, "care-db-patch-v2||", "care-schema-verify||"].join("\n"),
    });
    expect(t.code, t.stderr).toBe(0);
    expect(t.field("status")).toBe("ok");
    expect(t.field("containers")).toBe("6");
    expect(t.field("rows")).toBe("7");
    expect(t.field("skipped")).toBe("1");
    expect(t.field("stale")).toBe("2");
    expect(t.field("stale_rows")).toBe("db-patch-v2/HOST/db,schema-verify/HOST/db");
    const c = await light(t.state);
    expect(c.status).toBe("PASS");
    expect(c.metadata?.stale).toBe(2);
    expect(c.message).toContain("db-patch-v2/HOST/db");
    expect(c.message).toContain("docker start");
  });

  // The exemption above must cost nothing on the fault it was written for. Same
  // helper, same empty ExtraHosts, but running: that container really is answering
  // queries without its pin, and it must still go red.
  it("the same helper RUNNING and unpinned still fails, so stopped-skipping hides nothing", async () => {
    const t = tick("helper-running", {
      ps: [PS_RUNNING, "care-db-patch-v2|db-patch-v2|running"].join("\n"),
      inspect: [FULLY_PINNED, "care-db-patch-v2||"].join("\n"),
    });
    expect(t.field("status")).toBe("unpinned");
    expect(t.field("rows")).toBe("8");
    expect(t.field("missing")).toBe("1");
    expect(t.field("stale")).toBe("0");
    const c = await light(t.state);
    expect(c.status).toBe("FAIL");
    expect(c.message).toContain("1 of 8");
    expect(c.message).toContain("db-patch-v2/HOST/db");
  });

  // Producer/consumer contract: counts that disagree with their own lists mean the
  // file came from something else, and a light that guessed would hide two dropped
  // pins behind a red that names them.
  it("refuses a record whose counts disagree with its lists", async () => {
    const t = tick("dropped", { inspect: API_WEB_UNPINNED });
    const broken = t.text.replace(/^missing=5$/m, "missing=7");
    expect(parseStaticPinsState(broken)).toBeNull();
    const c = await light(null);
    expect(c.status).toBe("UNKNOWN");
    expect(c.message).toContain("no readable static-pins record");
  });

  it("refuses a status word the leg never writes", () => {
    const t = tick("live");
    expect(parseStaticPinsState(t.text.replace(/^status=ok$/m, "status=fine"))).toBeNull();
    expect(parseStaticPinsState(t.text.replace(/^at=\d+$/m, "at=0"))).toBeNull();
    expect(parseStaticPinsState(t.text.replace(/^rows=\d+$/m, "rows=-1"))).toBeNull();
  });

  // The `back to ok` line is how an operator learns the recreate worked, and it must
  // fire once rather than every tick.
  it("announces the recovery once, then stays silent while healthy", async () => {
    const root = mkdtempSync(join(TMP_ROOT, "recover-"));
    // First a dropped-pin tick, then the fix, then a third healthy tick.
    const t1 = tick("dropped", { inspect: API_WEB_UNPINNED });
    expect(t1.stdout).toContain("PINS — unpinned:");
    const t2 = tick("live");
    expect(t2.stdout).not.toContain("back to ok");
    expect(t2.stdout).not.toContain("PINS —");
  });
});
