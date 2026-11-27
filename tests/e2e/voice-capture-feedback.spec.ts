/**
 * LIVE BROWSER PROOF of the capture-feedback fixes (task #44).
 *
 * Same rig as voice-dead-ends.spec.ts: the repo's own synthetic workspace on an
 * isolated Vite at 127.0.0.1:5273, every /api call mocked, nothing on the clinic
 * systems touched. What is NOT mocked is the code under proof: the real provider
 * resolver picks the engine, the real bar renders the pill, and the real
 * hands-free gate reads the real settings.
 *
 * Three findings from the audit, in the order the radiologist meets them:
 *   A. Nothing on the workspace said which engine was listening — the provider
 *      name sat behind an `!embedded` guard, and the workspace renders embedded,
 *      so dictating through a cloud provider was invisible.
 *   B. When an engine IS cloud, the pill must say so, and the widest engine name
 *      must still fit the header (the cluster already overflows on main).
 *   C. With segmentation off (the old default) the recorder providers show no
 *      text while speaking and cannot run hands-free at all — measured in the
 *      audit as a capture that looks broken.
 *
 * Screenshots land in tmp/voice-capture-feedback.
 */
import { test, expect, type Page, type BrowserContext } from "@playwright/test";
import { mkdirSync } from "node:fs";

const BASE = "http://127.0.0.1:5273";
const SHOTS = "tmp/voice-capture-feedback";
mkdirSync(SHOTS, { recursive: true });

test.setTimeout(180_000);
test.use({ viewport: { width: 1600, height: 900 }, video: "off" });

const VW = 1600;

/** Install the fixture, then re-register the routes this proof needs (the last
 *  registered context.route wins). `queue` non-null injects test transcripts,
 *  which override every real engine; `capabilities` answers the engine probe. */
async function engineRig(
  context: BrowserContext,
  opts: { queue: Array<{ text: string; confidence?: number }> | null; capabilities: { server?: boolean; local?: boolean }; segmentSeconds?: string },
) {
  await import("./composer-layout-fixture").then((m) =>
    m.installComposerLayoutFixture(context, BASE, "mri-brain", "admin"));
  if (opts.queue) {
    await context.addInitScript((q) => {
      (window as any).__voiceInjectedTranscripts = q;
    }, opts.queue);
  }
  const answer = (route: any, body: unknown, status = 200) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

  await context.route("**/api/ai/transcribe/status", (route) =>
    answer(route, { enabled: true, ...opts.capabilities, available: Boolean(opts.capabilities.server || opts.capabilities.local) }));

  const rows = [
    { id: 920000, key: "voice_enabled", value: "true", category: "voice" },
    { id: 920001, key: "voice_provider", value: "auto", category: "voice" },
  ];
  if (opts.segmentSeconds != null) rows.push({ id: 920002, key: "voice_segment_seconds", value: opts.segmentSeconds, category: "voice" } as any);
  await context.route("**/api/radiology/pacs-settings", (route) => answer(route, rows));
  await context.route("**/api/radiology/report-generator/voice-preferences", (route) => answer(route, {}));
  await context.route("**/api/radiology/voice-command-audit", (route) => answer(route, { ok: true }));
  await context.route("**/api/radiology/voice-report-composer/config", (route) =>
    answer(route, { enabled: false, composerModel: "synthetic-composer" }));
}

async function openWorkspace(page: Page) {
  await page.goto(`${BASE}/radiology/report/900001`);
  await page.getByTestId("voice-command-bar").waitFor({ state: "attached", timeout: 30_000 });
}

async function txt(page: Page, testId: string): Promise<string> {
  const el = page.getByTestId(testId);
  if ((await el.count()) === 0) return "";
  return (await el.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
}

async function rightEdge(page: Page, testId: string): Promise<number | null> {
  const box = await page.getByTestId(testId).boundingBox();
  return box ? Number((box.x + box.width).toFixed(2)) : null;
}

async function shot(page: Page, name: string) {
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

test("A · the workspace names the engine that is listening", async ({ page }) => {
  await engineRig(page.context(), { queue: [{ text: "save draft" }], capabilities: { server: true } });
  await openWorkspace(page);

  // Rendered, not merely present in the DOM: this bar is the embedded layout,
  // the one the old `!embedded` guard hid the provider name in.
  const chip = page.getByTestId("voice-engine");
  await expect(chip).toBeVisible();
  expect(await chip.innerText()).toBe("Test STT");
  expect(await page.getByTestId("voice-engine-cloud").count()).toBe(0);
  expect(await chip.getAttribute("title")).toMatch(/Synthetic transcripts/);
  await shot(page, "A-engine-named");
});

test("B · a cloud engine says so, and the widest name still fits the header", async ({ page }) => {
  // No injected queue, and the probe answers server-only: the real resolver
  // chooses the clinic's server transcription, which forwards audio to Gemini.
  await engineRig(page.context(), { queue: null, capabilities: { server: true } });
  await openWorkspace(page);

  const chip = page.getByTestId("voice-engine");
  await expect(chip).toBeVisible();
  expect(await txt(page, "voice-engine")).toBe("Server STT ⚠ cloud");
  await expect(page.getByTestId("voice-engine-cloud")).toBeVisible();
  const title = await chip.getAttribute("title");
  expect(title).toMatch(/Gemini/);
  expect(title).toMatch(/leaves the clinic/);
  await shot(page, "B-cloud-labelled");

  const asIs = await rightEdge(page, "voice-command-bar");
  expect(asIs, "cluster right edge").not.toBeNull();
  // The injected harness always wins the engine, so the browser label cannot be
  // resolved here — writing the longest engine name into the same node measures
  // the worst case for layout without pretending a different engine was chosen.
  await page.getByTestId("voice-engine").evaluate((el) => { el.textContent = "Browser speech ⚠ cloud"; });
  await page.waitForTimeout(150);
  const widest = await rightEdge(page, "voice-command-bar");
  console.log(JSON.stringify({ test: "B", engineChipRight: await rightEdge(page, "voice-engine"), clusterRightAsIs: asIs, clusterRightWidest: widest, viewport: VW }));
  expect(widest!, "cluster right edge with the widest engine name").toBeLessThanOrEqual(VW);

  // The viewport is not the real constraint: the header row is. Voice sits in a
  // flex row whose transcript span absorbs slack, so the check that matters is
  // that no sibling is pushed past the row's own right edge (that is how the
  // top-bar cluster measured 1515.8px against a 1392px header before).
  const geom = await page.evaluate(() => {
    const box = (el: Element) => {
      const b = el.getBoundingClientRect();
      const h = el as HTMLElement;
      return {
        right: Number((b.x + b.width).toFixed(2)),
        scrollW: h.scrollWidth,
        clientW: h.clientWidth,
        label: h.dataset.testid || h.tagName.toLowerCase(),
      };
    };
    const bar = document.querySelector('[data-testid="voice-bar"]');
    const row = bar?.parentElement;
    if (!row) return null;
    return { row: box(row), siblings: Array.from(row.children).map(box) };
  });
  console.log(JSON.stringify({ test: "B-geom", geom }));
  expect(geom, "header row geometry").not.toBeNull();
  for (const s of geom!.siblings) {
    expect(s.right, `sibling ${s.label} right edge`).toBeLessThanOrEqual(geom!.row.right + 1);
  }
  expect(geom!.row.scrollW, "header row overflow").toBeLessThanOrEqual(geom!.row.clientW + 1);
});

test("C · segmented capture is on by default, and that is what enables hands-free", async ({ page }) => {
  await engineRig(page.context(), { queue: null, capabilities: { server: true } });
  await openWorkspace(page);

  // voice_segment_seconds is absent from the settings rows: the default decides.
  // Before this change the default was 0, so a clinic that never touched the
  // setting got a silent capture and no hands-free at all.
  await expect(page.getByTestId("voice-handsfree")).toBeEnabled();
  expect(await txt(page, "voice-engine")).toBe("Server STT ⚠ cloud");
  await shot(page, "C-segmented-by-default");
});

test("D · an explicit “Off” still disables hands-free, and says why", async ({ page }) => {
  await engineRig(page.context(), { queue: null, capabilities: { server: true }, segmentSeconds: "0" });
  await openWorkspace(page);

  await expect(page.getByTestId("voice-handsfree")).toBeDisabled();
  expect(await page.getByTestId("voice-handsfree").getAttribute("title")).toMatch(/live segmented transcription/i);
  await shot(page, "D-segmented-off");
});
