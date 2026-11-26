/**
 * The shape check that stands between a model's answer and a clinician's Findings.
 *
 * Two failure directions matter, and the second is the one that gets reports wrong:
 * a false refusal costs a radiologist their own text, so the ordinary prose of a
 * report has to pass untouched. Each accepting case below is a line a real CARE report
 * carries; each rejecting case is a line a local model actually produced in the browser
 * run of 2026-10-21 and that Apply wrote into Findings verbatim.
 */
import { describe, it, expect } from "vitest";
import {
  findAiReportTextDefects,
  shapeAiReportText,
  describeAiReportTextRefusal,
} from "./aiDraftShape";

const kinds = (text: string) => findAiReportTextDefects(text).map((d) => d.kind);

describe("report prose is accepted — a false refusal costs the radiologist their own text", () => {
  it.each([
    ["a plain finding", "Small disc bulge at L4-L5 with no canal stenosis. The neural foramina are patent."],
    ["a dictated brain finding", "There is a 6 mm non-enhancing T2/FLAIR hyperintense focus in the right frontal subcortical white matter.\nThe remainder of the examination is unremarkable."],
    ["a numbered conclusion", "1. Normal MRI of the brain.\n2. No acute intracranial abnormality."],
    ["sequence names with hyphens and slashes", "T2-weighted and FLAIR sequences were obtained. No restricted diffusion is seen on DWI/ADC."],
    ["a sentence that begins by pointing something out", "Note the small right posterior fossa arachnoid cyst, unchanged from the prior study."],
    ["measurements and laterality", "A 2.4 cm x 1.8 cm lesion in the left hepatic lobe shows peripheral nodular enhancement."],
    ["a normal study line", "No acute infarct is seen. No intracranial hemorrhage is seen."],
    ["an em-dash and a parenthetical", "Mild degenerative change — endplate Modic type 1 at L4-L5 (see prior MR of 12/2025)."],
    ["a colon-led heading the model likes to write", "Findings: no acute intracranial abnormality."],
    ["a comparison sentence", "The appearance is similar to the examination of 3 September 2026."],
  ])("accepts %s", (_label, text) => {
    expect(findAiReportTextDefects(text)).toEqual([]);
  });

  it("accepts an empty draft as fit — emptiness is a different refusal, and it already exists", () => {
    expect(findAiReportTextDefects("")).toEqual([]);
    expect(findAiReportTextDefects("   \n  ")).toEqual([]);
  });
});

describe("chat and machine output are rejected before they can become a finding", () => {
  it("rejects the preamble this project measured from the local model", () => {
    const chat = [
      "Here's the report wording based on your dictation and clinical history: \"There is a 6 mm non-enhancing, T2/FLAIR hyperintense focus within the right frontal subcortical white matter.\"",
      "*   **This is a draft.** A radiologist would likely add more context and nuance to the report.",
      "*   **Correlation is key.** The report should state something like: \"Correlation with clinical findings may be warranted.\"",
    ].join("\n");
    expect(kinds(chat)).toEqual(expect.arrayContaining(["markdown", "conversational"]));
  });

  it("rejects a fenced code block and a JSON body", () => {
    expect(kinds("```json\n{\"findings\": \"Normal.\"}\n```")).toEqual(expect.arrayContaining(["markdown", "structured"]));
    expect(kinds('{"impression": "No acute abnormality.", "confidence": 0.9}')).toContain("structured");
  });

  it("rejects model self-reference and advice about the report", () => {
    for (const line of [
      "As an AI language model, I can't provide a diagnosis.",
      "I cannot determine the significance of this finding without clinical context.",
      "Important Considerations:",
      "Please note that this is a preliminary interpretation.",
      "You should correlate these findings with the patient's symptoms.",
      "Would you like me to expand on any of these points?",
    ]) {
      expect(kinds(line), line).toContain("conversational");
    }
  });

  it("flags bullet lists and bold markup on the raw text", () => {
    // The detector answers "is this Markdown-shaped?", which is a different question from
    // "may this enter a report?" — that one is `shapeAiReportText` below, and it removes
    // most of these instead of refusing them. Both are kept honest separately so the
    // normaliser cannot quietly widen what the detector sees.
    expect(kinds("- No acute infarct is seen.")).toContain("markdown");
    expect(kinds("• Mild disc bulge at L4-L5.")).toContain("markdown");
    expect(kinds("**Impression:** Normal study.")).toContain("markdown");
    expect(kinds("# Findings")).toContain("markdown");
    expect(kinds("> Quoted from the prior report.")).toContain("markdown");
  });

  it("rejects an XML-shaped response", () => {
    expect(kinds("<finding>No acute abnormality.</finding>")).toContain("structured");
  });

  it("reports each defect once, and names the line so a clinician can see which one", () => {
    const defects = findAiReportTextDefects("- One.\n- Two.\n- Three.");
    expect(defects).toHaveLength(1);
    expect(defects[0].line).toBe("- One.");
  });

  it("keeps a valid sentence that sits in the same draft, rather than pretending it is fine", () => {
    const mixed = "Small disc bulge at L4-L5 with no canal stenosis.\nHere's the rest of the report:";
    expect(kinds(mixed)).toEqual(["conversational"]);
    // The whole draft is refused: silently dropping the chatty line would be an
    // unreviewed edit to a clinical document, which is not this check's to make.
    expect(findAiReportTextDefects(mixed)[0].line).toBe("Here's the rest of the report:");
  });
});

/**
 * The rule both doors actually call: decoration off, then refuse what is left.
 *
 * The cases below are the shapes this clinic's own drafts hold. Measured 2026-11-26 over
 * every row of `ai_reporting_drafts` in production: 194 drafts, 130 of them refused by
 * the raw check, and all 130 refused for Markdown punctuation with no chat preamble, no
 * JSON body and no XML among them — so the gate was spending its refusals on the one
 * thing that costs a radiologist nothing to fix, and on nothing else.
 */
describe("shapeAiReportText — Markdown punctuation comes off, sentences never do", () => {
  /** Every alphanumeric word in order, with punctuation stripped from each token's ends. */
  const words = (t: string) =>
    t
      .split(/\s+/)
      .map((w) => w.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ""))
      .filter(Boolean)
      .join(" ");

  const BULLETS = "- Small disc bulge at L4-L5 with no canal stenosis.\n- The neural foramina are patent.";
  const BOLDED = "**Impression:** Normal MRI of the brain.\n**Clinical:** No acute intracranial abnormality.";
  const MIXED =
    "## Findings\n"
    + "- No acute infarct is seen.\n"
    + "  * The ventricles are normal in size.\n"
    + "> Quoted from the prior report, unchanged.\n"
    + "```json-ish fence line that is not only backticks stays refused```\n"
    + "```";

  it("accepts the bullet list a local model answers with", () => {
    const shape = shapeAiReportText(BULLETS);
    expect(shape.defects).toEqual([]);
    expect(shape.text).toBe("Small disc bulge at L4-L5 with no canal stenosis.\nThe neural foramina are patent.");
    expect(shape.reformattedLines).toBe(2);
  });

  it("accepts bolded section labels", () => {
    const shape = shapeAiReportText(BOLDED);
    expect(shape.defects).toEqual([]);
    expect(shape.text).toBe("Impression: Normal MRI of the brain.\nClinical: No acute intracranial abnormality.");
  });

  it("keeps every word of what the model wrote while doing it", () => {
    // The whole claim of the normaliser, checked on the shapes it claims to handle: the
    // words that come out are the words that went in, in the same order. A rule that
    // quietly merged, reordered or reworded a finding would pass a `toContain` test and
    // fail this one.
    for (const text of [BULLETS, BOLDED, MIXED, "- 2.4 cm * 1.8 cm lesion in the left hepatic lobe."]) {
      expect(words(shapeAiReportText(text).text), text).toBe(words(text));
    }
    // And it has to be checking something: an empty comparison would pass forever.
    expect(words(MIXED).split(" ").length).toBeGreaterThan(20);
  });

  it("still refuses a chat preamble once the bullets around it are gone", () => {
    const shape = shapeAiReportText(
      "Here is a draft report based on the information provided:\n- No acute intracranial abnormality.",
    );
    expect(shape.defects.map((d) => d.kind)).toEqual(["conversational"]);
    // The preamble is not this route's to delete, so it stays in the text it refuses.
    expect(shape.text).toContain("Here is a draft report");
  });

  it("still refuses a JSON body and an XML body", () => {
    expect(shapeAiReportText('{"findings": "No acute abnormality."}').defects.map((d) => d.kind))
      .toContain("structured");
    expect(shapeAiReportText("<finding>No acute abnormality.</finding>").defects.map((d) => d.kind))
      .toContain("structured");
  });

  it("refuses a Markdown link instead of throwing its URL away", () => {
    // A bullet marker is decoration; the URL inside `[prior study](https://…)` is content,
    // and deleting it to make the line plain would be a clinical edit by a regular expression.
    const shape = shapeAiReportText("See [the prior study](https://example.org/report/7).");
    expect(shape.defects.map((d) => d.kind)).toContain("markdown");
    expect(shape.reformattedLines).toBe(0);
  });

  it("leaves a lone asterisk or underscore alone, because it may be the text", () => {
    // `**` is emphasis. A single `*` is what a model writes between measurements, and an
    // underscore is what a hyphenated sequence name looks like once a keyboard has had a
    // say. Neither is removed, and neither is refused when it stands alone.
    expect(shapeAiReportText("A 2.4*1.8 cm lesion in the left hepatic lobe.").text)
      .toBe("A 2.4*1.8 cm lesion in the left hepatic lobe.");
    expect(shapeAiReportText("T2_weighted and FLAIR sequences were obtained.").text)
      .toBe("T2_weighted and FLAIR sequences were obtained.");
  });

  it("blanks a fence line that holds nothing but backticks and keeps one that holds text", () => {
    const clean = shapeAiReportText("```\nNo acute infarct is seen.\n```");
    expect(clean.defects).toEqual([]);
    expect(clean.text).toBe("\nNo acute infarct is seen.\n");

    const tagged = shapeAiReportText("```json\nNo acute infarct is seen.\n```");
    expect(tagged.defects.map((d) => d.kind)).toContain("markdown");
  });

  it("changes nothing on text that is already plain, and reports zero", () => {
    const prose = "No acute intracranial abnormality.\nThe ventricles are normal in size.";
    const shape = shapeAiReportText(prose);
    expect(shape).toEqual({ text: prose, defects: [], reformattedLines: 0 });
  });

  it("is finished after one pass", () => {
    // Both doors call this, and a draft can be re-read through the queue: shaping text
    // that is already shaped must be the identity, not a second edit.
    const once = shapeAiReportText(MIXED).text;
    const twice = shapeAiReportText(once);
    expect(twice.text).toBe(once);
    expect(twice.reformattedLines).toBe(0);
  });

  it("treats an empty draft as fit, exactly as the raw check does", () => {
    expect(shapeAiReportText("")).toEqual({ text: "", defects: [], reformattedLines: 0 });
    expect(shapeAiReportText("   \n  ").reformattedLines).toBe(0);
  });
});

describe("the refusal is the clinician's, not a stack trace", () => {
  it("says what was seen, that nothing was changed, and how to recover", () => {
    const shape = shapeAiReportText("Here is a draft for your review:\n- Normal study.");
    const sentence = describeAiReportTextRefusal(shape.defects);
    expect(sentence).toContain("conversational");
    expect(sentence).toContain("nothing was changed");
    expect(sentence).toContain("Saved Drafts");
  });

  it("joins two reasons without a dangling comma", () => {
    const sentence = describeAiReportTextRefusal([
      { kind: "markdown", line: "[a](https://example.org/x)" },
      { kind: "conversational", line: "Here's a summary:" },
    ]);
    expect(sentence).toContain(
      "carries Markdown that carries text of its own (a code fence or a link) and a conversational introduction or commentary rather than report text",
    );
    expect(sentence).not.toContain("link) and, a conversational");
  });
});
