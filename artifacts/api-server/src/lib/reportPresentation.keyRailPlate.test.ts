/**
 * The blue box that padded the images too extra (owner item 10, on the PDF:
 * "the images are padded by blue box too extra. the blue box should just pad the
 * images by maximum 1 cms all around", answered with "shrink the rail a bit to
 * the picture width and enlarge the image a bit — best of both worlds").
 *
 * The rail is a TABLE CELL. The stylesheet asked it to be an `inline-flex`
 * hugging its pictures; the side-column rule out-ranks that, and a cell's
 * background always fills its whole row and its whole column. So the navy was
 * painted on the column, not on the images: measured on the clinic's own
 * care-classic template, 60.64 x 298.71 mm of navy around four 26 mm pictures —
 * 17.59 mm down each side and 43 mm of blue under the last image, the rest of
 * the sheet empty.
 *
 * The plate therefore moved to the two boxes the rail actually holds — its
 * heading and its picture stack — sized `content-box` from `--ki-size`, so the
 * frame is added OUTSIDE the picture and can never shrink it. The ports then
 * grew (32 mm where four images used to be 26 mm), matching the numbers the
 * letter-pad jsPDF door already used and the owner called "almost perfect".
 *
 * This file pins both halves: the contract in the CSS, and the ink as Chromium
 * lays it out — because a rule the layout engine ignores is exactly how the
 * first version shipped.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { chromium } from "playwright";
import {
  renderReportDocument,
  resolvePresentationTemplate,
  type ReportDocumentModel,
  type ReportKeyImageModel,
} from "./reportPresentation";

const HERE = dirname(fileURLToPath(import.meta.url));

function hasChromium(): boolean {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

type Box = { left: number; top: number; width: number; height: number; right: number; bottom: number };
type RailPlate = {
  rail: Box | null;
  heading: Box | null;
  grid: Box | null;
  cells: Box[];
  railBg: string;
  headingBg: string;
  gridBg: string;
};

/* Typed by local shapes, not a DOM library — the api-server tsconfig compiles with
 * `types: ["node"]`, so `document` cannot be referenced as a global here. Same
 * approach as `reportPresentation.printLayout.test.ts`; the function stays at
 * module scope because Playwright serialises it into the page. */
type BrowserNode = { getBoundingClientRect: () => Box };
type BrowserNodeList = { length: number; item: (i: number) => BrowserNode | null };
type BrowserDocument = {
  querySelector: (sel: string) => BrowserNode | null;
  querySelectorAll: (sel: string) => BrowserNodeList;
};
type BrowserComputed = { backgroundColor: string };

function measureRailPlate(): RailPlate {
  const g = globalThis as unknown as {
    document: BrowserDocument;
    getComputedStyle: (el: BrowserNode) => BrowserComputed;
  };
  const box = (sel: string): Box | null => {
    const el = g.document.querySelector(sel);
    return el ? el.getBoundingClientRect() : null;
  };
  const bg = (sel: string): string => {
    const el = g.document.querySelector(sel);
    return el ? g.getComputedStyle(el).backgroundColor : "missing";
  };
  const nodes = g.document.querySelectorAll(".image-panel-side .image-cell");
  const cells: Box[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes.item(i);
    if (el) cells.push(el.getBoundingClientRect());
  }
  return {
    rail: box(".image-panel-side"),
    heading: box(".image-panel-side .image-panel-heading"),
    grid: box(".image-panel-side .image-grid"),
    cells,
    railBg: bg(".image-panel-side"),
    headingBg: bg(".image-panel-side .image-panel-heading"),
    gridBg: bg(".image-panel-side .image-grid"),
  };
}

function pdfPageCount(buf: Buffer): number {
  const text = buf.toString("latin1");
  const counts = [...text.matchAll(/\/Type\s*\/Pages\b[\s\S]{0,120}\/Count\s+(\d+)/g)]
    .map((m) => Number(m[1]))
    .filter((n) => Number.isFinite(n));
  return counts.length ? Math.max(...counts) : 0;
}

async function brainJpeg(): Promise<string> {
  const svg = `<svg width="256" height="256" xmlns="http://www.w3.org/2000/svg">
    <rect width="256" height="256" fill="#050505"/>
    <ellipse cx="128" cy="132" rx="68" ry="78" fill="#b7b7b7"/>
    <ellipse cx="128" cy="120" rx="28" ry="22" fill="#d8d8d8"/>
  </svg>`;
  const buf = await sharp(Buffer.from(svg)).jpeg({ quality: 82 }).toBuffer();
  return `data:image/jpeg;base64,${buf.toString("base64")}`;
}

const SHORT_BODY = [
  '<div class="section-heading">CLINICAL HISTORY</div>',
  "<p>Headache for three months.</p>",
  '<div class="section-heading">TECHNIQUE</div>',
  "<p>Multiplanar MRI of the brain without contrast.</p>",
  '<div class="section-heading">FINDINGS</div>',
  "<p>Normal study. No acute infarct, no mass lesion, no midline shift.</p>",
].join("\n");

function model(images: ReportKeyImageModel[]): ReportDocumentModel {
  return {
    reportNumber: "RPT-20261122-010",
    studyTitle: "MRI BRAIN (PLAIN)",
    typeLabel: "RADIOLOGY",
    statusLabel: "VERIFIED",
    clinic: { name: "Care Diagnostics", address: "Deoghar", phone: "06432-1234" },
    patientRows: [
      { label: "Patient", value: "Test Patient" },
      { label: "Age / Sex", value: "42y / F" },
    ],
    bodyHtml: SHORT_BODY,
    keyImages: images,
    stamp: { kind: "verified", label: "VERIFIED on 22/11/2026" },
    signatures: [{ name: "Dr. Asha Rao", qualification: "MD (Radiodiagnosis)", label: "Signed:" }],
    generatedAtLabel: "22/11/2026, 3:00 pm",
  };
}

async function images(n: number): Promise<ReportKeyImageModel[]> {
  const src = await brainJpeg();
  return Array.from({ length: n }, (_, i) => ({
    src,
    caption: `IMG ${i + 1}`,
    displayOrder: i,
    framing: { zoom: 1.4, offsetX: 0, offsetY: 0, fitMode: "cover" as const },
  }));
}

/** The navy frame the CSS puts around the picture stack: padding plus the edge. */
const FRAME_MM = 2.5 + 0.35;

describe("the plate is painted on the pictures, not on the column", () => {
  const html = renderReportDocument(
    model([
      { src: "data:image/jpeg;base64,AAA", caption: "T2 AXIAL", displayOrder: 0 },
      { src: "data:image/jpeg;base64,BBB", caption: "FLAIR", displayOrder: 1 },
      { src: "data:image/jpeg;base64,CCC", caption: "T1 SAG", displayOrder: 2 },
      { src: "data:image/jpeg;base64,DDD", caption: "DWI", displayOrder: 3 },
    ]),
    resolvePresentationTemplate("care-classic"),
  );

  it("takes the paint off the rail and puts it on the heading and the stack", () => {
    expect(html).toMatch(/\.image-panel-keyrail\s*\{[^}]*background:\s*transparent/);
    // The two boxes that hold the images, and nothing wider than them.
    expect(html).toMatch(/\.image-panel-keyrail \.image-panel-heading,\s*\.image-panel-keyrail \.image-grid\s*\{[^}]*background:\s*#0f172a/);
  });

  it("adds the frame outside the picture, so a plate can never shrink one", () => {
    expect(html).toMatch(
      /\.image-panel-keyrail \.image-panel-heading,\s*\.image-panel-keyrail \.image-grid\s*\{[^}]*box-sizing:\s*content-box;[^}]*width:\s*var\(--ki-size/,
    );
    expect(html).toMatch(/\.image-panel-keyrail \.image-panel-heading\s*\{[^}]*padding:\s*2\.5mm 2\.5mm 1\.5mm/);
    expect(html).toMatch(/\.image-panel-keyrail \.image-grid\s*\{[^}]*padding:\s*0 2\.5mm 2\.5mm/);
    expect(html).toMatch(/border:\s*0\.35mm solid #3b82f6/);
  });

  it("grew the ports when the padding stopped eating the column", () => {
    // The ladder the owner asked for: the same picture he could not read is now
    // the widest one that still keeps 1–6 on page 1 beside the report body.
    for (const [count, mm] of [[1, 50], [2, 44], [3, 38], [4, 32], [5, 27], [6, 23]] as const) {
      expect(html, `${count} images`).toContain(`.image-panel-side[data-image-count="${count}"] { --ki-size: ${mm}mm; }`);
    }
  });

  it("agrees with the letter-pad jsPDF door, millimetre for millimetre", () => {
    // Two doors render one report (server PDF from HTML, client PDF from jsPDF).
    // The owner's "almost perfect" file is the jsPDF one and it pads with 2.5 mm
    // around a 32 mm port; if either number drifts the two PDFs disagree.
    const gen = readFileSync(join(HERE, "..", "..", "..", "diagnostic-erp", "src", "lib", "reportPdfGenerator.ts"), "utf8");
    expect(gen).toMatch(/const KEY_IMAGE = \{[\s\S]*?framePad: 2\.5,[\s\S]*?square: 32,/);
    expect(html).toContain('.image-panel-side[data-image-count="4"] { --ki-size: 32mm; }');
  });
});

describe.skipIf(!hasChromium())("the ink Chromium puts down (four images, care-classic)", () => {
  it("pads each picture by under a centimetre all around, and no more", async () => {
    const rendered = renderReportDocument(await model4(), resolvePresentationTemplate("care-classic"));
    const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-setuid-sandbox"] });
    try {
      const page = await browser.newPage();
      await page.emulateMedia({ media: "print" });
      await page.setViewportSize({ width: 794, height: 1123 });
      await page.setContent(rendered, { waitUntil: "networkidle" });

      const geo = await page.evaluate(measureRailPlate);
      const mm = (v: number) => (v * 25.4) / 96;
      expect(geo.grid).toBeTruthy();
      expect(geo.cells.length).toBe(4);

      // The cell paints nothing: the blue the owner measured came from here.
      expect(geo.railBg).toBe("rgba(0, 0, 0, 0)");
      expect(geo.headingBg).toBe("rgb(15, 23, 42)");
      expect(geo.gridBg).toBe("rgb(15, 23, 42)");

      const grid = geo.grid!;
      const left = Math.min(...geo.cells.map((c) => c.left));
      const right = Math.max(...geo.cells.map((c) => c.right));
      const bottom = Math.max(...geo.cells.map((c) => c.bottom));
      const widest = Math.max(...geo.cells.map((c) => c.width));

      // Navy beside and below a picture: the frame, and nothing else. The brief
      // was "maximum 1 cms all around"; the picture is padded by 2.85 mm.
      expect(mm(left - grid.left)).toBeGreaterThan(0.5);
      expect(mm(left - grid.left)).toBeLessThanOrEqual(FRAME_MM + 0.6);
      expect(mm(grid.right - right)).toBeGreaterThan(0.5);
      expect(mm(grid.right - right)).toBeLessThanOrEqual(FRAME_MM + 0.6);
      expect(mm(grid.bottom - bottom)).toBeGreaterThan(0.5);
      expect(mm(grid.bottom - bottom)).toBeLessThanOrEqual(FRAME_MM + 0.6);

      // The plate is the picture width plus its frame — not the 30% column, which
      // is what made 60.64 mm of navy around a 26 mm picture before this change.
      expect(mm(grid.width)).toBeLessThanOrEqual(mm(widest) + 2 * FRAME_MM + 1.5);
      expect(mm(geo.rail!.width)).toBeGreaterThan(mm(grid.width) * 1.3);

      // …and the plate is pushed to the right edge of its column rather than
      // centred in it: `margin: 0 0 0 auto`, inside the cell the column rule makes
      // as wide as the column — which is why the cell itself cannot paint anything.
      expect(mm(geo.rail!.right) - mm(grid.right)).toBeGreaterThanOrEqual(0);
      expect(mm(geo.rail!.right) - mm(grid.right)).toBeLessThan(4);
      // One plate, not two: the heading box and the stack box line up exactly,
      // so the navy reads as one frame around one thing.
      expect(geo.heading).toBeTruthy();
      expect(Math.abs(mm(geo.heading!.left) - mm(grid.left))).toBeLessThan(0.4);
      expect(Math.abs(mm(geo.heading!.width) - mm(grid.width))).toBeLessThan(0.4);
      expect(mm(grid.top) - mm(geo.heading!.bottom)).toBeLessThan(0.4);

      // The port the owner asked for: 32 mm, the size the letter-pad door draws.
      expect(mm(widest)).toBeGreaterThan(30);
      expect(mm(widest)).toBeLessThan(34);
    } finally {
      await browser.close();
    }
  }, 90_000);

  it("keeps four 32mm pictures on the one page the report already fills", async () => {
    const rendered = renderReportDocument(await model4(), resolvePresentationTemplate("care-classic"));
    const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-setuid-sandbox"] });
    try {
      const page = await browser.newPage();
      await page.emulateMedia({ media: "print" });
      await page.setViewportSize({ width: 794, height: 1123 });
      await page.setContent(rendered, { waitUntil: "networkidle" });
      const pdf = await page.pdf({ printBackground: true, preferCSSPageSize: true });
      expect(pdfPageCount(Buffer.from(pdf))).toBe(1);
    } finally {
      await browser.close();
    }
  }, 90_000);
});

async function model4(): Promise<ReportDocumentModel> {
  return model(await images(4));
}
