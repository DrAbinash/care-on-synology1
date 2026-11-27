/**
 * "unsigned report pdf is in 1 page. as i signed, it became 2 page." — the owner's
 * first real Composer report, 27 Nov, and the reason the ± Font/Spacing steps are
 * frozen with a signature instead of being discarded by it.
 *
 * The mechanism is not the words and not the template. It is the signature band:
 * measured on his own two PDFs the same document with `DRAFT (not signed)` in that
 * slot occupies 17.2 mm of the sheet, and the same slot with a name, a
 * qualification, a registration number and a timestamp occupies 41.4 mm. +24.2 mm
 * on a letter-pad sheet whose height is pinned at 290 mm, with `break-inside:
 * avoid` on the footer, is enough to drag the whole band onto a second page. The
 * radiologist's answer to a report that will not fit is the stepper beside the Sign
 * button. Until this change the answer lived in browser state, so pressing Sign
 * threw it away and the signed PDF was re-typeset from the unfrozen default — the
 * one page he approved became two pages the moment he attested it.
 *
 * So this file holds the pair in the repo's own renderer, at the size the clinic's
 * Style row can be configured to: the same synthetic report, the same template, the
 * same words. Unsigned prints one page. Signed at no frozen size prints two — the
 * defect. Signed at the frozen `-2` the radiologist proofed it at prints one again.
 */
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { chromium } from "playwright";
import {
  renderReportDocument,
  resolvePresentationTemplate,
  type ReportDocumentModel,
} from "./reportPresentation";
import {
  buildReportSurfaceCss,
  DEFAULT_INSTITUTIONAL_STYLE,
  effectiveFormatNudge,
} from "./institutionalReportStyle";

const SENTENCE =
  "The parenchyma shows normal signal intensity throughout on the tested sequences, "
  + "with no acute infarct, no mass lesion, no abnormal enhancement and no restricted diffusion in the region examined.";

/** Fourteen findings is not a real report's length by accident: it is the shortest
 *  body measured above that still crosses the page when the signature band lands. */
const BODY = `<div class="section-heading">FINDINGS</div>\n`
  + Array.from({ length: 14 }, (_, i) => `<p>Finding ${i + 1}: ${SENTENCE}</p>`).join("\n");

/** The signed document: name, qualification, registration number and timestamp. */
function signedModel(): ReportDocumentModel {
  return {
    reportNumber: "RPT-20261127-009",
    studyTitle: "MRI BRAIN (PLAIN)",
    typeLabel: "RADIOLOGY",
    statusLabel: "SIGNED",
    clinic: { name: "Care Diagnostics", address: "Deoghar", phone: "06432-1234" },
    patientRows: [
      { label: "Patient", value: "Test Patient" },
      { label: "Age / Sex", value: "42y / F" },
    ],
    bodyHtml: BODY,
    stamp: { kind: "verified", label: "SIGNED on 27/11/2026" },
    signatures: [{
      name: "Dr. Asha Rao",
      qualification: "MD (Radiodiagnosis)",
      registrationNo: "REG-12345",
      label: "Signed:",
      whenLabel: "27/11/2026, 10:00 am",
    }],
    generatedAtLabel: "27/11/2026, 10:00 am",
  };
}

/** The same report before the signature: what the radiologist proofed. */
function draftModel(): ReportDocumentModel {
  return {
    ...signedModel(),
    statusLabel: "DRAFT",
    signerUnsigned: true,
    signatures: [],
    stamp: { kind: "draft", label: "DRAFT (not signed)" },
  };
}

/** The clinic's Style row on the large font tier — the setting that makes the
 *  signature band the last thing the sheet can hold. */
const STYLE = { ...DEFAULT_INSTITUTIONAL_STYLE, fontSize: "large" } as never;
const TEMPLATE = resolvePresentationTemplate("care-classic");

/** The CSS the print surface is built with, for one document at one size.
 *  `frozen` is what the freeze row carries; `live` what the URL asked for. */
function surfaceCss({ frozen, live, signed }: {
  frozen?: { fontSizeSteps?: number; spacingSteps?: number } | null;
  live?: { fontSizeSteps?: number; spacingSteps?: number } | null;
  signed: boolean;
}): string {
  return buildReportSurfaceCss(
    TEMPLATE, STYLE, {},
    effectiveFormatNudge({ frozenFormat: frozen ?? null, isSigned: signed, liveFormat: live ?? null }),
  );
}

function pdfPageCount(buf: Buffer): number {
  const text = buf.toString("latin1");
  const counts = [...text.matchAll(/\/Type\s*\/Pages\b[\s\S]{0,120}\/Count\s+(\d+)/g)]
    .map((m) => Number(m[1]))
    .filter((n) => Number.isFinite(n));
  return counts.length ? Math.max(...counts) : 0;
}

describe("the size a signature carries with it", () => {
  it("a frozen step reaches the signed surface exactly as it reached the draft", () => {
    // The freeze path and the request path must not compute the size twice. One
    // function decides it, so the signed page is built from the same CSS the
    // radiologist proofed — a difference here is a second page.
    for (const steps of [-4, -2, -1, 1, 2, 4]) {
      const proofed = surfaceCss({ live: { fontSizeSteps: steps, spacingSteps: 0 }, signed: false });
      const attested = surfaceCss({ frozen: { fontSizeSteps: steps, spacingSteps: 0 }, signed: true });
      expect(attested, `step ${steps} must survive signing`).toBe(proofed);
    }
  });

  it("a signed report with no frozen step emits no step, whatever the URL asks", () => {
    // Historical rows: a report signed before the steps were captured, or signed
    // without touching them, prints what it printed before this rule existed.
    const noCapture = surfaceCss({ frozen: null, live: { fontSizeSteps: -3, spacingSteps: -3 }, signed: true });
    expect(noCapture).toBe(surfaceCss({ signed: true }));
    expect(noCapture).not.toContain("calc(11pt");
    // And a draft in the same clinic does take the step, so the equality above is
    // the signature refusing a re-typeset, not the control being dead.
    expect(surfaceCss({ live: { fontSizeSteps: -3 }, signed: false })).not.toBe(noCapture);
  });

  it("a signed report with a frozen step still ignores a later request", () => {
    const attested = surfaceCss({ frozen: { fontSizeSteps: -2 }, live: { fontSizeSteps: 4, spacingSteps: 4 }, signed: true });
    expect(attested).toBe(surfaceCss({ frozen: { fontSizeSteps: -2 }, signed: true }));
    expect(attested).toBe(surfaceCss({ live: { fontSizeSteps: -2 }, signed: false }));
  });
});

function hasChromium(): boolean {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

describe.skipIf(!hasChromium())("what the signature costs, and what the frozen step saves (Chromium)", () => {
  it("keeps the report on the page it was signed at", async () => {
    const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-setuid-sandbox"] });
    async function pages(model: ReportDocumentModel, css: string): Promise<number> {
      const page = await browser.newPage();
      await page.emulateMedia({ media: "print" });
      await page.setViewportSize({ width: 794, height: 1123 });
      await page.setContent(renderReportDocument(model, TEMPLATE, { customCss: css }), { waitUntil: "load" });
      const n = pdfPageCount(Buffer.from(await page.pdf({ printBackground: true, preferCSSPageSize: true })));
      await page.close();
      return n;
    }
    try {
      const proofed = await pages(draftModel(), surfaceCss({ live: { fontSizeSteps: -2 }, signed: false }));
      const unattended = await pages(signedModel(), surfaceCss({ signed: true }));
      const attested = await pages(signedModel(), surfaceCss({ frozen: { fontSizeSteps: -2 }, signed: true }));

      // The owner's complaint, as a gate: signing alone — same words, same
      // template, same style row — put the document on a second page.
      expect(proofed).toBe(1);
      expect(unattended).toBe(2);
      // And the size he approved at that press is what the signed PDF now prints
      // at, which is what brings it back to one.
      expect(attested).toBe(1);
    } finally {
      await browser.close();
    }
  }, 120_000);
});
