// Real composer UI with synthetic API/preview responses; never verifies the backend print renderer.
import {
  test as base,
  expect,
  type Page,
  type Locator,
  type TestInfo,
} from "@playwright/test";
import { writeFile } from "node:fs/promises";
import {
  installComposerLayoutFixture,
  initialTexts,
  STUDY_ID,
  type ComposerStudyContext,
} from "./composer-layout-fixture";

if (process.env.E2E_BASE_URL !== "http://127.0.0.1:5273")
  throw new Error(
    "Set E2E_BASE_URL=http://127.0.0.1:5273; never launch the default backend webServer",
  );
type Measurement = Record<string, unknown>;
type Wire = Awaited<ReturnType<typeof installComposerLayoutFixture>>;
type Rig = { wire: Wire; measurements: Measurement[] };
const test = base.extend<{ rig: Rig; studyContext: ComposerStudyContext }>({
  studyContext: ["chest", { option: true }],
  rig: async ({ page, context, baseURL, studyContext }, use, info) => {
    const wire = await installComposerLayoutFixture(
      context,
      baseURL!,
      studyContext,
    );
    const errors: string[] = [];
    const measurements: Measurement[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text());
    });
    try {
      await use({ wire, measurements });
    } finally {
      await snapshot(page, info, measurements, "final").catch(() => {});
      for (const [name, data] of Object.entries({
        measurements,
        requests: wire.requests,
        "console-errors": errors,
        "saved-draft": wire.draft,
      })) {
        const path = info.outputPath(`${name}.json`);
        await writeFile(path, JSON.stringify(data, null, 2));
        await info.attach(`${name}.json`, {
          path,
          contentType: "application/json",
        });
      }
      console.log(
        JSON.stringify({
          test: info.titlePath.slice(-2),
          blocked: wire.blocked,
          errors,
          saves: wire.saves.length,
          reads: wire.reads,
        }),
      );
      expect
        .soft(
          wire.blocked,
          "every request has an explicit synthetic fixture or local static allowlist entry",
        )
        .toEqual([]);
      expect.soft(errors, "unexpected browser errors").toEqual([]);
    }
  },
});
test.use({ channel: "chrome", serviceWorkers: "block" });

async function snapshot(
  page: Page,
  info: TestInfo,
  measurements: Measurement[],
  label: string,
) {
  const geometry = await page.evaluate(() => {
    const selectors =
      '[data-panel-id], [data-panel-group-direction], [data-panel-resize-handle-id], [data-testid^="report-section-"], [data-testid^="canonical-"], [data-testid="reporting-tools"], [data-testid="report-editor-tools"], [data-testid="mri-brain-canvas"], [data-testid="brain-measures-strip"], [data-testid="report-layout-preview"], [data-testid="live-preview-column"]';
    return [...document.querySelectorAll(selectors)].map((el) => {
      const r = el.getBoundingClientRect();
      let top = Math.max(0, r.top),
        bottom = Math.min(innerHeight, r.bottom);
      for (let p = el.parentElement; p; p = p.parentElement) {
        if (/auto|scroll|hidden|clip/.test(getComputedStyle(p).overflowY)) {
          const b = p.getBoundingClientRect();
          top = Math.max(top, b.top);
          bottom = Math.min(bottom, b.bottom);
        }
      }
      return {
        id:
          el.getAttribute("data-testid") ||
          el.getAttribute("data-panel-id") ||
          "splitter",
        x: r.x,
        y: r.y,
        width: r.width,
        height: r.height,
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
        clientWidth: el.clientWidth,
        scrollWidth: el.scrollWidth,
        visibleHeight: Math.max(0, bottom - top),
        focused: el === document.activeElement,
        expanded: el.getAttribute("aria-expanded"),
        direction: el.getAttribute("data-panel-group-direction"),
        stacked: el.getAttribute("data-stacked"),
        panelSize: el.getAttribute("data-panel-size"),
      };
    });
  });
  measurements.push({ label, viewport: page.viewportSize(), geometry });
  const path = info.outputPath(`${label}.png`);
  await page.screenshot({ path, fullPage: true });
  await info.attach(label, { path, contentType: "image/png" });
}
async function openSection(page: Page, section: string) {
  const header = page.getByTestId(`report-section-header-${section}`);
  await header.scrollIntoViewIfNeeded();
  await expect(header).toBeInViewport();
  await expect(header).toBeVisible();
  // Trial click proves it is reachable, not merely painted outside a clipped ancestor.
  await header.click({ trial: true });
  if ((await header.getAttribute("aria-expanded")) !== "true")
    await header.click();
  await expect(header).toHaveAttribute("aria-expanded", "true");
}
async function checkEditor(editor: Locator) {
  const visibleHeight = await editor.evaluate((el) => {
    const r = el.getBoundingClientRect();
    let top = Math.max(0, r.top),
      bottom = Math.min(innerHeight, r.bottom);
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (/auto|scroll|hidden|clip/.test(getComputedStyle(p).overflowY)) {
        const b = p.getBoundingClientRect();
        top = Math.max(top, b.top);
        bottom = Math.min(bottom, b.bottom);
      }
    }
    return Math.max(0, bottom - top);
  });
  expect
    .soft(visibleHeight, "typing area is visible before corrective scrolling")
    .toBeGreaterThan(90);
  await editor.scrollIntoViewIfNeeded();
  const box = await editor.boundingBox();
  expect
    .soft(
      box?.height,
      `${await editor.getAttribute("data-testid")}: not a 65px sliver`,
    )
    .toBeGreaterThan(90);
  expect.soft(box?.width, "editor keeps a usable width").toBeGreaterThan(300);
  await expect.soft(editor).toBeInViewport();
  const horizontalOverflow = await editor.evaluate((el) => {
    const r = el.getBoundingClientRect();
    let left = 0,
      right = innerWidth;
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (/auto|scroll|hidden|clip/.test(getComputedStyle(p).overflowX)) {
        const b = p.getBoundingClientRect();
        left = Math.max(left, b.left);
        right = Math.min(right, b.right);
      }
    }
    return Math.max(left - r.left, r.right - right, 0);
  });
  expect
    .soft(horizontalOverflow, "textarea is not clipped horizontally")
    .toBeLessThanOrEqual(1);
}
const normalize = (s: string) => s.replace(/\s+/g, " ").trim();
async function mount(page: Page, findings = initialTexts.findings) {
  await page.goto(`/radiology/report/${STUDY_ID}`);
  await expect(page.getByTestId("composer-identity-strip")).toContainText(
    "SYNTHETIC",
  );
  await expect(page.getByTestId("canonical-findings-editor")).toHaveValue(
    findings,
    { timeout: 60_000 },
  );
  await openSection(page, "findings");
  await page.getByTestId("canonical-findings-editor").click();
}
async function paneSizes(page: Page) {
  return page
    .locator(
      '[data-panel-id="workspace-report"], [data-panel-id="workspace-viewer"], [data-panel-id="workspace-editors"]',
    )
    .evaluateAll((els) =>
      els.map((el) => ({
        id: el.getAttribute("data-panel-id"),
        width: el.getBoundingClientRect().width,
      })),
    );
}
async function stableSizes(
  page: Page,
  expected: Awaited<ReturnType<typeof paneSizes>>,
) {
  const actual = await paneSizes(page);
  for (const e of expected)
    expect
      .soft(
        Math.abs((actual.find((a) => a.id === e.id)?.width ?? 0) - e.width),
        `${e.id} width changed on section focus`,
      )
      .toBeLessThan(3);
}
async function checkPreview(preview: Locator, texts: string[]) {
  await expect(preview).toBeVisible();
  const body = preview.contentFrame().locator("body");
  for (const text of texts) await expect(body).toContainText(text);
  const box = await preview.boundingBox();
  expect
    .soft(box?.height, "preview has a readable height")
    .toBeGreaterThan(150);
}

for (const viewport of [
  { width: 1920, height: 1080 },
  { width: 1366, height: 768 },
]) {
  test.describe(`${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });
    test("paced section journey, both previews, save and reload", async ({
      page,
      rig,
    }, info) => {
      test.setTimeout(120_000);
      const { wire, measurements } = rig;
      await mount(page);
      await snapshot(page, info, measurements, "initial");
      const typed: Record<string, string> = {};
      for (const section of [
        "findings",
        "impression",
        "recommendation",
      ] as const) {
        await openSection(page, section);
        const editor = page.getByTestId(`canonical-${section}-editor`);
        await editor.click();
        await editor.press("Control+End");
        await editor.pressSequentially(` Synthetic ${section} typed slowly.`, {
          delay: 45,
        });
        // The real editor intentionally places sentences on separate lines.
        await expect
          .poll(async () => normalize(await editor.inputValue()))
          .toBe(`${initialTexts[section]} Synthetic ${section} typed slowly.`);
        typed[section] = await editor.inputValue();
        await checkEditor(editor);
        await snapshot(page, info, measurements, `${section}-typed`);
      }
      await openSection(page, "report");
      const lower = page
        .getByTestId("report-section-report")
        .getByTestId("report-layout-preview");
      await checkPreview(lower, [
        "Synthetic findings typed slowly.",
        "Synthetic impression typed slowly.",
        "Synthetic recommendation typed slowly.",
      ]);
      if (viewport.width === 1920) {
        await page.getByTestId("live-preview-expand").click();
        await expect(page.getByTestId("live-preview-column")).toBeVisible();
        await checkPreview(
          page
            .getByTestId("live-preview-column")
            .getByTestId("report-layout-preview"),
          [
            "Synthetic findings typed slowly.",
            "Synthetic impression typed slowly.",
          ],
        );
        await expect(lower).toBeVisible();
      } else {
        await openSection(page, "findings");
        await page.getByTestId("live-preview-expand").click();
        await expect(
          page.getByTestId("report-section-header-report"),
        ).toHaveAttribute("aria-expanded", "true");
        await expect(page.getByTestId("live-preview-column")).toHaveCount(0);
        await checkPreview(lower, ["Synthetic recommendation typed slowly."]);
      }
      await snapshot(page, info, measurements, "previews");
      const save = page.waitForResponse(
        (r) =>
          r.url().includes("/report-generator/save-draft") &&
          r.request().method() === "POST",
      );
      await page.getByTestId("sticky-save-draft").click();
      expect((await save).status()).toBe(200);
      expect(wire.saves.length).toBeGreaterThan(0);
      expect(wire.draft.rawFindings).toBe(typed.findings);
      expect(JSON.parse(wire.draft.impression)).toEqual([typed.impression]);
      expect(wire.draft.recommendation).toBe(typed.recommendation);
      const readsBefore = wire.reads;
      // Remove local rescue copies: reload must hydrate the synthetic saved row, not a backup.
      await page.evaluate(() => {
        for (const key of Object.keys(localStorage))
          if (/backup|rescue/i.test(key)) localStorage.removeItem(key);
      });
      await page.reload();
      await expect.poll(() => wire.reads).toBeGreaterThan(readsBefore);
      for (const section of [
        "findings",
        "impression",
        "recommendation",
      ] as const) {
        await openSection(page, section);
        const editor = page.getByTestId(`canonical-${section}-editor`);
        await expect(editor).toHaveValue(typed[section]);
        await editor.click();
        await checkEditor(editor);
      }
      await snapshot(page, info, measurements, "reloaded");
    });

    test("Tools stay open and Balanced / dragged splitter survive section changes", async ({
      page,
      rig,
    }, info) => {
      test.setTimeout(120_000);
      await mount(page);
      await page.getByTestId("layout-preset-balanced").click();
      await expect(page.getByTestId("layout-preset-balanced")).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await page.getByTestId("toggle-right-panel").click();
      await expect(page.getByTestId("reporting-tools")).toBeVisible();
      // ResizeObserver folds and CSS transitions settle asynchronously (up to 600ms).
      await page.waitForTimeout(800);
      const balanced = await paneSizes(page);
      await snapshot(page, info, rig.measurements, "balanced-tools-open");
      for (const cycle of ["balanced", "splitter"] as const) {
        if (cycle === "splitter") {
          const report = page.locator('[data-panel-id="workspace-report"]');
          const separator = report.locator(
            "xpath=preceding-sibling::*[@data-panel-resize-handle-id][1]",
          );
          const box = (await separator.boundingBox())!;
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await page.mouse.down();
          await page.mouse.move(box.x - 100, box.y + box.height / 2, {
            steps: 12,
          });
          await page.mouse.up();
          await page.waitForTimeout(800);
          expect(
            Math.abs((await paneSizes(page))[1].width - balanced[1].width),
            "manual splitter moved",
          ).toBeGreaterThan(30);
        }
        const sizes = await paneSizes(page);
        for (let pass = 0; pass < 2; pass++) {
          for (const section of [
            "findings",
            "impression",
            "recommendation",
            "report",
          ] as const) {
            await openSection(page, section);
            if (section !== "report") {
              const editor = page.getByTestId(`canonical-${section}-editor`);
              await editor.click();
              await editor.press("Control+End");
              await editor.pressSequentially(` ${cycle} ${pass}.`, {
                delay: 45,
              });
              await checkEditor(editor);
              if (viewport.width === 1366 && section !== "findings")
                await snapshot(
                  page,
                  info,
                  rig.measurements,
                  `${cycle}-${pass}-laptop-tools-${section}`,
                );
            }
            await expect
              .soft(
                page.getByTestId("reporting-tools"),
                "typing and section focus must not close Tools",
              )
              .toBeVisible();
            await stableSizes(page, sizes);
            if (cycle === "balanced")
              await expect
                .soft(page.getByTestId("layout-preset-balanced"))
                .toHaveAttribute("aria-pressed", "true");
          }
        }
        await snapshot(
          page,
          info,
          rig.measurements,
          `${cycle}-after-repeated-sections`,
        );
      }
      for (const section of [
        "history",
        "technique",
        "findings",
        "impression",
        "recommendation",
        "report",
      ])
        await openSection(page, section);
      expect
        .soft(
          await page.evaluate(
            () => document.documentElement.scrollWidth - innerWidth,
          ),
          "no page-wide horizontal clipping",
        )
        .toBeLessThanOrEqual(1);
    });
  });
}

const wide = { width: 1920, height: 1080 };
const laptop = { width: 1366, height: 768 };
const toolsGroup = (page: Page) =>
  page
    .getByTestId("report-editor-tools")
    .locator(":scope > [data-panel-group]");
const toolsPanel = (page: Page) =>
  toolsGroup(page).locator(":scope > [data-panel-id]").last();

async function toolsDirection(
  page: Page,
  direction: "horizontal" | "vertical",
) {
  await expect(toolsGroup(page)).toHaveAttribute(
    "data-panel-group-direction",
    direction,
  );
  await expect(page.getByTestId("report-editor-tools")).toHaveAttribute(
    "data-stacked",
    String(direction === "vertical"),
  );
  // Panel transitions and ResizeObserver callbacks settle independently.
  await page.waitForTimeout(800);
}

async function dragHandle(page: Page, handle: Locator, dx: number, dy = 0) {
  await handle.scrollIntoViewIfNeeded();
  const box = (await handle.boundingBox())!;
  const x = box.x + box.width / 2,
    y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(800);
}

async function openMriTools(page: Page) {
  await page.getByRole("button", { name: "Tools", exact: true }).click();
  const tools = page.getByRole("complementary", {
    name: "Reporting Tools",
    exact: true,
  });
  await tools.getByRole("button", { name: "Structure", exact: true }).click();
  await expect(
    tools.getByRole("button", { name: "Structure", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(tools.getByTestId("mri-brain-canvas")).toBeVisible();
  const routine = tools.getByRole("button", {
    name: "Routine / Normal",
    exact: true,
  });
  await routine.scrollIntoViewIfNeeded();
  await expect(routine).toBeEnabled();
  await routine.click({ trial: true });
}

async function mountWideMriTools(page: Page, rig: Rig) {
  await mount(page, rig.wire.initialTexts.findings);
  await page.getByTestId("layout-preset-report").click();
  const report = page.locator('[data-panel-id="workspace-report"]');
  await dragHandle(
    page,
    report.locator(
      "xpath=preceding-sibling::*[@data-panel-resize-handle-id][1]",
    ),
    -350,
  );
  await openMriTools(page);
  await toolsDirection(page, "horizontal");
}

async function resizeTools(page: Page, direction: "horizontal" | "vertical") {
  await toolsDirection(page, direction);
  const before = (await toolsPanel(page).boundingBox())!;
  await dragHandle(
    page,
    toolsGroup(page).locator(":scope > [data-panel-resize-handle-id]"),
    direction === "horizontal" ? -100 : 0,
    direction === "vertical" ? -40 : 0,
  );
  const after = (await toolsPanel(page).boundingBox())!;
  expect(
    direction === "horizontal"
      ? after.width - before.width
      : after.height - before.height,
    "the actual Tools splitter changed its size",
  ).toBeGreaterThan(20);
  return after;
}

async function repeatTyping(
  page: Page,
  info: TestInfo,
  rig: Rig,
  label: string,
  typed: Record<string, string>,
  toolsOpen = true,
) {
  const sizes = await paneSizes(page);
  for (let pass = 0; pass < 2; pass++) {
    for (const section of [
      "findings",
      "impression",
      "recommendation",
    ] as const) {
      await openSection(page, section);
      const editor = page.getByTestId(`canonical-${section}-editor`);
      if (typed[section] !== undefined)
        await expect(editor).toHaveValue(typed[section]);
      const before = normalize(await editor.inputValue());
      await editor.click();
      await editor.press("Control+End");
      const suffix = ` Synthetic ${label} ${pass}.`;
      await editor.pressSequentially(suffix, { delay: 30 });
      await expect
        .poll(async () => normalize(await editor.inputValue()))
        .toBe(before + suffix);
      typed[section] = await editor.inputValue();
      await snapshot(
        page,
        info,
        rig.measurements,
        `${label}-${pass}-${section}`,
      );
      await checkEditor(editor);
      if (toolsOpen) {
        await expect(page.getByTestId("reporting-tools")).toBeVisible();
        await expect(
          page.getByTestId("reporting-tools-tab-structured"),
        ).toHaveAttribute("aria-pressed", "true");
      } else {
        await expect(page.getByTestId("reporting-tools")).toHaveCount(0);
        await expect(page.getByTestId("right-panel-expand")).toBeVisible();
      }
      await stableSizes(page, sizes);
    }
  }
}

test.describe("MRI Tools synthetic journeys", () => {
  test.use({
    studyContext: "mri-brain",
    viewport: wide,
    actionTimeout: 15_000,
  });

  test("laptop structured controls are reachable and repeated typing keeps Tools open", async ({
    page,
    rig,
  }, info) => {
    test.setTimeout(120_000);
    await page.setViewportSize(laptop);
    await mount(page, rig.wire.initialTexts.findings);
    expect(rig.wire.draft).toMatchObject({
      modality: "MR",
      studyName: "MRI Brain",
    });
    await openMriTools(page);
    await toolsDirection(page, "vertical");
    const canvas = page.getByTestId("mri-brain-canvas");
    await canvas
      .getByRole("button", { name: "Vascular / Stroke", exact: true })
      .click();
    const fazekas = canvas.getByRole("button", {
      name: "Apply Fazekas → ledger",
      exact: true,
    });
    await fazekas.scrollIntoViewIfNeeded();
    await expect(fazekas).toBeInViewport();
    await expect(fazekas).toBeEnabled();
    await fazekas.click({ trial: true });
    await canvas
      .getByRole("button", { name: "Vascular / Stroke", exact: true })
      .click();

    const measures = page.getByTestId("brain-measure-ich");
    for (const [axis, value] of [
      ["A", "2"],
      ["B", "3"],
      ["C", "4"],
    ]) {
      const input = measures.getByRole("spinbutton", {
        name: axis,
        exact: true,
      });
      await input.fill(value);
      await expect(input).toHaveValue(value);
      await expect(input).toBeInViewport();
    }
    await expect(page.getByTestId("brain-ich-volume")).toHaveText("12 cc");
    await snapshot(page, info, rig.measurements, "laptop-mri-measure-controls");
    await measures.getByRole("button", { name: "Apply", exact: true }).click();
    await openSection(page, "findings");
    await expect(page.getByTestId("canonical-findings-editor")).toHaveValue(
      /estimated ABC\/2 volume 12(?:\.0)? cc/,
    );
    await repeatTyping(page, info, rig, "laptop-structured", {});
  });

  test("manual Tools width survives wide to laptop to wide and stacked resizing", async ({
    page,
    rig,
  }, info) => {
    test.setTimeout(120_000);
    await mountWideMriTools(page, rig);
    await resizeTools(page, "horizontal");
    const horizontalShare = Number(
      await toolsPanel(page).getAttribute("data-panel-size"),
    );
    const outerHandle = page
      .locator('[data-panel-id="workspace-report"]')
      .locator("xpath=preceding-sibling::*[@data-panel-resize-handle-id][1]");
    await dragHandle(page, outerHandle, 40);
    await toolsDirection(page, "horizontal");
    expect(
      Math.abs(
        Number(await toolsPanel(page).getAttribute("data-panel-size")) -
          horizontalShare,
      ),
      "outer divider preserves the chosen Tools width share",
    ).toBeLessThan(0.2);
    const horizontal = (await toolsPanel(page).boundingBox())!;
    await snapshot(page, info, rig.measurements, "wide-tools-manually-resized");
    const typed: Record<string, string> = {};
    await repeatTyping(page, info, rig, "wide-resized", typed);

    await page.setViewportSize(laptop);
    await toolsDirection(page, "vertical");
    await expect(page.getByTestId("reporting-tools")).toBeVisible();
    await resizeTools(page, "vertical");
    const stackedShare = Number(
      await toolsPanel(page).getAttribute("data-panel-size"),
    );
    await page
      .getByRole("button", { name: "Close Reporting Tools", exact: true })
      .click();
    await openMriTools(page);
    await toolsDirection(page, "vertical");
    expect(
      Math.abs(
        Number(await toolsPanel(page).getAttribute("data-panel-size")) -
          stackedShare,
      ),
      "closing and reopening preserves the chosen Tools height",
    ).toBeLessThan(0.2);
    await repeatTyping(page, info, rig, "laptop-resized", typed);

    await page.setViewportSize(wide);
    await toolsDirection(page, "horizontal");
    await snapshot(page, info, rig.measurements, "wide-tools-restored");
    expect
      .soft(
        Math.abs(
          (await toolsPanel(page).boundingBox())!.width - horizontal.width,
        ),
        "stacked height must not overwrite the manually chosen horizontal Tools width",
      )
      .toBeLessThan(3);
    await repeatTyping(page, info, rig, "wide-restored", typed);
  });

  test("collapsed Tools stay collapsed across both direction transitions and typing", async ({
    page,
    rig,
  }, info) => {
    test.setTimeout(120_000);
    await mountWideMriTools(page, rig);
    await page
      .getByRole("button", { name: "Close Reporting Tools", exact: true })
      .click();
    await expect(page.getByTestId("right-panel-expand")).toBeVisible();
    const typed: Record<string, string> = {};
    for (const [label, viewport, direction] of [
      ["collapsed-laptop", laptop, "vertical"],
      ["collapsed-wide", wide, "horizontal"],
    ] as const) {
      await page.setViewportSize(viewport);
      await toolsDirection(page, direction);
      await repeatTyping(page, info, rig, label, typed, false);
    }
    await openMriTools(page);
    await page.setViewportSize(laptop);
    await toolsDirection(page, "vertical");
    await page
      .getByRole("button", { name: "Close Reporting Tools", exact: true })
      .click();
    await page.setViewportSize(wide);
    await toolsDirection(page, "horizontal");
    await expect(page.getByTestId("reporting-tools")).toHaveCount(0);
    await expect(page.getByTestId("right-panel-expand")).toBeVisible();
    await openMriTools(page);
    await repeatTyping(
      page,
      info,
      rig,
      "reopened-after-stacked-collapse",
      typed,
    );
  });

  test("side preview opens by stacking horizontal Tools and typing preserves both", async ({
    page,
    rig,
  }, info) => {
    test.setTimeout(120_000);
    await mountWideMriTools(page, rig);
    const horizontal = await resizeTools(page, "horizontal");
    const typed: Record<string, string> = {};
    await repeatTyping(page, info, rig, "before-preview", typed);
    await page.getByTestId("live-preview-expand").click();
    const preview = page.getByTestId("live-preview-column");
    await expect(preview).toBeVisible();
    await toolsDirection(page, "vertical");
    await snapshot(page, info, rig.measurements, "preview-stacked-tools");
    await checkPreview(preview.getByTestId("report-layout-preview"), [
      "Synthetic before-preview 1.",
    ]);
    await repeatTyping(page, info, rig, "preview-stacked", typed);
    await expect(preview).toBeVisible();
    await checkPreview(preview.getByTestId("report-layout-preview"), [
      "Synthetic preview-stacked 1.",
    ]);
    await page.getByTestId("live-preview-collapse").click();
    await expect(preview).toHaveCount(0);
    await toolsDirection(page, "horizontal");
    expect
      .soft(
        Math.abs(
          (await toolsPanel(page).boundingBox())!.width - horizontal.width,
        ),
        "closing preview restores horizontal Tools width",
      )
      .toBeLessThan(3);
    await repeatTyping(page, info, rig, "preview-closed", typed);
  });
});
