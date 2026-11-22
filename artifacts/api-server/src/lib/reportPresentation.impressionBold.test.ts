/**
 * The impression's printed weight, proven at the ONE renderer every server
 * surface shares (draft print-preview, browser print, staff PDF, the
 * public/WhatsApp PDF, email share, PACS archive) — the same choke point
 * `reportPresentation.closingStatement.test.ts` proves.
 *
 * The owner measured the opposite of the convention on an MRI: the findings
 * arrived in the weight the impression should never have shared, because a
 * radiology report's impression is a section of the BODY and the body is printed
 * as written (`reportPresentation.closingStatement.test.ts:137-147` is right that
 * the renderer hands the body through untouched — that is also why nothing had
 * ever bolded it).
 *
 * What this file therefore holds shut is a pair, not a single claim:
 *  - the section IS bold, on the letter-pad the clinic prints and on the premium
 *    template, in the stored HTML shape and in the D4 plain-text shape; and
 *  - the clinical words are STILL exactly the ones handed in, because the same
 *    renderer is what puts a signed document in front of a patient.
 */
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { chromium } from "playwright";
import {
  renderReportDocument,
  resolvePresentationTemplate,
  type ReportDocumentModel,
} from "./reportPresentation";
import { IMPRESSION_SECTION_CLASS, IMPRESSION_SECTION_CSS } from "@workspace/report-quality";

const OPEN = `<div class="${IMPRESSION_SECTION_CLASS}">`;
const OPEN_INLINE = `<strong class="${IMPRESSION_SECTION_CLASS}">`;

function baseModel(overrides: Partial<ReportDocumentModel> = {}): ReportDocumentModel {
  return {
    reportNumber: "RPT-20261122-001",
    studyTitle: "MRI BRAIN (PLAIN)",
    typeLabel: "RADIOLOGY",
    statusLabel: "VERIFIED",
    clinic: { name: "Care Diagnostics", tagline: "Precision Imaging", address: "Deoghar", phone: "06432-1234" },
    patientRows: [
      { label: "Patient", value: "Test Patient" },
      { label: "Age / Sex", value: "42y / F" },
    ],
    bodyHtml: "<div class=\"section-heading\">FINDINGS</div><p>Normal study.</p>",
    stamp: { kind: "verified", label: "VERIFIED on 22/11/2026" },
    signatures: [{ name: "Dr. Asha Rao", qualification: "MD (Radiodiagnosis)", label: "Signed:", whenLabel: " 22/11/2026" }],
    generatedAtLabel: "22/11/2026, 3:00 pm",
    ...overrides,
  };
}

/** The document's `.body` content, exactly as the renderer wrote it. */
function bodyOf(html: string): string {
  const m = html.match(/<div class="body">([\s\S]*?)<\/div>\s*(?:<div class="closing-statement">|<div class="sigs)/);
  return m ? m[1] : html;
}

describe("a radiology impression prints bold — the stored HTML body", () => {
  const signedBody = "<div class=\"section-heading\">FINDINGS</div><p>No acute infarct.</p>"
    + "<div class=\"section-heading\">IMPRESSION</div><p>No acute intracranial abnormality.</p>"
    + "<div class=\"section-heading\">RECOMMENDATION</div><p>Neurology follow-up.</p>";

  it("wraps the impression section inside .body on the clinic's letter-pad template", () => {
    const html = renderReportDocument(baseModel({ bodyHtml: signedBody }), resolvePresentationTemplate("care-classic"));
    expect(bodyOf(html)).toContain(
      `${OPEN}<div class="section-heading">IMPRESSION</div><p>No acute intracranial abnormality.</p></div>`,
    );
    // The findings and the advice keep the weight they were written in.
    expect(bodyOf(html)).not.toContain(`${OPEN}<div class="section-heading">FINDINGS`);
    expect(bodyOf(html)).not.toContain(`${OPEN}<div class="section-heading">RECOMMENDATION`);
  });

  it("ships the rule that makes the class mean bold", () => {
    const html = renderReportDocument(baseModel({ bodyHtml: signedBody }), resolvePresentationTemplate("care-classic"));
    expect(html).toContain(IMPRESSION_SECTION_CSS);
    expect(html).toContain(`.${IMPRESSION_SECTION_CLASS} { font-weight: 700; }`);
  });

  it("marks it on both presentation template families", () => {
    for (const id of ["care-classic", "care-premium"]) {
      const html = renderReportDocument(baseModel({ bodyHtml: signedBody }), resolvePresentationTemplate(id));
      expect(html, id).toContain(OPEN);
    }
  });

  it("bolds the synonym headings the signing door also files under impression", () => {
    for (const heading of ["CONCLUSION", "OPINION"]) {
      const html = renderReportDocument(
        baseModel({ bodyHtml: `<div class="section-heading">FINDINGS</div><p>Normal.</p><h4>${heading}</h4><p>Mild spondylosis.</p>` }),
        resolvePresentationTemplate("care-classic"),
      );
      expect(html, heading).toContain(`${OPEN}<h4>${heading}</h4>`);
    }
  });

  it("changes no word of the clinical body", () => {
    const html = renderReportDocument(baseModel({ bodyHtml: signedBody }), resolvePresentationTemplate("care-classic"));
    const body = bodyOf(html);
    const visible = (s: string) => s.replace(/<[^>]*>/g, "");
    // Same visible text, one wrapper pair, and the sections either side of it
    // still open with their own headings — the marking is insertion and nothing
    // else, which is what lets a signed document keep its own words.
    expect(visible(body)).toBe(visible(signedBody));
    expect(body.split(OPEN).length - 1).toBe(1);
    expect(body).toContain(`</div><div class="section-heading">RECOMMENDATION</div>`);
  });
});

describe("a radiology impression prints bold — the D4 plain-text body", () => {
  it("bolds the section with an inline element, so pre-wrap keeps every line break", () => {
    // ff_radiology_structured_read serves this shape. Marking only the HTML body
    // would make that flag flip silently UNBOLD every structured report.
    const textBody = "TECHNIQUE:\nMultiplanar MR images without contrast.\n\nFINDINGS:\nNo acute infarct.\n\nIMPRESSION:\n1. No acute intracranial abnormality.";
    const html = renderReportDocument(baseModel({ bodyHtml: textBody }), resolvePresentationTemplate("care-classic"));
    const body = bodyOf(html);
    expect(body).toContain(`${OPEN_INLINE}IMPRESSION:\n1. No acute intracranial abnormality.</strong>`);
    expect(body).not.toContain(OPEN);
    expect(body.split("\n")).toHaveLength(textBody.split("\n").length);
  });
});

describe("the impression bold is a radiology rule, and nothing else", () => {
  it("does not restyle a pathology report that carries an IMPRESSION heading", () => {
    // Pathology keeps its own footer and slot contract
    // (`reportPresentation.closingStatement.test.ts:150-168`), and the impression
    // BOX (`<div class="impression">`) is the type that does it there. Nothing in
    // this change reaches that document.
    const html = renderReportDocument(
      baseModel({
        typeLabel: "PATHOLOGY",
        studyTitle: "HISTOPATHOLOGY — GASTRIC BIOPSY",
        bodyHtml: "<div class=\"section-heading\">IMPRESSION</div><p>Chronic gastritis.</p>",
        impression: null,
      }),
      resolvePresentationTemplate("care-classic"),
    );
    // The stylesheet names the class on every render, so the assertion is on the
    // wrapper element itself — that is what a marked body looks like.
    expect(html).not.toContain(OPEN);
    expect(html).not.toContain(OPEN_INLINE);
  });

  it("leaves a report with no impression section byte-identical", () => {
    // The normal study: findings, technique, no impression at all — and a report
    // whose only mention of the word is prose. Both must come back untouched,
    // which is what makes this marking safe to put in front of a patient.
    for (const body of [
      `<div class="section-heading">TECHNIQUE</div><p>MRI without contrast.</p><div class="section-heading">FINDINGS</div><p>No acute abnormality.</p>`,
      `<div class="section-heading">FINDINGS</div><p>The impression of the kidney is normal.</p>`,
    ]) {
      const html = renderReportDocument(baseModel({ bodyHtml: body }), resolvePresentationTemplate("care-classic"));
      expect(html).toContain(`<div class="body">${body}</div>`);
    }
  });

  it("keeps the non-radiology .impression slot exactly as it was", () => {
    const html = renderReportDocument(
      baseModel({ typeLabel: "PATHOLOGY", impression: "Chronic gastritis, H. pylori associated." }),
      resolvePresentationTemplate("care-classic"),
    );
    expect(html).toContain(
      `<div class="impression"><strong>Impression:</strong> Chronic gastritis, H. pylori associated.</div>`,
    );
    expect(html).not.toContain(OPEN);
  });
});

/**
 * The page as a browser lays it out, which is what the PDF door is:
 * `renderHtmlToPdf` hands THIS HTML to Chromium and prints it, so a class the
 * stylesheet does not act on would keep the owner's complaint exactly where it is
 * while every string test above stayed green. The pair below is the difference
 * between markup that says bold and ink that is bold — the impression computed at
 * 700 with the findings sentence beside it still at 400.
 */
function hasChromium(): boolean {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

/**
 * The browser side of this proof is typed by local shapes, not by a DOM library:
 * the api-server tsconfig compiles with `types: ["node"]` only, so a `document`
 * reference typed against the global DOM would fail the package typecheck. This
 * is the same shape `reportPresentation.printLayout.test.ts` uses, and the
 * function must stay at module scope because Playwright serialises it into the
 * page.
 */
type BrowserNode = { textContent: string | null };
type BrowserNodeList = { length: number; item: (i: number) => BrowserNode | null };
type BrowserDocument = {
  querySelector: (sel: string) => BrowserNode | null;
  querySelectorAll: (sel: string) => BrowserNodeList;
};
type BrowserComputed = { fontWeight: string };

function measuredFontWeights(): {
  impression: string;
  findings: string;
  wrapper: string;
  bodyDefault: string;
} {
  const g = globalThis as unknown as {
    document: BrowserDocument;
    getComputedStyle: (el: BrowserNode) => BrowserComputed;
  };
  const nodes = g.document.querySelectorAll(".body p");
  const paragraphs: BrowserNode[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes.item(i);
    if (el) paragraphs.push(el);
  }
  const weightOf = (text: string): string => {
    const el = paragraphs.find((p) => (p.textContent ?? "").includes(text));
    return el ? g.getComputedStyle(el).fontWeight : "missing";
  };
  const wrapper = g.document.querySelector(".impression-section");
  const body = g.document.querySelector(".body");
  return {
    impression: weightOf("No acute intracranial abnormality."),
    findings: weightOf("No acute infarct."),
    wrapper: wrapper ? g.getComputedStyle(wrapper).fontWeight : "missing",
    // Bolding must not be a side effect of the whole body losing its weight.
    bodyDefault: body ? g.getComputedStyle(body).fontWeight : "missing",
  };
}

describe.skipIf(!hasChromium())("the marked impression computes bold in Chromium (the PDF door)", () => {
  const body = "<div class=\"section-heading\">FINDINGS</div><p>No acute infarct.</p>"
    + "<div class=\"section-heading\">IMPRESSION</div><p>No acute intracranial abnormality.</p>";

  it("puts the impression at 700 and the findings sentence at 400", async () => {
    const html = renderReportDocument(baseModel({ bodyHtml: body }), resolvePresentationTemplate("care-classic"));
    const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-setuid-sandbox"] });
    try {
      const page = await browser.newPage();
      await page.emulateMedia({ media: "print" });
      await page.setViewportSize({ width: 794, height: 1123 });
      await page.setContent(html, { waitUntil: "load" });
      const weights = await page.evaluate(measuredFontWeights);
      expect(weights.wrapper).toBe("700");
      expect(weights.impression, "the impression sentence itself").toBe("700");
      expect(weights.findings, "the findings sentence is not swept in").toBe("400");
      expect(weights.bodyDefault).toBe("400");
    } finally {
      await browser.close();
    }
  });
});
