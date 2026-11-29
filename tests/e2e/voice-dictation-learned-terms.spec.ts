/**
 * LIVE BROWSER PROOF of the dictation learner, on the repo's synthetic rig at
 * 127.0.0.1:5273.
 *
 * The unit suites prove the parts: `dictationLearn.ts` decides which pairs are
 * trustworthy, `dictationLearning.ts` bounds what leaves the workstation, and the
 * hook test proves `shownText` survives typing. None of them can prove the two
 * things this round is actually for:
 *
 *   L1. that the reporting workspace PASSES the hook the reporter at all. The
 *       polish round (#46) found exactly this defect — an option the hook honoured
 *       and no caller ever supplied, leaving the feature inert behind a green
 *       suite. A wiring leg is only worth running in the real page.
 *   L2. that an accepted dictation the radiologist did NOT change sends nothing,
 *       so the clinic's list fills with corrections rather than noise.
 *   L3. that the Learned Dictation Terms card renders: the pair, its state badge,
 *       and the buttons the owner asked for — one press to approve, one to ignore,
 *       one to forget — against the real endpoint shapes.
 *   L4. that "Forget everything learned" asks first, and only then clears.
 *   L5. that the card is readable on the clinic laptop's own 1366x768, since a
 *       list an admin cannot see is not an audit.
 *
 * Screenshots land in tmp/voice-dictation-learned-terms.
 */
import { test, expect, type Page, type BrowserContext } from "@playwright/test";
import { mkdirSync } from "node:fs";

const BASE = "http://127.0.0.1:5273";
const SHOTS = "tmp/voice-dictation-learned-terms";
mkdirSync(SHOTS, { recursive: true });

test.setTimeout(180_000);
test.describe.configure({ mode: "serial" });
test.use({ viewport: { width: 1600, height: 900 }, video: "off" });

const LEARN_URL = "**/api/ai/dictation/learned**";
const HARVEST_URL = "**/api/ai/dictation/learning";

type LearnedRow = {
  id: number; misheard: string; term: string; occurrences: number;
  state: "pending" | "active" | "rejected"; lastSeenAt: string | null;
};

/** Synthetic pairs, no patient text anywhere — the same boundary the route keeps. */
const ROWS: LearnedRow[] = [
  { id: 900001, misheard: "the cal", term: "thecal", occurrences: 3, state: "active", lastSeenAt: null },
  { id: 900002, misheard: "polymicrogyra", term: "polymicrogyria", occurrences: 1, state: "pending", lastSeenAt: null },
  { id: 900003, misheard: "sagital", term: "sagittal", occurrences: 2, state: "rejected", lastSeenAt: null },
];

async function rig(context: BrowserContext, opts: { learnSetting?: "true" | "false" } = {}) {
  await import("./composer-layout-fixture").then((m) =>
    m.installComposerLayoutFixture(context, BASE, "mri-brain", "admin"));
  const rows = [
    { id: 910000, key: "voice_enabled", value: "true", category: "voice" },
    { id: 910001, key: "voice_provider", value: "auto", category: "voice" },
    ...(opts.learnSetting
      ? [{ id: 910002, key: "voice_learn_enabled", value: opts.learnSetting, category: "voice" }]
      : []),
  ];
  const answer = (route: any, body: unknown) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await context.route("**/api/radiology/pacs-settings", (route) => answer(route, rows));
  await context.route("**/api/radiology/report-generator/voice-preferences", (r) => answer(r, {}));
  await context.route("**/api/radiology/voice-command-audit", (r) => answer(r, { ok: true }));
  await context.route("**/api/radiology/voice-report-composer/config", (r) =>
    answer(r, { enabled: false, composerModel: "synthetic-composer" }));

  // Registered last so they win over the fixture's catch-all, like every other
  // route these voice specs add.
  await context.route(HARVEST_URL, (route) =>
    answer(route, { learnable: 1, pending: 0, refused: [], activated: [{ misheard: "the cal", term: "thecal" }] }));
  await context.route(LEARN_URL, (route) => {
    const p = new URL(route.request().url()).pathname;
    if (route.request().method() === "GET" && p === "/api/ai/dictation/learned") {
      return answer(route, { terms: ROWS, minOccurrences: 2, enabled: opts.learnSetting !== "false" });
    }
    if (p === "/api/ai/dictation/learned/clear") {
      return answer(route, { deleted: ROWS.length });
    }
    const id = Number(p.split("/").pop());
    return answer(route, { term: { ...ROWS.find((r) => r.id === id)!, state: "active" } });
  });
  // The fixture forwards only the composer document; the settings hub needs its own.
  await context.route(/\/settings\//, (route) => route.continue());
}

function collect(context: BrowserContext, method: string, needle: string) {
  const hits: { url: string; body: any }[] = [];
  context.on("request", (r) => {
    if (r.method() === method && r.url().includes(needle)) {
      let body: any = null;
      try { body = r.postData() ? JSON.parse(r.postData() as string) : null; } catch { body = r.postData(); }
      hits.push({ url: new URL(r.url()).pathname, body });
    }
  });
  return hits;
}

/** The field microphone's click, then release, then the preview. */
async function startDictation(page: Page, spoken: string) {
  await page.goto(`${BASE}/radiology/report/900001`);
  await page.getByTestId("voice-command-bar").waitFor({ state: "attached", timeout: 30_000 });
  const mic = page.getByTestId("field-care-mic-findings");
  if ((await mic.count()) === 0) {
    await page.getByTestId("report-section-header-findings").dispatchEvent("click");
  }
  await mic.waitFor({ state: "attached", timeout: 30_000 });
  // Pushed after the document loads: the fixture's init script installs the array,
  // and the utterance has to be waiting in it when the microphone is pressed.
  await page.evaluate((t) => { (window as any).__voiceInjectedTranscripts.push(t); }, spoken);
  await mic.dispatchEvent("click");
  await expect(page.getByTestId("voice-status")).toContainText(/listening/i, { timeout: 15_000 });
  await mic.dispatchEvent("click");
  await page.getByTestId("voice-preview").waitFor({ state: "attached", timeout: 20_000 });
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => { (window as any).__voiceInjectedTranscripts = []; });
});

test("L1 · a corrected dictation reports the pair from the real workspace", async ({ page }) => {
  const posts = collect(page.context(), "POST", "dictation/learning");
  await rig(page.context());
  await startDictation(page, "the the cal sac is patent");

  // What the preview opened with, on screen, before he touches anything.
  expect(await page.getByTestId("voice-pending-text").inputValue())
    .toBe("The the cal sac is patent.");
  await page.getByTestId("voice-pending-text").fill("The thecal sac is patent, with no canal stenosis.");
  await page.getByTestId("voice-confirm").click();
  await page.waitForTimeout(500);

  expect(posts.length, "one accept, one report").toBe(1);
  expect(posts[0]!.url).toBe("/api/ai/dictation/learning");
  // Exactly two fields, and they are the pair — not the study, not the patient.
  expect(Object.keys(posts[0]!.body).sort()).toEqual(["keptText", "shownText"]);
  expect(posts[0]!.body.shownText).toBe("The the cal sac is patent.");
  expect(posts[0]!.body.keptText).toBe("The thecal sac is patent, with no canal stenosis.");
  await page.screenshot({ path: `${SHOTS}/L1-reported.png` });
});

test("L2 · an accepted dictation he did not change reports nothing", async ({ page }) => {
  const posts = collect(page.context(), "POST", "dictation/learning");
  await rig(page.context());
  await startDictation(page, "the thecal sac is patent");

  expect(await page.getByTestId("voice-pending-text").inputValue())
    .toBe("The thecal sac is patent.");
  await page.getByTestId("voice-confirm").click();
  await page.waitForTimeout(500);

  expect(posts, "kept === shown is not a vocabulary lesson").toEqual([]);
});

/** The card's own legs read the Voice tab of the settings hub. */
async function openLearnedCard(page: Page, opts: { learnSetting?: "true" | "false" } = {}) {
  await rig(page.context(), opts);
  await page.goto(`${BASE}/settings/radiology?tab=voice`);
  await page.getByTestId("learned-dictation-terms").waitFor({ state: "visible", timeout: 30_000 });
}

test("L3 · the list renders every pair with the press that acts on it", async ({ page }) => {
  const patches = collect(page.context(), "PATCH", "dictation/learned");
  const dels = collect(page.context(), "DELETE", "dictation/learned");
  await openLearnedCard(page);

  const card = page.getByTestId("learned-dictation-terms");
  await expect(card).toContainText("Learned Dictation Terms");
  await expect(card).toContainText("1 in use · 1 awaiting review");
  await expect(card.getByTestId("learned-term-900001")).toContainText("thecal");
  await expect(card.getByTestId("learned-term-900002")).toContainText("polymicrogyria");
  await expect(card.getByTestId("learned-term-900003")).toContainText("sagittal");
  await expect(card.getByTestId("learned-term-900002")).toContainText("pending");

  // Which buttons a row carries IS the state machine, on screen: an active pair
  // has nothing to approve, a rejected one has nothing to ignore.
  await expect(card.getByTestId("learned-term-900001").getByRole("button", { name: "Approve" })).toHaveCount(0);
  await expect(card.getByTestId("learned-term-900002").getByRole("button", { name: "Approve" })).toHaveCount(1);
  await expect(card.getByTestId("learned-term-900003").getByRole("button", { name: "Ignore" })).toHaveCount(0);
  for (const id of [900001, 900002, 900003]) {
    await expect(card.getByTestId(`learned-term-${id}`).getByRole("button", { name: "Delete" })).toHaveCount(1);
  }
  // Element shots, not the viewport: the card sits a page-height down the Voice
  // tab, and a full-page PNG of a tall element comes back as a thumbnail.
  await card.screenshot({ path: `${SHOTS}/L3-card.png` });

  await card.getByTestId("learned-term-900002").getByRole("button", { name: "Approve" }).click();
  await expect.poll(() => patches.length, { timeout: 10_000 }).toBe(1);
  expect(patches[0]!.url).toBe("/api/ai/dictation/learned/900002");
  expect(patches[0]!.body).toEqual({ state: "active" });

  await card.getByTestId("learned-term-900003").getByRole("button", { name: "Delete" }).click();
  await expect.poll(() => dels.length, { timeout: 10_000 }).toBe(1);
  expect(dels[0]!.url).toBe("/api/ai/dictation/learned/900003");
  await card.screenshot({ path: `${SHOTS}/L3-after-presses.png` });
});

test("L4 · forgetting everything asks first, and the switch writes the setting", async ({ page }) => {
  const clears = collect(page.context(), "POST", "dictation/learned/clear");
  const writes = collect(page.context(), "POST", "api/radiology/pacs-settings");
  await openLearnedCard(page);

  const forget = page.getByTestId("learned-dictation-terms")
    .getByRole("button", { name: "Forget everything learned" });
  await expect(forget).toBeVisible();

  page.once("dialog", (d) => d.dismiss());
  await forget.click();
  await page.waitForTimeout(400);
  expect(clears, "a dismissed confirm must not delete the clinic's list").toEqual([]);

  page.once("dialog", (d) => d.accept());
  await forget.click();
  await expect.poll(() => clears.length, { timeout: 10_000 }).toBe(1);

  // Absent setting = learning ON, so the switch starts on and one press turns it off.
  const sw = page.getByTestId("learned-dictation-terms").locator("#voice-learn-enabled");
  await expect(sw).toHaveAttribute("data-state", "checked");
  await sw.click();
  await expect.poll(() => writes.length, { timeout: 10_000 }).toBe(1);
  expect(writes[0]!.body).toMatchObject({ key: "voice_learn_enabled", value: "false", category: "voice" });
  await page.getByTestId("learned-dictation-terms").screenshot({ path: `${SHOTS}/L4-switch-and-confirm.png` });
});

test("L5 · the card is readable at the clinic laptop's own size", async ({ page }) => {
  await openLearnedCard(page, { learnSetting: "false" });
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.waitForTimeout(300);

  const card = page.getByTestId("learned-dictation-terms");
  await expect(card.locator("#voice-learn-enabled")).toHaveAttribute("data-state", "unchecked");
  const ids = ["learned-dictation-terms", "learned-term-900001", "learned-term-900002", "learned-term-900003"];
  const vp = page.viewportSize()!;
  for (const id of ids) {
    const el = page.getByTestId(id);
    const box = await el.boundingBox();
    expect(box, `${id} must be laid out`).not.toBeNull();
    expect(box!.x, `${id} must not start off the left edge`).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width, `${id} must end inside the viewport`).toBeLessThanOrEqual(vp.width + 1);
    const overflow = await el.evaluate((n) => ({ s: n.scrollWidth, c: n.clientWidth }));
    expect(overflow.s, `${id} must not be cut off by its own overflow`)
      .toBeLessThanOrEqual(overflow.c + 1);
  }
  // A row's buttons must be reachable, not merely inside a box that fits.
  const approve = page.getByTestId("learned-term-900002").getByRole("button", { name: "Approve" });
  const ab = await approve.boundingBox();
  expect(ab!.x + ab!.width).toBeLessThanOrEqual(vp.width + 1);
  await page.screenshot({ path: `${SHOTS}/L5-viewport-1366x768.png` });
  await card.screenshot({ path: `${SHOTS}/L5-card-1366x768.png` });
});
