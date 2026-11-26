import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { inlineEmphasisHtml } from "@workspace/report-quality";
import {
  boxCapPx,
  insertSubTitleAt,
  protocolTextPreviewHtml,
  PROTOCOL_BOX_SIZES,
  SUB_TITLE_LABEL,
} from "./protocolAuthoring";
import { parseFindingsDocument } from "./findingsDocument";
import { mergeReportFieldContentWithProvenance } from "./reportFieldMerge";
import { headingsInFindings } from "./reportSubHeadings";

const pkgRoot = resolve(__dirname, "..", "..");

const headingLines = (text: string): string[] =>
  parseFindingsDocument(text).filter((b) => b.kind === "heading").map((b) => (b as { text: string }).text);

describe("insertSubTitleAt", () => {
  it("starts a heading on an empty box and parks the caret in its body", () => {
    const out = insertSubTitleAt("", 0);
    expect(out.text).toBe(`${SUB_TITLE_LABEL}:\n`);
    expect(out.caret).toBe(out.text.length);
    expect(headingLines(out.text)).toEqual([SUB_TITLE_LABEL]);
  });

  it("turns a caret inside a sentence into a heading without losing a character", () => {
    const text = "Normal grey-white differentiation of the brain.";
    const out = insertSubTitleAt(text, 12);
    // "Normal grey-" is closed off above the heading and the remainder becomes
    // its body: an author who presses the button mid-word keeps both halves.
    expect(out.text).toBe(
      "Normal grey-\n\nSub-title:\nwhite differentiation of the brain.",
    );
    expect(headingLines(out.text)).toEqual([SUB_TITLE_LABEL]);
    expect(out.text.replace(`${SUB_TITLE_LABEL}:`, "").replace(/\n/g, "")).toBe(text.replace(/\n/g, ""));
  });

  it("separates the heading from the previous paragraph, never doubling the break", () => {
    expect(insertSubTitleAt("Line one.", 9).text).toBe("Line one.\n\nSub-title:\n");
    expect(insertSubTitleAt("Line one.\n", 10).text).toBe("Line one.\n\nSub-title:\n");
    expect(insertSubTitleAt("Line one.\n\n", 11).text).toBe("Line one.\n\nSub-title:\n");
  });

  it("keeps the heading on its own line for every caret position of a real baseline", () => {
    const text = "Brain:\nNormal grey-white differentiation.\nVentricles are midline.";
    for (let caret = 0; caret <= text.length; caret++) {
      const out = insertSubTitleAt(text, caret);
      // Whichever line the caret sat on, exactly one more heading appears and it
      // is still parseable — the whole point of the convention.
      expect(headingLines(out.text).filter((h) => h === SUB_TITLE_LABEL)).toHaveLength(1);
      if (caret > 0) expect(out.text).toContain(`\n${SUB_TITLE_LABEL}:\n`);
    }
  });

  it("clamps a caret outside the text instead of slicing off the tail", () => {
    expect(insertSubTitleAt("Abc", 99).text).toBe("Abc\n\nSub-title:\n");
    expect(insertSubTitleAt("Abc", -5).text).toBe("Sub-title:\nAbc");
  });

  it("never splits a marked word, because a broken pair prints its markers", () => {
    // The word keys leave the caret INSIDE the pair they just wrote, so this is the
    // state a radiologist reaches by pressing Bold then Sub-title — the exact journey
    // the browser proof runs. Splitting it would put `__` either side of the break.
    const marked = "The __ventricles__ are normal.";
    const inside = insertSubTitleAt(marked, 6); // caret just after the opening pair
    expect(inside.text).toBe("The \n\nSub-title:\n__ventricles__ are normal.");
    expect(inlineEmphasisHtml(inside.text)).toContain("<u>ventricles</u>");
    expect(inside.text).not.toMatch(/\*\*\n|__\n/);
    // From the other end of the same run, the nearer edge is the closing pair.
    expect(insertSubTitleAt(marked, 15).text).toBe("The __ventricles__\n\nSub-title:\n are normal.");
    // And a caret outside any run is untouched by the rule.
    expect(insertSubTitleAt("The ventricles are normal.", 4).text).toBe("The \n\nSub-title:\nventricles are normal.");
  });
});

describe("protocolTextPreviewHtml", () => {
  it("draws a sub-title bold and underlined, as the screen preview does", () => {
    const html = protocolTextPreviewHtml("Brain:\nNormal grey-white differentiation.");
    expect(html).toContain("<u><strong>BRAIN</strong></u>");
    expect(html).toContain("Normal grey-white differentiation.");
    expect(headingsInFindings("Brain:\nNormal grey-white differentiation.")).toEqual(["Brain"]);
  });

  it("leaves a plain paragraph unstyled, so the preview cannot promise a format that is not there", () => {
    const html = protocolTextPreviewHtml("No acute intracranial abnormality.");
    expect(html).not.toContain("<u>");
    expect(html).toContain("<p");
  });

  it("escapes the authored text", () => {
    const html = protocolTextPreviewHtml('<img src=x onerror="alert(1)">');
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });
});

describe("boxCapPx", () => {
  it("never caps an expanded box, so a complete finding fits", () => {
    expect(boxCapPx("normalText", true, 720)).toBe(Number.POSITIVE_INFINITY);
  });

  it("keeps a collapsed box below the fold and never below its own minimum", () => {
    expect(boxCapPx("normalText", false, 1400)).toBe(PROTOCOL_BOX_SIZES.normalText.collapsedCapPx);
    // A short window cannot hold the cap: the box shrinks to what the screen has,
    // but never under the minimum that makes it worth writing into.
    expect(boxCapPx("normalText", false, 420)).toBe(PROTOCOL_BOX_SIZES.normalText.minPx);
    expect(boxCapPx("techniqueText", false, 200)).toBe(PROTOCOL_BOX_SIZES.techniqueText.minPx);
  });

  it("gives the normal paragraph the most room of the four", () => {
    const normal = PROTOCOL_BOX_SIZES.normalText;
    expect(normal.minPx).toBeGreaterThan(PROTOCOL_BOX_SIZES.techniqueText.minPx);
    expect(normal.minPx).toBeGreaterThanOrEqual(400);
  });
});

describe("the sub-title survives the route the report takes", () => {
  // The hint in the settings page promises that a sub-title prints as a heading.
  // That is only true if the `+ normals` insert keeps it on its own line: the
  // merge splits and re-joins sentences, and a merge that flattened the layout
  // would make the promise in the UI a lie.
  const NORMALS = "Brain:\nNormal grey-white differentiation.\n\nPosterior fossa:\nNormal cerebellar hemispheres.";

  it("keeps both sub-titles when normals fill an empty findings field", () => {
    const merged = mergeReportFieldContentWithProvenance({
      field: "findings", existing: "", incoming: NORMALS, source: "companion",
    }).text;
    expect(headingsInFindings(merged)).toEqual(["Brain", "Posterior fossa"]);
  });

  it("keeps them beside a finding the radiologist already picked", () => {
    const merged = mergeReportFieldContentWithProvenance({
      field: "findings",
      existing: "An acute infarct sits in the left MCA territory.",
      incoming: NORMALS,
      source: "companion",
    }).text;
    expect(headingsInFindings(merged)).toEqual(["Brain", "Posterior fossa"]);
    expect(merged).toContain("acute infarct");
  });
});

describe("the authoring boxes keep their grown size", () => {
  // A source pin, because the regression is a stylesheet literal: the boxes were
  // 40–80 px slits, which is what a fixed min-h on each Textarea looked like.
  const page = readFileSync(
    resolve(pkgRoot, "src", "pages", "RadiologyQuickSelectSettings.tsx"),
    "utf8",
  ).replace(/\r\n/g, "\n");

  /** One card, sliced by its own boundary comment, so a pin cannot be satisfied by
   *  the other card's markup. Both cards are in the same component and the same JSX.
   *  The closing boundary is searched AFTER the opening one: "Studies in use" is both
   *  the next card's comment and a title inside the study-tab card's own copy. */
  const card = (from: string, to: string) => {
    const start = page.indexOf(from);
    const end = start < 0 ? -1 : page.indexOf(to, start + from.length);
    if (start < 0 || end < 0) throw new Error(`card boundaries not found: ${from} / ${to}`);
    return page.slice(start, end);
  };
  const PROTOCOL_CARD = card("{/* ── Edit/create a protocol", "{/* ── Edit/create a clinical-history chip");
  const TAB_CARD = card("{/* ── Edit a study's auto-technique", "{/* ── Studies in use");

  it("wires the protocol card to the growing boxes and the sub-title affordance", () => {
    expect(page).toContain(`from "@/lib/protocolAuthoring"`);
    expect(page).toContain("<AuthoringBox");
    expect(page).toContain("insertSubTitleAt");
    expect(page).toContain("protocolTextPreviewHtml");
  });

  it("does not leave a fixed slit on the protocol fields", () => {
    expect(PROTOCOL_CARD).not.toMatch(/className="text-sm min-h-\[\d+px\]"/);
    for (const field of Object.keys(PROTOCOL_BOX_SIZES)) {
      expect(PROTOCOL_CARD, `${field} is not an AuthoringBox`).toContain(`field="${field}"`);
    }
  });

  it("gives the study-tab card the same grown boxes, not the old 40–52 px slits", () => {
    expect(TAB_CARD).not.toMatch(/className="text-sm min-h-\[\d+px\]"/);
    // techniqueText + normalText: the two kinds of box a study tab holds. The other
    // two protocol fields have no counterpart here and are deliberately not offered.
    expect(TAB_CARD.match(/<AuthoringBox/g)).toHaveLength(2);
    expect(TAB_CARD).toContain(`field="techniqueText"`);
    expect(TAB_CARD).toContain(`field="normalText"`);
  });

  it("offers the emphasis keys in BOTH cards, and only through the shared rule", () => {
    // The mark is the whole difficulty for a radiologist, so a key must be reachable
    // wherever a report-shaped paragraph is authored — not just on the card that
    // happened to be pointed at.
    for (const [name, slice] of [["protocol", PROTOCOL_CARD], ["study tab", TAB_CARD]] as const) {
      expect(slice, `${name} has no emphasis keys`).toContain("<EmphasisButtons");
      expect(slice, `${name} has no sub-title key`).toContain("insert-subtitle-");
    }
    // ONE component, mounted twice: a change to the keys cannot reach one card and
    // miss the other, and `wrapInlineEmphasis` stays the only writer of a mark.
    expect(page.match(/function EmphasisButtons/g)).toHaveLength(1);
    expect(page.match(/<EmphasisButtons/g)).toHaveLength(2);
    expect(page).toContain("wrapInlineEmphasis(");
    // No second vocabulary: the page must not type a marker it decides on its own.
    expect(page).not.toMatch(/`\*\*\$\{/);
    expect(page).not.toMatch(/["']\*\*["']/);
    // Each card is addressable on its own — both hold a `normalText` box and can be
    // open at once, so the default (protocol) ids and the tab's prefixed ones must
    // not collide.
    expect(PROTOCOL_CARD).not.toContain(`testIdPrefix="tab-`);
    expect((TAB_CARD.match(/testIdPrefix="tab-/g) || []).length).toBeGreaterThanOrEqual(4);
  });

  it("previews the study tab's normals through the protocol card's own preview", () => {
    // A preview that disagrees with the document is worse than no preview, so the
    // second card has to reuse `protocolTextPreviewHtml` rather than re-derive it.
    expect(TAB_CARD).toContain("protocolTextPreviewHtml(editingTab.normalText)");
    expect(TAB_CARD).toContain(`data-testid="tab-normal-preview"`);
  });

  it("keeps the two cards' expand state independent", () => {
    // `editingTab` and `editingProtocol` can both be open, and each holds a
    // `normalText` box: one shared map would expand the other card's box too.
    expect(page).toContain("const [expandedBox, setExpandedBox]");
    expect(page).toContain("const [expandedTabBox, setExpandedTabBox]");
    expect(PROTOCOL_CARD).toContain("expandedBox.normalText");
    expect(PROTOCOL_CARD).not.toContain("expandedTabBox");
    expect(TAB_CARD).toContain("expandedTabBox.normalText");
    expect(TAB_CARD).not.toContain("expandedBox.normalText");
  });

  it("binds each card's keys to that card's own textarea", () => {
    // The press reads `selectionStart` off a ref, so a mismatched ref would mark a
    // word in the other card's box — silently, because the value still saves.
    expect(PROTOCOL_CARD).toContain("areaRef={normalAreaRef}");
    expect(PROTOCOL_CARD).not.toContain("tabNormalAreaRef");
    expect(TAB_CARD).toContain("areaRef={tabNormalAreaRef}");
    expect(TAB_CARD).not.toContain("areaRef={normalAreaRef}");
  });
});
