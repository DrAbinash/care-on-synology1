/**
 * LIVE BROWSER PROOF of the two voice dead ends (task #43).
 *
 * Read-only by intent: nothing in the repo or on the clinic systems changes. It
 * drives the canonical voice pipeline through the repo's own synthetic rig
 * (tests/e2e/composer-layout-fixture.ts) on an isolated Vite at 127.0.0.1:5273,
 * with every /api call mocked. What is NOT mocked is the code under proof: the
 * real grammar parses the injected transcript, the real safety policy judges it,
 * and the real VoiceCommandBar decides which buttons exist.
 *
 * The two dead ends, both captured by the earlier audit in screenshots that
 * showed only a Cancel button:
 *   A. A low-confidence "save draft" told the radiologist to confirm the
 *      interpreted command and then offered no Confirm button.
 *   B. An unrecognized utterance offered one "Did you mean" chip whose label was
 *      a help sentence, which re-parsed into "Command not recognized".
 * Plus the guard that must NOT loosen: a low-confidence "finalize" stays
 * HIGH RISK, needs a click (never Enter, never spoken "confirm"), and keeps the
 * standard finalize confirmation in front of it.
 *
 * Screenshots land in tmp/voice-dead-ends.
 */
import { test, expect, type Page, type BrowserContext } from "@playwright/test";
import { mkdirSync } from "node:fs";

const BASE = "http://127.0.0.1:5273";
const SHOTS = "tmp/voice-dead-ends";
mkdirSync(SHOTS, { recursive: true });

test.setTimeout(180_000);
test.describe.configure({ mode: "serial" });
test.use({ viewport: { width: 1600, height: 900 }, video: "off" });

type Injected = { text: string; confidence?: number };

/** Install the fixture, then re-register the voice settings over it (the last
 *  registered context.route wins). */
async function deadEndRig(context: BrowserContext, queue: Injected[]) {
  await import("./composer-layout-fixture").then((m) =>
    m.installComposerLayoutFixture(context, BASE, "mri-brain", "admin"));
  await context.addInitScript((q) => {
    (window as any).__voiceInjectedTranscripts = q;
  }, queue);

  const answer = (route: any, body: unknown, status = 200) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

  const voiceRows = [
    { id: 910000, key: "voice_enabled", value: "true", category: "voice" },
    { id: 910001, key: "voice_provider", value: "auto", category: "voice" },
  ];
  await context.route("**/api/radiology/pacs-settings", (route) => answer(route, voiceRows));
  await context.route("**/api/radiology/report-generator/voice-preferences", (route) => answer(route, {}));
  await context.route("**/api/radiology/voice-command-audit", (route) => answer(route, { ok: true }));
  await context.route("**/api/radiology/voice-report-composer/config", (route) =>
    answer(route, { enabled: false, composerModel: "synthetic-composer" }));
}

async function openWorkspace(page: Page) {
  await page.goto(`${BASE}/radiology/report/900001`);
  await page.getByTestId("voice-command-bar").waitFor({ state: "attached", timeout: 30_000 });
  await page.getByTestId("voice-mode").selectOption("command");
}

/** One injected utterance through the real PTT path. */
async function speak(page: Page) {
  const ptt = page.getByTestId("voice-ptt");
  await ptt.dispatchEvent("pointerdown");
  await ptt.dispatchEvent("pointerup");
  await page.getByTestId("voice-preview").waitFor({ state: "attached", timeout: 15_000 });
}

async function txt(page: Page, testId: string): Promise<string> {
  const el = page.getByTestId(testId);
  if ((await el.count()) === 0) return "";
  return (await el.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
}

async function shot(page: Page, name: string) {
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

test("A · a low-confidence command is confirmable, not just cancellable", async ({ page }) => {
  await deadEndRig(page.context(), [{ text: "save draft", confidence: 0.2 }]);
  await openWorkspace(page);
  await speak(page);

  const preview = await txt(page, "voice-preview");
  expect(preview).toContain("save draft");
  expect(preview).toContain("Save draft");
  expect(preview).toMatch(/low speech-engine confidence/i);
  // The dead end was: the message says confirm, and there was nothing to press.
  await expect(page.getByTestId("voice-confirm")).toBeVisible();
  await expect(page.getByTestId("voice-blocked-reason")).toHaveCount(0);
  // The class is reported honestly (an edit, not the old blanket "safe").
  expect(preview).toMatch(/\bedit\b/);
  await shot(page, "A-low-confidence-confirmable");

  await page.getByTestId("voice-confirm").click();
  await page.waitForTimeout(800);
  await expect(page.getByTestId("voice-preview")).toHaveCount(0);
  const feedback = await txt(page, "voice-feedback");
  expect(feedback.length).toBeGreaterThan(0);
  expect(feedback).not.toMatch(/not recognized|ambiguous/i);
});

test("B · a low-confidence finalize stays HIGH RISK and never confirms on Enter", async ({ page }) => {
  await deadEndRig(page.context(), [{ text: "finalize", confidence: 0.15 }]);
  await openWorkspace(page);
  await speak(page);

  const preview = await txt(page, "voice-preview");
  expect(preview).toContain("Finalize report");
  expect(preview).toContain("HIGH RISK");
  expect(preview).toMatch(/voice alone never finalizes/i);
  await expect(page.getByTestId("voice-confirm")).toBeVisible();
  expect(preview).not.toMatch(/Enter confirms/);

  // The sentence that names the recovery must be readable, not clipped at the
  // panel edge. Inline after the buttons it widened the panel to 863px and ended
  // at x=1647.69 in a 1600px viewport — measured on origin/main, where a clearly
  // spoken "finalize" reaches that same row today. On its own line: 542px.
  const warning = page.getByTestId("voice-highrisk-note");
  await expect(warning).toBeVisible();
  const box = await warning.boundingBox();
  expect(box, "HIGH_RISK warning box").not.toBeNull();
  expect(box!.x + box!.width).toBeLessThanOrEqual(1600);
  // Read before the buttons, and said once: the Confirm button no longer
  // repeats it in its own label.
  const confirmBox = await page.getByTestId("voice-confirm").boundingBox();
  expect(confirmBox!.y).toBeGreaterThan(box!.y);
  expect(await page.getByTestId("voice-confirm").innerText()).not.toMatch(/finalize confirmation/);

  // Enter must not be able to walk past a low-confidence reading.
  await page.locator("body").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Enter");
  await page.waitForTimeout(600);
  await expect(page.getByTestId("voice-preview")).toBeVisible();
  await shot(page, "B-low-confidence-finalize");

  // …and Cancel still works.
  await page.getByTestId("voice-cancel").click();
  await expect(page.getByTestId("voice-preview")).toHaveCount(0);
});

test("C · an unmatched utterance offers commands that actually run", async ({ page }) => {
  await deadEndRig(page.context(), [{ text: "safe draft" }]);
  await openWorkspace(page);
  await speak(page);

  const chip = page.getByTestId("voice-alt-0");
  await expect(chip).toBeVisible();
  const label = await chip.innerText();
  // The old chip label was a help sentence; a chip must now be a command.
  expect(label.trim()).toBe("save draft");
  expect(label).not.toMatch(/help for the full list|^Say\b|</);
  await expect(page.getByTestId("voice-help-hint")).toBeVisible();
  // Three command chips plus the pointer still fit the screen: measured
  // x=808.69 → 1544.77 at 1600x900, so the hint cannot be the thing that runs
  // off the edge.
  const hintBox = await page.getByTestId("voice-help-hint").boundingBox();
  expect(hintBox, "help hint box").not.toBeNull();
  expect(hintBox!.x + hintBox!.width).toBeLessThanOrEqual(1600);
  await shot(page, "C-did-you-mean-chips");

  await chip.click();
  await page.waitForTimeout(900);
  const after = await txt(page, "voice-preview");
  const feedback = await txt(page, "voice-feedback");
  expect(`${after} ${feedback}`).not.toMatch(/command not recognized/i);
});

test("D · with no word in common it still offers real commands, as text next to a pointer", async ({ page }) => {
  await deadEndRig(page.context(), [{ text: "the weather in jamshedpur today" }]);
  await openWorkspace(page);
  await speak(page);

  const labels: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    const chip = page.getByTestId(`voice-alt-${i}`);
    if ((await chip.count()) === 0) break;
    labels.push((await chip.innerText()).trim());
  }
  expect(labels).toEqual(["open study", "open viewer", "save draft"]);
  // Nothing invented, nothing clinical, nothing that signs the report.
  expect(labels.join(" ")).not.toMatch(/finalize|sign|finding|impression|severity|laterality/);
  // "zoom in" must not be offered just because the heard text contained "in".
  expect(labels).not.toContain("zoom in");
  await expect(page.getByTestId("voice-help-hint")).toBeVisible();
  await shot(page, "D-fallback-commands");
});
