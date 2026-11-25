import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, test } from "vitest";
import { chromium } from "playwright";

/**
 * A renderer that works and an image that contains no browser look identical to
 * the test suite unless the image itself is read. This file is that read, and it
 * is the reason the PR can claim more than "the code is correct": the fix only
 * reaches the clinic through a rebuilt image, so the image's own words are
 * pinned here — plus one live proof that the Dockerfile's build gate really
 * refuses a browserless machine.
 *
 * The gate is executed from the bytes in this Dockerfile, not retyped into a
 * fixture, because the two have already diverged once during this work: the
 * first draft probed `chromium.executablePath()` before launching, and in an
 * image that installs only the headless shell that path does not exist, so the
 * build would have failed on a machine that renders perfectly. Measured with the
 * extracted payload below, and in playwright-core 1.62.1's `getExecutableName()`
 * (`options.headless ? "chromium-headless-shell" : "chromium"`).
 */

const here = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(here, "..", "..", "..", "..");
const dockerfile = readFileSync(join(REPO, "Dockerfile"), "utf8").replace(/\r\n/g, "\n");
const ci = readFileSync(join(REPO, ".github/workflows/ci.yml"), "utf8").replace(/\r\n/g, "\n");

/** The RUNTIME stage, line-sliced — the fact under test is which layer the
 *  browser lands in. A download inside `api-build` would satisfy "the string is
 *  in the Dockerfile" and still leave /app with no browser, which is exactly the
 *  state production shipped in. */
function stage(name: string): string[] {
  const lines = dockerfile.split("\n");
  const from = lines.findIndex((l) => new RegExp(`^FROM\\s+\\S+\\s+AS\\s+${name}\\s*$`).test(l));
  expect(from, `stage ${name} not found`).toBeGreaterThan(-1);
  let to = lines.length;
  for (let i = from + 1; i < lines.length; i++) if (/^FROM\s/.test(lines[i])) { to = i; break; }
  return lines.slice(from, to);
}

/** The browser-install RUN, continuation lines joined, taken out of the api
 *  stage only. Returns the text plus its line index inside that stage. */
function browserInstall(): { text: string; at: number } {
  const apiStage = stage("api");
  const at = apiStage.findIndex((l) => l.includes("playwright/cli.js install"));
  expect(at, "the api stage installs no Playwright browser").toBeGreaterThan(-1);
  const lines: string[] = [];
  for (let i = at; i < apiStage.length; i++) {
    lines.push(apiStage[i]);
    if (!apiStage[i].trimEnd().endsWith("\\")) break;
  }
  return { text: lines.join("\n").replace(/\\\n/g, " "), at };
}

/** The `node -e '<payload>'` the build gate runs, extracted from that RUN. */
function gatePayload(): string {
  const m = browserInstall().text.match(/node -e '([\s\S]*?)'\s*$/);
  expect(m, "the browser install RUN does not end in a node -e render check").toBeTruthy();
  return m![1];
}

const defaultBrowser = (() => {
  try {
    return chromium.executablePath();
  } catch {
    return "";
  }
})();

const scratch: string[] = [];
afterAll(() => {
  while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true });
});

describe("the api image installs a browser where the renderer will look", () => {
  test("the install is in the runtime stage, not the build stage", () => {
    expect(stage("api").join("\n")).toContain("playwright/cli.js install");
    // A browser downloaded before this COPY is thrown away: the runtime stage
    // takes only dist, package.json and node_modules from the build stages.
    expect(stage("api-build").join("\n")).not.toContain("playwright/cli.js install");
    expect(stage("base").join("\n")).not.toContain("playwright/cli.js install");
  });

  test("it installs only the headless shell, which is what a headless launch runs", () => {
    const { text } = browserInstall();
    expect(text).toContain("install --only-shell --with-deps chromium");
    // The base stage still installs with --ignore-scripts, so nothing else in
    // the tree downloads a browser behind this step's back.
    expect(stage("base").join("\n")).toContain("--ignore-scripts");
  });

  test("it runs after node_modules is copied, because it invokes cli.js from there", () => {
    const { text, at } = browserInstall();
    const copyAt = stage("api").findIndex((l) => l.includes("/api-deploy/node_modules"));
    expect(copyAt, "no node_modules COPY in the api stage").toBeGreaterThan(-1);
    expect(at).toBeGreaterThan(copyAt);
    expect(text).toContain("./node_modules/playwright/cli.js");
    // And the module has to be in the tree at all: it is a root dependency, so
    // `pnpm --filter @workspace/api-server --prod deploy` would NOT carry it if
    // it were a devDependency, and the step would die on a missing file.
    const rootPkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(rootPkg.dependencies?.playwright, "playwright must be a runtime dependency").toBeTruthy();
    expect(rootPkg.devDependencies?.playwright).toBeUndefined();
  });

  test("PLAYWRIGHT_BROWSERS_PATH is set in the image, before the install", () => {
    const apiStage = stage("api");
    const envAt = apiStage.findIndex((l) => /^ENV\s+PLAYWRIGHT_BROWSERS_PATH=/.test(l));
    expect(envAt, "the api stage sets no PLAYWRIGHT_BROWSERS_PATH").toBeGreaterThan(-1);
    expect(envAt).toBeLessThan(browserInstall().at);
    // The two halves of one contract: the directory the build installs into is
    // the directory the server process will resolve browsers from. Derived from
    // the Dockerfile's own text, then handed to Playwright as the environment
    // hands it to the process.
    const value = apiStage[envAt].match(/^ENV\s+PLAYWRIGHT_BROWSERS_PATH=(\S+)/)![1];
    const child = spawnSync(
      process.execPath,
      ["-e", 'process.stdout.write(require("playwright").chromium.executablePath())'],
      { cwd: REPO, encoding: "utf8", env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: value }, timeout: 60_000 },
    );
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout.replace(/\\/g, "/")).toContain(value);
  });

  test("apt state is not left in the layer", () => {
    expect(browserInstall().text).toContain("rm -rf /var/lib/apt/lists/*");
  });
});

describe("the build gate renders, and refuses when it cannot", () => {
  test("it inspects the bytes instead of trusting a path", () => {
    const payload = gatePayload();
    expect(payload).toContain("%PDF");
    expect(payload).toContain("FontFile");
    expect(payload).toContain('process.exit(1)');
    // The wrong-binary trap this PR fell into once: gating on the full
    // Chromium's reported path in a shell-only image fails the build.
    expect(payload).not.toContain("executablePath()");
    expect(payload).not.toContain("existsSync");
  });

  test("the gate's own bytes refuse a machine with no browser", () => {
    const empty = mkdtempSync(join(tmpdir(), "gate-no-browser-"));
    scratch.push(empty);
    const res = spawnSync(process.execPath, ["-e", gatePayload()], {
      cwd: REPO,
      encoding: "utf8",
      env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: empty },
      timeout: 120_000,
    });
    expect(res.status).toBe(1);
    expect((res.stderr + res.stdout).toLowerCase()).toContain("[pdf] renderer check failed");
    // Which binary it went looking for is the claim that `--only-shell` is the
    // right install: a headless launch asks for the shell, not for chromium.
    expect(res.stderr).toContain("headless_shell");
  }, 120_000);

  it.runIf(existsSync(defaultBrowser))("passes where a browser exists", () => {
    const res = spawnSync(process.execPath, ["-e", gatePayload()], {
      cwd: REPO,
      encoding: "utf8",
      timeout: 180_000,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toMatch(/\[pdf\] renderer ok, \d+ bytes/);
  }, 180_000);
});

describe("CI keeps the real-render arm honest", () => {
  test("Chromium is installed before the Vitest step, so runIf cannot be a permanent skip", () => {
    const installAt = ci.indexOf("pnpm exec playwright install chromium");
    const vitestAt = ci.indexOf("pnpm exec vitest run");
    expect(installAt).toBeGreaterThan(-1);
    expect(vitestAt).toBeGreaterThan(-1);
    expect(installAt).toBeLessThan(vitestAt);
  });

  test("that command really puts the headless shell on disk", () => {
    // Not inferred from a flag name: asked of the CLI. `--dry-run` lists what the
    // install would fetch, and the renderer launches the shell, so if Playwright
    // ever stops bundling the shell into `install chromium` the capability test's
    // render arm and this pin both go red together instead of the arm going
    // quietly, permanently green-skipped.
    const res = spawnSync(
      process.execPath,
      [join(REPO, "node_modules/playwright/cli.js"), "install", "--dry-run", "chromium"],
      { cwd: REPO, encoding: "utf8", timeout: 60_000 },
    );
    expect(res.status, String(res.stderr)).toBe(0);
    expect(String(res.stdout)).toMatch(/Headless Shell/i);
  });
});
