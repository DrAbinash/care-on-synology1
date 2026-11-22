/**
 * The blank line nobody wrote (owner item 9: "the gap between/below clinical
 * history/technique/findings and its written thing is very high … such a small
 * report is spilled to page 2").
 *
 * The cause is not a margin. A print body is a run of block elements and the
 * producer that builds it joins those blocks with a newline
 * (`radiologyReportPrintLiveMerge.ts:195` — `parts.join("\n")`). `.body` is
 * `white-space: pre-wrap`, which the PLAIN-TEXT body genuinely needs because
 * there a newline is a line of the report. In the HTML body a newline between
 * two tags is nothing but markup formatting — except under `pre-wrap`, where it
 * becomes an anonymous block and prints as a whole empty line box ON TOP of the
 * paragraph's own margin, because the two no longer collapse.
 *
 * So this file holds a pair: the shipped render carries no structural newline
 * anywhere in `.body`, and the words, the record and the plain-text door are
 * untouched. The Chromium half proves it is the newline and not the CSS by
 * measuring the same page twice — once as shipped, once with the producer's
 * newline text nodes re-inserted between the very same elements.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { chromium } from "playwright";
import {
  renderReportDocument,
  resolvePresentationTemplate,
  type ReportDocumentModel,
} from "./reportPresentation";

const HERE = dirname(fileURLToPath(import.meta.url));
const PX_PER_MM = 96 / 25.4;

function hasChromium(): boolean {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

function baseModel(overrides: Partial<ReportDocumentModel> = {}): ReportDocumentModel {
  return {
    reportNumber: "RPT-20261122-009",
    studyTitle: "MRI BRAIN (PLAIN)",
    typeLabel: "RADIOLOGY",
    statusLabel: "VERIFIED",
    clinic: { name: "Care Diagnostics", address: "Deoghar", phone: "06432-1234" },
    patientRows: [
      { label: "Patient", value: "Test Patient" },
      { label: "Age / Sex", value: "42y / F" },
    ],
    bodyHtml: "<div class=\"section-heading\">FINDINGS</div><p>Normal study.</p>",
    stamp: { kind: "verified", label: "VERIFIED on 22/11/2026" },
    signatures: [{ name: "Dr. Asha Rao", qualification: "MD (Radiodiagnosis)", label: "Signed:" }],
    generatedAtLabel: "22/11/2026, 3:00 pm",
    ...overrides,
  };
}

/** Blocks exactly as the signing door hands them over: joined with a newline. */
const blocks = (parts: string[]): string => parts.join("\n");

/** The renderer's own `.body` content. */
function bodyOf(html: string): string {
  const m = html.match(/<div class="body">([\s\S]*?)<\/div>\s*(?:<div class="closing-statement">|<div class="sigs)/);
  return m ? m[1] : html;
}

const MRI_BODY = blocks([
  "<div class=\"section-heading\">CLINICAL HISTORY</div>",
  "<p>Headache for three months.</p>",
  "<div class=\"section-heading\">TECHNIQUE</div>",
  "<p>Multiplanar, multisequence MRI of the brain without contrast.</p>",
  "<div class=\"section-heading\">FINDINGS</div>",
  "<p>The brain parenchyma shows normal signal intensity.</p>",
  "<p>The ventricles, sulci and basal cisterns are normal in size and configuration.</p>",
  "<p>No midline shift. No mass lesion. No acute infarct.</p>",
  "<p>The major vascular flow voids are maintained.</p>",
  "<div class=\"section-heading\">RECOMMENDATION</div>",
  "<p>Clinical correlation advised.</p>",
]);

describe("the structural newline never reaches the printed body", () => {
  for (const templateId of ["care-classic", "care-premium"]) {
    it(`strips every between-tags newline inside .body on ${templateId}`, () => {
      const html = renderReportDocument(
        baseModel({ bodyHtml: MRI_BODY }),
        resolvePresentationTemplate(templateId),
      );
      // `>` newline(s) `<` is the producer's join, nothing else. Any hit left in
      // the body is an empty line box printed on the clinic's paper.
      expect(bodyOf(html)).not.toMatch(/>\s*[\r\n]+\s*</);
    });
  }

  it("keeps the radiologist's own line break inside a paragraph", () => {
    // A newline INSIDE a block is content — the line he typed. Only whitespace
    // that sits between tags is structural, and only that may be removed.
    const html = renderReportDocument(
      baseModel({ bodyHtml: "<div class=\"section-heading\">FINDINGS</div><p>Left lobe:\nNormal.\nRight lobe: Normal.</p>" }),
      resolvePresentationTemplate("care-classic"),
    );
    expect(bodyOf(html)).toContain("<p>Left lobe:\nNormal.\nRight lobe: Normal.</p>");
  });

  it("leaves the plain-text body door exactly as it was, newlines and all", () => {
    // `model.bodyText` is the D4 structured read (ff_radiology_structured_read).
    // There the newline IS the report's line structure, so the tightening must
    // not touch it — and `pre-wrap` still has to be on the stylesheet for it.
    const text = "TECHNIQUE:\nMultiplanar MR images.\n\nFINDINGS:\nNo acute infarct.\n\nRECOMMENDATION:\nCorrelate clinically.";
    const html = renderReportDocument(
      baseModel({ bodyHtml: undefined, bodyText: text }),
      resolvePresentationTemplate("care-classic"),
    );
    expect(bodyOf(html)).toContain(text);
    expect(html).toContain(".body { white-space: pre-wrap;");
  });

  it("changes no clinical word", () => {
    const html = renderReportDocument(baseModel({ bodyHtml: MRI_BODY }), resolvePresentationTemplate("care-classic"));
    const words = (s: string) => s.replace(/<[^>]*>/g, " ").split(/\s+/).filter(Boolean);
    expect(words(bodyOf(html))).toEqual(words(MRI_BODY));
  });

  it("is a presentation rule, not a change to what is stored", () => {
    // The producer still joins with a newline: the signed artifact, its bytes and
    // its content hash stay what the radiologist approved. If this ever flips, the
    // tightening has moved into the record and must be reviewed as such.
    const producer = readFileSync(
      join(HERE, "..", "..", "..", "diagnostic-erp", "src", "lib", "radiologyReportPrintLiveMerge.ts"),
      "utf8",
    );
    expect(producer).toContain('return parts.join("\\n");');
  });
});

/**
 * The two numbers on the SAME page: the gap below the first paragraph, and the
 * height the body occupies. The control re-inserts one text node per join
 * between the very same element children, which is what the browser makes of the
 * producer's newline — so the only difference between the two measurements is
 * the newline, exactly as in the source.
 */
type Spacing = { gapMm: number; bodyHeightMm: number; joins: number };

/* Typed by local shapes, not a DOM library — the api-server tsconfig compiles with
 * `types: ["node"]`, so `document` cannot be referenced as a global here. Same
 * approach as `reportPresentation.printLayout.test.ts`; both functions below stay
 * at module scope because Playwright serialises them into the page. */
type BrowserBox = { top: number; bottom: number; height: number };
type BrowserNode = {
  getBoundingClientRect: () => BrowserBox;
  matches: (sel: string) => boolean;
  children: BrowserNodeList;
  insertBefore: (node: BrowserNode, ref: BrowserNode) => void;
};
type BrowserNodeList = { length: number; item: (i: number) => BrowserNode | null };
type BrowserDocument = {
  querySelector: (sel: string) => BrowserNode | null;
  createTextNode: (text: string) => BrowserNode;
};

function measureSpacing(): Spacing {
  const px2mm = (v: number) => v * 25.4 / 96;
  const doc = (globalThis as unknown as { document: BrowserDocument }).document;
  const body = doc.querySelector(".body");
  if (!body) return { gapMm: -1, bodyHeightMm: -1, joins: -1 };
  const kids = body.children;
  let gapMm = -1;
  // The complaint was the paper above a section heading, so measure exactly that
  // seam: the paragraph that ends one section and the heading that opens the next.
  for (let i = 1; i < kids.length; i++) {
    const heading = kids.item(i);
    const previous = kids.item(i - 1);
    if (!heading || !previous || !heading.matches(".section-heading")) continue;
    gapMm = px2mm(heading.getBoundingClientRect().top - previous.getBoundingClientRect().bottom);
    break;
  }
  return {
    gapMm,
    bodyHeightMm: px2mm(body.getBoundingClientRect().height),
    joins: Math.max(0, kids.length - 1),
  };
}

/** Re-creates the pre-fix DOM: a newline text node between every pair of blocks. */
function addStructuralNewlines(): number {
  const doc = (globalThis as unknown as { document: BrowserDocument }).document;
  const body = doc.querySelector(".body");
  if (!body) return -1;
  const kids = body.children;
  let n = 0;
  // `children` is live, but it holds ELEMENTS only, so the text nodes inserted
  // below cannot shift the index of the element still to be read.
  for (let i = 1; i < kids.length; i++) {
    const ref = kids.item(i);
    if (!ref) continue;
    body.insertBefore(doc.createTextNode("\n"), ref);
    n++;
  }
  return n;
}

function pdfPageCount(buf: Buffer): number {
  const text = buf.toString("latin1");
  const counts = [...text.matchAll(/\/Type\s*\/Pages\b[\s\S]{0,120}\/Count\s+(\d+)/g)]
    .map((m) => Number(m[1]))
    .filter((n) => Number.isFinite(n));
  return counts.length ? Math.max(...counts) : 0;
}

/** A body long enough that the saved paper has to show up as a page: eighteen
 *  findings sentences that each wrap to their own lines, so the joins between
 *  them are the whole difference between one sheet and two. */
const LONG_BODY = blocks(Array.from({ length: 18 }, (_, i) =>
  `<p>Finding ${i + 1}: the parenchyma shows normal signal intensity throughout on the tested sequences, `
  + "with no acute infarct, no mass lesion, no abnormal enhancement and no restricted diffusion in the region examined.</p>"));

describe.skipIf(!hasChromium())("the newline, not the margin, is what costs the paper (Chromium)", () => {
  it("puts 3.5mm above a section heading where the newline put 12mm", async () => {
    const html = renderReportDocument(
      baseModel({ bodyHtml: MRI_BODY }),
      resolvePresentationTemplate("care-classic"),
    );
    const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-setuid-sandbox"] });
    try {
      const page = await browser.newPage();
      await page.emulateMedia({ media: "print" });
      await page.setViewportSize({ width: 794, height: 1123 });
      await page.setContent(html, { waitUntil: "load" });

      const tight = await page.evaluate(measureSpacing);
      expect(tight.joins).toBeGreaterThan(8);
      // One collapsed margin, nothing else.
      expect(tight.gapMm).toBeGreaterThan(1);
      expect(tight.gapMm).toBeLessThan(5);

      const joins = await page.evaluate(addStructuralNewlines);
      expect(joins).toBe(tight.joins);

      const loose = await page.evaluate(measureSpacing);
      // The newline alone: a full empty line box on top of the same margin.
      expect(loose.gapMm).toBeGreaterThan(8);
      expect(loose.bodyHeightMm).toBeGreaterThan(tight.bodyHeightMm + 8);
    } finally {
      await browser.close();
    }
  }, 90_000);

  it("keeps a report on the page it was written for", async () => {
    const html = renderReportDocument(
      baseModel({ bodyHtml: LONG_BODY }),
      resolvePresentationTemplate("care-classic"),
    );
    const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-setuid-sandbox"] });
    try {
      const page = await browser.newPage();
      await page.emulateMedia({ media: "print" });
      await page.setViewportSize({ width: 794, height: 1123 });
      await page.setContent(html, { waitUntil: "load" });

      const shipped = await page.pdf({ printBackground: true, preferCSSPageSize: true });
      const shippedPages = pdfPageCount(Buffer.from(shipped));
      expect(shippedPages).toBeGreaterThan(0);

      await page.evaluate(addStructuralNewlines);
      const control = await page.pdf({ printBackground: true, preferCSSPageSize: true });
      const controlPages = pdfPageCount(Buffer.from(control));

      // Page count only: the PDF's own bytes are timestamp-nondeterministic, its
      // pagination is not, and this compares one page against its own mutation.
      expect(shippedPages).toBeLessThan(controlPages);
    } finally {
      await browser.close();
    }
  }, 90_000);
});
