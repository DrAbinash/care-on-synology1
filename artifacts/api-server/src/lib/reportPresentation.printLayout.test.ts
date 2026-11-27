/**
 * Chromium print proof for the Premium two-column rail.
 * HTML-only layout contracts live in reportPresentation.test.ts; this file
 * launches the same Playwright path htmlToPdf.ts uses and checks that four
 * key images sit on the RIGHT of page 1 instead of a blank-left page 2.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { chromium } from "playwright";
import { detectContentBoundingBox, suggestFramingFromBox } from "./imageFraming";
import {
  renderReportDocument,
  resolvePresentationTemplate,
  letterPadErpPdfLockCss,
  type ReportDocumentModel,
  type ReportKeyImageModel,
} from "./reportPresentation";
import { buildLetterheadScaleCss } from "./reportLetterheadScale";
import { buildReportSurfaceCss } from "./institutionalReportStyle";

/**
 * Same lookup as tests/helpers/resolveTestArtifactDir.
 * Inlined: api-server `rootDir` is `src`, so importing that helper fails TS6059.
 */
function resolveArtifactDir(): string {
  const env = (process.env.CARE_TEST_ARTIFACT_DIR ?? "").trim();
  if (env) {
    mkdirSync(env, { recursive: true });
    return env;
  }
  const preferred = "/opt/cursor/artifacts";
  try {
    mkdirSync(preferred, { recursive: true });
    return preferred;
  } catch {
    const fallback = join(tmpdir(), "care-test-artifacts");
    mkdirSync(fallback, { recursive: true });
    return fallback;
  }
}

const ARTIFACT_DIR = resolveArtifactDir();

function hasChromium(): boolean {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

type PrintBox = { left: number; top: number; width: number; height: number };
type PrintGeo = { col: PrintBox | null; rail: PrintBox | null; cellCount: number };

type BrowserNode = {
  innerText: string;
  getBoundingClientRect: () => PrintBox;
};

type BrowserDocument = {
  querySelector: (sel: string) => BrowserNode | null;
  querySelectorAll: (sel: string) => { length: number; item: (i: number) => BrowserNode | null };
};

function measureSideRail(): PrintGeo {
  const doc = (globalThis as unknown as { document: BrowserDocument }).document;
  const col = doc.querySelector(".report-column")?.getBoundingClientRect();
  const rail = doc.querySelector(".image-panel-side")?.getBoundingClientRect();
  const nodeList = doc.querySelectorAll(".image-panel-side .image-cell");
  const cells: PrintBox[] = [];
  for (let i = 0; i < nodeList.length; i++) {
    const el = nodeList.item(i);
    if (el) cells.push(el.getBoundingClientRect());
  }
  return {
    col: col ? { left: col.left, top: col.top, width: col.width, height: col.height } : null,
    rail: rail ? { left: rail.left, top: rail.top, width: rail.width, height: rail.height } : null,
    cellCount: cells.length,
  };
}

type CaptionRow = { text: string; height: number };

function measureCaptions(): CaptionRow[] {
  const doc = (globalThis as unknown as { document: BrowserDocument }).document;
  const nodes = doc.querySelectorAll(".image-caption");
  const out: CaptionRow[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes.item(i);
    if (!el) continue;
    // Measured: a caption suppressed by CSS still reports its innerText (an
    // unrendered element falls back to its text), so the text alone cannot see
    // the suppression — the measured box height is what does. Both are returned.
    out.push({ text: el.innerText.trim(), height: el.getBoundingClientRect().height });
  }
  return out;
}

function pdfPageCount(buf: Buffer): number {
  const text = buf.toString("latin1");
  const counts = [...text.matchAll(/\/Type\s*\/Pages\b[\s\S]{0,120}\/Count\s+(\d+)/g)]
    .map((m) => Number(m[1]))
    .filter((n) => Number.isFinite(n));
  return counts.length ? Math.max(...counts) : 0;
}

async function mriLikeJpeg(): Promise<string> {
  const svg = `<svg width="256" height="256" xmlns="http://www.w3.org/2000/svg">
    <rect width="256" height="256" fill="#050505"/>
    <ellipse cx="128" cy="132" rx="68" ry="78" fill="#b7b7b7"/>
    <ellipse cx="128" cy="120" rx="28" ry="22" fill="#d8d8d8"/>
  </svg>`;
  const buf = await sharp(Buffer.from(svg)).jpeg({ quality: 82 }).toBuffer();
  return `data:image/jpeg;base64,${buf.toString("base64")}`;
}

/**
 * Four synthetic objects with four different content footprints.
 *
 * This exists because the test below used to read four REAL patient JPEGs out of
 * `/tmp/prahlad-imgs/` and `return`ed early when they were absent — so on every
 * machine except the one that had them, a green run asserted nothing. Generated
 * frames with varied geometry keep the thing the test was actually for (a
 * non-trivial bounding box → a computed framing) and run for the next developer.
 */
async function variedContentJpeg(index: number): Promise<Buffer> {
  const rx = 40 + index * 17;
  const ry = 90 - index * 14;
  const cx = 96 + index * 18;
  const cy = 128 - index * 9;
  const svg = `<svg width="256" height="256" xmlns="http://www.w3.org/2000/svg">
    <rect width="256" height="256" fill="#040404"/>
    <ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="#a8a8a8"/>
    <ellipse cx="${cx}" cy="${cy - 10}" rx="${Math.round(rx / 3)}" ry="${Math.round(ry / 4)}" fill="#e0e0e0"/>
  </svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 84 }).toBuffer();
}

function modelWithImages(images: ReportKeyImageModel[], bodyHtml: string): ReportDocumentModel {
  return {
    reportNumber: "RPT-PRAHLAD-001",
    studyTitle: "MRI BRAIN (PLAIN)",
    typeLabel: "RADIOLOGY",
    statusLabel: "VERIFIED",
    clinic: { name: "CARE DIAGNOSTICS", address: "Deoghar", phone: "75490 99099", email: "care.deoghar@gmail.com" },
    patientRows: [
      { label: "Patient", value: "PRAHLAD KUMAR YADAV" },
      { label: "Age / Sex", value: "45y / M" },
      { label: "Accession No.", value: "ACC-MRI-1" },
      { label: "Referring Doctor", value: "Dr. Test" },
    ],
    impression: "No acute intracranial haemorrhage. No mass effect.",
    bodyHtml,
    keyImages: images,
    stamp: { kind: "verified", label: "VERIFIED" },
    signatures: [{ name: "Dr. Sugandha Priyadarshini", qualification: "MD (Radiodiagnosis)", label: "Signed:" }],
    footerNote: "Not for medico-legal purpose",
    generatedAtLabel: "18/8/2026, 10:00 am",
  };
}

const SHORT_BODY = `<p><strong>CLINICAL HISTORY:</strong> Headache.</p>
<p><strong>TECHNIQUE:</strong> Multiplanar MRI brain.</p>
<p><strong>FINDINGS:</strong> Brain parenchyma is normal. Ventricles are normal. No midline shift.</p>`;

const ARHAN_BODY = `<p><strong>CLINICAL HISTORY:</strong> LOC ?Convulsions</p>
<p><strong>TECHNIQUE:</strong> Multiplanar T1-weighted, T2-weighted, FLAIR, DWI with ADC, SWI/T2*, and post-contrast T1-weighted sequences were obtained on Brand New 3 Tesla Machine.</p>
<p><strong>FINDINGS:</strong> A focal, well-circumscribed lesion is identified in the subcortical white matter of the right parietal lobe, measuring approximately 10.9 x 9.9 mm.</p>
<p>• Signal Characteristics: The lesion is T1 hypointense and T2 hyperintense with surrounding gross hyperintensity suggestive of oedema. On FLAIR, the central core is hypointense, consistent with fluid-filled content with surrounding gross hyperintensity.</p>
<p>• Enhancement Pattern: Post-gadolinium sequences demonstrate a distinct, regular peripheral ring enhancement surrounding the non-enhancing core.</p>
<p>• Perilesional Edema: There is associated perilesional vasogenic edema, visualized as T2/FLAIR hyperintensity in the adjacent white matter. No significant mass effect or midline shift is noted.</p>
<p>• Susceptibility (SWI): A focal area of SWI hypointensity (blooming) is present within the lesion. Analysis of the phase imaging reveals reverse phase hyperintensity, diagnostic of diamagnetic material (calcification).</p>
<p>• Diffusion (DWI/ADC): Primarily DWI hypointense with a focal hyperintense internal focus. The ADC map is hyperintense, confirming the absence of restricted diffusion.</p>
<p><strong>IMPRESSION:</strong></p>
<p>1. A focal, well-circumscribed lesion is identified in the subcortical white matter of the right parietal lobe, measuring approximately 10.9 x 9.9 mm. The lesion is T1 hypointense and T2 hyperintense with surrounding gross hyperintensity suggestive of oedema.</p>
<p>2. On FLAIR, the central core is hypointense, consistent with fluid-filled content with surrounding gross hyperintensity.</p>
<p>3. Post-gadolinium sequences demonstrate a distinct, regular peripheral ring enhancement surrounding the non-enhancing core.</p>
<p><strong>RECOMMENDATION:</strong> FOLLOW UP SCAN IF CLINICALLY INDICATED. Clinical correlation advised.</p>`;

/**
 * A QR with real pixels and a real footprint. The verification block is a 50×50
 * image, and a broken/empty `src` can collapse to a box that costs no height at
 * all — which would make the page-count comparison below pass for the wrong
 * reason. Generated, not committed, so no fixture can drift.
 */
async function qrStubDataUrl(): Promise<string> {
  const modules = 21;
  const cell = 2;
  let cells = "";
  for (let r = 0; r < modules; r++) {
    for (let c = 0; c < modules; c++) {
      const finder =
        (r < 7 && c < 7) || (r < 7 && c >= modules - 7) || (r >= modules - 7 && c < 7);
      const dark = finder || (r * 7 + c * 11 + ((r * c) % 5)) % 3 === 0;
      if (dark) {
        cells += `<rect x="${c * cell}" y="${r * cell}" width="${cell}" height="${cell}" fill="#000"/>`;
      }
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${modules * cell}" height="${modules * cell}">
    <rect width="${modules * cell}" height="${modules * cell}" fill="#fff"/>${cells}</svg>`;
  const buf = await sharp(Buffer.from(svg)).png().toBuffer();
  return `data:image/png;base64,${buf.toString("base64")}`;
}

type VerifyGeo = {
  qr: PrintBox | null;
  sig: PrintBox | null;
  qrInsideFooterBand: boolean;
  sheetHeightPx: number;
};

function measureVerifyRow(): VerifyGeo {
  const doc = (globalThis as unknown as {
    document: {
      querySelector: (sel: string) => {
        getBoundingClientRect: () => PrintBox;
        closest: (sel: string) => unknown;
      } | null;
    };
  }).document;
  const box = (sel: string): PrintBox | null => {
    const el = doc.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  };
  const qrEl = doc.querySelector(".letterpad .qr-block");
  return {
    qr: box(".letterpad .qr-block"),
    sig: box(".letterpad .sigs"),
    qrInsideFooterBand: Boolean(qrEl && qrEl.closest(".letterpad-footer-block")),
    sheetHeightPx: box(".letterpad-sheet")?.height ?? 0,
  };
}

function measureBodyFontSize(): string {
  const win = globalThis as unknown as {
    document: { querySelector: (sel: string) => unknown };
    getComputedStyle: (el: unknown) => { fontSize: string };
  };
  return win.getComputedStyle(win.document.querySelector(".letterpad .body")).fontSize;
}

/**
 * A signed three-image screening MRI on the CARE letter-pad — the shape the
 * clinic prints when it hands a report over the counter. Synthetic identity:
 * nothing here is a real patient, and the geometry is what is being pinned.
 */
const SCREENING_BODY = `<p><strong>CLINICAL HISTORY:</strong> Headache for three months. No loss of consciousness. Neurologically intact on examination.</p>
<p><strong>TECHNIQUE:</strong> Multiplanar, multisequence MRI of the brain performed on a 1.5 T scanner. Sagittal T1, axial T2, axial FLAIR, axial DWI with ADC map, and coronal T2 sequences obtained. No contrast was administered.</p>
<p><strong>FINDINGS:</strong> The brain parenchyma shows normal signal intensity and morphology throughout. The grey-white matter differentiation is preserved. The ventricular system, including the lateral, third and fourth ventricles, is normal in size, shape and position, with no evidence of hydrocephalus. The midline structures are central, with no shift.</p>
<p>The cerebellar hemispheres and the brainstem are normal in signal and contour. The internal auditory canals are unremarkable bilaterally. The cavernous sinuses and the visual pathways are normal. There is no intra-axial or extra-axial focal lesion. No haemorrhage, no restricted diffusion and no abnormal enhancement.</p>
<p>The paranasal sinuses included in the field of view are clear. The orbits are normal. The visualised skull base and the scalp are unremarkable. The dural venous sinuses are patent.</p>
<p><strong>IMPRESSION:</strong> Normal MRI study of the brain. No evidence of a mass lesion, infarct or hydrocephalus on the sequences obtained. Clinical correlation is advised.</p>`;

function screeningModel(
  images: ReportKeyImageModel[],
  qrDataUrl: string | null,
): ReportDocumentModel {
  return {
    reportNumber: "RPT-QRPIN-0001",
    studyTitle: "MRI BRAIN (PLAIN)",
    typeLabel: "RADIOLOGY",
    statusLabel: "VERIFIED",
    clinic: { name: "CARE DIAGNOSTICS", address: "Deoghar", phone: "00000 00000", email: "care@example.test" },
    patientRows: [
      { label: "Patient", value: "A. SYNTHETIC" },
      { label: "Age / Sex", value: "40y / F" },
      { label: "Accession No.", value: "ACC-QRPIN-1" },
      { label: "Referring Doctor", value: "Dr. Referrer" },
    ],
    impression: "Normal MRI study of the brain.",
    bodyHtml: SCREENING_BODY,
    keyImages: images,
    stamp: { kind: "verified", label: "VERIFIED" },
    signatures: [{ name: "Dr. A. Reporter", qualification: "MD (Radiodiagnosis)", label: "Signed:" }],
    footerNote: "Not for medico-legal purpose",
    generatedAtLabel: "27/11/2026, 10:00 am",
    showQrPlaceholder: true,
    qrDataUrl,
  };
}

describe.skipIf(!hasChromium())("premium print layout (Chromium)", () => {
  it("keeps four framed key images on the right of page 1", async () => {
    const src = await mriLikeJpeg();
    const captions = ["T2W Axial", "FLAIR Coronal", "T1W Sagittal", "DWI Axial"];
    const images: ReportKeyImageModel[] = captions.map((caption, i) => ({
      src,
      caption,
      displayOrder: i,
      framing: { zoom: 1.55, offsetX: 0, offsetY: 0, fitMode: "cover" as const },
    }));
    const html = renderReportDocument(
      modelWithImages(images, SHORT_BODY),
      resolvePresentationTemplate("care-premium"),
    );

    const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-setuid-sandbox"] });
    try {
      const page = await browser.newPage();
      await page.emulateMedia({ media: "print" });
      await page.setViewportSize({ width: 794, height: 1123 });
      await page.setContent(html, { waitUntil: "networkidle" });

      const geo = await page.evaluate(measureSideRail);

      expect(geo.col).toBeTruthy();
      expect(geo.rail).toBeTruthy();
      expect(geo.cellCount).toBe(4);
      expect(geo.rail!.left).toBeGreaterThan(geo.col!.left + geo.col!.width * 0.5);
      expect(Math.abs(geo.rail!.top - geo.col!.top)).toBeLessThan(24);
      expect(geo.rail!.width / (geo.col!.width + geo.rail!.width)).toBeGreaterThan(0.22);
      expect(geo.rail!.width / (geo.col!.width + geo.rail!.width)).toBeLessThan(0.38);

      const pdf = await page.pdf({ printBackground: true, preferCSSPageSize: true });
      expect(pdfPageCount(Buffer.from(pdf))).toBe(1);

      mkdirSync(ARTIFACT_DIR, { recursive: true });
      writeFileSync(`${ARTIFACT_DIR}/premium_prahlad_4images.pdf`, pdf);
      await page.screenshot({
        path: `${ARTIFACT_DIR}/premium_prahlad_page1_print.png`,
        fullPage: false,
      });
    } finally {
      await browser.close();
    }
  }, 90_000);

  it("frames four varied objects in the right rail on a single page", async () => {
    const captions = ["T2W Axial", "FLAIR", "T1W Sagittal", "DWI"];
    const images: ReportKeyImageModel[] = [];
    const framings: number[] = [];
    for (let i = 0; i < captions.length; i++) {
      const buf = await variedContentJpeg(i);
      const { data, info } = await sharp(buf)
        .resize(160, 160, { fit: "fill" })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const box = detectContentBoundingBox(data, info.width, info.height);
      // The generated footprints differ, so a detector that returned null for all
      // four would make this the same silent no-op the /tmp version was.
      expect(box, `frame ${i}: no content box was detected`).not.toBeNull();
      const framing = box
        ? suggestFramingFromBox(box, info.width, info.height)
        : { zoom: 1.7, offsetX: 0, offsetY: 0, fitMode: "cover" as const };
      framings.push(framing.zoom);
      images.push({
        src: `data:image/jpeg;base64,${buf.toString("base64")}`,
        caption: captions[i],
        displayOrder: i,
        framing,
      });
    }
    // Four distinct footprints must not produce four identical zooms — that would
    // mean the framing path is decorative rather than measured.
    expect(new Set(framings.map((z) => z.toFixed(4))).size).toBeGreaterThan(1);

    const html = renderReportDocument(
      modelWithImages(images, SHORT_BODY),
      resolvePresentationTemplate("care-premium"),
    );
    const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-setuid-sandbox"] });
    try {
      const page = await browser.newPage();
      await page.emulateMedia({ media: "print" });
      await page.setViewportSize({ width: 794, height: 1123 });
      await page.setContent(html, { waitUntil: "networkidle" });

      const geo = await page.evaluate(measureSideRail);
      expect(geo.cellCount).toBe(4);
      expect(geo.rail).toBeTruthy();

      const pdf = await page.pdf({ printBackground: true, preferCSSPageSize: true });
      expect(pdfPageCount(Buffer.from(pdf))).toBe(1);
      mkdirSync(ARTIFACT_DIR, { recursive: true });
      writeFileSync(`${ARTIFACT_DIR}/premium_framed_4images.pdf`, pdf);
      await page.screenshot({
        path: `${ARTIFACT_DIR}/premium_framed_page1_print.png`,
        fullPage: false,
      });
    } finally {
      await browser.close();
    }
  }, 90_000);

  it("prints the captions that exist and no caption row for the ones that do not", async () => {
    // Optional captions are optional: the workspace stores an empty string for an
    // image nobody labelled, and a whitespace-only value is that same case typed
    // differently. Neither may print as a blank line under the picture, and a
    // caption that DOES exist must appear exactly as the radiologist typed it —
    // no case folding, no reordering of the visible text.
    const src = await mriLikeJpeg();
    const images: ReportKeyImageModel[] = [
      { src, caption: "T2W axial through the lateral ventricles", displayOrder: 0, framing: { zoom: 1.4, offsetX: 0, offsetY: 0, fitMode: "cover" } },
      { src, caption: "", displayOrder: 1, framing: { zoom: 1.4, offsetX: 0, offsetY: 0, fitMode: "cover" } },
      { src, caption: "   ", displayOrder: 2, framing: { zoom: 1.4, offsetX: 0, offsetY: 0, fitMode: "cover" } },
      { src, caption: "DWI b=1000", displayOrder: 3, framing: { zoom: 1.4, offsetX: 0, offsetY: 0, fitMode: "cover" } },
    ];
    const html = renderReportDocument(
      modelWithImages(images, SHORT_BODY),
      resolvePresentationTemplate("care-premium"),
    );

    // Both real captions survive verbatim, including their mixed case.
    expect(html).toContain("T2W axial through the lateral ventricles");
    expect(html).toContain("DWI b=1000");

    // Exactly four images are drawn, and only two of them carry a caption element.
    const captioned = (html.match(/class="[^"]*image-caption[^"]*"/g) || []).length;
    expect(captioned).toBe(2);

    const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-setuid-sandbox"] });
    try {
      const page = await browser.newPage();
      await page.emulateMedia({ media: "print" });
      await page.setViewportSize({ width: 794, height: 1123 });
      await page.setContent(html, { waitUntil: "networkidle" });
      // What the page actually shows, not what the markup says: an empty caption
      // would occupy a line of its own and change the rail's measured text.
      const visible = await page.evaluate(measureCaptions);
      expect(visible.length).toBe(2);
      expect(visible.map((v) => v.text)).toEqual([
        "T2W axial through the lateral ventricles",
        "DWI b=1000",
      ]);
      expect(visible.every((v) => v.height > 0)).toBe(true);
    } finally {
      await browser.close();
    }
  }, 90_000);

  it("0 images uses full width; 6 images stay a single right rail", async () => {
    const src = await mriLikeJpeg();
    const none = renderReportDocument(
      modelWithImages([], SHORT_BODY),
      resolvePresentationTemplate("care-premium"),
    );
    expect(none).not.toContain("has-side-images");

    const six: ReportKeyImageModel[] = Array.from({ length: 6 }, (_, i) => ({
      src, caption: `IMG ${i + 1}`, displayOrder: i,
      framing: { zoom: 1.4, offsetX: 0, offsetY: 0, fitMode: "cover" as const },
    }));
    const html = renderReportDocument(
      modelWithImages(six, SHORT_BODY),
      resolvePresentationTemplate("care-premium"),
    );
    expect(html).toContain('data-image-count="6"');
    expect(html).not.toContain("KEY IMAGES (continued)");

    const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-setuid-sandbox"] });
    try {
      const page = await browser.newPage();
      await page.emulateMedia({ media: "print" });
      await page.setViewportSize({ width: 794, height: 1123 });
      await page.setContent(html, { waitUntil: "networkidle" });
      const pdf = await page.pdf({ printBackground: true, preferCSSPageSize: true });
      mkdirSync(ARTIFACT_DIR, { recursive: true });
      writeFileSync(`${ARTIFACT_DIR}/premium_6images.pdf`, pdf);
      expect(pdfPageCount(Buffer.from(pdf))).toBeLessThanOrEqual(2);
    } finally {
      await browser.close();
    }
  }, 90_000);

  it("classic + 6 images keeps a right rail on page 1 (Arhan / PREVIEW-19)", async () => {
    const src = await mriLikeJpeg();
    const captions = [
      "T1_FSE_FLAIR_COR_FS", "FLAIR-AXIAL", "T2_AXIAL",
      "EPI_DWI_TRA_B0", "T1_FSE_FLAIR_SAG_FS", "FLAIR-AXIAL",
    ];
    const six: ReportKeyImageModel[] = captions.map((caption, i) => ({
      src, caption, displayOrder: i,
      framing: { zoom: 1.4, offsetX: 0, offsetY: 0, fitMode: "cover" as const },
    }));
    const html = renderReportDocument(
      modelWithImages(six, ARHAN_BODY),
      resolvePresentationTemplate("care-classic"),
    );
    expect(html).toContain("has-side-images");
    expect(html).toContain("image-panel-side");
    expect(html).not.toMatch(/class="image-panel image-panel-inline/);
    expect(html).not.toContain("SELECTED IMAGES");

    const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-setuid-sandbox"] });
    try {
      const page = await browser.newPage();
      await page.emulateMedia({ media: "print" });
      await page.setViewportSize({ width: 794, height: 1123 });
      await page.setContent(html, { waitUntil: "networkidle" });
      const geo = await page.evaluate(measureSideRail);
      expect(geo.col).toBeTruthy();
      expect(geo.rail).toBeTruthy();
      expect(geo.cellCount).toBe(6);
      expect(geo.rail!.left).toBeGreaterThan(geo.col!.left + geo.col!.width * 0.5);
      expect(Math.abs(geo.rail!.top - geo.col!.top)).toBeLessThan(24);

      const pdf = await page.pdf({ printBackground: true, preferCSSPageSize: true });
      expect(pdfPageCount(Buffer.from(pdf))).toBeLessThanOrEqual(2);
      mkdirSync(ARTIFACT_DIR, { recursive: true });
      writeFileSync(`${ARTIFACT_DIR}/classic_arhan_6images.pdf`, pdf);
      await page.screenshot({
        path: `${ARTIFACT_DIR}/classic_arhan_page1_print.png`,
        fullPage: false,
      });
    } finally {
      await browser.close();
    }
  }, 90_000);

  it("Premchand-style Classic print has letter-pad header + NAME/AGE demography", async () => {
    const src = await mriLikeJpeg();
    const html = renderReportDocument(
      {
        ...modelWithImages(
          [
            { src, caption: "T2 SAG", displayOrder: 0, framing: { zoom: 1.4, offsetX: 0, offsetY: 0, fitMode: "cover" } },
            { src, caption: "T2 AX", displayOrder: 1, framing: { zoom: 1.4, offsetX: 0, offsetY: 0, fitMode: "cover" } },
          ],
          `<div class="section-heading">Clinical History</div><p>NECK PAIN. CERVICAL RADICULOPATHY.</p>
<div class="section-heading">Technique</div><p>MRI Cervical Spine: T1W and T2W sagittal.</p>
<div class="section-heading">Findings</div><p>Cervical lordosis maintained. Craniovertebral junction normal.</p>
<div class="section-heading">Impression</div><ol><li>Normal MRI Cervical Spine.</li></ol>`,
        ),
        studyTitle: "MRI LS SPINE WITH CERVICAL SPINE",
        clinic: { name: "WRONG", address: "WRONG ADDRESS", phone: "0000000000", email: "care.deoghar@gmail.com" },
        patientRows: [
          { label: "Patient", value: "Premchand Mandal" },
          { label: "Age / Sex", value: "4 YRS / M" },
          { label: "Referring Doctor", value: "Dr. Tushar Jyoti (Ortho), MS" },
          { label: "Study Date", value: "20260818" },
        ],
        stamp: { kind: "pending", label: "" },
        impression: undefined,
        draftWatermark: false,
      },
      resolvePresentationTemplate("care-classic"),
      { customCss: buildLetterheadScaleCss() },
    );
    expect(html).toContain("St. Francis School Road");
    expect(html).toMatch(/DEOGHAR-814 112<br\/>\s*\(JHARKHAND\)/);
    expect(html).toContain("care.deoghar@gmail.com");
    expect(html).toContain("www.caredeoghar.com");
    expect(html).toContain("height: 22mm !important");
    expect(html.indexOf("height: 22mm !important")).toBeGreaterThan(html.indexOf("height: 82px !important"));
    expect(letterPadErpPdfLockCss()).toContain("7.2pt");
    expect(html).toContain("NAME:");
    expect(html).toContain("Premchand Mandal");
    expect(html).toContain("18/08/2026");
    expect(html).not.toContain("WRONG ADDRESS");
    expect(html).toContain("letterpad-sheet");
    expect(html).not.toContain("PREVIEW (unsigned)");

    const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-setuid-sandbox"] });
    try {
      const page = await browser.newPage();
      await page.emulateMedia({ media: "print" });
      await page.setViewportSize({ width: 794, height: 1123 });
      await page.setContent(html, { waitUntil: "networkidle" });
      mkdirSync(ARTIFACT_DIR, { recursive: true });
      await page.screenshot({
        path: `${ARTIFACT_DIR}/premchand_letterpad_print_page1.png`,
        fullPage: false,
      });
      const pdf = await page.pdf({ printBackground: true, preferCSSPageSize: true });
      writeFileSync(`${ARTIFACT_DIR}/premchand_letterpad_print.pdf`, pdf);
    } finally {
      await browser.close();
    }
  }, 90_000);

  // ── The signed letter-pad: a QR must not buy a page ────────────────────────
  // `.letterpad-sheet` is pinned to 290mm — A4 less its own 4mm/3mm page margins —
  // so the printable cell has no slack, and `.letterpad-footer-block` carries
  // `break-inside: avoid`. Anything emitted AFTER the body inside that pinned
  // cell buys its millimetres by dragging the whole footer band onto the next
  // page. The verification QR used to be exactly such a block, so switching on
  // QR verification (or signing, which is what makes it appear) turned the
  // clinic's two-page screening report into a three-page one.
  it("puts a signed letter-pad's QR on the signature's line, not on a page of its own", async () => {
    const template = resolvePresentationTemplate("care-classic");
    // The Style row is part of the surface CSS the print route passes in, so the
    // fixture is rendered the way the clinic's does: Settings first, then the
    // letter-pad chrome, then the report.
    const surface = buildReportSurfaceCss(
      { id: template.id },
      { fontSize: "standard", spacing: "comfortable" },
    );
    const src = await mriLikeJpeg();
    const qr = await qrStubDataUrl();
    const images: ReportKeyImageModel[] = ["FLAIR Axial", "DWI b=1000", "T2 Axial"].map(
      (caption, i) => ({
        src,
        caption,
        displayOrder: i,
        framing: { zoom: 1.4, offsetX: 0, offsetY: 0, fitMode: "cover" as const },
      }),
    );
    const render = (withQr: boolean) =>
      renderReportDocument(
        screeningModel(images, withQr ? qr : null),
        template,
        { customCss: surface },
      );
    const withQrHtml = render(true);
    const withoutQrHtml = render(false);

    // The band is where the QR goes, and only the QR-bearing render has one.
    expect(withQrHtml).toContain('class="letterpad-verify-row"');
    expect(withQrHtml).toContain('class="qr-block"');
    expect(withoutQrHtml).not.toContain('class="qr-block"');
    expect(withoutQrHtml).not.toContain('class="letterpad-verify-row"');

    const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-setuid-sandbox"] });
    try {
      const page = await browser.newPage();
      await page.emulateMedia({ media: "print" });
      await page.setViewportSize({ width: 794, height: 1123 });

      const measure = async (name: string, markup: string) => {
        await page.setContent(markup, { waitUntil: "networkidle" });
        const geo = await page.evaluate(measureVerifyRow);
        const pdf = await page.pdf({ printBackground: true, preferCSSPageSize: true });
        mkdirSync(ARTIFACT_DIR, { recursive: true });
        writeFileSync(`${ARTIFACT_DIR}/letterpad_signed_${name}.pdf`, pdf);
        return { ...geo, pages: pdfPageCount(Buffer.from(pdf)) };
      };
      const withoutQr = await measure("without_qr", withoutQrHtml);
      const withQr = await measure("with_qr", withQrHtml);

      // Placement, measured on the rendered page rather than in the markup: the
      // QR belongs to the footer band and to the signature's line. On the
      // pre-fix renderer it is a block of its own above the band — 78px away
      // from the signature line and outside the footer — which is what these
      // two assertions catch even where the prose does not straddle a page
      // break on a given machine.
      expect(withQr.qrInsideFooterBand).toBe(true);
      expect(withQr.qr).toBeTruthy();
      expect(withQr.sig).toBeTruthy();
      expect(withQr.qr!.height).toBeGreaterThan(20);
      expect(Math.abs(withQr.qr!.top - withQr.sig!.top)).toBeLessThan(60);
      expect(withoutQr.qr).toBeNull();

      // Cost. On the signature's line the QR buys no sheet height; as a block
      // after the body it measured 13.9mm taller on this same fixture, and a
      // report that printed on one page printed on two.
      expect(withQr.sheetHeightPx - withoutQr.sheetHeightPx).toBeLessThan(20);
      expect(withQr.pages).toBe(withoutQr.pages);
      // The clinic's ceiling for a hand-over report, whichever way this case
      // lands on a different Chromium build.
      expect(withQr.pages).toBeLessThanOrEqual(2);
    } finally {
      await browser.close();
    }
  }, 90_000);

  // ── Style → Font size, measured on the surface the clinic prints ───────────
  // The letter-pad chrome ends with `.letterpad .body { font-size: 10pt
  // !important }` and is appended AFTER the Style CSS, so at equal specificity
  // the pin won and all three tiers laid out identically: measured 27 Nov in
  // Chromium, small / standard / large all stayed at 13.3333px. The mapping now
  // states each tier against `body .letterpad .body`, which the pin cannot
  // outrank. Asserting the computed size, not the emitted string, is what
  // catches a stylesheet-order regression a CSS-text test would sail through.
  it("renders each Style font tier at its own size in the letter-pad body", async () => {
    const template = resolvePresentationTemplate("care-classic");
    const src = await mriLikeJpeg();
    const images: ReportKeyImageModel[] = [{
      src,
      caption: "FLAIR Axial",
      displayOrder: 0,
      framing: { zoom: 1.4, offsetX: 0, offsetY: 0, fitMode: "cover" as const },
    }];

    const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-setuid-sandbox"] });
    try {
      const page = await browser.newPage();
      await page.emulateMedia({ media: "print" });
      await page.setViewportSize({ width: 794, height: 1123 });

      const observed: Record<string, number> = {};
      for (const tier of ["small", "standard", "large"] as const) {
        const css = buildReportSurfaceCss(
          { id: template.id },
          { fontSize: tier, spacing: "standard" },
        );
        await page.setContent(
          renderReportDocument(screeningModel(images, null), template, { customCss: css }),
          { waitUntil: "networkidle" },
        );
        observed[tier] = Number.parseFloat(await page.evaluate(measureBodyFontSize));
      }

      // pt → px at the 96dpi Chromium print device scale.
      expect(observed.small).toBeCloseTo(12, 1);
      expect(observed.standard).toBeCloseTo(13.33, 1);
      expect(observed.large).toBeCloseTo(14.67, 1);
      // The defect this pins was three identical numbers.
      expect(new Set(Object.values(observed)).size).toBe(3);
    } finally {
      await browser.close();
    }
  }, 90_000);
});
