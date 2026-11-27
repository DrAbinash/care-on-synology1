/**
 * "WE USE PLAIN A4 PAPER & PREPRINTED LETTERPAD … WHEN HEADER OFF SHOULD PRINT THE
 * REPORT WITH HEADER BLANK, BECAUSE PREPRINTED LETTER PAD WILL HAVE IT" — the
 * owner, 27 Nov, who then supplied the pad itself (`CARE LETTERPAD A4.pdf`, a scan
 * of a real sheet) so the band could be measured instead of argued about.
 *
 * The switch has always had one effect: delete the header. Deleting it deletes its
 * height too, and the report moves up into the space the paper already carries.
 * Measured on the scan, the pad prints its own wordmark at 18.5 – 28.4 mm from the
 * top edge, its address line at 34.2 mm and its phone / e-mail lines at 40.6 mm,
 * so the last pre-printed ink is at 44.5 mm. Measured here, the collapsed header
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
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { chromium } from "playwright";
import {
  CARE_LETTERPAD,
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

/** The pad's own printed header, as measured on the owner's scan. */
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

function hasChromium(): boolean {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

// The measurement runs in the page, so it is written against the smallest DOM
// shape it touches rather than against a `dom` lib this package does not compile.
type BrowserNode = { getBoundingClientRect: () => { top: number } };
type BrowserDocument = { querySelector: (sel: string) => BrowserNode | null };

/** The patient row is the first thing the printer puts ink on under the header
 *  band, so its top is what has to clear the pad's pre-printed lines. */
function patientRowTopPx(): number {
  const doc = (globalThis as unknown as { document: BrowserDocument }).document;
  const el = doc.querySelector(".patient-section");
  if (!el) throw new Error("no patient row rendered");
  return el.getBoundingClientRect().top;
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
});
