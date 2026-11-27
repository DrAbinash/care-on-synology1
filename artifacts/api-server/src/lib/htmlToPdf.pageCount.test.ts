/**
 * The page-count door, in the renderer's own terms.
 *
 * What this file holds and why each arm is where it is:
 *
 *  - The number must come from a real paginator. A workstation-side height model
 *    was measured against this repo's renderer over 48 synthetic letter-pad
 *    reports and missed on 3, every one of them SHORT (the document really broke
 *    onto a sheet the arithmetic had not paid for). So the arms below ask the
 *    server's Chromium, over `preferCSSPageSize`, and refuse anything that is not
 *    its answer — including the answer "0", which is this reader failing, not an
 *    empty report.
 *  - The signature arm is the owner's own complaint, reproduced through the new
 *    door rather than restated: the same report, the same words, the same Style
 *    row, counted unsigned, then signed at the size nobody froze, then signed at
 *    the step he proofed it at. One sheet, two sheets, one sheet again — and the
 *    readout's whole job is to have shown the middle number before he pressed
 *    Sign, not after.
 *  - The two refusal arms are the box's own limits: an image with no Chromium and
 *    one count already holding the browser. Both are named, and neither prints a
 *    number.
 *  - The door-order pins are about what a count must NEVER do: reach a share row,
 *    a delivered stamp or the delivery audit. Same shape as the existing PDF-door
 *    pins in `htmlToPdf.capability.test.ts`, because the fact is an order inside
 *    one route, not a string anywhere in the file.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { chromium } from "playwright";
import {
  PageCountBusy,
  PdfRendererUnavailable,
  pdfPageCount,
  resetPageCountStateForTests,
  resetPdfRendererProbeForTests,
  renderHtmlPageCount,
} from "./htmlToPdf";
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

const here = dirname(fileURLToPath(import.meta.url));
const readSrc = (rel: string) => readFileSync(join(here, rel), "utf8").replace(/\r\n/g, "\n");

function hasChromium(): boolean {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

/** One A4 sheet of prose that has nowhere to go but one page. */
const ONE_PAGE = `<!doctype html><html><head><style>@page{size:A4;margin:15mm}</style></head>
<body><h1>MRI BRAIN</h1><p>No acute intracranial abnormality.</p></body></html>`;

/** Three sheets the paginator must break on purpose, not on arithmetic. */
const THREE_PAGES = `<!doctype html><html><head><style>@page{size:A4;margin:15mm}
.sheet{height:200mm;page-break-after:always}</style></head>
<body><div class="sheet">one</div><div class="sheet">two</div><div class="sheet">three</div></body></html>`;

describe("pdfPageCount reads what the PDF states about itself", () => {
  it("has no count to report for bytes with no page tree", () => {
    // The number `renderHtmlPageCount` refuses rather than showing. A document
    // this reader cannot count is not a zero-page document.
    expect(pdfPageCount(Buffer.from("%PDF-1.4\nno page tree here", "latin1"))).toBe(0);
  });

  it("reads the largest page tree the bytes carry", () => {
    const pdf = Buffer.from(
      "<< /Type /Pages /Kids [1 0 R] /Count 1 >>\n<< /Type /Pages /Kids [2 0 R 3 0] /Count 2 >>",
      "latin1",
    );
    expect(pdfPageCount(pdf)).toBe(2);
  });
});

describe("the page-count door's own refusals", () => {
  beforeEach(() => {
    resetPdfRendererProbeForTests();
    resetPageCountStateForTests();
    delete process.env.CARE_CHROMIUM_PATH;
  });

  it("refuses with the renderer's named reason when the image has no browser", async () => {
    // The operator override selects a binary that is not there: the same refusal
    // the PDF doors give, reached through the count path rather than the deliver
    // path, and no number is produced on the way.
    process.env.CARE_CHROMIUM_PATH = join(here, "no-such-binary");
    const err = await renderHtmlPageCount(ONE_PAGE).catch((e) => e);
    expect(err).toBeInstanceOf(PdfRendererUnavailable);
    expect((err as PdfRendererUnavailable).pdfRendererFailure).toBe("no_browser");
  });

  it("carries no patient text in the busy refusal", () => {
    const err = new PageCountBusy();
    expect(err.code).toBe("PAGE_COUNT_BUSY");
    expect(err.message).toBe("A page count is already being rendered. Try again in a moment.");
  });
});

describe.skipIf(!hasChromium())("the count a real paginator gives (Chromium)", () => {
  beforeEach(() => {
    resetPdfRendererProbeForTests();
    resetPageCountStateForTests();
    delete process.env.CARE_CHROMIUM_PATH;
  });

  it("counts one sheet for a report that stays on one", async () => {
    expect(await renderHtmlPageCount(ONE_PAGE)).toEqual({ pages: 1, cached: false });
  }, 120_000);

  it("counts the sheets the browser actually breaks the document into", async () => {
    expect(await renderHtmlPageCount(THREE_PAGES)).toEqual({ pages: 3, cached: false });
  }, 120_000);

  it("measures a document once and reuses its own answer", async () => {
    const first = await renderHtmlPageCount(ONE_PAGE);
    const again = await renderHtmlPageCount(ONE_PAGE);
    expect(first.pages).toBe(1);
    expect(again).toEqual({ pages: 1, cached: true });
  }, 120_000);

  it("refuses a second concurrent count instead of queueing a browser behind it", async () => {
    // Both calls start synchronously up to their first await, so the first takes
    // the single flight slot and the second is turned away. That is the rule that
    // keeps one press on the NAS from becoming a line of Chromium launches.
    const results = await Promise.allSettled([
      renderHtmlPageCount(ONE_PAGE),
      renderHtmlPageCount(THREE_PAGES),
    ]);
    const ok = results.find((r) => r.status === "fulfilled") as
      | PromiseFulfilledResult<{ pages: number }>
      | undefined;
    const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
    expect(ok).toBeDefined();
    expect(refused?.reason).toBeInstanceOf(PageCountBusy);
    expect(ok!.value.pages === 1 || ok!.value.pages === 3).toBe(true);

    // And the refusal left the slot held: the document that was turned away is
    // measurable as soon as the flight is over.
    expect(await renderHtmlPageCount(THREE_PAGES)).toMatchObject({ pages: 3 });
  }, 180_000);
});

// ── The owner's defect, through the new door ────────────────────────────────
const SENTENCE =
  "The parenchyma shows normal signal intensity throughout on the tested sequences, "
  + "with no acute infarct, no mass lesion, no abnormal enhancement and no restricted diffusion in the region examined.";

const BODY = `<div class="section-heading">FINDINGS</div>\n`
  + Array.from({ length: 14 }, (_, i) => `<p>Finding ${i + 1}: ${SENTENCE}</p>`).join("\n");

function signedModel(): ReportDocumentModel {
  return {
    reportNumber: "RPT-20261128-001",
    studyTitle: "MRI BRAIN (PLAIN)",
    typeLabel: "RADIOLOGY",
    statusLabel: "SIGNED",
    clinic: { name: "Care Diagnostics", address: "Deoghar", phone: "06432-1234" },
    patientRows: [
      { label: "Patient", value: "Test Patient" },
      { label: "Age / Sex", value: "42y / F" },
    ],
    bodyHtml: BODY,
    stamp: { kind: "verified", label: "SIGNED on 28/11/2026" },
    signatures: [{
      name: "Dr Synthetic Signer",
      qualification: "MD (Radiodiagnosis)",
      registrationNo: "REG-00000",
      label: "Signed:",
      whenLabel: "28/11/2026, 10:00 am",
    }],
    generatedAtLabel: "28/11/2026, 10:00 am",
  };
}

function draftModel(): ReportDocumentModel {
  return {
    ...signedModel(),
    statusLabel: "DRAFT",
    signerUnsigned: true,
    signatures: [],
    stamp: { kind: "draft", label: "DRAFT (not signed)" },
  };
}

const TEMPLATE = resolvePresentationTemplate("care-classic");
const STYLE = { ...DEFAULT_INSTITUTIONAL_STYLE, fontSize: "large" } as never;

/** The surface CSS the doors are built with: the frozen step for a signed
 *  document, the requested one for a draft, and neither at the clinic's own size. */
function cssFor({ signed, steps = -2 }: { signed: boolean; steps?: number | null }): string {
  return buildReportSurfaceCss(
    TEMPLATE,
    STYLE,
    {},
    effectiveFormatNudge({
      frozenFormat: signed && steps !== null ? { fontSizeSteps: steps, spacingSteps: 0 } : null,
      isSigned: signed,
      liveFormat: signed || steps === null ? null : { fontSizeSteps: steps, spacingSteps: 0 },
    }),
  );
}

describe.skipIf(!hasChromium())("what signing costs a page, measured by the door that reports it", () => {
  beforeEach(() => {
    resetPdfRendererProbeForTests();
    resetPageCountStateForTests();
    delete process.env.CARE_CHROMIUM_PATH;
  });

  it("counts the sheet signing costs, and the sheet the frozen step saves", async () => {
    // The three numbers the owner's first real Composer report produced, taken
    // through the door that reports them: what he proofed, what signing made it
    // at the unfrozen default, and what the size he approved now holds it at.
    const proofed = renderReportDocument(draftModel(), TEMPLATE, { customCss: cssFor({ signed: false }) });
    const unattended = renderReportDocument(signedModel(), TEMPLATE, { customCss: cssFor({ signed: true, steps: null }) });
    const attested = renderReportDocument(signedModel(), TEMPLATE, { customCss: cssFor({ signed: true }) });

    expect(await renderHtmlPageCount(proofed)).toEqual({ pages: 1, cached: false });
    // Signing alone — same words, same template, same Style row — is what put the
    // document on a second sheet. This is the number the readout exists to show
    // before the press, not after it.
    expect((await renderHtmlPageCount(unattended)).pages).toBe(2);
    // And the step he proofed at is what the signed copy prints at now.
    expect((await renderHtmlPageCount(attested)).pages).toBe(1);
  }, 180_000);

  it("counts the same images the renderer drew, so a shortfall can be named", async () => {
    /** A 1 × 1 PNG, the same fixture `institutionalReportStyle.letterpadPaper` uses:
     *  the pixels are irrelevant, the cell each one is drawn in is what the count
     *  is about. */
    const PIXEL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8DwHwAABQAB4F+/ygAAAABJRU5ErkJggg==";
    const withImages: ReportDocumentModel = {
      ...draftModel(),
      bodyHtml: `<div class="section-heading">FINDINGS</div><p>${SENTENCE}</p>`,
      keyImages: [
        { src: PIXEL, caption: "Axial T2", displayOrder: 1 },
        { src: PIXEL, caption: "DWI", displayOrder: 2 },
      ],
    };
    const html = renderReportDocument(withImages, TEMPLATE, { customCss: cssFor({ signed: false }) });
    // The surface counts the cells this HTML paints; that the renderer emits one
    // per image is what makes the two numbers the same unit.
    expect((html.match(/class="image-cell/g) ?? []).length).toBe(2);
    expect((await renderHtmlPageCount(html)).pages).toBe(1);
  }, 180_000);
});

describe("a page count never reaches the delivery bookkeeping", () => {
  it("the preview door returns its number before any share row, stamp or audit", () => {
    const staff = readSrc("../routes/patient-reports.ts");
    const start = staff.indexOf('patientReportsRouter.get("/:id/print"');
    const end = staff.indexOf('patientReportsRouter.get("/:id/pdf"');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const door = staff.slice(start, end);

    const counted = door.indexOf("await renderHtmlPageCount(artifact.html)");
    expect(counted, "the door must answer the count").toBeGreaterThan(-1);
    expect(door.indexOf('channel: "print", sharedBy'), "a count must not write a share row")
      .toBeGreaterThan(counted);
    expect(door.indexOf("markDeliveredIfVerified(servedId)"), "a count must not stamp delivery")
      .toBeGreaterThan(counted);
    expect(door.indexOf("auditDeliveryResolution("), "a count must not enter the delivery audit")
      .toBeGreaterThan(counted);
    // And the count returns before the document is ever sent, so a caller cannot
    // receive both.
    expect(door.indexOf("res.send(artifact.html)")).toBeGreaterThan(counted);
  });

  it("the preview-only refusal is decided before the artifact is even built", () => {
    const staff = readSrc("../routes/patient-reports.ts");
    const from = staff.indexOf('patientReportsRouter.get("/:id/print"');
    const to = staff.indexOf('patientReportsRouter.get("/:id/pdf"');
    expect(from).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    const door = staff.slice(from, to);
    const refusal = door.indexOf("PAGE_COUNT_PREVIEW_ONLY");
    expect(refusal).toBeGreaterThan(-1);
    expect(door.indexOf("buildReportArtifact(id, {"), "refuse before doing the work").toBeGreaterThan(refusal);
  });

  it("the draft door answers over the same HTML it would have sent", () => {
    const gen = readSrc("../routes/radiology-report-generator.ts");
    const from = gen.indexOf('radiologyReportGeneratorRouter.get("/drafts/:id/print-preview"');
    const to = gen.indexOf("// POST /key-images");
    expect(from).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    const door = gen.slice(from, to);
    const built = door.indexOf("const html = renderReportDocument(model, template, { customCss });");
    const counted = door.indexOf("await renderHtmlPageCount(html)");
    const sent = door.indexOf("res.send(html)");
    expect(built).toBeGreaterThan(-1);
    // One document, built once: the count and the page are the same bytes, and
    // the number is answered before the HTML is ever handed over.
    expect(counted).toBeGreaterThan(built);
    expect(sent).toBeGreaterThan(counted);
  });
});
