/**
 * LIVE BROWSER PROOF of the dictation path (task #45), on the repo's own
 * synthetic rig at 127.0.0.1:5273 with every /api call mocked. What is NOT
 * mocked is the code under proof: the real hook, the real grammar, the real
 * deterministic normalizer, and the real FieldCareMic click sequence
 * (setMode + setDictationTarget + startListening in one tick).
 *
 * Three things are proven here that a unit test cannot:
 *   A. What the radiologist hears as "edema" is what the workspace files as
 *      "oedema", next to the units CARE prints — in the editable preview, in
 *      the rendered DOM, before anything reaches the report.
 *   B. "save draft" pressed on the Findings microphone runs the workflow. The
 *      defect was that the field mic owned the utterance, so the words landed in
 *      Findings and the command never ran.
 *   C. The prose-shaped rules are NOT hijacked: "measure the lesion at six
 *      millimeters" stays dictated text.
 *
 * Screenshots land in tmp/voice-dictation-normalize.
 */
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";

const BASE = "http://127.0.0.1:5273";
const SHOTS = "tmp/voice-dictation-normalize";
mkdirSync(SHOTS, { recursive: true });

test.setTimeout(180_000);
test.describe.configure({ mode: "serial" });
test.use({ viewport: { width: 1600, height: 900 }, video: "off" });

type Injected = { text: string; confidence?: number };

async function dictationRig(page: Page, queue: Injected[]) {
  await import("./composer-layout-fixture").then((m) =>
    m.installComposerLayoutFixture(page.context(), BASE, "mri-brain", "admin"));
  await page.context().addInitScript((q) => {
    (window as any).__voiceInjectedTranscripts = q;
  }, queue);

  const answer = (route: any, body: unknown, status = 200) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  await page.context().route("**/api/radiology/pacs-settings", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        { id: 910000, key: "voice_enabled", value: "true", category: "voice" },
        { id: 910001, key: "voice_provider", value: "auto", category: "voice" },
      ]),
    }));
  await page.context().route("**/api/radiology/report-generator/voice-preferences", (r) => answer(r, {}));
  await page.context().route("**/api/radiology/voice-command-audit", (r) => answer(r, { ok: true }));
  await page.context().route("**/api/radiology/voice-report-composer/config", (r) =>
    answer(r, { enabled: false, composerModel: "synthetic-composer" }));
}

async function openWorkspace(page: Page) {
  await page.goto(`${BASE}/radiology/report/900001`);
  await page.getByTestId("voice-command-bar").waitFor({ state: "attached", timeout: 30_000 });
}

/** The exact field-microphone gesture: press to start, press again to release.
 *  Measured on the rig: one clinical section is open at a time, and the Findings
 *  mic sits in that section's header extras, which the accordion renders only
 *  while its body is shown (`report-section-accordion.tsx:264` → `showBody &&
 *  headerExtra`). So a closed section is opened first. Section bodies are laid
 *  out hidden at this viewport, hence "attached" + dispatchEvent. */
async function pressFieldMic(page: Page, target: "findings" | "impression") {
  const mic = page.getByTestId(`field-care-mic-${target}`);
  if ((await mic.count()) === 0) {
    await page.getByTestId(`report-section-header-${target}`).dispatchEvent("click");
  }
  await mic.waitFor({ state: "attached", timeout: 30_000 });
  await mic.dispatchEvent("click");
  await expect(page.getByTestId("voice-status")).toContainText(/listening/i, { timeout: 15_000 });
  await mic.dispatchEvent("click");
}

/** …and the utterance was dictation, so the editable preview is up. */
async function dictateIntoField(page: Page, target: "findings" | "impression") {
  await pressFieldMic(page, target);
  await page.getByTestId("voice-preview").waitFor({ state: "attached", timeout: 15_000 });
}

async function fieldText(page: Page, target: "findings" | "impression"): Promise<string> {
  const el = page.getByTestId(`canonical-${target}-editor`);
  if ((await el.count()) === 0) return "";
  return (await el.inputValue().catch(async () => el.innerText().catch(() => ""))).replace(/\s+/g, " ").trim();
}

async function txt(page: Page, testId: string): Promise<string> {
  const el = page.getByTestId(testId);
  if ((await el.count()) === 0) return "";
  return (await el.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
}

async function pendingValue(page: Page): Promise<string> {
  const el = page.getByTestId("voice-pending-text");
  if ((await el.count()) === 0) return "";
  return (await el.inputValue().catch(() => "")).replace(/\s+/g, " ").trim();
}

test("A · dictated prose is filed in CARE's own spelling and units", async ({ page }) => {
  await dictationRig(page, [
    { text: "there is cerebral edema around the tumor with a six point six millimeters focus at the foramen magnum" },
  ]);
  await openWorkspace(page);
  await dictateIntoField(page, "findings");

  const raw = await txt(page, "voice-raw-transcript");
  const text = await pendingValue(page);
  // "oedema" contains "edema", so the American-only word is the discriminator.
  expect(raw).toContain("tumor");
  expect(raw).toContain("six point six millimeters");
  // The preview the radiologist signs off on carries the house forms.
  expect(text).toContain("oedema");
  expect(text).toContain("tumour");
  expect(text).toContain("6.6 mm");
  // …and the utterance is still dictation into Findings, not a command.
  expect(await txt(page, "voice-pending-intent")).toMatch(/findings/i);
  await page.screenshot({ path: `${SHOTS}/A-house-spelling.png` });
});

test("B · “save draft” on the Findings microphone runs the workflow", async ({ page }) => {
  const saves: string[] = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url().includes("report-generator/save-draft")) {
      saves.push(req.url().replace(BASE, ""));
    }
  });
  await dictationRig(page, [{ text: "save draft" }]);
  await openWorkspace(page);

  const before = await fieldText(page, "findings");
  await pressFieldMic(page, "findings");

  // Measured on the rig: the utterance executes rather than previewing — a CLEAR
  // REVERSIBLE_EDIT goes straight through handleParsed → executeNow, which writes
  // the ✓ line and posts the save. Before the fix the same two clicks filed the
  // words as prose (preview "Append to findings", no save call).
  await expect(page.getByTestId("voice-feedback")).toContainText("✓", { timeout: 15_000 });
  const feedback = await txt(page, "voice-feedback");
  expect(feedback).toBe("✓ Save draft");
  expect(saves.length).toBeGreaterThan(0);
  // The words were not filed as report prose…
  expect(await fieldText(page, "findings")).toBe(before);
  // …and no dictated-text preview was queued for them either.
  expect(await page.getByTestId("voice-preview").count()).toBe(0);
  await page.screenshot({ path: `${SHOTS}/B-command-from-field-mic.png` });
});

test("C · a sentence that merely starts like a rule stays dictated text", async ({ page }) => {
  await dictationRig(page, [{ text: "measure the lesion at six millimeters" }]);
  await openWorkspace(page);
  await dictateIntoField(page, "findings");

  const intent = await txt(page, "voice-pending-intent");
  expect(intent).toMatch(/findings/i);
  expect(intent).not.toMatch(/not supported|measurements/i);
  expect(await pendingValue(page)).toContain("6 mm");
  await page.screenshot({ path: `${SHOTS}/C-prose-not-hijacked.png` });
});
