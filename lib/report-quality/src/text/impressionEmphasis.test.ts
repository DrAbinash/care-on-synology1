/**
 * The impression section's printed weight, proved against the body shapes the
 * shipped producers actually write.
 *
 * Two invariants run through this file, because both are clinical-safety
 * properties rather than cosmetics:
 *   • MARKING IS INSERTION ONLY. Stripping the two spans this module adds must
 *     give back the input byte for byte — a renderer that reworded, reordered or
 *     re-tokenised the signed body would be producing a different document than
 *     the one the radiologist authorised.
 *   • THE SECTION ENDS AT THE NEXT HEADING. Bolding past a heading would bold
 *     the Recommendation the radiologist chose to keep plain, and stopping short
 *     would leave half of his bottom line in the light weight.
 */
import { describe, expect, it } from "vitest";
import {
  IMPRESSION_SECTION_CLASS,
  isImpressionSectionHeading,
  markImpressionSectionHtml,
} from "./impressionEmphasis";

const OPEN_DIV = `<div class="${IMPRESSION_SECTION_CLASS}">`;
const OPEN_STRONG = `<strong class="${IMPRESSION_SECTION_CLASS}">`;

/** The only tags this module is allowed to introduce. */
const WRAPPER_TOKENS = [OPEN_DIV, "</div>", OPEN_STRONG, "</strong>"];

function tagCounts(markup: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const tag of markup.match(/<[^>]*>/g) ?? []) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  return counts;
}

/**
 * True when `marked` is `input` with only this module's wrapper spans added.
 *
 * Two halves, both of which matter: everything a reader can SEE must be
 * unchanged — no clinical word added, moved or dropped — and every tag that
 * appears in the marked body more often than in the input must be a wrapper.
 * Written as counts rather than a tag strip because the body's own `</div>`
 * closers are indistinguishable from the wrapper's to a plain replace.
 */
function isInsertionOnly(input: string, marked: string): boolean {
  const visible = (s: string) => s.replace(/<[^>]*>/g, "");
  if (visible(marked) !== visible(input)) return false;
  const before = tagCounts(input);
  for (const [tag, count] of tagCounts(marked)) {
    if (count - (before.get(tag) ?? 0) > 0 && !WRAPPER_TOKENS.includes(tag)) return false;
  }
  return true;
}

describe("markImpressionSectionHtml — the HTML bodies five writers produce", () => {
  it("marks the workspace body from its Impression heading to the next heading", () => {
    const body = `<div class="section-heading">FINDINGS</div><p>No acute infarct.</p>`
      + `<div class="section-heading">IMPRESSION</div><p>No acute intracranial abnormality.</p>`
      + `<div class="section-heading">RECOMMENDATION</div><p>Neurology follow-up.</p>`;
    const marked = markImpressionSectionHtml(body);

    expect(marked).toBe(
      `<div class="section-heading">FINDINGS</div><p>No acute infarct.</p>`
      + `${OPEN_DIV}<div class="section-heading">IMPRESSION</div><p>No acute intracranial abnormality.</p></div>`
      + `<div class="section-heading">RECOMMENDATION</div><p>Neurology follow-up.</p>`,
    );
    expect(isInsertionOnly(body, marked)).toBe(true);
  });

  it("runs the section to the end of the body when Impression is the last one", () => {
    const body = `<div class="section-heading">FINDINGS</div><p>Normal.</p>`
      + `<div class="section-heading">IMPRESSION</div><ul><li>Normal study.</li></ul>`;
    const marked = markImpressionSectionHtml(body);
    expect(marked.endsWith("</ul></div>")).toBe(true);
    expect(marked.split(OPEN_DIV).length - 1).toBe(1);
    expect(isInsertionOnly(body, marked)).toBe(true);
  });

  it("marks the legacy builder's underlined heading and the studio's bare <h3>", () => {
    // buildPreviewHtml writes `<h3><u>IMPRESSION</u></h3>`; the reporting studio
    // and the USG companion write bare `<h3>`/`<h4>` (`storedReportBody.ts:1-15`).
    for (const body of [
      `<h2>Radiology Report</h2><h3><u>IMPRESSION</u></h3><p>Cholelithiasis.</p>`,
      `<h4>Findings</h4><p>Gallstones.</p><h3>Impression:</h3><p>Cholelithiasis.</p>`,
    ]) {
      const marked = markImpressionSectionHtml(body);
      expect(marked, body).toContain(OPEN_DIV);
      expect(isInsertionOnly(body, marked)).toBe(true);
    }
  });

  it("reads the synonyms the signing door reads: Conclusion, Conclusions, Opinion", () => {
    // A body headed CONCLUSION is the radiologist's bottom line whatever the
    // word, and the door already files it under impression
    // (`signedReportContentGuard.ts:SECTION_LABELS`) — bolding only the literal
    // "IMPRESSION" would print one clinic document bold and the next plain.
    for (const heading of ["CONCLUSION", "Conclusions", "OPINION"]) {
      const body = `<div class="section-heading">FINDINGS</div><p>Normal.</p>`
        + `<h4>${heading}</h4><p>Mild spondylosis.</p>`;
      expect(markImpressionSectionHtml(body)).toContain(`${OPEN_DIV}<h4>${heading}</h4>`);
    }
  });

  it("leaves a body with no impression heading byte-identical", () => {
    // The normal-study shape: findings and technique, no impression section at
    // all (`signedReportSectionRule.test.ts` — an absent Impression is signable).
    const body = `<div class="section-heading">TECHNIQUE</div><p>MRI without contrast.</p>`
      + `<div class="section-heading">FINDINGS</div><p>No acute abnormality.</p>`;
    expect(markImpressionSectionHtml(body)).toBe(body);
  });

  it("does not read the word impression in prose as a heading", () => {
    const body = `<div class="section-heading">FINDINGS</div>`
      + `<p>The impression of the left kidney is normal. No hydronephrosis.</p>`;
    expect(markImpressionSectionHtml(body)).toBe(body);
  });

  it("marks each of two impression sections a body carries", () => {
    // Duplicate bottom-line headings do occur — Q126/Q127 in `houseFormat.ts`
    // exist because reports arrive with a heading repeated or pasted in. One
    // closes at the next heading, so the two ranges never nest.
    const body = `<h3>IMPRESSION</h3><p>Acute infarct.</p><h3>RECOMMENDATION</h3><p>Repeat scan.</p>`
      + `<h3>CONCLUSION</h3><p>Interval improvement.</p>`;
    const marked = markImpressionSectionHtml(body);
    expect(marked.split(OPEN_DIV).length - 1).toBe(2);
    expect(marked).toContain(`${OPEN_DIV}<h3>IMPRESSION</h3><p>Acute infarct.</p></div>`);
    expect(marked).toContain(`${OPEN_DIV}<h3>CONCLUSION</h3><p>Interval improvement.</p></div>`);
    expect(isInsertionOnly(body, marked)).toBe(true);
  });

  it("is inert on an empty or missing body", () => {
    expect(markImpressionSectionHtml("")).toBe("");
    expect(markImpressionSectionHtml(null)).toBe("");
    expect(markImpressionSectionHtml(undefined)).toBe("");
    expect(markImpressionSectionHtml("   ")).toBe("   ");
  });
});

describe("markImpressionSectionHtml — the plain-text body ff_radiology_structured_read serves", () => {
  const d4Body = [
    "TECHNIQUE:",
    "Multiplanar MR images of the brain without contrast.",
    "",
    "FINDINGS:",
    "No acute infarct.",
    "",
    "IMPRESSION:",
    "1. No acute intracranial abnormality.",
    "2. Mild involution.",
    "",
    "RECOMMENDATION:",
    "Neurology follow-up.",
  ].join("\n");

  it("bolds the section without adding a block to a pre-wrap body", () => {
    const marked = markImpressionSectionHtml(d4Body);
    // `.body` prints this text with white-space: pre-wrap, where a <div> would
    // end the line it sits on. The inline wrapper is the reason the structured
    // render keeps its exact line breaks.
    expect(marked).toContain(`${OPEN_STRONG}IMPRESSION:\n1. No acute intracranial abnormality.\n2. Mild involution.</strong>\n\nRECOMMENDATION:`);
    expect(marked).not.toContain(OPEN_DIV);
    expect(marked.split("\n")).toHaveLength(d4Body.split("\n").length);
    expect(isInsertionOnly(d4Body, marked)).toBe(true);
  });

  it("does not mistake a findings region line for a section heading", () => {
    // "Canal AP diameter is 8.5 mm at L4-L5" is a sentence, not a heading — the
    // line must both start and end with the label, colon included.
    const body = "FINDINGS:\nCanal AP diameter is 8.5 mm at L4-L5.\n\nIMPRESSION:\nCanal stenosis.";
    const marked = markImpressionSectionHtml(body);
    expect(marked).toContain(`${OPEN_STRONG}IMPRESSION:\nCanal stenosis.`);
    expect(marked).not.toContain(`${OPEN_STRONG}Canal`);
  });

  it("treats a heading element as the authority when a body carries both shapes", () => {
    // The canal table arrives as HTML inside a D1 text body. A prose line that
    // reads "IMPRESSION:" in a body with real headings must not be the section
    // the renderer bolds — the same precedence the canal insert keeps.
    const body = `<div class="section-heading">IMPRESSION</div><p>Stenosis.</p>\nRECOMMENDATION: follow up`;
    const marked = markImpressionSectionHtml(body);
    expect(marked).toContain(OPEN_DIV);
    expect(marked).not.toContain(OPEN_STRONG);
  });
});

describe("isImpressionSectionHeading", () => {
  it.each(["IMPRESSION", "Impression:", "impression .", "CONCLUSION", "Opinion", "  IMPRESSIONS ", "IMPRESSIONS:"])(
    "reads %s as the impression section",
    (heading) => expect(isImpressionSectionHeading(heading)).toBe(true),
  );

  it.each(["FINDINGS", "CLINICAL HISTORY", "RECOMMENDATION", "KEY IMAGES", "Canal AP Diameter", "", " "])(
    "does not read %s as the impression section",
    (heading) => expect(isImpressionSectionHeading(heading)).toBe(false),
  );

  it("looks through the inline markup a heading element carries", () => {
    expect(isImpressionSectionHeading("<u>IMPRESSION</u>")).toBe(true);
    expect(isImpressionSectionHeading("<strong>Impression:</strong>")).toBe(true);
  });
});
