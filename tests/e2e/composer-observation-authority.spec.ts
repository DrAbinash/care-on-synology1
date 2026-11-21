import { test, expect, type Page } from "@playwright/test";
import { installComposerLayoutFixture, STUDY_ID } from "./composer-layout-fixture";

if (process.env.E2E_BASE_URL !== "http://127.0.0.1:5273")
  throw new Error("Use E2E_BASE_URL=http://127.0.0.1:5273; no backend webServer is allowed");
test.use({ channel: "chrome", serviceWorkers: "block", actionTimeout: 15_000 });

async function openFindings(page: Page) {
  const header = page.getByTestId("report-section-header-findings");
  if ((await header.getAttribute("aria-expanded")) !== "true") await header.click();
}

async function openComposer(page: Page) {
  if (!(await page.getByTestId("reporting-tools").isVisible())) {
    await page.getByTestId("right-panel-expand").click();
  }
  await page.getByTestId("reporting-tools-tab-quick-insert").click();
  await page.getByRole("tab", { name: "Composer", exact: true }).click();
  await expect(page.getByTestId("reporting-tools-pane-quick-insert").getByTestId("finding-composer")).toBeVisible();
}

async function openLedger(page: Page) {
  if (!(await page.getByTestId("reporting-tools").isVisible())) {
    await page.getByTestId("right-panel-expand").click();
  }
  await page.getByTestId("reporting-tools-tab-structured").click();
  await expect(page.getByTestId("reporting-tools-pane-structured").getByTestId("observation-ledger-panel")).toBeVisible();
}

async function editObservation(page: Page, rowId: string) {
  await page.getByTestId("reporting-tools-pane-structured").getByTestId(`ledger-edit-${rowId}`).click();
  await expect(page.getByTestId("reporting-tools-pane-quick-insert").getByTestId("finding-composer")).toBeVisible();
  await expect(page.getByTestId("report-section-header-findings")).toHaveAttribute("aria-expanded", "true");
}

for (const viewport of [{ width: 1920, height: 1080 }, { width: 1366, height: 768 }]) {
  test.describe(`${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });
    test("one finding retains answers, updates both sections, reopens and protects manual text", async ({ page, context, baseURL }, info) => {
      test.setTimeout(120_000);
      const wire = await installComposerLayoutFixture(context, baseURL!, "mri-brain");
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
      try {
        await page.goto(`/radiology/report/${STUDY_ID}`);
        const findings = page.getByTestId("canonical-findings-editor");
        await expect(findings).toHaveValue(wire.initialTexts.findings, { timeout: 60_000 });
        await openFindings(page);
        await page.getByRole("button", { name: "Quick Insert", exact: true }).click();
        await openComposer(page);
        const composer = page.getByTestId("reporting-tools-pane-quick-insert").getByTestId("finding-composer");
        await composer.getByTestId("composer-finding").selectOption("qf-900301");
        const site = composer.getByTestId("composer-answer-site");
        const size = composer.getByTestId("composer-answer-size");
        const enhancement = composer.getByTestId("composer-answer-enhancement");
        await expect(site).toHaveValue("");
        await expect(size).toHaveValue("");
        await expect(enhancement).toHaveValue("");
        await expect(composer.getByTestId("composer-submit")).toBeDisabled();
        await site.selectOption("left frontal lobe");
        await expect(composer.getByTestId("composer-submit")).toBeDisabled();
        await size.fill("12.5");
        await composer.getByTestId("composer-include-impression").check();
        await expect(composer.getByTestId("composer-preview")).toContainText("12.5 mm");
        await expect(composer.getByTestId("composer-preview-impression")).toContainText("12.5 mm lesion");
        expect(await findings.inputValue()).not.toContain("12.5");
        await composer.getByTestId("composer-submit").click();
        await expect(findings).toHaveValue(/12\.5 mm/);
        await openLedger(page);
        const ledger = page.getByTestId("reporting-tools-pane-structured").getByTestId("observation-ledger-panel");
        const rows = ledger.locator('[data-testid^="ledger-row-"]');
        await expect(rows).toHaveCount(1);
        const row = rows.filter({ hasText: "12.5 mm" });
        await expect(row).toHaveCount(1);
        const rowId = (await row.getAttribute("data-testid"))!.slice("ledger-row-".length);
        await expect(row.getByTestId(`ledger-findings-link-${rowId}`)).toHaveText("Findings: linked");
        await expect(row.getByTestId(`ledger-impression-link-${rowId}`)).toHaveText("Impression: linked");
        await editObservation(page, rowId);
        await expect(site).toHaveValue("left frontal lobe");
        await expect(size).toHaveValue("12.5");
        await size.fill("18.2");
        await expect(composer.getByTestId("composer-proposed-findings")).toContainText("Previously generated:");
        await expect(findings).toHaveValue(/12\.5 mm/);
        await composer.getByTestId("composer-submit").click();
        await expect(findings).toHaveValue(/18\.2 mm/);
        expect(await findings.inputValue()).not.toContain("12.5");
        await openLedger(page);
        const updated = ledger.getByTestId(`ledger-row-${rowId}`);
        await expect(rows).toHaveCount(1);
        await expect(updated).toHaveCount(1);
        await expect(updated.getByTestId(`ledger-findings-link-${rowId}`)).toHaveText("Findings: linked");
        await expect(updated.getByTestId(`ledger-impression-link-${rowId}`)).toHaveText("Impression: linked");
        await updated.getByText("Generated Impression", { exact: true }).click();
        await expect(updated.getByTestId(`ledger-generated-impression-${rowId}`)).toContainText("18.2 mm");
        await page.screenshot({ path: info.outputPath("linked-update.png"), fullPage: true });

        const save = page.waitForResponse((r) => r.url().includes("/report-generator/save-draft") && r.request().method() === "POST");
        await page.getByTestId("sticky-save-draft").click();
        expect((await save).status()).toBe(200);
        const savedRows = wire.draft.structuredJson.careObservationLedger.patches;
        expect(savedRows.find((p: any) => p.id === rowId).observation.structuredInput.values.size).toBe("18.2");
        expect(JSON.parse(wire.draft.impression).join(" ")).toContain("18.2 mm");
        expect(JSON.parse(wire.draft.impression).join(" ")).not.toContain("12.5");
        const savedFindings = wire.draft.rawFindings;
        const reads = wire.reads;
        await page.evaluate(() => {
          for (const key of Object.keys(localStorage)) if (/backup|rescue/i.test(key)) localStorage.removeItem(key);
        });
        await page.reload();
        await expect.poll(() => wire.reads).toBeGreaterThan(reads);
        await expect(findings).toHaveValue(savedFindings);
        if ((await page.getByTestId("report-section-header-findings").getAttribute("aria-expanded")) === "true") {
          await page.getByTestId("report-section-header-findings").click();
        }
        await openLedger(page);
        await expect(rows).toHaveCount(1);
        await editObservation(page, rowId);
        await expect(site).toHaveValue("left frontal lobe");
        await expect(size).toHaveValue("18.2");
        await expect(enhancement).toHaveValue("");
        await size.fill("21.3");
        await composer.getByTestId("composer-submit").click();
        await expect(findings).toHaveValue(/21\.3 mm/);
        await page.getByTestId("sticky-undo-last-abnormal").click();
        await expect(findings).toHaveValue(savedFindings);
        await openLedger(page);
        await expect(rows).toHaveCount(1);
        await expect(updated.getByTestId(`ledger-impression-link-${rowId}`)).toHaveText("Impression: linked");
        await editObservation(page, rowId);
        await expect(size).toHaveValue("18.2");

        await findings.fill(savedFindings.replace("18.2 mm", "19 mm with irregular margins"));
        await expect(composer.getByTestId("composer-protected-edit")).toBeVisible();
        await expect(composer.getByTestId("composer-submit")).toBeDisabled();
        await openLedger(page);
        await expect(updated.getByTestId(`ledger-findings-link-${rowId}`)).toHaveText("Findings: missing/changed");
        await editObservation(page, rowId);
        await expect(composer.getByTestId("composer-protected-edit")).toBeVisible();
        await expect(composer.getByTestId("composer-submit")).toBeDisabled();
        expect(await findings.inputValue()).toContain("19 mm with irregular margins");
        await composer.getByTestId("composer-protected-edit").scrollIntoViewIfNeeded();
        await page.screenshot({ path: info.outputPath("manual-text-protected.png"), fullPage: true });
      } finally {
        await info.attach("synthetic-wire", { body: JSON.stringify({ blocked: wire.blocked, errors, requests: wire.requests, draft: wire.draft }, null, 2), contentType: "application/json" });
        await page.screenshot({ path: info.outputPath("final.png"), fullPage: true }).catch(() => {});
        expect(wire.blocked).toEqual([]);
        expect(errors).toEqual([]);
      }
    });
  });
}
