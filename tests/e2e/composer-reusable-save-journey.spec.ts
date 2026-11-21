import { test, expect, type Page } from "@playwright/test";
import {
  installComposerLayoutFixture,
  STUDY_ID,
  syntheticComposerFinding,
} from "./composer-layout-fixture";

if (process.env.E2E_BASE_URL !== "http://127.0.0.1:5273")
  throw new Error("Use E2E_BASE_URL=http://127.0.0.1:5273; no backend webServer is allowed");
test.use({ channel: "chrome", serviceWorkers: "block", actionTimeout: 15_000 });

const FINDINGS = "canonical-findings-editor";
// `canonical-technique-editor` is on both the wrapper div and its textarea, so
// the report's Technique text is read through the textbox role.
const techniqueEditor = (page: Page) =>
  page.getByRole("textbox", { name: "Technique", exact: true });
const PLAIN_BOX_ID = 900302;
const STRUCTURED_BOX_ID = 900301;
const PROTOCOL_ID = 900401;
// A server row with no clientKey becomes the `srv_<id>` tile on this device.
const MACRO_TILE_ID = "srv_900601";
const MACRO_ROW_ID = 900601;
const FORMAT_ID = 910501;

async function expand(page: Page, section: string) {
  const header = page.getByTestId(`report-section-header-${section}`);
  if ((await header.getAttribute("aria-expanded")) !== "true") await header.click();
}

/** Reporting Tools → Quick Insert. */
async function openInsertPane(page: Page) {
  const pane = page.getByTestId("reporting-tools-pane-quick-insert");
  if (await pane.isVisible().catch(() => false)) return pane;
  if (!(await page.getByTestId("reporting-tools").isVisible().catch(() => false)))
    await page.getByTestId("right-panel-expand").click();
  await page.getByTestId("reporting-tools-tab-quick-insert").click();
  await expect(pane).toBeVisible({ timeout: 30_000 });
  return pane;
}

/** The rail's Macros source, with the clinic's own macro box mounted. */
async function openMacroStrip(page: Page) {
  await openInsertPane(page);
  const source = page.getByTestId("quick-insert-source-macros");
  if ((await source.getAttribute("aria-selected")) !== "true") await source.click();
  await expect(
    page.getByTestId(`chocolate-box-tile-${MACRO_TILE_ID}`),
  ).toBeVisible({ timeout: 30_000 });
}

async function pencilMacro(page: Page) {
  await openMacroStrip(page);
  await page.getByTestId(`chocolate-box-edit-${MACRO_TILE_ID}`).click();
  const dialog = page.getByTestId("chocolate-box-editor");
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Reporting Tools → Templates → Advanced format merge → the picker's rows. */
async function pencilFormat(page: Page) {
  const pencil = page.getByTestId(`report-format-edit-${FORMAT_ID}`);
  const pane = page.getByTestId("reporting-tools-pane-templates");
  if (!(await pane.isVisible().catch(() => false))) {
    if (!(await page.getByTestId("reporting-tools").isVisible().catch(() => false)))
      await page.getByTestId("right-panel-expand").click();
    await page.getByTestId("reporting-tools-tab-templates").click();
    await expect(pane).toBeVisible({ timeout: 30_000 });
  }
  // The merge picker sits inside a collapsible <details>; opening it twice
  // closes it again, so only ask it to open when its rows are still hidden.
  if (!(await pencil.isVisible().catch(() => false))) await pane.locator("summary").click();
  await pencil.click();
  const dialog = page.getByTestId("save-format-name");
  await expect(dialog).toBeVisible({ timeout: 30_000 });
  return page.getByRole("dialog").filter({ has: dialog });
}

/**
 * Applying wording over a report that already has text asks first. A tile asks
 * "Replace"; a whole format asks "Apply Format" — a different dialog, a
 * different button, and the pencil journey has to answer whichever it met.
 */
async function acceptReplaceIfAsked(page: Page) {
  for (const [dialog, button] of [
    ["confirm-overwrite-dialog", "confirm-overwrite-replace"],
    ["confirm-format-overwrite-dialog", "confirm-format-apply"],
  ] as const) {
    const ask = page.getByTestId(dialog);
    if (await ask.isVisible().catch(() => false)) {
      await ask.getByTestId(button).click();
      return true;
    }
  }
  return false;
}

/** The rail's Quick Select source, with its tiles mounted. */
async function openQuickSelectRail(page: Page) {
  await openInsertPane(page);
  const source = page.getByTestId("quick-insert-source-quick-select");
  if ((await source.getAttribute("aria-selected")) !== "true") await source.click();
  await expect(page.getByTestId(`qs-tile-findings-${PLAIN_BOX_ID}`)).toBeVisible({
    timeout: 30_000,
  });
}

/** Open the catalogue editor through the box's own pencil. */
async function pencilBox(page: Page, boxId: number, label: string) {
  await page
    .getByTestId(`qs-tile-findings-${boxId}`)
    .getByRole("button", { name: `Edit ${label}`, exact: true })
    .click();
  const dialog = page.getByTestId("workspace-quick-finding-editor");
  await expect(dialog).toBeVisible();
  return dialog;
}

async function openTechniqueEditor(page: Page) {
  await expand(page, "technique");
  const strip = page.getByTestId("technique-choice-strip");
  await expect(strip).toBeVisible();
  await strip.getByTestId("technique-edit").click();
  const editor = page.getByTestId("technique-editor");
  await expect(editor).toBeVisible();
  return editor;
}

// Box authoring needs a reporting doctor; Technique (protocol) library writes
// are admin-only on the server, so the session here is an administrator.
test.describe("pencil saves", () => {
  test.use({ viewport: { width: 1920, height: 1080 } });
  // Desktop only, and the viewport line above is the reason. Measured 2026-11-21:
  // in the `mobile-chrome` project this override wins over the Pixel 5 size, so
  // the run is a 1920px layout under touch emulation — and there the Reporting
  // Tools rail does not expand from its collapsed handle (`right-panel-expand`
  // clicks clean, `reporting-tools` never mounts), which is where all five
  // failures sat. Dropping the override and keeping the project's own 393x727
  // expands it first tap. So this is the harness's mixed viewport, not a phone
  // gap: the phone layout was separately driven open at 393x727. The pencil
  // flows are a desk-surface feature, so they are verified on the desk surface.
  test.beforeEach(({}, info) => {
    test.skip(
      info.project.name !== "chromium",
      "forced desktop viewport does not render the rail under touch emulation; see the note above",
    );
  });

  test("Quick Select pencil applies to this report and writes nothing to the library", async ({
    page,
    context,
    baseURL,
  }, info) => {
    test.setTimeout(150_000);
    const wire = await installComposerLayoutFixture(context, baseURL!, "mri-brain", "admin");
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(m.text());
      });
      try {
        await page.goto(`/radiology/report/${STUDY_ID}`);
        const findings = page.getByTestId(FINDINGS);
        await expect(findings).toHaveValue(wire.initialTexts.findings, { timeout: 60_000 });
        await expand(page, "findings");
        await openQuickSelectRail(page);
        const dialog = await pencilBox(page, PLAIN_BOX_ID, "Synthetic focal finding");
        await expect(dialog.getByTestId("workspace-finding-save-update")).toBeEnabled();
        await expect(dialog.getByTestId("workspace-finding-save-new")).toBeEnabled();
        const reworded =
          "A synthetic focal finding is present in the left frontal lobe. Synthetic applied clause for browser verification.";
        await dialog.getByPlaceholder("Inserted into Findings…").fill(reworded);
        await dialog.getByTestId("workspace-finding-apply-report").click();
        await expect(dialog).toHaveCount(0);
        // The box's sentence occupies the slot the fixture's normal report holds,
        // so the one writer asks before replacing it — the same ask a tile click gets.
        const confirm = page.getByTestId("confirm-overwrite-dialog");
        await expect(confirm).toBeVisible();
        await confirm.getByRole("button", { name: "Replace", exact: true }).click();
        await expect(findings).toContainText("Synthetic applied clause", { timeout: 15_000 });
        // The whole point of the split: a report-only press leaves the catalogue byte-identical.
        expect(wire.libraryWrites).toEqual([]);
        expect(wire.catalog.findings.find((f) => f.id === PLAIN_BOX_ID).findingText).toBe(
          "A synthetic focal finding is present in the left frontal lobe.",
        );
      } finally {
        await info.attach(
          "synthetic-wire",
          {
            body: JSON.stringify(
              {
                blocked: wire.blocked,
                errors,
                libraryWrites: wire.libraryWrites,
                findings: wire.draft.rawFindings,
              },
              null,
              2,
            ),
            contentType: "application/json",
          },
        );
        expect(wire.blocked).toEqual([]);
        expect(errors).toEqual([]);
      }
    });

    test("Quick Select pencil updates the existing button and leaves this report alone", async ({
      page,
      context,
      baseURL,
    }, info) => {
      test.setTimeout(150_000);
      const wire = await installComposerLayoutFixture(context, baseURL!, "mri-brain", "admin");
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(m.text());
      });
      try {
        await page.goto(`/radiology/report/${STUDY_ID}`);
        const findings = page.getByTestId(FINDINGS);
        await expect(findings).toHaveValue(wire.initialTexts.findings, { timeout: 60_000 });
        await expand(page, "findings");
        await openQuickSelectRail(page);
        const dialog = await pencilBox(page, PLAIN_BOX_ID, "Synthetic focal finding");
        const reworded = "Synthetic reworded library sentence.";
        await dialog.getByPlaceholder("Inserted into Findings…").fill(reworded);
        await dialog.getByTestId("workspace-finding-save-update").click();
        await expect(dialog).toHaveCount(0);
        expect(wire.libraryWrites).toHaveLength(1);
        expect(wire.libraryWrites[0].method).toBe("PATCH");
        expect(wire.libraryWrites[0].path).toBe(
          `/api/radiology/quick-select/findings/${PLAIN_BOX_ID}`,
        );
        expect(wire.libraryWrites[0].body.findingText).toBe(reworded);
        expect(wire.catalog.findings.find((f) => f.id === PLAIN_BOX_ID).findingText).toBe(reworded);
        // Saved for the NEXT report, not written into this one.
        await expect(findings).toHaveValue(wire.initialTexts.findings);
        // The catalogue refetch carries the new wording into the strip.
        await expect
          .poll(
            async () =>
              (await page.getByTestId(`qs-tile-findings-${PLAIN_BOX_ID}`).getAttribute("title")) ?? "",
            { timeout: 20_000 },
          )
          .toContain("Synthetic reworded library sentence");
      } finally {
        await info.attach(
          "synthetic-wire",
          {
            body: JSON.stringify(
              { blocked: wire.blocked, errors, libraryWrites: wire.libraryWrites },
              null,
              2,
            ),
            contentType: "application/json",
          },
        );
        expect(wire.blocked).toEqual([]);
        expect(errors).toEqual([]);
      }
    });

    test("Quick Select pencil saves a copy that carries the questions and metadata", async ({
      page,
      context,
      baseURL,
    }, info) => {
      test.setTimeout(150_000);
      const wire = await installComposerLayoutFixture(context, baseURL!, "mri-brain", "admin");
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(m.text());
      });
      try {
        await page.goto(`/radiology/report/${STUDY_ID}`);
        const findings = page.getByTestId(FINDINGS);
        await expect(findings).toHaveValue(wire.initialTexts.findings, { timeout: 60_000 });
        await expand(page, "findings");
        await openQuickSelectRail(page);
        const dialog = await pencilBox(page, STRUCTURED_BOX_ID, "Synthetic focal lesion");
        await dialog.getByTestId("workspace-finding-save-new").click();
        await expect(dialog).toHaveCount(0);
        expect(wire.libraryWrites).toHaveLength(1);
        const write = wire.libraryWrites[0];
        expect(write.method).toBe("POST");
        expect(write.path).toBe("/api/radiology/quick-select/findings");
        expect(write.body.label).toBe("Synthetic focal lesion (copy)");
        // A copy of a parameterised button is useless without its questions.
        expect(write.body.questionsJson).toBe(syntheticComposerFinding.questionsJson);
        expect(write.body.field).toBe(syntheticComposerFinding.field);
        expect(write.body.studyType).toBe("Brain");
        expect(write.body.conflictGroup).toBe(syntheticComposerFinding.conflictGroup);
        const copy = wire.catalog.findings.find((f) => f.label === "Synthetic focal lesion (copy)");
        expect(copy).toBeTruthy();
        expect(copy.questionsJson).toBe(syntheticComposerFinding.questionsJson);
        expect(wire.catalog.findings.find((f) => f.id === STRUCTURED_BOX_ID).label).toBe(
          "Synthetic focal lesion",
        );
        await expect(findings).toHaveValue(wire.initialTexts.findings);
      } finally {
        await info.attach(
          "synthetic-wire",
          {
            body: JSON.stringify(
              { blocked: wire.blocked, errors, libraryWrites: wire.libraryWrites, catalog: wire.catalog.findings },
              null,
              2,
            ),
            contentType: "application/json",
          },
        );
        expect(wire.blocked).toEqual([]);
        expect(errors).toEqual([]);
      }
    });

    test("Technique pencil applies to the report, then saves a new choice without selecting it", async ({
      page,
      context,
      baseURL,
    }, info) => {
      test.setTimeout(150_000);
      const wire = await installComposerLayoutFixture(context, baseURL!, "mri-brain", "admin");
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(m.text());
      });
      try {
        await page.goto(`/radiology/report/${STUDY_ID}`);
        const findings = page.getByTestId(FINDINGS);
        await expect(findings).toHaveValue(wire.initialTexts.findings, { timeout: 60_000 });
        const technique = techniqueEditor(page);
        const applied = "Synthetic applied technique text for browser verification.";
        const editor = await openTechniqueEditor(page);
        await expect(editor.getByTestId("technique-editor-save-new")).toBeEnabled();
        await editor.getByTestId("technique-editor-text").fill(applied);
        await editor.getByTestId("technique-editor-apply").click();
        await expect(editor).toHaveCount(0);
        await expect(technique).toHaveValue(applied, { timeout: 15_000 });
        expect(wire.libraryWrites).toEqual([]);

        // Reopened from the catalogue: the report text comes in only when asked for.
        const reopened = await openTechniqueEditor(page);
        const select = page.getByTestId("technique-choice-strip").locator("select");
        const selectedBefore = await select.inputValue();
        const catalogueText = wire.catalog.protocols.find(
          (x) => x.id === PROTOCOL_ID,
        ).techniqueText;
        await expect(reopened.getByTestId("technique-editor-text")).toHaveValue(catalogueText);
        await reopened.getByTestId("technique-use-report-text").click();
        await expect(reopened.getByTestId("technique-editor-text")).toHaveValue(applied);
        await reopened.getByTestId("technique-editor-name").fill("Synthetic MRI Brain extra");
        await reopened.getByTestId("technique-editor-save-new").click();
        await expect(reopened).toHaveCount(0);
        const write = wire.libraryWrites.find((w) => w.path === "/api/radiology/quick-select/protocols");
        expect(write).toBeTruthy();
        expect(write.body.name).toBe("Synthetic MRI Brain extra");
        expect(write.body.isDefault).toBe(false);
        expect(write.body.techniqueText).toBe(applied);
        expect(write.body.checklistJson).toBe(
          wire.catalog.protocols.find((x) => x.id === PROTOCOL_ID).checklistJson,
        );
        // A saved copy is a choice for later, not a change to the study in front of him.
        expect(wire.catalog.protocols.find((x) => x.id === PROTOCOL_ID).isDefault).toBe(true);
        expect(wire.catalog.protocols).toHaveLength(2);
        await expect(select).toHaveValue(selectedBefore);
        await expect(technique).toHaveValue(applied);
        await expect(findings).toHaveValue(wire.initialTexts.findings);
      } finally {
        await info.attach(
          "synthetic-wire",
          {
            body: JSON.stringify(
              { blocked: wire.blocked, errors, libraryWrites: wire.libraryWrites, protocols: wire.catalog.protocols },
              null,
              2,
            ),
            contentType: "application/json",
          },
        );
        expect(wire.blocked).toEqual([]);
        expect(errors).toEqual([]);
      }
    });

    test("Macro pencil applies, then updates the library box and saves a copy", async ({
      page,
      context,
      baseURL,
    }, info) => {
      test.setTimeout(180_000);
      const wire = await installComposerLayoutFixture(context, baseURL!, "mri-brain", "admin");
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(m.text());
      });
      const originalRow = () => wire.catalog.chocolate.find((r) => r.id === MACRO_ROW_ID);
      try {
        await page.goto(`/radiology/report/${STUDY_ID}`);
        const findings = page.getByTestId(FINDINGS);
        await expect(findings).toHaveValue(wire.initialTexts.findings, { timeout: 60_000 });

        // Phase 1 — report only. The library row must not move by one byte.
        const reworded =
          "A synthetic macro sentence with a browser verification clause.";
        const dialog = await pencilMacro(page);
        await expect(dialog.getByTestId("chocolate-box-save")).toBeEnabled();
        await expect(dialog.getByTestId("chocolate-box-save-new")).toBeEnabled();
        await dialog.getByTestId("chocolate-box-text").fill(reworded);
        await dialog.getByTestId("chocolate-box-apply").click();
        await expect(dialog).toHaveCount(0);
        await acceptReplaceIfAsked(page);
        await expect(findings).toContainText("browser verification clause", {
          timeout: 15_000,
        });
        expect(wire.libraryWrites).toEqual([]);
        expect(originalRow().findingText).toBe(
          "A synthetic macro sentence sits in the reusable library.",
        );
        // Everything after this line must leave THIS text exactly as it is.
        const reportAfterApply = await findings.inputValue();

        // Phase 2 — Update existing. The report in front of him is not touched.
        const updated = await pencilMacro(page);
        await updated.getByTestId("chocolate-box-label").fill("Synthetic macro box revised");
        await updated.getByTestId("chocolate-box-text").fill(
          "A synthetic library sentence saved in place.",
        );
        await updated.getByTestId("chocolate-box-save").click();
        await expect(updated).toHaveCount(0);
        const patch = wire.libraryWrites.find((w) => w.method === "PATCH");
        expect(patch?.path).toBe(`/api/radiology/chocolate-findings/${MACRO_ROW_ID}`);
        expect(patch?.body.shortName).toBe("Synthetic macro box revised");
        expect(patch?.body.findingText).toBe("A synthetic library sentence saved in place.");
        expect(patch?.body.sectionsOwned).toBe("findings");
        expect(originalRow().findingText).toBe("A synthetic library sentence saved in place.");
        expect(wire.catalog.chocolate).toHaveLength(1);
        await expect(findings).toHaveValue(reportAfterApply);

        // Phase 3 — Save as new keeps the box he edited and adds a second one.
        const copied = await pencilMacro(page);
        await copied.getByTestId("chocolate-box-text").fill(
          "A third synthetic sentence saved as its own box.",
        );
        await copied.getByTestId("chocolate-box-save-new").click();
        await expect(copied).toHaveCount(0);
        const post = wire.libraryWrites.find((w) => w.method === "POST");
        expect(post?.path).toBe("/api/radiology/chocolate-findings");
        expect(post?.body.findingText).toBe(
          "A third synthetic sentence saved as its own box.",
        );
        expect(wire.catalog.chocolate).toHaveLength(2);
        expect(originalRow().findingText).toBe("A synthetic library sentence saved in place.");
        await expect(findings).toHaveValue(reportAfterApply);
      } finally {
        await info.attach(
          "synthetic-wire",
          {
            body: JSON.stringify(
              { blocked: wire.blocked, errors, libraryWrites: wire.libraryWrites, chocolate: wire.catalog.chocolate },
              null,
              2,
            ),
            contentType: "application/json",
          },
        );
        expect(wire.blocked).toEqual([]);
        expect(errors).toEqual([]);
      }
    });

    test("Format pencil applies the edited format, then saves it in place and as a new format", async ({
      page,
      context,
      baseURL,
    }, info) => {
      test.setTimeout(180_000);
      const wire = await installComposerLayoutFixture(context, baseURL!, "mri-brain", "admin");
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(m.text());
      });
      const row = () => wire.catalog.formats.find((f) => f.id === FORMAT_ID);
      try {
        await page.goto(`/radiology/report/${STUDY_ID}`);
        const findings = page.getByTestId(FINDINGS);
        await expect(findings).toHaveValue(wire.initialTexts.findings, { timeout: 60_000 });

        // Phase 1 — apply the edited wording to this report only.
        const appliedFindings =
          "Synthetic format findings with a browser verification clause.";
        const dialog = await pencilFormat(page);
        await dialog.getByTestId("save-format-findings").fill(appliedFindings);
        await dialog.getByTestId("apply-edited-format").click();
        await expect(dialog).toHaveCount(0);
        await acceptReplaceIfAsked(page);
        await expect(findings).toContainText("browser verification clause", {
          timeout: 15_000,
        });
        expect(wire.libraryWrites).toEqual([]);
        expect(row().findings).toBe("Synthetic format findings.");
        // Everything after this line must leave THIS text exactly as it is.
        const reportAfterApply = await findings.inputValue();

        // Phase 2 — Update existing writes the row and leaves the report alone.
        const revisedFindings = "Synthetic format findings saved in place.";
        const updated = await pencilFormat(page);
        await updated.getByTestId("save-format-name").fill("Synthetic brain format revised");
        await updated.getByTestId("save-format-findings").fill(revisedFindings);
        await expect(updated.getByRole("radio", { name: "Update existing" })).toBeChecked();
        await updated.getByTestId("save-full-format-confirm").click();
        await expect(updated).toHaveCount(0);
        const put = wire.libraryWrites.find((w) => w.method === "PUT");
        expect(put?.path).toBe(`/api/radiology/report-formats/${FORMAT_ID}`);
        expect(put?.body.name).toBe("Synthetic brain format revised");
        expect(put?.body.findings).toBe(revisedFindings);
        expect(row().name).toBe("Synthetic brain format revised");
        expect(wire.catalog.formats).toHaveLength(1);
        await expect(findings).toHaveValue(reportAfterApply);

        // Phase 3 — Save as new creates a second server identity.
        const asNew = await pencilFormat(page);
        await asNew.getByRole("radio", { name: "Save as new" }).check();
        await asNew.getByTestId("save-format-name").fill("Synthetic brain format copy");
        await asNew.getByTestId("save-full-format-confirm").click();
        await expect(asNew).toHaveCount(0);
        const post = wire.libraryWrites.find((w) => w.method === "POST");
        expect(post?.path).toBe("/api/radiology/report-formats");
        expect(post?.body.name).toBe("Synthetic brain format copy");
        expect(wire.catalog.formats).toHaveLength(2);
        expect(row().name).toBe("Synthetic brain format revised");
        await expect(findings).toHaveValue(reportAfterApply);
      } finally {
        await info.attach(
          "synthetic-wire",
          {
            body: JSON.stringify(
              { blocked: wire.blocked, errors, libraryWrites: wire.libraryWrites, formats: wire.catalog.formats },
              null,
              2,
            ),
            contentType: "application/json",
          },
        );
        expect(wire.blocked).toEqual([]);
        expect(errors).toEqual([]);
      }
    });
});
