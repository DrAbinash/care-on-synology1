import { describe, it, expect } from "vitest";
import {
  EMPHASIS_MARKER,
  emphasisSpanAt,
  hasInlineEmphasis,
  inlineEmphasisHtml,
  parseInlineEmphasis,
  wrapInlineEmphasis,
} from "./inlineEmphasis";

/** The five report surfaces all read this parse, so the shapes below are the ones
 *  those surfaces were separately pinned on — a run of text, an escaped body, and a
 *  report's own stray asterisks that must survive untouched. */
describe("parseInlineEmphasis — the two marks mean two things", () => {
  it("plain text is one plain segment", () => {
    expect(parseInlineEmphasis("Normal lumbar lordosis.")).toEqual([
      { text: "Normal lumbar lordosis.", bold: false, underline: false },
    ]);
  });

  it("**word** is bold and nothing else", () => {
    expect(parseInlineEmphasis("Disc bulge with **no** canal stenosis.")).toEqual([
      { text: "Disc bulge with ", bold: false, underline: false },
      { text: "no", bold: true, underline: false },
      { text: " canal stenosis.", bold: false, underline: false },
    ]);
  });

  it("__word__ is UNDERLINE, not a second way to say bold", () => {
    // This is the change. All three previous copies folded it into bold, which left
    // the report with no way to ask for an underline at all.
    expect(parseInlineEmphasis("Moderate __hydrocephalus__ with flow.")).toEqual([
      { text: "Moderate ", bold: false, underline: false },
      { text: "hydrocephalus", bold: false, underline: true },
      { text: " with flow.", bold: false, underline: false },
    ]);
  });

  it("a sentence can carry both marks, in the order written", () => {
    expect(parseInlineEmphasis("**Acute** left __MCA__ infarct.")).toEqual([
      { text: "Acute", bold: true, underline: false },
      { text: " left ", bold: false, underline: false },
      { text: "MCA", bold: false, underline: true },
      { text: " infarct.", bold: false, underline: false },
    ]);
  });

  it("one asterisk or one underscore is a report's own text", () => {
    // `\*+…\*+` would silently embolden `*and*`; only the two-character runs count.
    for (const text of ["Left *and* right hemicranium, 2 * 3 mm.", "Right ICA, 70% stenosis _focal_."]) {
      expect(parseInlineEmphasis(text)).toEqual([
        { text, bold: false, underline: false },
      ]);
    }
  });

  it("an empty run is dropped rather than emitted as markup", () => {
    expect(parseInlineEmphasis("see **")).toEqual([{ text: "see **", bold: false, underline: false }]);
    expect(parseInlineEmphasis("")).toEqual([]);
    expect(parseInlineEmphasis(null as unknown as string)).toEqual([]);
  });

  it("a line break inside a run stays a line break", () => {
    // Print bodies are pre-wrap text, so the newline is a line of the report and the
    // emphasis spans it — the behaviour every surface had before the merge.
    expect(parseInlineEmphasis("**Left\nhemisphere**")).toEqual([
      { text: "Left\nhemisphere", bold: true, underline: false },
    ]);
  });
});

describe("inlineEmphasisHtml — the print page and the screen preview", () => {
  it("writes <strong> for bold and <u> for underline", () => {
    expect(inlineEmphasisHtml("There is **mass effect** and __hydrocephalus__."))
      .toBe("There is <strong>mass effect</strong> and <u>hydrocephalus</u>.");
  });

  it("applies the injected escaper to each run, never to its own tags", () => {
    const escape = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    expect(inlineEmphasisHtml("**<script>alert(1)</script>**", escape))
      .toBe("<strong>&lt;script&gt;alert(1)&lt;/script&gt;</strong>");
  });

  it("an already-escaped body passes through an identity escaper untouched", () => {
    // The server print page escapes first and folds after (`reportPresentation.ts`),
    // and its entity set differs from the browser's, so this is the shipped path.
    expect(inlineEmphasisHtml("There&#39;s <strong>no** change</strong> here"))
      .toBe("There&#39;s <strong>no** change</strong> here");
    expect(inlineEmphasisHtml("Acute **infarct**", (s) => s))
      .toBe("Acute <strong>infarct</strong>");
  });

  it("a text with no marker comes back byte-identical", () => {
    const text = "No emphasis here — 2 * 3 mm, right C6 _root_.";
    expect(inlineEmphasisHtml(text, (s) => s)).toBe(text);
    expect(hasInlineEmphasis(text)).toBe(false);
    expect(hasInlineEmphasis("__root__")).toBe(true);
  });
});

describe("wrapInlineEmphasis — the B and U buttons behind a textarea", () => {
  const L = "Disc bulge at L4-L5";

  it("wraps the selection and keeps it selected", () => {
    expect(wrapInlineEmphasis(L, 0, 10, "bold")).toEqual({
      text: "**Disc bulge** at L4-L5",
      selectionStart: 2,
      selectionEnd: 12,
    });
  });

  it("wraps with __ for underline", () => {
    expect(wrapInlineEmphasis(L, 0, 10, "underline").text).toBe("__Disc bulge__ at L4-L5");
    expect(EMPHASIS_MARKER).toEqual({ bold: "**", underline: "__" });
  });

  it("pressing the same button again takes the markers off", () => {
    const once = wrapInlineEmphasis(L, 0, 10, "bold");
    // Same selection as the button just produced.
    const twice = wrapInlineEmphasis(once.text, once.selectionStart, once.selectionEnd, "bold");
    expect(twice).toEqual({ text: L, selectionStart: 0, selectionEnd: 10 });
  });

  it("an empty selection inserts the pair and puts the caret between them", () => {
    const at = wrapInlineEmphasis("Right C6 root", 0, 0, "underline");
    expect(at).toEqual({ text: "____Right C6 root", selectionStart: 2, selectionEnd: 2 });
  });

  it("the other button converts emphasis instead of nesting it away", () => {
    // `**__word__**` would parse as one bold run holding two literal underscores, so
    // a report would print the mark. Converting is what the press means.
    const bold = wrapInlineEmphasis(L, 0, 10, "bold");
    expect(wrapInlineEmphasis(bold.text, bold.selectionStart, bold.selectionEnd, "underline")).toEqual({
      text: "__Disc bulge__ at L4-L5",
      selectionStart: 2,
      selectionEnd: 12,
    });
  });

  it("no character the author typed is ever dropped", () => {
    for (const [start, end] of [[0, 0], [0, L.length], [4, 4], [L.length, L.length], [7, 7]]) {
      const out = wrapInlineEmphasis(L, start, end, "bold");
      const stripped = out.text.replace(/\*\*/g, "");
      expect(stripped).toBe(L);
    }
  });

  it("a caret outside the box bounds is clamped, not thrown", () => {
    expect(wrapInlineEmphasis(L, 999, 999, "bold").text).toBe("Disc bulge at L4-L5****");
    expect(wrapInlineEmphasis(L, -5, -5, "bold").text).toBe("****Disc bulge at L4-L5");
  });
});

describe("emphasisSpanAt", () => {
  const TEXT = "The __ventricles__ are normal."; // the run is [4, 18)

  it("names the run a caret sits inside, including its markers", () => {
    expect(emphasisSpanAt(TEXT, 6)).toEqual({ start: 4, end: 18 });
    expect(emphasisSpanAt(TEXT, 15)).toEqual({ start: 4, end: 18 });
  });

  it("is null on either edge, so an already-safe caret is not moved", () => {
    expect(emphasisSpanAt(TEXT, 4)).toBeNull();
    expect(emphasisSpanAt(TEXT, 18)).toBeNull();
    expect(emphasisSpanAt(TEXT, 0)).toBeNull();
    expect(emphasisSpanAt(TEXT, 999)).toBeNull();
  });

  it("holds to the same two shapes the renderers parse", () => {
    // `*and*` is a report's own asterisk, not emphasis, and must not shield a caret.
    expect(emphasisSpanAt("a *and* b", 5)).toBeNull();
    expect(emphasisSpanAt("a **and** b", 5)).toEqual({ start: 2, end: 9 });
    expect(emphasisSpanAt("x **b** y __d__ z", 12)).toEqual({ start: 10, end: 15 });
    expect(emphasisSpanAt("", 0)).toBeNull();
  });
});
