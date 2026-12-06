// ============================================================================
// Film PDF writer contract — the bytes must be a PDF a viewer can actually open,
// so every assertion reads the produced document back rather than the input.
// ============================================================================
import { describe, it, expect } from "vitest";
import { buildFilmPdf, fitPage, filmPageColorSpace, A4_PORTRAIT_PT } from "./filmPdf";

/** A stand-in JPEG: buildFilmPdf embeds bytes without decoding them. */
function fakeJpeg(tag: string, size = 400): Buffer {
  const body = Buffer.alloc(size, 0x2b);
  return Buffer.concat([Buffer.from(`\xff\xd8${tag}`, "latin1"), body, Buffer.from("\xff\xd9", "latin1")]);
}

function text(pdf: Buffer): string {
  return pdf.toString("latin1");
}

/** Every indirect object offset in the xref table, as the file claims. */
function xrefEntries(pdf: Buffer): { startxref: number; entries: Array<{ offset: number; free: boolean }> } {
  const s = text(pdf);
  const m = s.match(/startxref\n(\d+)\n%%EOF/);
  expect(m, "startxref + %%EOF trailer").toBeTruthy();
  const startxref = Number(m![1]);
  const table = s.slice(startxref);
  const header = table.match(/^xref\n0 (\d+)\n/);
  expect(header, "xref keyword at startxref offset").toBeTruthy();
  const size = Number(header![1]);
  const lines = table.slice(header![0].length);
  const entries: Array<{ offset: number; free: boolean }> = [];
  for (let i = 0; i < size; i++) {
    const raw = lines.slice(i * 20, i * 20 + 20);
    expect(raw.length, `xref entry ${i} is 20 bytes`).toBe(20);
    entries.push({ offset: Number(raw.slice(0, 10)), free: raw[17] === "f" });
  }
  return { startxref, entries };
}

describe("filmPdf xref and object table", () => {
  it("points every xref entry at its own object header", () => {
    const pdf = buildFilmPdf([
      { jpeg: fakeJpeg("a"), width: 800, height: 1200 },
      { jpeg: fakeJpeg("b"), width: 1200, height: 800, channels: 1 },
      { jpeg: fakeJpeg("c"), width: 1000, height: 1000 },
    ]);
    const { entries } = xrefEntries(pdf);
    expect(entries[0].free).toBe(true);
    for (let n = 1; n < entries.length; n++) {
      const at = entries[n].offset;
      expect(text(pdf).slice(at, at + `${n} 0 obj`.length)).toBe(`${n} 0 obj`);
    }
  });

  it("declares one page per sheet and a /Root that resolves to the catalog", () => {
    const pdf = buildFilmPdf([
      { jpeg: fakeJpeg("x"), width: 800, height: 1200 },
      { jpeg: fakeJpeg("y"), width: 800, height: 1200 },
    ]);
    const s = text(pdf);
    const pages = s.match(/\/Type \/Page[^s]/g) ?? [];
    expect(pages).toHaveLength(2);
    expect(s).toMatch(/\/Type \/Pages \/Count 2 \/Kids \[3 0 R 6 0 R\]/);
    expect(s).toMatch(/\/Root 1 0 R/);
    expect(s.slice(xrefEntries(pdf).entries[1].offset)).toMatch(/^1 0 obj\n<< \/Type \/Catalog/);
  });

  it("starts with the binary-safe header and ends with %%EOF", () => {
    const pdf = buildFilmPdf([{ jpeg: fakeJpeg("h"), width: 10, height: 10 }]);
    expect(pdf.subarray(0, 9).toString("latin1")).toBe("%PDF-1.4\n");
    expect(pdf[9]).toBe(0x25);
    expect(pdf[10]).toBe(0xe2);
    expect(text(pdf).endsWith("%%EOF\n")).toBe(true);
  });

  it("refuses an empty film instead of writing a broken document", () => {
    expect(() => buildFilmPdf([])).toThrow(/at least one page/);
  });
});

describe("filmPdf image streams", () => {
  it("embeds the JPEG byte-for-byte and reports /Length as its exact size", () => {
    const jpeg = fakeJpeg("len", 1234);
    const pdf = buildFilmPdf([{ jpeg, width: 640, height: 480 }]);
    const s = text(pdf);
    expect(s).toContain(`/Length ${jpeg.length} >>`);
    const at = pdf.indexOf(jpeg);
    expect(at).toBeGreaterThan(-1);
    expect(pdf.subarray(at, at + jpeg.length).equals(jpeg)).toBe(true);
    expect(s.slice(s.lastIndexOf("/Subtype /Image"), at)).toContain(`/Length ${jpeg.length}`);
  });

  it("keeps /Width and /Height from the sheet, not from the page box", () => {
    const pdf = buildFilmPdf([{ jpeg: fakeJpeg("w"), width: 4199, height: 5099 }]);
    expect(text(pdf)).toContain("/Width 4199 /Height 5099");
  });

  it("labels a monochrome film DeviceGray and a colour film DeviceRGB", () => {
    const gray = text(buildFilmPdf([{ jpeg: fakeJpeg("g"), width: 100, height: 200, channels: 1 }]));
    expect(gray).toContain("/ColorSpace /DeviceGray");
    expect(gray).not.toContain("/ColorTransform");
    const rgb = text(buildFilmPdf([{ jpeg: fakeJpeg("r"), width: 100, height: 200, channels: 3 }]));
    expect(rgb).toContain("/ColorSpace /DeviceRGB");
    expect(rgb).toContain("/ColorTransform 1");
  });

  it("refuses a CMYK JPEG rather than mislabelling it", () => {
    expect(() => filmPageColorSpace(4)).toThrow(/cannot embed a 4-component/);
    expect(() => buildFilmPdf([{ jpeg: fakeJpeg("cmyk"), width: 100, height: 100, channels: 4 }])).toThrow();
  });
});

describe("filmPdf page geometry", () => {
  it("draws every sheet on A4 portrait", () => {
    const pdf = buildFilmPdf([{ jpeg: fakeJpeg("m"), width: 4199, height: 5099 }]);
    expect(text(pdf)).toContain(`/MediaBox [0 0 ${A4_PORTRAIT_PT.width} ${A4_PORTRAIT_PT.height}]`);
  });

  it("scales a portrait film to the page width and centres the leftover height", () => {
    const fit = fitPage(4199, 5099, A4_PORTRAIT_PT);
    expect(fit.drawWidth).toBeCloseTo(A4_PORTRAIT_PT.width, 3);
    expect(fit.drawHeight).toBeCloseTo(5099 * (A4_PORTRAIT_PT.width / 4199), 3);
    expect(fit.offsetX).toBeCloseTo(0, 3);
    expect(fit.offsetY).toBeCloseTo((A4_PORTRAIT_PT.height - fit.drawHeight) / 2, 3);
  });

  it("bounds a landscape sheet by the page width, not the height", () => {
    // A4 portrait is narrower than a landscape sheet, so width is the binding axis.
    const fit = fitPage(5099, 4199, A4_PORTRAIT_PT);
    expect(fit.drawWidth).toBeCloseTo(A4_PORTRAIT_PT.width, 3);
    expect(fit.offsetX).toBeCloseTo(0, 3);
    expect(fit.offsetY).toBeGreaterThan(0);
    expect(fit.drawHeight).toBeCloseTo(4199 * (A4_PORTRAIT_PT.width / 5099), 3);
  });

  it("bounds by whichever axis is tighter and centres the other", () => {
    const box = { width: 841.89, height: 595.276 };
    // Wider in aspect than the box → the width fills and the height is centred.
    const wide = fitPage(4000, 1000, box);
    expect(wide.drawWidth).toBeCloseTo(box.width, 3);
    expect(wide.drawHeight).toBeLessThan(box.height);
    expect(wide.offsetX).toBeCloseTo(0, 3);
    expect(wide.offsetY).toBeGreaterThan(0);
    // Taller in aspect than the box → the height fills and the width is centred.
    const tall = fitPage(1000, 4000, box);
    expect(tall.drawHeight).toBeCloseTo(box.height, 3);
    expect(tall.drawWidth).toBeLessThan(box.width);
    expect(tall.offsetY).toBeCloseTo(0, 3);
    expect(tall.offsetX).toBeGreaterThan(0);
  });

  it("never crops: the drawn rect stays inside the box on both axes", () => {
    for (const [w, h] of [[1000, 1000], [4000, 1000], [1000, 4000], [1, 1], [843, 1024]]) {
      const fit = fitPage(w, h, A4_PORTRAIT_PT);
      expect(fit.drawWidth).toBeLessThanOrEqual(A4_PORTRAIT_PT.width + 1e-6);
      expect(fit.drawHeight).toBeLessThanOrEqual(A4_PORTRAIT_PT.height + 1e-6);
      expect(fit.offsetX).toBeGreaterThanOrEqual(0);
      expect(fit.offsetY).toBeGreaterThanOrEqual(0);
    }
  });

  it("draws the cm matrix the fit computed", () => {
    const pdf = text(buildFilmPdf([{ jpeg: fakeJpeg("q"), width: 4199, height: 5099 }]));
    const fit = fitPage(4199, 5099, A4_PORTRAIT_PT);
    const m = pdf.match(/q ([\d.]+) 0 0 ([\d.]+) ([\d.]+) ([\d.]+) cm \/Im0 Do Q/);
    expect(m, "content stream has a cm matrix").toBeTruthy();
    expect(Number(m![1])).toBeCloseTo(fit.drawWidth, 2);
    expect(Number(m![2])).toBeCloseTo(fit.drawHeight, 2);
    expect(Number(m![3])).toBeCloseTo(fit.offsetX, 2);
    expect(Number(m![4])).toBeCloseTo(fit.offsetY, 2);
  });
});
