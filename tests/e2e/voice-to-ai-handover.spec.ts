/**
 * LIVE BROWSER PROOF of the voice → Composer AI handover (task #42).
 *
 * Read-only by intent: nothing in the repo or on the clinic systems changes. It
 * drives the canonical pipeline through the repo's own synthetic rig
 * (tests/e2e/composer-layout-fixture.ts) on an isolated Vite at
 * 127.0.0.1:5273, with every /api call mocked. What is NOT mocked is the code
 * under proof: the Smart Dictation panel renders, Apply writes into the live
 * store, and the handover button calls the real `reportComposer.enqueue`, so the
 * body captured below is the body the Composer would send.
 *
 * Three questions, four tests:
 *   1. Does the button render after an Apply, and does the handover carry the
 *      dictated sentences as WORDS ONLY (FULL_REPORT / TEXT_ONLY / empty
 *      selection / no image consent)?
 *   2. Does a refused enqueue keep the Sheet — and the words — on screen?
 *   3 & 4. Do words still awaiting Apply disable the button, and does each arm
 *      name the recovery that actually exists for it?
 * Screenshots land in tmp/voice-handover.
 */
import { test, expect, type Page, type BrowserContext } from "@playwright/test";
import { mkdirSync } from "node:fs";

const BASE = "http://127.0.0.1:5273";
const SHOTS = "tmp/voice-handover";
mkdirSync(SHOTS, { recursive: true });

test.setTimeout(180_000);
test.describe.configure({ mode: "serial" });
test.use({ viewport: { width: 1600, height: 900 }, video: "off" });

type Enqueue = {
  jobKind: string;
  aiMode: string;
  selectedKeyImages: unknown;
  imageConsent: unknown;
  modeSource: unknown;
  findings: string;
  impression: string;
  provenance: Record<string, string[]>;
};
type Rig = { enqueues: Enqueue[]; blocked: string[] };

/** Install the fixture, then re-register the voice + composer endpoints over it. */
async function handoverRig(
  context: BrowserContext,
  opts: { refuseEnqueue?: boolean } = {},
): Promise<Rig> {
  const wire = await import("./composer-layout-fixture").then((m) =>
    m.installComposerLayoutFixture(context, BASE, "mri-brain", "admin"));

  const enqueues: Enqueue[] = [];
  const answer = (route: any, body: unknown, status = 200) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

  // Smart Dictation is gated on the clinic enabling the local composer.
  await context.route("**/api/radiology/voice-report-composer/config", (route) =>
    answer(route, { enabled: true, composerModel: "synthetic-composer" }));
  await context.route("**/api/radiology/voice-report-composer/compose", (route) =>
    answer(route, {
      ok: true,
      plan: {
        operation: "report_change_plan",
        observations: [{
          concept: "synthetic_lesion",
          level: "left frontal lobe",
          findingsText: "A 12 mm left frontal lesion with ring enhancement.",
          impressionText: "Left frontal ring-enhancing lesion.",
          anatomicalSection: "Brain",
          conflictGroup: "synthetic lesion",
          operation: "add",
        }],
        impressionUpdate: "Left frontal ring-enhancing lesion.",
        uncertainties: [],
        clarificationRequired: null,
      },
      diagnostics: { requestId: "synthetic-1", provider: "ollama", model: "synthetic-composer", transcriptLength: 42, latencyMs: 320, validationOk: true, schemaOk: true },
      provenance: { source: "radiologist-voice", composer: "local_ai", model: "synthetic-composer" },
    }));

  // The handover's destination: the real Composer jobs door, captured rather than served.
  await context.route("**/api/radiology/report-composer/jobs", async (route) => {
    const body = route.request().postDataJSON() ?? {};
    const snap = body.snapshot ?? {};
    enqueues.push({
      jobKind: String(body.jobKind),
      aiMode: String(snap.aiMode),
      selectedKeyImages: snap.selectedKeyImages,
      imageConsent: body.imageConsent,
      modeSource: body.modeSource,
      findings: String(snap.findings ?? ""),
      impression: String(snap.impression ?? ""),
      provenance: (snap.fieldProvenanceSummary?.findings ?? {}) as Record<string, string[]>,
    });
    if (opts.refuseEnqueue) {
      return answer(route, { ok: false, error: "synthetic refusal" }, 400);
    }
    return answer(route, { ok: true, jobId: 770001, status: "QUEUED" });
  });
  await context.route("**/api/radiology/report-composer/jobs/770001", (route) =>
    answer(route, { ok: true, job: null }));
  await context.route("**/api/radiology/report-composer/jobs/770001/process-now", (route) =>
    answer(route, { ok: true }));

  return { enqueues, blocked: wire.blocked };
}

async function openWorkspace(page: Page) {
  await page.goto(`${BASE}/radiology/report/900001`);
  // "attached", not "visible": at this laptop viewport the fixture's findings
  // pane is laid out hidden, and waiting for it to show stalls the whole run.
  await page.getByTestId("canonical-findings-editor")
    .waitFor({ state: "attached", timeout: 30_000 });
  await page.getByTestId("smart-dictation-launch")
    .waitFor({ state: "attached", timeout: 30_000 });
}

/** Speak (type) one sentence, compose it, and Apply — the panel's own path. */
async function dictateAndApply(page: Page) {
  await page.getByTestId("smart-dictation-launch").click();
  await page.getByTestId("smart-dictation-panel").waitFor({ state: "visible" });
  await page.getByTestId("smart-dictation-input").fill(
    "There is a left frontal lesion with ring enhancement.");
  await page.getByTestId("smart-dictation-send").click();
  await page.getByTestId("smart-dictation-compose").click();
  await page.getByTestId("smart-dictation-preview").waitFor({ state: "visible", timeout: 20_000 });
  await page.getByTestId("smart-dictation-apply").click();
  await page.getByTestId("smart-dictation-applied-strip")
    .waitFor({ state: "visible", timeout: 20_000 });
}

test("1 · the handover renders on the Applied strip and sends words only", async ({ page }) => {
  const rig = await handoverRig(page.context());
  await openWorkspace(page);
  await dictateAndApply(page);

  const button = page.getByTestId("smart-dictation-draft-ai");
  await expect(button).toBeVisible();
  await expect(button).toBeEnabled();
  await page.screenshot({ path: `${SHOTS}/1-before-press.png` });

  await button.click();
  await expect.poll(() => rig.enqueues.length, { timeout: 20_000 }).toBe(1);
  const sent = rig.enqueues[0];

  // Words only, and words he dictated.
  expect(sent.jobKind).toBe("FULL_REPORT");
  expect(sent.aiMode).toBe("TEXT_ONLY");
  expect(sent.selectedKeyImages).toEqual([]);
  expect(sent.imageConsent, "a text-only job carries no pixel consent").toBeUndefined();
  expect(sent.modeSource, "a human pressed it — CARE must not re-decide the mode").toBeUndefined();
  expect(sent.findings).toContain("left frontal lesion with ring enhancement");
  expect(sent.impression).toContain("Left frontal ring-enhancing lesion");

  // The Composer is told these words came from his voice, which is what keeps
  // the baseline-retirement rule from deleting them in its own draft.
  const voiceLine = Object.entries(sent.provenance)
    .find(([line]) => line.includes("left frontal lesion with ring enhancement"));
  expect(voiceLine, `provenance map: ${JSON.stringify(Object.keys(sent.provenance))}`)
    .toBeDefined();
  expect(voiceLine![1]).toContain("radiologist-voice");

  // A real jobId means the Composer took it, so the Sheet may close.
  await expect(page.getByTestId("smart-dictation-panel"))
    .not.toBeVisible({ timeout: 20_000 });
  console.log(JSON.stringify({ test: "1", sent, blocked: rig.blocked.slice(0, 8) }));
  await page.screenshot({ path: `${SHOTS}/1-after-press.png` });
});

test("2 · a refused enqueue leaves the Sheet and the words on screen", async ({ page }) => {
  const rig = await handoverRig(page.context(), { refuseEnqueue: true });
  await openWorkspace(page);
  await dictateAndApply(page);

  await page.getByTestId("smart-dictation-draft-ai").click();
  await expect.poll(() => rig.enqueues.length, { timeout: 20_000 }).toBe(1);

  // The refusal is a toast the Composer already owns; the dictation must survive it.
  await expect(page.getByTestId("smart-dictation-panel")).toBeVisible();
  await expect(page.getByTestId("smart-dictation-applied-strip")).toBeVisible();
  console.log(JSON.stringify({ test: "2", sent: rig.enqueues[0] }));
  await page.screenshot({ path: `${SHOTS}/2-refusal-keeps-words.png` });
});

test("3 · words awaiting Apply disable the handover", async ({ page }) => {
  const rig = await handoverRig(page.context());
  await openWorkspace(page);
  await dictateAndApply(page);

  // Stage a second sentence without composing it: pending dictation is NOT in
  // the report, and drafting from the saved text would drop what he just spoke.
  await page.getByTestId("smart-dictation-input").fill("Additional pending sentence.");
  await page.getByTestId("smart-dictation-send").click();
  await expect(page.getByTestId("smart-dictation-staged")).toBeVisible();

  const button = page.getByTestId("smart-dictation-draft-ai");
  await expect(button).toBeVisible();
  await expect(button).toBeDisabled();
  // Staged words have no Apply to press yet, so the refusal must name the
  // controls that DO exist on the staged strip: Compose, or clear.
  expect(await button.getAttribute("title")).toContain("Compose or clear");
  expect(rig.enqueues, "disabled must mean no request").toHaveLength(0);
  console.log(JSON.stringify({ test: "3", title: await button.getAttribute("title") }));
  await page.screenshot({ path: `${SHOTS}/3-pending-disabled.png` });
});

test("4 · the composed-preview arm names Apply, the control that exists for it", async ({ page }) => {
  const rig = await handoverRig(page.context());
  await openWorkspace(page);
  await dictateAndApply(page);

  // Second sentence, COMPOSED but not applied: a preview is on screen, so the
  // refusal must point at Apply — not at the staged strip's clear.
  await page.getByTestId("smart-dictation-input").fill("There is also mild global atrophy.");
  await page.getByTestId("smart-dictation-send").click();
  await page.getByTestId("smart-dictation-compose").click();
  await expect(page.getByTestId("smart-dictation-preview")).toBeVisible();

  const button = page.getByTestId("smart-dictation-draft-ai");
  await expect(button).toBeDisabled();
  const title = await button.getAttribute("title");
  expect(title).toContain("Apply or discard the pending dictation first");
  expect(rig.enqueues).toHaveLength(0);
  console.log(JSON.stringify({ test: "4", title }));
  await page.screenshot({ path: `${SHOTS}/4-composed-preview-arm.png` });
});
