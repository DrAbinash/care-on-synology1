/**
 * LIVE BROWSER PROOF that the reporting top bar fits the clinic's own laptop
 * (task #47). Driven on the repo's synthetic rig at 127.0.0.1:5273 — read-only,
 * nothing in the repo or on the clinic systems changes.
 *
 * Before this PR, measured at 1366x768 with the numbers in
 * clinicalActionsClusterWidth.contract.test.ts: the clinical-actions cluster was
 * wider than the header that contains it, whose ancestor clips at
 * `overflow-x: hidden`. Two controls fell off the right edge while idle (the
 * cluster and Save) and six while dictating — including `voice-transcript`, the
 * live caption a radiologist watches to know the microphone is hearing them.
 *
 * T1 idle          nothing outside the viewport, header not scrolling
 * T2 listening     ditto, and the live caption keeps a readable slot
 * T3 dictation preview  Confirm / Cancel / the intent line all on screen
 * T4 control       the same at 1600x900, the other clinic workstation size
 * T5 1024          125% browser zoom on the laptop — the row must still not clip
 * T6 900           ~150% zoom, hands-free, with a 303px spoken-confirm refusal in
 *                  the row: the only measured state that needs the row to wrap
 *
 * Screenshots land in tmp/topbar-clinical-actions-width.
 */
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";

const BASE = process.env.E2E_BASE_URL || "http://127.0.0.1:5273";
const SHOTS = "tmp/topbar-clinical-actions-width";
mkdirSync(SHOTS, { recursive: true });

test.setTimeout(180_000);
test.describe.configure({ mode: "serial" });

const SPOKEN = "there is cerebral edema around the tumor with a six point six millimeters focus";

async function rig(page: Page, queue: unknown[] = [{ text: SPOKEN }]) {
  await import("./composer-layout-fixture").then((m) =>
    m.installComposerLayoutFixture(page.context(), BASE, "mri-brain", "admin"));
  await page.context().addInitScript((q) => {
    (window as any).__voiceInjectedTranscripts = q;
  }, queue);
  await page.context().route("**/api/radiology/pacs-settings", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([
      { id: 910000, key: "voice_enabled", value: "true", category: "voice" },
      { id: 910001, key: "voice_provider", value: "auto", category: "voice" },
    ]) }));
  const answer = (route: any, body: unknown) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.context().route("**/api/radiology/report-generator/voice-preferences", (r) => answer(r, {}));
  await page.context().route("**/api/radiology/voice-command-audit", (r) => answer(r, { ok: true }));
  await page.context().route("**/api/radiology/voice-report-composer/config", (r) =>
    answer(r, { enabled: false, composerModel: "synthetic-composer" }));
  // Registered last so it wins over the fixture's catch-all.
  await page.context().route("**/api/ai/transcribe/polish", (r) =>
    answer(r, { text: "", polished: false, engine: null, reason: "empty" }));
}

/** The readability predicate, measured in the browser:
 *  (1) every control the header renders ends inside the viewport,
 *  (2) the header itself does not scroll sideways (its ancestor clips, so a
 *      scrolling header is a clipped control),
 *  (3) on the legs that need it, the voice control row is no wider than the box
 *      it is given — see expectRowFits. */
const measure = (page: Page) => page.evaluate(() => {
  const header = document.querySelector("header") as HTMLElement;
  const vw = window.innerWidth;
  const outside = Array.from(header.querySelectorAll<HTMLElement>(
    'button, [data-testid], input, select, textarea',
  )).flatMap((el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0) return [];
    if (r.right <= vw + 1 && r.left >= -1) return [];
    return [(el.getAttribute("data-testid") || el.getAttribute("title")
      || el.textContent || el.tagName).replace(/\s+/g, " ").trim().slice(0, 40)];
  });
  const box = (id: string) => {
    const el = header.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { w: +r.width.toFixed(2), right: +r.right.toFixed(2), client: el.clientWidth, scroll: el.scrollWidth };
  };
  return {
    vw,
    outside,
    headerH: +header.getBoundingClientRect().height.toFixed(1),
    headerScroll: { scroll: header.scrollWidth, client: header.clientWidth },
    cluster: box("clinical-actions-cluster"),
    save: (() => {
      const btn = Array.from(header.querySelectorAll("button"))
        .find((b) => /^Save/.test((b.textContent || "").trim())) as HTMLElement | undefined;
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { w: +r.width.toFixed(2), right: +r.right.toFixed(2), client: btn.clientWidth, scroll: btn.scrollWidth };
    })(),
    transcript: box("voice-transcript"),
    row: box("voice-command-bar"),
    preview: box("voice-preview"),
    confirm: box("voice-confirm"),
    cancel: box("voice-cancel"),
  };
});

async function open(page: Page, width: number, height: number) {
  // The reporting top bar is a desktop surface; the mobile-chrome project would
  // render a different layout at these numbers and prove nothing about this one.
  if (test.info().project.name !== "chromium") test.skip();
  await page.setViewportSize({ width, height });
  await page.goto(`${BASE}/radiology/report/900001`);
  await page.getByTestId("voice-command-bar").waitFor({ state: "attached", timeout: 30_000 });
  await page.waitForTimeout(600);
}

async function startListening(page: Page) {
  const mic = page.getByTestId("field-care-mic-findings");
  if ((await mic.count()) === 0) {
    await page.getByTestId("report-section-header-findings").dispatchEvent("click");
  }
  await mic.waitFor({ state: "attached", timeout: 30_000 });
  await mic.dispatchEvent("click");
  await expect(page.getByTestId("voice-status")).toContainText(/listening/i, { timeout: 15_000 });
  return mic;
}

function expectOnScreen(m: Awaited<ReturnType<typeof measure>>) {
  expect(m.outside, `controls outside the ${m.vw}px viewport`).toEqual([]);
  expect(m.headerScroll.scroll, "the header scrolls sideways, so its ancestor clips it")
    .toBeLessThanOrEqual(m.headerScroll.client);
}

/** The control row's own overflow: every child but the live caption is
 *  `shrink-0`, so the row can only stay honest by wrapping. Measured in the
 *  T6 state at 900px: 732px of content in a 668px row with the wrap removed. */
function expectRowFits(m: Awaited<ReturnType<typeof measure>>) {
  expect(m.row, "the control row is not rendered").not.toBeNull();
  expect(m.row!.scroll - m.row!.client, "voice controls overflow their row")
    .toBeLessThanOrEqual(0);
}

test("T1 idle: the whole clinical-actions row is on screen at 1366", async ({ page }) => {
  await rig(page);
  await open(page, 1366, 768);
  const m = await measure(page);
  expectOnScreen(m);
  expect(m.save, "Save must be visible").not.toBeNull();
  expect(m.save!.right).toBeLessThanOrEqual(m.vw);
  // The idle row still fits on ONE line: the header is 125px tall, unchanged from
  // before this fix, because the empty live-caption slot no longer reserves 64px.
  // Restoring that 4rem floor costs 38px of a 768px screen at every laptop width.
  expect(m.cluster!.w).toBeLessThan(m.vw);
  expect(m.headerH, "idle header height").toBeLessThanOrEqual(130);
  await page.screenshot({ path: `${SHOTS}/T1-idle-1366.png` });
});

test("T2 listening: the live caption is on screen and keeps a readable slot", async ({ page }) => {
  await rig(page);
  await open(page, 1366, 768);
  const mic = await startListening(page);
  await page.waitForTimeout(400);
  const m = await measure(page);
  expectOnScreen(m);
  expect(m.transcript, "the live caption must exist while listening").not.toBeNull();
  expect(m.transcript!.right).toBeLessThanOrEqual(m.vw);
  // 288px is the element's own 18rem cap. Reverting only this column to
  // `flex-1` — a zero flex-basis, so the cluster squeezes the voice column
  // instead of wrapping it — measures the caption at 17.75px here, a whole
  // sentence rendered as "t…". The floor sits at 220 to keep that a failure.
  expect(m.transcript!.client).toBeGreaterThanOrEqual(220);
  expect(m.save!.right).toBeLessThanOrEqual(m.vw);
  await page.screenshot({ path: `${SHOTS}/T2-listening-1366.png` });
  await mic.dispatchEvent("click");
});

test("T3 dictation preview: Confirm, Cancel and the intent line are on screen", async ({ page }) => {
  await rig(page);
  await open(page, 1366, 768);
  const mic = await startListening(page);
  await mic.dispatchEvent("click");
  await page.getByTestId("voice-preview").waitFor({ state: "attached", timeout: 20_000 });
  await page.waitForTimeout(600);
  const m = await measure(page);
  expectOnScreen(m);
  for (const id of ["preview", "confirm", "cancel"] as const) {
    expect(m[id], `voice-${id} missing`).not.toBeNull();
    expect(m[id]!.right).toBeLessThanOrEqual(m.vw);
  }
  await page.screenshot({ path: `${SHOTS}/T3-preview-1366.png` });
});

test("T4 control: the same at 1600x900", async ({ page }) => {
  await rig(page);
  await open(page, 1600, 900);
  const mic = await startListening(page);
  await mic.dispatchEvent("click");
  await page.getByTestId("voice-preview").waitFor({ state: "attached", timeout: 20_000 });
  await page.waitForTimeout(600);
  const m = await measure(page);
  expectOnScreen(m);
  await page.screenshot({ path: `${SHOTS}/T4-preview-1600.png` });
});

test("T5 narrower than any clinic box: 1024, i.e. 125% browser zoom on the laptop", async ({ page }) => {
  await rig(page);
  await open(page, 1024, 768);
  const mic = await startListening(page);
  await page.waitForTimeout(400);
  const m = await measure(page);
  expectOnScreen(m);
  expectRowFits(m);
  expect(m.transcript!.client).toBeGreaterThanOrEqual(220);
  await page.screenshot({ path: `${SHOTS}/T5-listening-1024.png` });
});

/** The only state measured so far that needs the control row itself to wrap.
 *  Hands-free streams one utterance per 300ms, so a low-confidence "finalize"
 *  previews and the spoken "confirm" that follows is refused with
 *  `✗ This command cannot be confirmed by voice — click Confirm`
 *  (useVoiceSession.ts:197) — 303px of `shrink-0` text inside the row. With
 *  `flex-wrap` the row breaks at 900px and the caption keeps 270px; without it
 *  the same content overflows by 64px, `voice-feedback` and `voice-help` fall
 *  outside the viewport (the header's ancestor clips at overflow-x: hidden), and
 *  the caption is squeezed to nothing. At 1024 the row still fits on one line,
 *  which is why this leg is at ~150% zoom and not at T5's width. */
test("T6 150% zoom, hands-free, spoken confirm refused: the refusal fits", async ({ page }) => {
  await rig(page, [{ text: "finalize", confidence: 0.15 }, "confirm"]);
  await open(page, 900, 768);
  await page.getByTestId("voice-handsfree").click();
  await page.getByTestId("voice-feedback").filter({ hasText: /cannot be confirmed/i })
    .waitFor({ state: "visible", timeout: 15_000 });
  const m = await measure(page);
  expectOnScreen(m);
  expectRowFits(m);
  expect(m.transcript!.client, "the live caption cannot be obliterated by a refusal").toBeGreaterThanOrEqual(150);
  await page.screenshot({ path: `${SHOTS}/T6-confirm-900.png` });
  await page.getByTestId("voice-handsfree").click();
});
