// ============================================================================
// Film PDF — assemble rendered JPEG sheets into a multi-page PDF.
//
// CARE has no other server-side PDF writer it can rely on: sharp (0.34.5) has
// no `.pdf()` output — probed, it answered "sharp(...).pdf is not a function" —
// the report path needs a headless Chromium (lib/htmlToPdf.ts measured absent
// from the production image until the Dockerfile change) and the PDF/A path
// needs Ghostscript (probed on the NAS host: "gs=no"). An electronic film
// arrives as 1-9 JPEG sheets, so the container needs to open in a browser with
// no external process available to fail.
//
// A JPEG-only PDF is the one PDF subset that needs no compression code:
// /Filter /DCTDecode takes the JPEG bytes verbatim. Pages are fixed to A4
// portrait so the film prints and tiles like any other report, each sheet
// scaled to fit and centred.
// ============================================================================

/** A4 portrait in PDF units (1/72 inch). */
export const A4_PORTRAIT_PT = { width: 595.276, height: 841.89 } as const;

export interface FilmPdfPage {
  /** JPEG-encoded image, embedded byte-for-byte. */
  jpeg: Buffer;
  width: number;
  height: number;
  /**
   * Colour components in the JPEG, taken from its own metadata rather than
   * assumed. Orthanc renders a monochrome MR film as a 1-channel grayscale JPEG
   * (measured: `ch=1 space=b-w`), while sharp 0.34.5 re-encodes even a
   * `.grayscale()` input as 3-channel sRGB (measured: `channels=3 space=srgb`),
   * so a sheet that went through `renderFilmPages` arrives as 3 and a raw
   * Orthanc sheet arrives as 1. The colourspace has to match the bytes.
   */
  channels?: number;
}

/** PDF number: fixed notation, no exponent, no trailing zeros. */
function num(v: number): string {
  return (Math.round(v * 1000) / 1000).toFixed(3).replace(/0+$/, "").replace(/\.$/, "") || "0";
}

/**
 * Place the sheet inside the page preserving aspect, centred on both axes.
 * Pure — the geometry is the contract the tests assert.
 */
export function fitPage(
  px: number,
  py: number,
  box: { width: number; height: number } = A4_PORTRAIT_PT,
): { drawWidth: number; drawHeight: number; offsetX: number; offsetY: number } {
  if (px <= 0 || py <= 0) return { drawWidth: 0, drawHeight: 0, offsetX: 0, offsetY: 0 };
  const scale = Math.min(box.width / px, box.height / py);
  const drawWidth = px * scale;
  const drawHeight = py * scale;
  return {
    drawWidth,
    drawHeight,
    offsetX: (box.width - drawWidth) / 2,
    offsetY: (box.height - drawHeight) / 2,
  };
}

/** `<< /K V ... >>` — entries are pre-rendered "/Key Value" strings. */
function dict(entries: string[]): string {
  return `<< ${entries.join(" ")} >>`;
}

/** An indirect object: `${n} 0 obj` + body + `endobj`, as one buffer. */
function object(n: number, body: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(`${n} 0 obj\n`, "latin1"),
    body,
    Buffer.from("endobj\n", "latin1"),
  ]);
}

/** A dictionary object. */
function dictObject(n: number, entries: string[]): Buffer {
  return object(n, Buffer.from(`${dict(entries)}\n`, "latin1"));
}

/** PDF colourspace for a JPEG of `channels` components. CMYK films are refused, not mislabelled. */
export function filmPageColorSpace(channels = 3): { colorSpace: string; colorTransform?: number } {
  if (channels === 1) return { colorSpace: "/DeviceGray" };
  if (channels === 3) return { colorSpace: "/DeviceRGB", colorTransform: 1 };
  throw new Error(`film pdf cannot embed a ${channels}-component JPEG`);
}

/**
 * A stream object. /Length is the exact byte count between "stream\n" and the
 * "\n" that precedes "endstream", which is why the stream is never stringified.
 */
function streamObject(n: number, entries: string[], stream: Buffer): Buffer {
  return object(n, Buffer.concat([
    Buffer.from(`${dict([...entries, `/Length ${stream.length}`])}\nstream\n`, "latin1"),
    stream,
    Buffer.from("\nendstream\n", "latin1"),
  ]));
}

export function buildFilmPdf(pages: FilmPdfPage[]): Buffer {
  if (pages.length === 0) throw new Error("film pdf needs at least one page");

  // Object numbering is assigned up front so /Parent and /Kids can reference
  // each other: 1 catalog, 2 pages, then (page, content, image) per sheet.
  const pageObj = (i: number) => 3 + i * 3;
  const contentObj = (i: number) => 4 + i * 3;
  const imageObj = (i: number) => 5 + i * 3;

  const objects: Buffer[] = [];
  objects.push(dictObject(1, ["/Type /Catalog", "/Pages 2 0 R"]));
  objects.push(dictObject(2, [
    "/Type /Pages",
    `/Count ${pages.length}`,
    `/Kids [${pages.map((_, i) => `${pageObj(i)} 0 R`).join(" ")}]`,
  ]));

  pages.forEach((page, i) => {
    const fit = fitPage(page.width, page.height, A4_PORTRAIT_PT);
    const cs = filmPageColorSpace(page.channels);
    objects.push(dictObject(pageObj(i), [
      "/Type /Page",
      "/Parent 2 0 R",
      `/MediaBox [0 0 ${num(A4_PORTRAIT_PT.width)} ${num(A4_PORTRAIT_PT.height)}]`,
      `/Resources ${dict([`/XObject << /Im0 ${imageObj(i)} 0 R >>`, "/ProcSet [/PDF /ImageC]"])}`,
      `/Contents ${contentObj(i)} 0 R`,
    ]));
    objects.push(streamObject(contentObj(i), [], Buffer.from(
      `q ${num(fit.drawWidth)} 0 0 ${num(fit.drawHeight)} ${num(fit.offsetX)} ${num(fit.offsetY)} cm /Im0 Do Q\n`,
      "latin1",
    )));
    const csEntries = [`/ColorSpace ${cs.colorSpace}`, "/BitsPerComponent 8", "/Filter /DCTDecode"];
    if (cs.colorTransform !== undefined) csEntries.push(`/ColorTransform ${cs.colorTransform}`);
    objects.push(streamObject(imageObj(i), [
      "/Type /XObject",
      "/Subtype /Image",
      `/Width ${page.width}`,
      `/Height ${page.height}`,
      ...csEntries,
    ], page.jpeg));
  });

  const header = Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", "latin1");
  const offsets: number[] = [];
  let offset = header.length;
  for (const body of objects) {
    offsets.push(offset);
    offset += body.length;
  }

  const size = objects.length + 1;
  const xref = [
    `xref\n0 ${size}\n0000000000 65535 f \n`,
    ...offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`),
  ].join("");
  const trailer = `trailer\n${dict([`/Size ${size}`, "/Root 1 0 R"])}\nstartxref\n${offset}\n%%EOF\n`;

  return Buffer.concat([header, ...objects, Buffer.from(xref, "latin1"), Buffer.from(trailer, "latin1")]);
}
