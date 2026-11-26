/**
 * The protocol authoring box, measured in a real browser.
 *
 * The defect was geometric: a protocol's normal paragraph — the text a whole
 * study's "+ normals" inserts — was authored in a 52 px window, so eleven lines
 * of a brain baseline scrolled inside two visible rows and the sub-title
 * convention the report already honours was invisible. Only a browser can tell
 * that from "the field is there", so this journey measures the rendered box
 * rather than the JSX.
 *
 * Synthetic wire only (never a backend), same rig as the composer layout
 * journeys: http://127.0.0.1:5273.
 */
import {
  test as base,
  expect,
  type Locator,
  type Page,
} from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { installComposerLayoutFixture } from "./composer-layout-fixture";

if (process.env.E2E_BASE_URL !== "http://127.0.0.1:5273")
  throw new Error("Set E2E_BASE_URL=http://127.0.0.1:5273; no shared dev server");

const SHOTS = resolve(process.cwd(), "tmp", "protocol-authoring");
const BRAIN_BASELINE = [
  "The cerebral hemispheres, basal ganglia, thalami, hypothalami, internal and external capsules are normal in signal intensity and morphology.",
  "No acute haemorrhage, restricted diffusion or enhancing mass lesion is seen.",
  "Grey-white matter differentiation is maintained.",
  "The ventricles, cisterns, sulci and fissures are normal in size, shape and position.",
  "No midline shift.",
  "The pituitary gland and optic chiasm are unremarkable.",
  "The posterior fossa, cerebellar hemispheres and brainstem are normal.",
  "The internal auditory canals and cerebellopontine angles are normal.",
  "The visualised orbits are unremarkable.",
  "No extra-axial collection.",
  "The demonstrated mastoid air cells and paranasal sinuses are clear.",
  "Normal aged pattern of myelination.",
].join("\n");

type Box = { clientHeight: number; scrollHeight: number; styleHeight: string };
type Wire = Awaited<ReturnType<typeof installComposerLayoutFixture>>;

async function measure(page: Page, testId: string): Promise<Box> {
  return page.locator(`[data-testid="${testId}"]`).evaluate((el: HTMLTextAreaElement) => ({
    clientHeight: el.clientHeight,
    scrollHeight: el.scrollHeight,
    styleHeight: el.style.height,
  }));
}

const test = base.extend<{ ui: { page: Page; normal: Locator; section: Locator; wire: Wire } }>({
  ui: async ({ page, context }, use) => {
    const wire = await installComposerLayoutFixture(context, "http://127.0.0.1:5273", "mri-brain", "admin");
    // The fixture answers the composer's URLs and aborts anything else, including
    // an app document URL. Registered after it, this rule wins for the settings
    // route only, so Vite serves the SPA and every API call still stays synthetic.
    await context.route(/\/settings\//, (route) => route.continue());
    await mkdir(SHOTS, { recursive: true });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("console", (m) => { if (m.type() === "error") errors.push(`console: ${m.text()}`); });
    await page.goto("/settings/radiology?tab=quick-select");
    await page.getByRole("button", { name: "New protocol" }).first().click();
    const normal = page.locator('[data-testid="protocol-box-normalText"]');
    await expect(normal).toBeVisible();
    // The section, not the viewport: a full-page shot of a 1,400 px box is a
    // thumbnail, and the claim being proved is about this box's pixels.
    await use({ page, normal, section: normal.locator("xpath=.."), wire });
    // A React throw inside the grown box would only surface here.
    expect(errors.filter((e) => !/Failed to load resource|net::ERR/.test(e)), errors.join("\n")).toEqual([]);
  },
});

test("an empty protocol box already shows a paragraph, not a slit", async ({ ui, page }) => {
  const box = await measure(page, "protocol-box-normalText");
  // Old value: min-h-[52px] rendered ~52 px, two visible lines.
  expect(box.clientHeight, "normal paragraph default height").toBeGreaterThanOrEqual(380);
  await page.screenshot({ path: resolve(SHOTS, "01-empty-card.png"), fullPage: true });
});

test("a complete study finding is visible without touching a control", async ({ ui, page }) => {
  await ui.normal.fill(BRAIN_BASELINE);
  const box = await measure(page, "protocol-box-normalText");
  const viewport = await page.evaluate(() => window.innerHeight);
  // The old box was a fixed 52 px slit for any length of text.
  expect(box.clientHeight, "grown past the old slit").toBeGreaterThan(380);
  expect(box.styleHeight, "an inline measured height, not a stylesheet class")
    .toBe(`${box.clientHeight + 2}px`);
  expect(box.clientHeight, "collapsed box stays on screen")
    .toBeLessThanOrEqual(Math.max(400, viewport - 160) + 1);
  expect(box.scrollHeight - box.clientHeight, "the whole baseline is on screen")
    .toBeLessThanOrEqual(1);
  await ui.section.screenshot({ path: resolve(SHOTS, "02-grown-collapsed.png") });
});

test("Expand opens a long protocol, Collapse bounds it again", async ({ ui, page }) => {
  await ui.normal.fill(Array.from({ length: 60 }, (_, i) => `Line ${i + 1} of a long multi-region protocol.`).join("\n"));
  const capped = await measure(page, "protocol-box-normalText");
  expect(capped.scrollHeight, "content overflows the collapsed cap").toBeGreaterThan(capped.clientHeight);
  expect(capped.clientHeight, "and the box itself stays bounded").toBeLessThanOrEqual(561);
  await ui.section.screenshot({ path: resolve(SHOTS, "03-capped.png") });

  await page.getByTestId("expand-normalText").click();
  const wide = await measure(page, "protocol-box-normalText");
  expect(wide.clientHeight, "expanded past the cap").toBeGreaterThan(capped.clientHeight);
  expect(wide.scrollHeight - wide.clientHeight, "every line visible at once").toBeLessThanOrEqual(1);
  await ui.section.screenshot({ path: resolve(SHOTS, "04-expanded-full-protocol.png") });

  await page.getByTestId("expand-normalText").click();
  const back = await measure(page, "protocol-box-normalText");
  expect(back.clientHeight, "Collapse re-bounds it").toBeLessThanOrEqual(561);
});

test("the sub-title button writes the convention the report prints", async ({ ui, page }) => {
  await ui.normal.fill("Normal grey-white differentiation.");
  await ui.normal.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(6, 6));
  await page.getByTestId("insert-subtitle-normalText").click();
  const value = await ui.normal.inputValue();
  expect(value).toContain("\nSub-title:\n");
  // Nothing typed is lost by pressing the button mid-sentence.
  expect(value.replace(/\n/g, "").replace("Sub-title:", "")).toBe("Normal grey-white differentiation.");
  const preview = page.getByTestId("protocol-normal-preview");
  await expect(preview).toBeVisible();
  const heading = await preview.locator("u").first().textContent();
  expect(heading, "the preview shows the sub-title bold and underlined").toBe("SUB-TITLE");
  const strong = await preview.locator("u strong").count();
  expect(strong, "bold and underline together").toBe(1);
  await ui.section.screenshot({ path: resolve(SHOTS, "05-subtitle-preview.png") });
});

test("a plain paragraph shows no preview promise", async ({ ui, page }) => {
  await ui.normal.fill("The brain is normal.");
  await expect(page.getByTestId("protocol-normal-preview")).toHaveCount(0);
  // The technique box is deliberately excluded: the report prints Technique as one
  // paragraph, so a heading typed there would not render.
  await expect(page.locator('[data-testid="protocol-box-techniqueText"]')).toBeVisible();
  await expect(page.getByTestId("insert-subtitle-normalText")).toBeVisible();
});

test("Save stores the sub-headed text exactly as authored", async ({ ui, page }) => {
  // The formatting claim only matters if the row keeps it: the box is a plain
  // string field, so what the preview showed bold-and-underlined must arrive at
  // the API with its newlines intact.
  const NAME = "Synthetic authored brain protocol";
  const TEXT = "Brain:\nNormal grey-white differentiation.\n\nPosterior fossa:\nNormal.";
  await page.locator('input[placeholder="MRI Brain Trauma"]').fill(NAME);
  await ui.normal.fill(TEXT);
  await page.getByRole("button", { name: "Save" }).first().click();
  await expect.poll(() => {
    const rows = ui.wire.catalog.protocols as Array<{ name: string; normalText: string }>;
    return rows.find((r) => r.name === NAME)?.normalText ?? "";
  }, { message: "the POSTed protocol row" }).toBe(TEXT);
});
