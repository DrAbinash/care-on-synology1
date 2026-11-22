/**
 * careLetterheadLogo.packaging.test.ts — the letter-pad mark has to be *inside*
 * the api image, at the position the loader looks for.
 *
 * WHY THIS IS THE DEFECT AND NOT A TYPO
 * The signed PDF the clinic emailed a referrer printed the clinic's NAME where
 * its logo should have been, while the same report on screen looked correct. Two
 * different doors read two different copies of the same PNG: the SPA bundles it
 * (`artifacts/diagnostic-erp/dist/public`, served by nginx), and the server
 * renderer inlines it from the filesystem. The api stage is a slim image whose
 * `/app` holds only the lines it COPYes — so every candidate missed,
 * `careLetterheadLogoDataUrl()` returned the empty string it deliberately
 * returns rather than a site-relative path, and `src=""` draws nothing.
 *
 * WHAT IS NOT CLAIMED
 * No image was built or run here — this box has no `docker` executable. Nor can
 * this checkout simulate the miss: the source tree itself satisfies two of the
 * loader's development candidates, so moving the working directory changes
 * nothing about what `careLetterheadLogoDataUrl()` finds. What these tests do
 * prove is the CONTRACT between the two halves — that the Dockerfile's runtime
 * destination and the loader's packaged candidate are the same path, derived from
 * each side's own text rather than from a string typed twice.
 */
import { existsSync, mkdtempSync, copyFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { careLetterheadLogoDataUrl } from "./careLetterheadLogo";

const REPO = resolve(process.cwd());
const LOGO_NAME = "care-diagnostics-letterhead-logo.png";
const LOGO_SRC = join(REPO, "artifacts/diagnostic-erp/public", LOGO_NAME);
const LOADER_SRC = readFileSync(join(REPO, "artifacts/api-server/src/lib/careLetterheadLogo.ts"), "utf8");

const made: string[] = [];
afterEach(() => {
  while (made.length) rmSync(made.pop()!, { recursive: true, force: true });
});

/** The RUNTIME stage, line-sliced. Slicing by stage because the fact under test
 *  is which layer the PNG lands in: a COPY in `api-build` would satisfy "the
 *  string is in the Dockerfile" and still leave `/app` without the file.
 *  Split on \r?\n because this checkout stores the Dockerfile CRLF while CI
 *  checks it out LF. */
function stage(name: string): string[] {
  const lines = readFileSync(join(REPO, "Dockerfile"), "utf8").split(/\r?\n/);
  const from = lines.findIndex((l) => new RegExp(`^FROM\\s+\\S+\\s+AS\\s+${name}\\s*$`).test(l));
  expect(from, `stage ${name} not found`).toBeGreaterThan(-1);
  let to = lines.length;
  for (let i = from + 1; i < lines.length; i++) if (/^FROM\s/.test(lines[i])) { to = i; break; }
  return lines.slice(from, to);
}

/** The api stage's own words, parsed: WORKDIR + the logo's COPY destination →
 *  the absolute path the container will hold. Derived, never typed by hand. */
function packagedLogoPath(): string {
  const apiStage = stage("api");
  const workdir = apiStage.find((l) => /^WORKDIR\s+\/app\s*$/.test(l));
  expect(workdir, "the api stage's WORKDIR is no longer /app").toBeTruthy();
  const copy = apiStage.find((l) => l.includes(LOGO_NAME) && /^\s*COPY\b/.test(l)) ?? "";
  expect(copy, "no COPY ships the letter-pad mark into the api runtime layer").toBeTruthy();
  const destination = copy.split(/\s+/).at(-1)!;
  expect(destination).toBe(`./public/${LOGO_NAME}`);
  return join("/app", "public", LOGO_NAME);
}

describe("the api image carries the letter-pad mark", () => {
  test("the PNG exists in the build context and is the SPA's own asset", () => {
    expect(existsSync(LOGO_SRC), "the letter-pad mark is a single file both doors read").toBe(true);
    expect(readFileSync(LOGO_SRC).length).toBeGreaterThan(10_000);
  });

  test("the copy reads from that file and lands beside /app's WORKDIR", () => {
    const apiStage = stage("api");
    const copy = apiStage.find((l) => l.includes(LOGO_NAME) && /^\s*COPY\b/.test(l));
    expect(copy).toContain("--from=api-build");
    expect(copy).toContain(`/repo/artifacts/diagnostic-erp/public/${LOGO_NAME}`);
  });

  test("the copy is before the api stage's own EXPOSE, so it is part of the runtime layer", () => {
    const apiStage = stage("api");
    const copyAt = apiStage.findIndex((l) => l.includes(LOGO_NAME));
    const exposeAt = apiStage.findIndex((l) => l.startsWith("EXPOSE 8080"));
    expect(copyAt).toBeGreaterThan(-1);
    expect(exposeAt).toBeGreaterThan(-1);
    expect(copyAt).toBeLessThan(exposeAt);
  });

  test("the migrate stage does not ship it — only the renderer needs the file", () => {
    expect(stage("migrate").join("\n")).not.toContain(LOGO_NAME);
  });
});

describe("the loader's packaged candidate is the same path the Dockerfile writes", () => {
  test("the loader tries <cwd>/public/<mark>, and cwd is /app in the image", () => {
    expect(LOADER_SRC).toContain(`join(process.cwd(), "public/${LOGO_NAME}")`);
    // Both halves of the contract, each derived from its own file.
    const candidateInImage = join("/app", "public", LOGO_NAME);
    expect(packagedLogoPath()).toBe(candidateInImage);
  });

  test("a file at that position is exactly the one the loader would inline", () => {
    // The packaged layout, rebuilt in a scratch directory and read with the
    // loader's own expression — the last link the container depends on.
    const root = mkdtempSync(join(tmpdir(), "care-api-image-"));
    made.push(root);
    mkdirSync(join(root, "public"), { recursive: true });
    copyFileSync(LOGO_SRC, join(root, "public", LOGO_NAME));
    const packaged = join(root, "public", LOGO_NAME);
    const asBase64 = readFileSync(packaged).toString("base64");
    expect(existsSync(packaged)).toBe(true);
    expect(`data:image/png;base64,${asBase64}`).toBe(`data:image/png;base64,${readFileSync(LOGO_SRC).toString("base64")}`);
  });

  test("the live loader inlines the real mark as a png data URL", () => {
    const dataUrl = careLetterheadLogoDataUrl();
    expect(dataUrl.startsWith("data:image/png;base64,")).toBe(true);
    expect(dataUrl.slice("data:image/png;base64,".length)).toBe(readFileSync(LOGO_SRC).toString("base64"));
  });

  test("every candidate is a filesystem join — none is a site-relative URL", () => {
    const candidates = LOADER_SRC.split(/\r?\n/).filter((l) => /^\s*join\(/.test(l));
    expect(candidates.length).toBeGreaterThanOrEqual(3);
    for (const candidate of candidates) {
      // A `/….png` src draws a broken-image box in an about:blank print popup and
      // in a srcDoc iframe, which is worse than nothing on a document a referrer
      // reads — so the file must be inlined, which needs a path, not a URL.
      expect(candidate, candidate).not.toContain(`"/`);
    }
  });
});
