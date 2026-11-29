// ============================================================================
// The one command form that this repository must never ship again.
//
// `docker-compose.override.yml` carries the stack's static addresses and its
// per-container /etc/hosts entries, and compose stops merging that file the
// moment ANY `-f` argument is passed — it does not warn, and the containers that
// come back simply have no pins. Measured on the NAS 2026-11-29:
//
//   docker compose -p care-erp-github config           →  4 pinned addresses
//   docker compose -p care-erp-github -f docker-compose.yml config  →  0
//
// The recreate that cost a day of DNS immunity was typed from a copy of this
// repo's own runbook, which until this change showed the `-f` form in three
// places. Scripts are the durable half of that fix — the guard leg watches the
// box — and this file is what stops the scripts from drifting back.
//
// Nothing here touches Docker or the NAS: it reads text.
// ============================================================================
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");

/** Every shell script this repository ships into the box's automation. */
function shippedScripts(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "node_modules" || entry === ".git" || entry === "_certleg") continue;
      if (dir === REPO && entry !== "deploy") continue;
      shippedScripts(full, out);
    } else if (entry.endsWith(".sh")) {
      out.push(full);
    }
  }
  return out;
}

const SCRIPTS = shippedScripts(REPO);

/**
 * `docker compose … -f x.yml …`, one entry per command occurrence.
 *
 * Both halves of the matcher are narrower than they look, and each narrowness is
 * load-bearing. `docker\s+compose` (a space, never a hyphen) is what keeps the
 * filename `docker-compose.yml` — and a `[ -f … ]` test on it — from reading as a
 * compose invocation; the hyphenated binary is matched separately, only in front
 * of a subcommand. Scanning the text AFTER the command, rather than the whole
 * line, is what keeps recover-guard.sh's own log sentence about "a -f argument"
 * from being reported as one.
 */
function composeLinesWithDashF(text) {
  const hits = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (/^\s*#/.test(line)) return;
    const starts = [];
    // The hyphenated binary needs the lookahead: `docker-compose.yml` is a filename,
    // and half the lines in these scripts that mention it are `[ -f … ]` tests.
    for (const re of [/\bdocker\s+compose\b/g, /(?:^|[\s;|&("'`])docker-compose(?![\w.-])/g]) {
      let m;
      while ((m = re.exec(line)) !== null) starts.push(m.index);
    }
    for (const at of starts) {
      const tail = line.slice(at);
      if (/(^|\s)(-f|--file)(\s|=|$)/.test(tail)) hits.push(`${i + 1}: ${line.trim().slice(0, 120)}`);
    }
  });
  return hits;
}

describe("no shipped script composes with a -f argument", () => {
  it("covers the scripts that actually run on the box", () => {
    const names = SCRIPTS.map((p) => p.replace(/\\/g, "/").split("/").pop());
    for (const needed of ["deploy.sh", "recover-guard.sh", "recover-after-daemon-restart.sh"]) {
      expect(names, `the guard stopped watching ${needed}`).toContain(needed);
    }
    expect(SCRIPTS.length).toBeGreaterThanOrEqual(6);
  });

  // The plain form is not a style preference: it is the only form under which the
  // pinned addresses and the extra_hosts entries reach the containers at all.
  it("finds no compose invocation that would suppress docker-compose.override.yml", () => {
    const offenders = [];
    for (const file of SCRIPTS) {
      const hits = composeLinesWithDashF(readFileSync(file, "utf8"));
      if (hits.length) offenders.push(`${file.replace(/\\/g, "/").split("/").slice(-2).join("/")}\n    ${hits.join("\n    ")}`);
    }
    expect(offenders, `these shipped lines pass -f, so compose never merges the override and the stack loses its pins:\n${offenders.join("\n")}`).toEqual([]);
  });

  // The helper is the load-bearing one: every compose call in deploy.sh and both
  // recovery scripts goes through it, so a -f appearing here would be the same bug
  // with more blast radius than a single call site.
  it("keeps the dc() helpers themselves free of -f", () => {
    for (const base of ["deploy.sh", "recover-after-daemon-restart.sh"]) {
      const line = readFileSync(join(REPO, base), "utf8")
        .split(/\r?\n/)
        .find((l) => /^dc\w*\(\)/.test(l.trim()));
      expect(line, `${base} no longer defines a dc() helper`).toBeDefined();
      expect(line).toMatch(/docker compose -p "[^"]+" "\$@"/);
      expect(line).not.toMatch(/-f/);
    }
  });

  // A gate that cannot go red proves nothing, and the two shapes below are the ones
  // this matcher was first written wrong for: `[ -f "$DIR/docker-compose.yml" ]`
  // reads as a `-f` plus the word docker-compose, and a log sentence ABOUT the flag
  // reads as a use of it. Both must stay quiet; the 2026-11-29 command must not.
  it("catches the form that drops the override and ignores the two that only look like it", () => {
    expect(composeLinesWithDashF('  docker compose -p care-erp-github -f docker-compose.yml up -d')).toHaveLength(1);
    expect(composeLinesWithDashF('  docker-compose --file docker-compose.yml config')).toHaveLength(1);
    expect(composeLinesWithDashF('  dc up -d --no-deps api web')).toHaveLength(0);
    expect(composeLinesWithDashF('pacs_declared() { [ -f "$PACS_DEPLOY_DIR/docker-compose.yml" ]; }')).toHaveLength(0);
    expect(composeLinesWithDashF(
      '  log "A dropped pin means something ran compose with a -f argument. The plain form is  docker compose -p x up -d api"',
    )).toHaveLength(0);
    expect(composeLinesWithDashF('# docker compose -p care-erp-github -f docker-compose.yml …  → 0 pins rendered')).toHaveLength(0);
  });
});
