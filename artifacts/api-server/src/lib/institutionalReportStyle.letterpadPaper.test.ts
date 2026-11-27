/**
 * "WE USE PLAIN A4 PAPER & PREPRINTED LETTERPAD … WHEN HEADER OFF SHOULD PRINT THE
 * REPORT WITH HEADER BLANK, BECAUSE PREPRINTED LETTER PAD WILL HAVE IT" — the
 * owner, 27 Nov, who then supplied the pad itself (`CARE LETTERPAD A4.pdf`, a scan
 * of a real sheet) so the band could be measured instead of argued about.
 *
 * The switch has always had one effect: delete the header. Deleting it deletes its
 * height too, and the report moves up into the space the paper already carries.
 * Measured on the scan — whose page is US Letter, 279.4 mm tall, so every
 * position below is multiplied by 297 / 279.4 — the pad prints its wordmark down
 * to a 28.4 mm baseline, its address line at 34.2 mm and its phone / e-mail line
 * at 40.6 mm. `PAD_LAST_INK_MM` below is 44.5 mm: that last baseline plus its
 * whole glyph box, a deliberately conservative figure, because a scan's
 * invisible text layer only names the lines the OCR recognised. Measured here,
 * the collapsed header
 * put the PATIENT ROW's first baseline at 15.3 mm — the patient's name printed
 * across the clinic's own logo, and the findings under it across the address.
 *
 * The fix is `headerCfg.blank`: the ink goes, the band stays. The reservation is
 * `CARE_LETTERPAD_PREPRINTED_HEADER_MM`, and the geometry tests below are what
 * tie that number to the sheet rather than to taste.
 *
 * `show: false` is untouched on purpose. It means something else — a template
 * author designed a layout with no header band at all, and the studio exposes it
 * as a switch (PresentationTemplateStudio). One field, one meaning.
 */
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { chromium } from "playwright";
import {
  CARE_LETTERPAD,
  CARE_LETTERPAD_PREPRINTED_FOOT_MM,
  CARE_LETTERPAD_PREPRINTED_HEADER_MM,
  defaultHeaderCfg,
  renderReportDocument,
  resolvePresentationTemplate,
  type ReportDocumentModel,
  type RenderableTemplate,
} from "./reportPresentation";
import { buildReportSurfaceCss, DEFAULT_INSTITUTIONAL_STYLE, withLetterpadHeader } from "./institutionalReportStyle";

const TEMPLATE = resolvePresentationTemplate("care-classic");
const CSS = buildReportSurfaceCss(TEMPLATE, { ...DEFAULT_INSTITUTIONAL_STYLE } as never, {}, null);

/** Header OFF as the switch behaved before this change: no ink, and no band. */
const COLLAPSED: RenderableTemplate = {
  ...TEMPLATE,
  headerCfg: { ...defaultHeaderCfg(TEMPLATE), show: false },
};

/** The `@page` top margin, in mm — the renderer's own `4mm 6mm 3mm 6mm`. Physical
 *  positions on the sheet are render positions plus this, which is how the numbers
 *  below are compared with the scan. */
const PAGE_TOP_MARGIN_MM = 4;

/** The pad's own printed header, as measured on the owner's scan — the wordmark
 *  baselines at 28.4 mm, the address line at 34.2 and the phone / e-mail line at
 *  40.6 with 3.9 mm of glyph. 44.5 is that last line's baseline plus its full
 *  glyph box, deliberately above anything the scan's text layer named: an OCR
 *  layer only lists what the scan recognised, so a missed line would show up as
 *  a report starting on top of it. */
const PAD_LAST_INK_MM = 44.5;

function model(): ReportDocumentModel {
  return {
    reportNumber: "RPT-20261127-011",
    studyTitle: "USG ABDOMEN (PLAIN)",
    typeLabel: "RADIOLOGY",
    statusLabel: "SIGNED",
    clinic: { name: "Care Diagnostics", address: "Deoghar", phone: "06432-1234" },
    patientRows: [
      { label: "Patient", value: "Test Patient" },
      { label: "Age / Sex", value: "42y / F" },
    ],
    bodyHtml: `<div class="section-heading">FINDINGS</div>\n<p>Liver, spleen, pancreas and both kidneys are normal in size and echo pattern. No calculus, no free fluid.</p>`,
    stamp: { kind: "verified", label: "SIGNED on 27/11/2026" },
    signatures: [{
      name: "Dr. Test Signer",
      qualification: "MD (Radiodiagnosis)",
      registrationNo: "REG-12345",
      label: "Signed:",
      whenLabel: "27/11/2026, 10:00 am",
    }],
    generatedAtLabel: "27/11/2026, 10:00 am",
  };
}

function html(template: RenderableTemplate): string {
  return renderReportDocument(model(), template, { customCss: CSS });
}

/** The document minus its stylesheet. The letter-pad CSS block names every class
 *  it can style whether or not the page uses them, so a claim about what is
 *  PRINTED has to be a claim about the markup. */
function markup(template: RenderableTemplate): string {
  const out = html(template);
  return out.slice(out.indexOf("</style>"));
}

describe("the Header switch is a paper choice, not a layout choice", () => {
  it("OFF leaves the band standing and puts no clinic ink in it", () => {
    const pad = markup(withLetterpadHeader(TEMPLATE, false));
    expect(pad).toContain(`<div class="hdr hdr-blank" aria-hidden="true"></div>`);
    // The words the pad already prints. Their markup is gone, not hidden, so a
    // signed report cannot carry them in its HTML and in its text layer either.
    expect(pad).not.toContain("letterpad-bill");
    expect(pad).not.toContain(CARE_LETTERPAD.addressLine1);
    expect(pad).not.toContain(CARE_LETTERPAD.phones);
    // The hairline under the software header sits at 28 mm, inside the pad's
    // wordmark, so it goes with the ink.
    expect(pad).not.toContain(`class="hdr-rule"`);
  });

  it("reserves exactly the band the measurement says the pad prints into", () => {
    const pad = html(withLetterpadHeader(TEMPLATE, false));
    expect(pad).toContain(`.hdr.hdr-blank { height: ${CARE_LETTERPAD_PREPRINTED_HEADER_MM}mm; }`);
    // And the constant is the measured one, not a number that can drift under the
    // geometry test without anyone noticing which of the two is wrong.
    expect(CARE_LETTERPAD_PREPRINTED_HEADER_MM).toBeGreaterThanOrEqual(PAD_LAST_INK_MM - PAGE_TOP_MARGIN_MM);
  });

  it("ON, and a signature that captured nothing, print the bytes they always did", () => {
    // The default the clinic has lived with: the software draws the letterhead.
    expect(html(withLetterpadHeader(TEMPLATE, true))).toBe(html(TEMPLATE));
    // Reports signed before this capture existed, and a signature block that names
    // no account, are the same document as before.
    expect(html(withLetterpadHeader(TEMPLATE, null))).toBe(html(TEMPLATE));
  });

  it("does not touch a template that has no pre-printed sibling", () => {
    // A clinic-branded template prints the CRM's own name and address. No pad of
    // CARE's is behind it, so the switch has nothing to stay out of.
    const clinic = { ...TEMPLATE, letterhead: { kind: "clinic" as const } };
    expect(html(withLetterpadHeader(clinic, false))).toBe(html(clinic));
  });

  it("keeps `show: false` meaning the layout choice it already meant", () => {
    // The template studio's header switch: the author wants no header band at all,
    // so the band collapses. Overloading that with the paper choice is what made
    // the pad misprint, and the two must stay distinguishable.
    const out = markup(COLLAPSED);
    expect(out).not.toContain(`hdr hdr-blank`);
    expect(out).not.toContain("letterpad-bill");
  });
});

/** The pad's own foot, measured on the owner's scan the same way as the header —
 *  FIRST INK, not baseline. The printed name baselines at 264.3 mm with 5.2 mm of
 *  glyph, so its capitals start at 260.5; behind that the degree at 269.0, the
 *  navy services bar at 275.7 and 281.2 – 283.3 and the disclaimer running to
 *  292.0. (The scan's page is US Letter, 279.4 mm tall, so its positions are
 *  multiplied by 297 / 279.4 to land on A4.) */
const PAD_FOOT_FIRST_INK_MM = 260.5;

/** Air the mark's own bottom edge keeps above that first ink. */
const PAD_FOOT_AIR_MM = 1.5;

/** The renderer's own bottom page margin, from `@page margin: 4mm 6mm 3mm 6mm`. */
const PAGE_BOTTOM_MARGIN_MM = 3;

/** A 1 × 1 PNG. The mark's own pixels are irrelevant here — the box it is drawn
 *  in has a fixed height (`.sigbox .sigimg { height: 50px }`), which is what the
 *  geometry below measures. */
const MARK = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8DwHwAABQAB4F+/ygAAAABJRU5ErkJggg==";

/** The report the clinic actually signs: a record that carries the mark. */
function signedModel(): ReportDocumentModel {
  const m = model();
  return { ...m, signatures: [{ ...m.signatures[0]!, imageDataUrl: MARK }] };
}

function signedHtml(template: RenderableTemplate): string {
  return renderReportDocument(signedModel(), template, { customCss: CSS });
}

function signedMarkup(template: RenderableTemplate): string {
  const out = signedHtml(template);
  return out.slice(out.indexOf("</style>"));
}

/** The signed document's markup with every inline data URL replaced by a token.
 *  Used only against the committed pre-change bytes, where the picture a page
 *  embeds is not the thing being compared. */
function elidedMarkup(template: RenderableTemplate): string {
  const out = signedHtml(template);
  return out.slice(out.indexOf("</style>"))
    .replace(/data:[^"'()\s]+/g, "<data-url>")
    .replace(/\s+$/g, "\n");
}

/** A report that carries no signature record at all — an unsigned draft, or a
 *  signed one from before the mark was captured. This is the only shape where
 *  the renderer gets to choose a name for the band, so it is the shape the
 *  substitution test has to use; a model that already names a signer never
 *  reaches that branch on either paper. */
function bareHtml(template: RenderableTemplate): string {
  return renderReportDocument({ ...model(), signatures: [] }, template, { customCss: CSS });
}

function bareMarkup(template: RenderableTemplate): string {
  const out = bareHtml(template);
  return out.slice(out.indexOf("</style>"));
}

describe("the pad's foot band is the sign alone", () => {
  // "FOOTER BAND ON PAD SHOULD ONLY HAVE SIGN BECAUSE ITS ALREADY PRE PRINTED
  // WITH DR. SUGANDHA PRIYADARSHINI WITH DEGREE" — the owner, 27 Nov, the same
  // sitting that produced the header measurement above. The pad's foot is the
  // mirror image of its header: name, degree, services bar and disclaimer are
  // printed on the sheet, and the software's band printed all four again,
  // slightly out of register, over them.
  it("draws the mark and nothing else, on pre-printed paper", () => {
    const band = signedMarkup(withLetterpadHeader(TEMPLATE, false));
    expect(band).toContain(`class="sigimg"`);
    // The identity the paper carries, gone from the bytes rather than hidden: a
    // `display: none` would still put her name in the emailed PDF's text layer,
    // the PACS copy and the public link, which are these same bytes.
    expect(band).not.toContain(`class="signame"`);
    expect(band).not.toContain("Dr. Test Signer");
    expect(band).not.toContain("MD (Radiodiagnosis)");
    expect(band).not.toContain("Reg. No:");
    expect(band).not.toContain("Signed:");
    // The bar and the disclaimer, likewise pre-printed.
    expect(band).not.toContain("letterpad-services");
    expect(band).not.toContain("letterpad-disclaimer");
    expect(band).not.toContain(CARE_LETTERPAD.servicesRow1);
    expect(band).not.toContain(CARE_LETTERPAD.disclaimer);
  });

  it("reserves the foot the measurement says the pad prints into", () => {
    const band = signedMarkup(withLetterpadHeader(TEMPLATE, false));
    // Deleting the duplicated ink is only half the fix: the band is bottom-
    // anchored, so without this the mark slides DOWN onto the printed services
    // bar. The geometry test below is what ties the reserve to the sheet.
    expect(band).toContain(`<div class="letterpad-foot-gap" aria-hidden="true"></div>`);
    expect(signedHtml(withLetterpadHeader(TEMPLATE, false))).toContain(
      `.letterpad-foot-gap { height: ${CARE_LETTERPAD_PREPRINTED_FOOT_MM}mm; }`,
    );
    // The reserve covers the paper's own foot, measured from the bottom edge of
    // the printable area to the pad's FIRST ink rather than to the name's
    // baseline — the mark's box ends on this line, so a baseline here would put
    // the bottom of the mark inside the printed capitals.
    const printableBottomMm = 297 - PAGE_BOTTOM_MARGIN_MM;
    expect(CARE_LETTERPAD_PREPRINTED_FOOT_MM)
      .toBeGreaterThanOrEqual(printableBottomMm - PAD_FOOT_FIRST_INK_MM);
    // …and is not larger than that plus the air, because every extra millimetre
    // is body the last page loses. The ink this gap replaces measured the same
    // 33.5 mm, so what the band really costs the layout is the air.
    expect(CARE_LETTERPAD_PREPRINTED_FOOT_MM)
      .toBe(printableBottomMm - PAD_FOOT_FIRST_INK_MM + PAD_FOOT_AIR_MM);
  });

  it("leaves the whole foot standing on plain A4, same signature and all", () => {
    // The control. Nothing about this report changes because one switch two
    // doors away went OFF: on paper that pre-prints nothing, every line the
    // software draws is the only copy of it.
    const plain = signedMarkup(TEMPLATE);
    expect(plain).toContain("Dr. Test Signer");
    expect(plain).toContain("MD (Radiodiagnosis)");
    expect(plain).toContain("Reg. No: REG-12345");
    expect(plain).toContain("letterpad-services");
    expect(plain).toContain(CARE_LETTERPAD.servicesRow1);
    // Escaped on the page, so compared on a clause that carries no `&`.
    expect(plain).toContain("not for medico-legal purpose");
    expect(plain).not.toContain("letterpad-foot-gap");
    expect(signedHtml(TEMPLATE)).not.toContain(".letterpad-foot-gap {");
    // And the document is byte-for-byte what it was before this switch existed.
    expect(signedHtml(withLetterpadHeader(TEMPLATE, true))).toBe(signedHtml(TEMPLATE));
    expect(signedHtml(withLetterpadHeader(TEMPLATE, null))).toBe(signedHtml(TEMPLATE));
  });

  it("leaves the plain-paper document byte-for-byte the bytes main renders", () => {
    // A within-run control cannot catch a change that moves BOTH arms of the
    // paper switch, and a `before` read from a ref would move under the test.
    // So the pre-change document is committed as bytes: produced by the renderer
    // at `5b242cf05` for this exact model, with its inline data URLs elided
    // because the letter-pad logo is a several-hundred-kilobyte blob and what
    // matters here is the structure the page emits.
    const before = readFileSync(new URL("./fixtures/letterpadPlainBefore.html", import.meta.url), "utf8");
    expect(elidedMarkup(TEMPLATE)).toBe(before);
  });

  it("substitutes no name on pad paper when the report carries no mark", () => {
    // The pad's printed name is the identity here, so the band stays empty —
    // and with nothing to lift, the reserve goes too: an empty 35 mm band is
    // body the last page would lose for nothing.
    const band = bareMarkup(withLetterpadHeader(TEMPLATE, false));
    expect(band).not.toContain(CARE_LETTERPAD.radiologist);
    expect(band).not.toContain(CARE_LETTERPAD.credentials);
    expect(band).not.toContain("letterpad-foot-gap");
    // Plain A4 still falls back to the chrome's radiologist, as it always did.
    expect(bareMarkup(TEMPLATE)).toContain(CARE_LETTERPAD.radiologist);
    expect(bareMarkup(TEMPLATE)).toContain("Signed:");
  });

  it("still says NOT SIGNED, because that is not an identity", () => {
    const m = { ...model(), signerUnsigned: true };
    const out = renderReportDocument(m, withLetterpadHeader(TEMPLATE, false), { customCss: CSS });
    const band = out.slice(out.indexOf("</style>"));
    expect(band).toContain(`class="signot"`);
    expect(band).toContain("NOT SIGNED");
    expect(band).toContain(`class="letterpad-foot-gap"`);
    expect(band).not.toContain("letterpad-services");
  });

  it("does not touch a template that has no pre-printed sibling", () => {
    // A clinic-branded template is not the pad's layout at all: it draws the CRM's
    // own name and address and a plain footer, so the paper switch has nothing to
    // stay out of and the document is byte-for-byte the one it always was.
    const clinic = { ...TEMPLATE, letterhead: { kind: "clinic" as const } };
    const band = signedMarkup(withLetterpadHeader(clinic, false));
    expect(band).toContain("Dr. Test Signer");
    expect(band).toContain(`class="signame"`);
    expect(band).not.toContain("letterpad-foot-gap");
    expect(band).toBe(signedMarkup(clinic));
  });
});

function hasChromium(): boolean {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

// The measurement runs in the page, so it is written against the smallest DOM
// shape it touches rather than against a `dom` lib this package does not compile.
type BrowserRect = { top: number; bottom: number };
type BrowserNode = { getBoundingClientRect: () => BrowserRect };
type BrowserDocument = { querySelector: (sel: string) => BrowserNode | null };

/** The patient row is the first thing the printer puts ink on under the header
 *  band, so its top is what has to clear the pad's pre-printed lines. */
function patientRowTopPx(): number {
  const doc = (globalThis as unknown as { document: BrowserDocument }).document;
  const el = doc.querySelector(".patient-section");
  if (!el) throw new Error("no patient row rendered");
  return el.getBoundingClientRect().top;
}

/** The mark's own box, not the image inside it: `.sigbox .sigimg` has a fixed
 *  height, so its bottom edge is where the ink the printer lays down for the
 *  signature ends, whatever pixels the account uploaded. */
function markBottomPx(): number {
  const doc = (globalThis as unknown as { document: BrowserDocument }).document;
  const el = doc.querySelector(".letterpad .sigimg");
  if (!el) throw new Error("no signature mark rendered");
  return el.getBoundingClientRect().bottom;
}

describe.skipIf(!hasChromium())("where the report lands on the pad (Chromium)", () => {
  /** The top of the first thing the printer puts ink on, in mm from the sheet edge. */
  async function firstInkTopMm(browser: Awaited<ReturnType<typeof chromium.launch>>, template: RenderableTemplate): Promise<number> {
    const page = await browser.newPage();
    await page.emulateMedia({ media: "print" });
    await page.setViewportSize({ width: 794, height: 1123 });
    await page.setContent(html(template), { waitUntil: "load" });
    const pxPerMm = 96 / 25.4;
    const top = await page.evaluate(patientRowTopPx) / pxPerMm;
    await page.close();
    return Math.round((top + PAGE_TOP_MARGIN_MM) * 10) / 10;
  }

  it("starts the report below the pad's own printed header, and did not before", async () => {
    const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-setuid-sandbox"] });
    try {
      const before = await firstInkTopMm(browser, COLLAPSED);
      const after = await firstInkTopMm(browser, withLetterpadHeader(TEMPLATE, false));

      // The defect, as a gate: Header OFF used to print the patient's name into
      // the pad's wordmark, which ends at 28.4 mm.
      expect(before).toBeLessThan(28.4);
      // And now the first line of the report starts clear of every line the pad
      // pre-prints, including the phone / e-mail block at 40.6 – 44.5 mm.
      expect(after).toBeGreaterThan(PAD_LAST_INK_MM);
      // ON is the plain-paper path and is unchanged: its own letterhead occupies
      // the band, and the report starts under it.
      expect(await firstInkTopMm(browser, TEMPLATE)).toBeLessThan(PAD_LAST_INK_MM);
    } finally {
      await browser.close();
    }
  }, 120_000);

  /** The bottom edge of the box the signature mark is drawn in, mm from the
   *  sheet's top edge. The band is bottom-anchored, so this is where the mark
   *  ends up on the paper. */
  async function markBottomMm(
    browser: Awaited<ReturnType<typeof chromium.launch>>,
    document: string,
  ): Promise<number> {
    const page = await browser.newPage();
    await page.emulateMedia({ media: "print" });
    await page.setViewportSize({ width: 794, height: 1123 });
    await page.setContent(document, { waitUntil: "load" });
    const pxPerMm = 96 / 25.4;
    const bottom = await page.evaluate(markBottomPx) / pxPerMm;
    await page.close();
    return Math.round((bottom + PAGE_TOP_MARGIN_MM) * 10) / 10;
  }

  it("keeps the mark out of the pad's printed foot, and shows what emptying the band alone would have done", async () => {
    const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-setuid-sandbox"] });
    try {
      const pad = await markBottomMm(browser, signedHtml(withLetterpadHeader(TEMPLATE, false)));
      // The paper's own ink starts at 260.5 mm — the printed name's capitals,
      // not its baseline — and the mark's box has to stop above it.
      expect(pad).toBeLessThan(PAD_FOOT_FIRST_INK_MM);
      // …and not because the mark moved off the sheet: it still rides at the
      // bottom of the body, where the clinic reads a signature.
      expect(pad).toBeGreaterThan(240);

      // The counterfactual the reserve exists to prevent: a band that carries
      // the mark and nothing else, with no reserve, is bottom-anchored and
      // lands the mark at the printable edge — 294 mm, i.e. inside the pad's
      // printed services bar and disclaimer. `footerCfg.show: false` produces
      // exactly that shape of band on the plain-paper path, so this measures the
      // layout rather than asserting the arithmetic.
      const unreserved: RenderableTemplate = { ...TEMPLATE, footerCfg: { show: false } };
      const naive = await markBottomMm(browser, signedHtml(unreserved));
      expect(naive).toBeGreaterThan(PAD_FOOT_FIRST_INK_MM);
    } finally {
      await browser.close();
    }
  }, 120_000);
});
