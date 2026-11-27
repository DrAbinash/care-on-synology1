/**
 * LIVE BROWSER PROOF of the optional AI dictation cleanup (task #46), on the
 * repo's synthetic rig at 127.0.0.1:5273. The endpoint existed, the hook had an
 * option for it, and nothing passed the option — so the feature was inert. What
 * is proven here is the wiring as the radiologist sees it:
 *
 *   D1. Flag on: the preview offers the cleaned sentence and NAMES the engine,
 *       while the raw STT line still shows what was actually heard.
 *   D2. Cloud engine: the notice says the words left the clinic, on screen.
 *   D3. Safety gate refused: CARE's own spelling survives. This is the leg that
 *       matters most — taking the endpoint's fallback text would silently undo
 *       #45's house spellings for the one sentence that failed a gate.
 *   D4. Flag off: no request leaves the browser at all.
 *   D5. Geometry: the intent line, the safety chip, the raw STT line and this
 *       PR's notice all end inside the viewport, at 1600x900 and at the clinic
 *       laptop's own 1366x768. Proving D2 needed this, and it found a
 *       pre-existing defect: the panel's width was whatever the longest line
 *       wanted, so a dictated sentence pushed the top bar past the header and the
 *       "→ Append to findings …" text and its risk chip fell off the right edge.
 *   D6. Model too slow: the deterministic text opens anyway, and says why.
 *
 * Screenshots land in tmp/voice-dictation-polish.
 */
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";

const BASE = "http://127.0.0.1:5273";
const SHOTS = "tmp/voice-dictation-polish";
mkdirSync(SHOTS, { recursive: true });

test.setTimeout(180_000);
test.describe.configure({ mode: "serial" });
test.use({ viewport: { width: 1600, height: 900 }, video: "off" });

const POLISH_URL = "**/api/ai/transcribe/polish";
const SPOKEN = "there is cerebral edema around the tumor with a six point six millimeters focus";

type PolishBody = {
  text: string; polished: boolean;
  engine: { provider: string; model: string | null; locality: string } | null;
  reason: string;
};

async function rig(page: Page, opts: {
  polishEnabled: boolean;
  answer?: PolishBody;
  delayMs?: number;
}) {
  await import("./composer-layout-fixture").then((m) =>
    m.installComposerLayoutFixture(page.context(), BASE, "mri-brain", "admin"));
  await page.context().addInitScript((q) => {
    (window as any).__voiceInjectedTranscripts = q;
  }, [{ text: SPOKEN }]);

  const rows = [
    { id: 910000, key: "voice_enabled", value: "true", category: "voice" },
    { id: 910001, key: "voice_provider", value: "auto", category: "voice" },
    ...(opts.polishEnabled ? [{ id: 910002, key: "voice_ai_polish_enabled", value: "true", category: "voice" }] : []),
  ];
  await page.context().route("**/api/radiology/pacs-settings", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(rows) }));
  const answer = (route: any, body: unknown) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.context().route("**/api/radiology/report-generator/voice-preferences", (r) => answer(r, {}));
  await page.context().route("**/api/radiology/voice-command-audit", (r) => answer(r, { ok: true }));
  await page.context().route("**/api/radiology/voice-report-composer/config", (r) =>
    answer(r, { enabled: false, composerModel: "synthetic-composer" }));

  // Registered last so it wins over the fixture's catch-all, like every other
  // route this spec adds.
  await page.context().route(POLISH_URL, async (route) => {
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    answer(route, opts.answer ?? { text: "", polished: false, engine: null, reason: "empty" });
  });
}

async function openAndDictate(page: Page) {
  await page.goto(`${BASE}/radiology/report/900001`);
  await page.getByTestId("voice-command-bar").waitFor({ state: "attached", timeout: 30_000 });
  const mic = page.getByTestId("field-care-mic-findings");
  if ((await mic.count()) === 0) {
    await page.getByTestId("report-section-header-findings").dispatchEvent("click");
  }
  await mic.waitFor({ state: "attached", timeout: 30_000 });
  await mic.dispatchEvent("click");
  await expect(page.getByTestId("voice-status")).toContainText(/listening/i, { timeout: 15_000 });
  await mic.dispatchEvent("click");
  await page.getByTestId("voice-preview").waitFor({ state: "attached", timeout: 20_000 });
}

async function txt(page: Page, testId: string): Promise<string> {
  const el = page.getByTestId(testId);
  if ((await el.count()) === 0) return "";
  return (await el.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
}

async function pendingValue(page: Page): Promise<string> {
  return (await page.getByTestId("voice-pending-text").inputValue()).replace(/\s+/g, " ").trim();
}

/** What "readable" means here, measured rather than assumed. A block box is not
 *  the glyphs: the preview's own column used to be stretched to 1435.95px by the
 *  "Heard:" row, so a block inside it ended at x=2068.64 at a 1600 viewport even
 *  though its text wrapped back at x≈1014 — the notice was on screen while its
 *  box was not. Two conditions carry the claim: the box lies inside the viewport,
 *  and the element holds no horizontal overflow of its own (scrollWidth ==
 *  clientWidth), which is what a `truncate`d line would fail. */
async function readable(page: Page, testId: string) {
  const box = await page.getByTestId(testId).boundingBox();
  const vp = page.viewportSize()!;
  const overflow = await page.getByTestId(testId).evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    let textRight = 0;
    // Range rects ignore overflow clipping, so they cannot be the test on their
    // own; they are here to show the glyphs really stop short of the edge.
    for (const rect of Array.from(range.getClientRects())) {
      if (rect.width > 0) textRight = Math.max(textRight, rect.right);
    }
    return { scrollW: el.scrollWidth, clientW: el.clientWidth, textRight: +textRight.toFixed(2) };
  });
  return { box, vp, ...overflow };
}

async function expectReadable(page: Page, testId: string) {
  const m = await readable(page, testId);
  expect(m.box, `${testId} must be laid out`).not.toBeNull();
  expect(m.box!.x, `${testId} must not start off the left edge`).toBeGreaterThanOrEqual(0);
  expect(m.box!.x + m.box!.width, `${testId} must end inside the viewport`)
    .toBeLessThanOrEqual(m.vp.width + 1);
  expect(m.scrollW, `${testId} must not be cut off by its own overflow`)
    .toBeLessThanOrEqual(m.clientW + 1);
  expect(m.textRight, `${testId} text must stop before the viewport edge`)
    .toBeLessThanOrEqual(m.vp.width + 1);
  return m;
}

test("D1 · flag on: the cleaned sentence is offered, and the engine is named", async ({ page }) => {
  const posts: string[] = [];
  page.on("request", (r) => { if (r.method() === "POST" && r.url().includes("transcribe/polish")) posts.push(r.url()); });

  await rig(page, {
    polishEnabled: true,
    answer: {
      text: "There is cerebral oedema around the tumour with a 6.6 mm focus.",
      polished: true,
      engine: { provider: "ollama", model: "qwen2.5:7b", locality: "local" },
      reason: "polished",
    },
  });
  await openAndDictate(page);

  expect(posts.length).toBe(1);
  const text = await pendingValue(page);
  expect(text).toBe("There is cerebral oedema around the tumour with a 6.6 mm focus.");
  const note = await txt(page, "voice-polish-note");
  expect(note).toContain("ollama");
  expect(note).toContain("qwen2.5:7b");
  expect(note).toMatch(/on-premises/);
  // The words as heard stay on screen, so the rewrite is checkable before insert.
  expect(await txt(page, "voice-raw-transcript")).toContain("tumor");
  await page.screenshot({ path: `${SHOTS}/D1-local-engine-named.png` });
});

test("D2 · a cloud engine is announced, not smoothed over", async ({ page }) => {
  await rig(page, {
    polishEnabled: true,
    answer: {
      text: "There is cerebral oedema around the tumour with a 6.6 mm focus.",
      polished: true,
      engine: { provider: "gemini", model: "gemini-2.5-flash", locality: "cloud" },
      reason: "polished",
    },
  });
  await openAndDictate(page);

  const note = await txt(page, "voice-polish-note");
  expect(note).toMatch(/left the clinic/i);
  expect(note).toContain("gemini");
  expect(note).not.toMatch(/on-premises/);
  // Where the notice sits on screen is D5's job, so this leg does not measure
  // geometry: one assertion per leg keeps a failure attributable to one cause.
  await page.screenshot({ path: `${SHOTS}/D2-cloud-notice.png` });
});

test("D3 · a refused rewrite cannot undo CARE's own spelling", async ({ page }) => {
  await rig(page, {
    polishEnabled: true,
    // The refusal body carries the ENDPOINT's normalizer — American spellings and
    // "millimeters". Accepting it would quietly reverse #45.
    answer: {
      text: "There is cerebral edema around the tumor with a 6.6 millimeters focus.",
      polished: false,
      engine: { provider: "ollama", model: "qwen2.5:7b", locality: "local" },
      reason: "safety_gate",
    },
  });
  await openAndDictate(page);

  const text = await pendingValue(page);
  expect(text).toContain("tumour");
  expect(text).toContain("6.6 mm");
  expect(text).not.toContain("millimeters");
  const note = await txt(page, "voice-polish-note");
  expect(note).toMatch(/refused/i);
  expect(note).toMatch(/number/i);
  await page.screenshot({ path: `${SHOTS}/D3-refusal-keeps-house-spelling.png` });
});

test("D4 · flag off: the browser never asks a model about the sentence", async ({ page }) => {
  const posts: string[] = [];
  page.on("request", (r) => { if (r.method() === "POST" && r.url().includes("transcribe/polish")) posts.push(r.url()); });

  await rig(page, { polishEnabled: false });
  await openAndDictate(page);

  expect(posts, "the client must not even start the request while the clinic has it off").toEqual([]);
  expect(await page.getByTestId("voice-polish-note").count()).toBe(0);
  // Dictation itself is unaffected: the deterministic path still runs.
  expect(await pendingValue(page)).toContain("tumour");
  await page.screenshot({ path: `${SHOTS}/D4-off-no-request.png` });
});

test("D5 · the preview stays on screen at the clinic laptop's own size", async ({ page }) => {
  await rig(page, {
    polishEnabled: true,
    answer: {
      text: "There is cerebral oedema around the tumour with a 6.6 mm focus.",
      polished: true,
      engine: { provider: "gemini", model: "gemini-2.5-flash", locality: "cloud" },
      reason: "polished",
    },
  });
  await openAndDictate(page);

  // Before the width cap these four lines measured 1435.95px wide with the intent
  // ending at x=2026.89 and the safety chip at x=2052.19 in a 1600 viewport — the
  // words the radiologist signs off on, and the chip saying how risky the click
  // is, were off the right edge. A long dictation is what drives it: the "Heard:"
  // row holds the utterance twice.
  for (const [w, h] of [[1600, 900], [1366, 768]] as const) {
    await page.setViewportSize({ width: w, height: h });
    await page.waitForTimeout(300);
    for (const id of ["voice-pending-intent", "voice-safety-chip", "voice-raw-transcript", "voice-polish-note"]) {
      await expectReadable(page, id);
    }
    await page.screenshot({ path: `${SHOTS}/D5-preview-on-screen-${w}x${h}.png` });
  }
});

test("D6 · a model slower than the deadline still yields the deterministic text", async ({ page }) => {
  await rig(page, {
    polishEnabled: true,
    delayMs: 9_000, // past VOICE_POLISH_DEADLINE_MS (4 s)
    answer: { text: "TOO LATE", polished: true, engine: { provider: "ollama", model: "qwen2.5:7b", locality: "local" }, reason: "polished" },
  });
  await openAndDictate(page);

  const text = await pendingValue(page);
  expect(text).toContain("tumour");
  expect(text).not.toContain("TOO LATE");
  const note = await txt(page, "voice-polish-note");
  expect(note).toMatch(/timed out/i);
  await page.screenshot({ path: `${SHOTS}/D6-deadline-fallback.png` });

  // And the abandoned answer, when it finally lands, must not rewrite the preview.
  await page.waitForTimeout(3_000);
  expect(await pendingValue(page)).not.toContain("TOO LATE");
});
